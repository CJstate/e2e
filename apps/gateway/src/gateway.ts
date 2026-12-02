import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { GatewayConfig } from './config.ts';

/** Create a bounded Chat Completions proxy with server-owned credentials and model access. */
export function createGateway(config: GatewayConfig) {
  const credential = digest(`Bearer ${config.apiKey}`);
  const models = new Set(config.models);
  let active = 0;

  return createServer({ requestTimeout: config.timeoutMs }, (request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else fail(response, 500, 'Gateway request failed');
    });
  });

  /** Authenticate before reading prompts, then hold a slot until inference and streaming finish. */
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    if (request.url === '/healthz' && request.method === 'GET') {
      json(response, 200, { status: 'ok' });
      return;
    }
    if (!timingSafeEqual(credential, digest(request.headers.authorization ?? ''))) {
      response.setHeader('www-authenticate', 'Bearer');
      fail(response, 401, 'Invalid gateway API key');
      return;
    }
    if (request.url === '/v1/models' && request.method === 'GET') {
      json(response, 200, { object: 'list', data: [...models].map((id) => ({ id, object: 'model', created: 0, owned_by: 'e2e' })) });
      return;
    }
    if (request.url !== '/v1/chat/completions') {
      fail(response, 404, 'Not found');
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      fail(response, 405, 'Method not allowed');
      return;
    }
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
        (request.headers['content-encoding'] !== undefined && request.headers['content-encoding'] !== 'identity')) {
      fail(response, 415, 'Send an uncompressed application/json body');
      return;
    }
    if (active >= config.maxConcurrent) {
      response.setHeader('retry-after', '1');
      fail(response, 429, 'Gateway is at capacity');
      return;
    }

    active += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const disconnected = () => { if (!response.writableFinished) controller.abort(); };
    const aborted = () => controller.abort();
    response.on('close', disconnected);
    request.on('aborted', aborted);
    try {
      const body = await readBody(request, config.maxBodyBytes, controller.signal);
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        fail(response, 400, 'Invalid JSON');
        return;
      }
      if (payload === null || typeof payload !== 'object' || !('model' in payload) ||
          typeof payload.model !== 'string' || !models.has(payload.model)) {
        fail(response, 400, 'Choose a model from /v1/models');
        return;
      }
      if (!('messages' in payload) || !Array.isArray(payload.messages) || payload.messages.length === 0 ||
          ('stream' in payload && typeof payload.stream !== 'boolean')) {
        fail(response, 400, 'Expected messages and an optional boolean stream');
        return;
      }
      if ('models' in payload) {
        fail(response, 400, 'Model fallback lists are not supported');
        return;
      }
      const upstream = await fetch(new URL('chat/completions', config.upstreamURL), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.upstreamKey}` },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'error',
      });
      if (!upstream.ok || upstream.body === null) {
        await upstream.body?.cancel();
        fail(response, upstream.status === 429 ? 429 : 502, 'Inference provider could not complete the request');
        return;
      }
      const contentType = upstream.headers.get('content-type')?.split(';')[0]?.trim();
      if (contentType !== ('stream' in payload && payload.stream ? 'text/event-stream' : 'application/json')) {
        await upstream.body.cancel();
        fail(response, 502, 'Invalid inference provider response');
        return;
      }
      // Keep the response available for a 504 until the provider sends its first byte.
      const chunks = upstream.body[Symbol.asyncIterator]();
      const first = await chunks.next();
      if (first.done) {
        fail(response, 502, 'Empty inference provider response');
        return;
      }
      response.setHeader('content-type', contentType);
      response.setHeader('x-accel-buffering', 'no');
      await pipeline(Readable.from((async function* () { yield first.value; yield* chunks; })()), response, { signal: controller.signal });
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else if (error instanceof BodyTooLarge) fail(response, 413, 'Request body is too large');
      else if (controller.signal.aborted) fail(response, 504, 'Gateway request timed out');
      else fail(response, 502, 'Inference provider could not complete the request');
    } finally {
      clearTimeout(timer);
      request.off('aborted', aborted);
      response.off('close', disconnected);
      active -= 1;
    }
  }
}

class BodyTooLarge extends Error {}

/** Cap bytes actually received, including chunked bodies, without buffering an unbounded prompt. */
function readBody(request: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const cleanup = () => {
      request.off('data', data);
      request.off('end', end);
      request.off('error', error);
      signal.removeEventListener('abort', abort);
    };
    const error = (reason: unknown) => { cleanup(); request.resume(); reject(reason); };
    const abort = () => error(signal.reason);
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const data = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) error(new BodyTooLarge());
      else chunks.push(chunk);
    };
    request.on('data', data);
    request.once('end', end);
    request.once('error', error);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** Compare fixed-length digests so the supplied credential's length does not affect comparison. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Keep provider errors and credentials out of the gateway's public errors. */
function fail(response: ServerResponse, status: number, message: string): void {
  response.shouldKeepAlive = false;
  json(response, status, { error: { message, type: 'gateway_error', code: String(status) } });
}

/** Write the gateway's small, non-streaming responses. */
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}
