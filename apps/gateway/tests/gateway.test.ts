import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest, type RequestListener, type Server } from 'node:http';
import { afterEach, test } from 'node:test';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, streamText, tool } from 'ai';
import { z } from 'zod';
import { readConfig } from '../src/config.ts';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).toReversed()) await cleanup(); });

/** Listen on a real ephemeral port, and close active sockets during cleanup. */
async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

/** Run the built service as an operator would, with a local provider instead of paid inference. */
async function gateway(handler: RequestListener, env: NodeJS.ProcessEnv = {}) {
  const upstreamURL = await listen(createServer(handler));
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert(address && typeof address === 'object');
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ['dist/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(address.port),
      E2E_GATEWAY_API_KEY: 'customer-key',
      E2E_GATEWAY_UPSTREAM_URL: `${upstreamURL}/v1`,
      E2E_GATEWAY_UPSTREAM_API_KEY: 'provider-secret',
      E2E_GATEWAY_MODELS: 'test-model',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    assert(!logs.includes('customer-key') && !logs.includes('provider-secret'), logs);
  });
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => { throw new Error(`Gateway exited before listening: ${logs}`); }),
  ]);
  const url = `http://127.0.0.1:${address.port}`;
  const model = createOpenAICompatible({ name: 'e2e-gateway', baseURL: `${url}/v1`, apiKey: 'customer-key', supportsStructuredOutputs: true }).chatModel('test-model');
  return {
    url, model,
    post: (body: unknown, headers = {}) => fetch(`${url}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer customer-key', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }),
  };
}

/** A minimal provider response with usage that the real AI SDK parses. */
function completion(message: unknown = { role: 'assistant', content: 'hello' }, finishReason = 'stop') {
  return { id: 'c1', object: 'chat.completion', created: 1, model: 'test-model', choices: [{ index: 0, message, finish_reason: finishReason }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
}

const prompt = { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] };

test('requires configuration and rejects unsafe upstream URLs and invalid limits', () => {
  const valid = { E2E_GATEWAY_API_KEY: 'customer-key', E2E_GATEWAY_UPSTREAM_API_KEY: 'provider-secret', E2E_GATEWAY_UPSTREAM_URL: 'https://provider.example/v1', E2E_GATEWAY_MODELS: 'one, two,one' };
  assert.throws(() => readConfig({}), /required/);
  assert.deepEqual(readConfig(valid).models, ['one', 'two']);
  assert.equal(readConfig(valid).upstreamURL.href, 'https://provider.example/v1/');
  for (const url of ['http://provider.example/v1', 'https://secret@provider.example', 'https://provider.example?key=secret', 'https://provider.example#fragment', 'file:///tmp/socket']) {
    assert.throws(() => readConfig({ ...valid, E2E_GATEWAY_UPSTREAM_URL: url }));
  }
  for (const limit of ['0', '-1', 'NaN', '1.5', '']) assert.throws(() => readConfig({ ...valid, E2E_GATEWAY_MAX_CONCURRENT: limit }));
});

test('authenticates model discovery and inference before making provider calls', async () => {
  let calls = 0;
  const service = await gateway((_req, res) => { calls += 1; res.end(); });
  assert.equal((await fetch(`${service.url}/healthz`)).status, 200);
  for (const path of ['/v1/models', '/v1/chat/completions']) {
    for (const key of ['', 'Bearer wrong', 'Bearer provider-secret']) {
      const response = await fetch(`${service.url}${path}`, { headers: { authorization: key } });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    }
  }
  const listing = await fetch(`${service.url}/v1/models`, { headers: { authorization: 'Bearer customer-key' } });
  assert.equal(listing.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await listing.json(), { object: 'list', data: [{ id: 'test-model', object: 'model', created: 0, owned_by: 'e2e' }] });
  assert.equal(calls, 0);
});

test('the AI SDK receives text and usage; the provider gets only server-owned credentials', async () => {
  let seen: unknown;
  const service = await gateway(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer provider-secret');
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-api-key'], undefined);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'provider-secret', 'x-provider-key': 'provider-secret' });
    res.end(JSON.stringify(completion()));
  });
  const result = await generateText({ model: service.model, prompt: 'hi', maxRetries: 0 });
  assert.equal(result.text, 'hello');
  assert.equal(result.usage.inputTokens, 3);
  assert.equal(result.usage.outputTokens, 2);
  assert.equal((seen as { model: string }).model, 'test-model');
  const response = await service.post(prompt, { cookie: 'customer-secret', 'x-api-key': 'untrusted' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('x-provider-key'), null);
  await response.text();
});

test('preserves image inputs, structured output requests, tool definitions, and tool calls', async () => {
  let body: Record<string, unknown> = {};
  const service = await gateway(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion({ role: 'assistant', content: null, tool_calls: [{ id: 'call1', type: 'function', function: { name: 'click', arguments: '{"target":"Submit"}' } }] }, 'tool_calls')));
  });
  const result = await generateText({
    model: service.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Click submit' }, { type: 'file', data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=', 'base64'), mediaType: 'image/png' }] }],
    tools: { click: tool({ inputSchema: z.object({ target: z.string() }) }) },
    maxRetries: 0,
  });
  assert.deepEqual(result.toolCalls.map((call) => ({ name: call.toolName, input: call.input })), [{ name: 'click', input: { target: 'Submit' } }]);
  assert.match(JSON.stringify(body.messages), /data:image\/png;base64,iVBOR/);
  assert.match(JSON.stringify(body.tools), /"name":"click"/);
  const format = { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: { type: 'object' } } };
  const response = await service.post({ ...prompt, response_format: format });
  await response.text();
  assert.deepEqual(body.response_format, format);
});

test('streams SSE incrementally to the AI SDK, including usage', async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const service = await gateway(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }] })}\n\n`);
    await released;
    res.end(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  });
  const result = streamText({ model: service.model, prompt: 'hello', maxRetries: 0 });
  let text = '';
  for await (const chunk of result.textStream) {
    text += chunk;
    release();
  }
  assert.equal(text, 'hello');
  assert.equal((await result.usage).totalTokens, 5);
});

test('rejects malformed requests, unlisted models, extra routes, and oversized chunked bodies', async () => {
  let calls = 0;
  const service = await gateway((_req, res) => { calls += 1; res.end(); }, { E2E_GATEWAY_MAX_BODY_BYTES: '200' });
  for (const body of [null, [], {}, { ...prompt, model: 'expensive-model' }, { ...prompt, models: ['expensive-model'] }, { ...prompt, messages: [] }, { ...prompt, stream: 'true' }]) {
    assert.equal((await service.post(body)).status, 400);
  }
  assert.equal((await service.post(prompt, { 'content-type': 'text/plain' })).status, 415);
  const headers = { authorization: 'Bearer customer-key', 'content-type': 'application/json' };
  assert.equal((await fetch(`${service.url}/v1/chat/completions`, { method: 'POST', headers, body: '{' })).status, 400);
  assert.equal((await fetch(`${service.url}/v1/chat/completions?url=https://other.example`, { method: 'POST', headers, body: JSON.stringify(prompt) })).status, 404);
  assert.equal((await fetch(`${service.url}/v1/responses`, { headers })).status, 404);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${service.url}/v1/chat/completions`, { method: 'POST', headers }, (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.write('x'.repeat(201));
    request.end();
  });
  assert.equal(status, 413);
  assert.equal(calls, 0);
});

test('sanitizes provider failures and refuses redirects without forwarding the provider key', async () => {
  let redirected = false;
  const destination = await listen(createServer((_req, res) => { redirected = true; res.end(); }));
  let mode = 500;
  const service = await gateway((_req, res) => {
    res.writeHead(mode, { 'content-type': 'application/json', location: destination });
    res.end('provider-secret in a provider error');
  });
  for (const status of [500, 401, 429, 307]) {
    mode = status;
    const response = await service.post(prompt);
    assert.equal(response.status, status === 429 ? 429 : 502);
    assert(!JSON.stringify(await response.json()).includes('provider-secret'));
  }
  assert.equal(redirected, false);
});

test('bounds concurrent inference, cancels timed-out work, and releases the slot', async () => {
  let calls = 0;
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => { connected = resolve; });
  let closed!: () => void;
  const closure = new Promise<void>((resolve) => { closed = resolve; });
  const service = await gateway((_req, res) => {
    calls += 1;
    if (calls === 1) { res.on('close', closed); connected(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion()));
  }, { E2E_GATEWAY_MAX_CONCURRENT: '1', E2E_GATEWAY_TIMEOUT_MS: '500' });
  const first = service.post(prompt);
  await connection;
  const busy = await service.post(prompt);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('retry-after'), '1');
  assert.equal((await first).status, 504);
  await closure;
  assert.equal((await service.post(prompt)).status, 200);
});

test('disconnecting a streaming client cancels inference upstream', async () => {
  let closed!: () => void;
  const closure = new Promise<void>((resolve) => { closed = resolve; });
  const service = await gateway((_req, res) => {
    res.on('close', closed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
  });
  const response = await service.post({ ...prompt, stream: true });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  await closure;
});

test('times out an unfinished upload before it reaches the provider', async () => {
  let calls = 0;
  const service = await gateway((_req, res) => { calls += 1; res.end(); }, { E2E_GATEWAY_TIMEOUT_MS: '100' });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${service.url}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer customer-key', 'content-type': 'application/json' },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.write('{');
  });
  assert.equal(status, 504);
  assert.equal(calls, 0);
});

test('times out an unfinished stream and cancels the provider', async () => {
  let closed!: () => void;
  const closure = new Promise<void>((resolve) => { closed = resolve; });
  const service = await gateway((_req, res) => {
    res.on('close', closed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
  }, { E2E_GATEWAY_TIMEOUT_MS: '100' });
  const response = await service.post({ ...prompt, stream: true });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await assert.rejects(() => reader.read());
  await closure;
});

test('returns 504 when the provider sends headers but never sends its first body byte', async () => {
  const service = await gateway((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
  }, { E2E_GATEWAY_TIMEOUT_MS: '200' });
  const response = await service.post(prompt);
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: { message: 'Gateway request timed out', type: 'gateway_error', code: '504' } });
});
