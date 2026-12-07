/**
 * Detached background daemon behind `e2e session`. Hosts one `SessionHost`
 * for a scope (config file or working directory), serves local CLI clients
 * over a Unix domain socket or Windows named pipe, redacts all process output
 * and IPC replies, and exits once the last session and process pools drain.
 */

import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { classifyError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets, redactError } from '@e2e-dev/core/lib/run/secrecy';
import { claimSocket, parseLine, readSocketLines } from '../internal/local-socket.ts';
import { redactJsonValue } from '../session-tools/tools.ts';
import { mcpSessionEvent } from '../telemetry/events.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import type { OpenSessionOptions, SessionHost } from './host.ts';
import { redirectProcessOutput, SessionOutput } from './output.ts';
import { createProjectSessionHost, guardSessionProcess, readProjectTelemetry } from './process.ts';
import { generateDaemonToken, sessionAddress, writeDaemonMeta, type DaemonMeta } from './socket.ts';
import { ClientHello, DaemonRequest, SESSION_PROTOCOL, type DaemonReply } from './wire.ts';

/** How long a freshly booted daemon waits for its first `open` before exiting. */
const DEFAULT_STARTUP_GRACE_MS = 30_000;
/** How long shutdown waits for open client sockets to finish flushing. */
const SHUTDOWN_FLUSH_MS = 2_000;

export interface ServeSessionOptions {
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly logPath?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly startupGraceMs?: number | undefined;
  readonly telemetry?: Telemetry | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Test hook: runs once the daemon is listening and metadata has been written. */
  readonly onReady?: ((meta: DaemonMeta) => void) | undefined;
}

/** Redirects stdout and stderr through `SessionOutput` into a `0o600` log file descriptor. */
function claimDaemonOutput(logPath: string): { output: SessionOutput; close: () => void } {
  const fd = fs.openSync(logPath, 'a', 0o600);
  const sink = (text: string, callback?: () => void): boolean => {
    try {
      fs.writeSync(fd, text);
    } catch {
      // Ignore write failures if the descriptor was closed during exit.
    }
    if (callback !== undefined) process.nextTick(callback);
    return true;
  };
  const output = new SessionOutput(sink, processSecrets, 'e2e session');
  const restore = redirectProcessOutput(output);
  return {
    output,
    close: () => {
      output.end();
      restore();
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed.
      }
    },
  };
}

function tokensMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Protocol envelope fields that must never be rewritten even if a secret happens to match them (e.g. `"opened"`, `"closed"`). */
const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  'type',
  'kind',
  'level',
  'category',
  'errorCategory',
  'requestId',
  'sessionId',
  'id',
  'mimeType',
  'outputDir',
]);

/** Skips protocol discriminators/IDs and inline base64 image payloads during reply redaction. */
function skipProtocolField(key: string, parent: Record<string, unknown>): boolean {
  return PROTOCOL_KEYS.has(key) || (key === 'data' && parent['type'] === 'image');
}

/** Redacts every user string in `reply` while preserving protocol discriminators and image bytes. */
function writeReply(socket: net.Socket, reply: DaemonReply): Promise<void> {
  if (socket.destroyed || socket.writableEnded) return Promise.resolve();
  const redacted = redactJsonValue(reply, redactError, skipProtocolField);
  return new Promise((resolve) => {
    socket.write(`${JSON.stringify(redacted)}\n`, () => resolve());
  });
}

interface DaemonState {
  readonly host: SessionHost;
  readonly options: ServeSessionOptions;
  readonly output: SessionOutput;
  readonly updateMeta: () => void;
}

/** Executes one authenticated, non-cancel request and returns its typed reply frame. */
async function dispatchDaemonRequest(
  state: DaemonState,
  request: Exclude<DaemonRequest, { type: 'cancel' }>,
  signal: AbortSignal,
): Promise<DaemonReply> {
  switch (request.type) {
    case 'open': {
      const opened = await state.host.openWithMeta(request.options as OpenSessionOptions, signal);
      state.updateMeta();
      return {
        type: 'opened',
        requestId: request.requestId,
        sessionId: opened.id,
        target: opened.target,
        ...(opened.platform === undefined ? {} : { platform: opened.platform }),
        ...(opened.engine === undefined ? {} : { engine: opened.engine }),
        headed: opened.headed,
        ...(opened.outputDir === undefined ? {} : { outputDir: opened.outputDir }),
        text: opened.text,
      };
    }
    case 'list':
      return {
        type: 'sessions',
        requestId: request.requestId,
        pid: process.pid,
        scope: state.options.scope,
        sessions: state.host.list(),
      };
    case 'tools':
      return {
        type: 'catalog',
        requestId: request.requestId,
        catalog: await state.host.catalogInfo(request.session, request.tool),
      };
    case 'call': {
      const called = await state.host.callWithMeta(request.session, request.tool, request.args, { signal });
      return {
        type: 'called',
        requestId: request.requestId,
        sessionId: called.sessionId,
        ...(called.outputDir === undefined ? {} : { outputDir: called.outputDir }),
        ...(called.errorCode === undefined ? {} : { errorCode: called.errorCode }),
        ...(called.errorCategory === undefined ? {} : { errorCategory: called.errorCategory }),
        result: {
          content: called.result.content,
          ...(called.result.isError === undefined ? {} : { isError: called.result.isError }),
        },
      };
    }
    case 'close': {
      const text = request.all === true
        ? ((await state.host.closeAll('closed by the user')) ?? 'No session is open.')
        : await state.host.close('closed by the user', request.session);
      state.updateMeta();
      return {
        type: 'closed',
        requestId: request.requestId,
        text,
      };
    }
  }
}

/** Runs the CLI session daemon until all sessions close or a signal arrives; returns the exit code. */
export async function serveSessionDaemon(options: ServeSessionOptions): Promise<number> {
  const address = sessionAddress(options.scope, options.env);
  const logPath = options.logPath ?? address.log;
  const claimedOutput = claimDaemonOutput(logPath);
  const { output } = claimedOutput;

  const token = generateDaemonToken();
  const startedAt = new Date().toISOString();
  let socketClaimed = false;
  let stopping = false;
  let everOpened = false;
  let inFlightRequests = 0;

  const connections = new Set<net.Socket>();
  const openWaiters = new Set<{ readonly socket: net.Socket; readonly requestId: string }>();

  let resolveStop!: (reason: string) => void;
  const stopped = new Promise<string>((resolve) => {
    resolveStop = resolve;
  });

  const requestStop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    resolveStop(reason);
  };

  const guard = guardSessionProcess({
    output,
    prefix: 'e2e session',
    maxSessions: options.maxSessions,
    onStop: requestStop,
  });

  const log = (level: 'info' | 'warning' | 'error', message: string): void => {
    const clean = processSecrets.redact(message);
    output.log(`e2e session: [${level}] ${clean}`);
    for (const waiter of openWaiters) {
      void writeReply(waiter.socket, { type: 'notice', requestId: waiter.requestId, level, message: clean });
    }
  };

  const buildMeta = (): DaemonMeta => ({
    id: address.id,
    pid: process.pid,
    version: options.version,
    socket: address.socket,
    token,
    cwd: options.cwd,
    scope: options.scope,
    log: logPath,
    startedAt,
    sessions: host.list().map((s) => s.id),
  });

  const updateMeta = (): void => {
    if (stopping || !socketClaimed) return;
    try {
      writeDaemonMeta(address.meta, buildMeta());
    } catch (cause) {
      output.log(`e2e session: [warning] failed to update metadata: ${errorMessage(cause)}`);
    }
  };

  const checkAutoExit = (): void => {
    if (stopping || !everOpened) return;
    if (!host.hasAny && inFlightRequests === 0 && connections.size === 0) {
      requestStop('all sessions closed');
    }
  };

  // CLI daemons never inherit the first open's --target or --headed as process defaults;
  // each `e2e session open` passes its own target and headedness explicitly.
  const host = createProjectSessionHost({
    cwd: options.cwd,
    version: options.version,
    gateway: 'cli',
    configPath: options.configPath,
    headed: false,
    maxSessions: options.maxSessions,
    env: options.env,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    output,
    log,
    onSessionsChanged: updateMeta,
    onEmpty: checkAutoExit,
    onSessionEnd: (summary) => {
      if (options.telemetry === undefined) return;
      options.telemetry.record(mcpSessionEvent(summary, { name: 'cli', version: options.version }));
      void options.telemetry.sendQueued();
    },
  });

  const state: DaemonState = { host, options, output, updateMeta };

  const startupTimer = setTimeout(() => {
    if (!everOpened && !host.hasAny && inFlightRequests === 0) {
      requestStop('startup grace elapsed with no session');
    }
  }, options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS);
  startupTimer.unref();

  const onAbortSignal = (): void => requestStop('signal received');
  options.signal?.addEventListener('abort', onAbortSignal, { once: true });

  const server = net.createServer((client) => {
    connections.add(client);
    const activeCalls = new Map<string, AbortController>();
    let clientVersion: string | undefined;

    client.on('error', () => undefined);
    client.once('close', () => {
      connections.delete(client);
      for (const controller of activeCalls.values()) controller.abort();
      activeCalls.clear();
      checkAutoExit();
    });

    const handleRequest = async (request: DaemonRequest): Promise<void> => {
      if (request.type === 'cancel') {
        activeCalls.get(request.requestId)?.abort();
        return;
      }

      if (stopping) {
        await writeReply(client, {
          type: 'error',
          requestId: request.requestId,
          category: 'configuration',
          code: 'SESSION_OPEN',
          message: 'the session daemon is shutting down; run e2e session open to start a new one',
        });
        return;
      }

      // Allow `list` and `close` across CLI upgrades on the same protocol so users are never locked out of running daemons.
      if (clientVersion !== options.version && request.type !== 'list' && request.type !== 'close') {
        await writeReply(client, {
          type: 'error',
          requestId: request.requestId,
          category: 'configuration',
          code: 'INVALID_CONFIG',
          message: `running session daemon is e2e ${options.version}, while this CLI is ${clientVersion}; run e2e session close --all before opening or driving sessions`,
        });
        return;
      }

      const cancel = new AbortController();
      activeCalls.set(request.requestId, cancel);
      inFlightRequests += 1;

      const waiter = request.type === 'open' ? { socket: client, requestId: request.requestId } : undefined;
      if (waiter !== undefined) {
        everOpened = true;
        clearTimeout(startupTimer);
        openWaiters.add(waiter);
      }

      try {
        const reply = await output.duringCall(() => dispatchDaemonRequest(state, request, cancel.signal));
        await writeReply(client, reply);
      } catch (cause) {
        const error = classifyError(cause);
        await writeReply(client, {
          type: 'error',
          requestId: request.requestId,
          category: error.category,
          code: error.code,
          message: error.message,
        });
      } finally {
        activeCalls.delete(request.requestId);
        if (waiter !== undefined) openWaiters.delete(waiter);
        inFlightRequests -= 1;
        checkAutoExit();
      }
    };

    readSocketLines(client, (line) => {
      if (line === '') return true;
      if (clientVersion === undefined) {
        const hello = parseLine(line, ClientHello);
        if (hello === undefined) {
          client.destroy();
          return false;
        }
        if (!tokensMatch(token, hello.token)) {
          void writeReply(client, {
            type: 'error',
            category: 'configuration',
            code: 'POLICY_DENIED',
            message: 'session daemon rejected an invalid client token',
          }).then(() => client.destroy());
          return false;
        }
        if (hello.protocol !== SESSION_PROTOCOL) {
          void writeReply(client, {
            type: 'error',
            category: 'configuration',
            code: 'INVALID_CONFIG',
            message: `running session daemon speaks protocol ${SESSION_PROTOCOL}, while this CLI speaks ${hello.protocol}; stop pid ${process.pid} and retry`,
          }).then(() => client.destroy());
          return false;
        }
        clientVersion = hello.version;
        void writeReply(client, { type: 'hello', protocol: SESSION_PROTOCOL, version: options.version });
        return true;
      }

      const request = parseLine(line, DaemonRequest);
      if (request === undefined) {
        void writeReply(client, {
          type: 'error',
          category: 'configuration',
          code: 'INVALID_ARGUMENT',
          message: 'malformed session request',
        });
        return true;
      }
      void handleRequest(request);
      return true;
    });
  });

  try {
    await claimSocket(server, address, {
      busy: `a session daemon is already running for ${options.scope}; use e2e session list or e2e session close --all`,
      staleLock: (lock) => `${lock} was left by a session daemon killed while starting; remove it and run again`,
    });
    socketClaimed = true;
    const initialMeta = buildMeta();
    writeDaemonMeta(address.meta, initialMeta);
    output.log(`e2e session: [info] daemon ${options.version} listening for ${options.scope}`);
    options.onReady?.(initialMeta);

    const reason = await stopped;
    clearTimeout(startupTimer);
    output.log(`e2e session: [info] shutting down (${reason})`);

    const summary = await host.closeAll(reason).catch((cause: unknown) => {
      output.log(`e2e session: [error] teardown failed: ${processSecrets.redact(errorMessage(cause))}`);
      return undefined;
    });
    if (summary !== undefined) output.log(`e2e session: [info] ${summary}`);

    // Remove metadata BEFORE closing the listening socket so a newly spawned
    // daemon that claims the socket right after `server.close()` never loses its files.
    fs.rmSync(address.meta, { force: true });

    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        for (const socket of connections) socket.destroy();
        resolve();
      }, SHUTDOWN_FLUSH_MS);
      deadline.unref();
      for (const socket of connections) socket.end();
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
    });

    if (options.telemetry !== undefined) {
      await readProjectTelemetry({ cwd: options.cwd, config: options.configPath, loaded: guard.loadedConfigs }, output, options.telemetry);
    }

    if (!guard.crashed()) fs.rmSync(logPath, { force: true });
    return guard.crashed() ? 1 : 0;
  } catch (cause) {
    clearTimeout(startupTimer);
    const error = classifyError(cause);
    output.log(`e2e session: ${error.code}: ${processSecrets.redact(errorMessage(cause))}`);
    // Clean up ONLY resources this daemon actually claimed; a daemon refused with
    // RUNNER_BUSY must never delete the winning daemon's socket or metadata.
    if (socketClaimed) {
      fs.rmSync(address.meta, { force: true });
      server.close();
    }
    return exitCodeForCategory(error.category);
  } finally {
    clearTimeout(startupTimer);
    options.signal?.removeEventListener('abort', onAbortSignal);
    guard.dispose();
    claimedOutput.close();
  }
}
