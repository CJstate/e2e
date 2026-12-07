/**
 * Local IPC client for `e2e session`: locates or spawns the detached session
 * daemon for a scope, authenticates with the daemon's bearer token, sends one
 * typed request, streams progress notices, and forwards `SIGINT` as a cancel frame.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigurationError, E2EError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { isLockFresh, isSocketListening, parseLine, readSocketLines } from '../internal/local-socket.ts';
import type { SessionInfo } from './info.ts';
import {
  ensureSessionDir,
  findDaemonBySession,
  listDaemonMetas,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  type DaemonMeta,
} from './socket.ts';
import {
  ClientHello,
  DaemonReply,
  REPLY_SCHEMAS,
  SESSION_PROTOCOL,
  type DaemonReplyMap,
  type DaemonRequest,
  type DaemonRequestMap,
  type RequestKind,
} from './wire.ts';

const CONNECT_POLL_MS = 50;
const BOOT_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 2_000;

export interface EnsureDaemonOptions {
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly cliEntry?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RequestOptions {
  readonly onNotice?: ((level: 'info' | 'warning' | 'error', message: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Returns the live daemon for `options.scope`, spawning one if none is running.
 * Safe under concurrent `e2e session open` calls: if a racing starter wins the
 * lock, this client waits for the winning daemon to finish listening and reuses it.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<{ readonly meta: DaemonMeta; readonly reused: boolean }> {
  const address = sessionAddress(options.scope, options.env);
  const existing = readDaemonMeta(address.meta);
  if (existing !== undefined) {
    if (await isSocketListening(existing.socket)) {
      return { meta: existing, reused: true };
    }
    // Remove only if still describing this exact dead daemon; never touch the socket file here.
    pruneStaleMeta(address.meta, existing);
  }

  const serveArgs = [
    'session',
    '__serve',
    '--scope',
    options.scope,
    '--log',
    address.log,
    ...(options.configPath === undefined ? [] : ['--config', options.configPath]),
    ...(options.maxSessions === undefined ? [] : ['--max-sessions', String(options.maxSessions)]),
  ];

  const logFd = fs.openSync(address.log, 'w', 0o600);
  const entry = options.cliEntry ?? process.argv[1]!;
  const child = spawn(process.execPath, [...process.execArgv, entry, ...serveArgs], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  fs.closeSync(logFd);

  let exitCode: number | undefined;
  let spawnError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code ?? 1;
      resolve();
    });
    child.once('error', (cause) => {
      spawnError = cause;
      exitCode = 2;
      resolve();
    });
  });

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    if (options.signal?.aborted === true) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
      throw cancelledError();
    }

    const meta = readDaemonMeta(address.meta);
    if (meta !== undefined && (await isSocketListening(meta.socket))) {
      child.unref();
      if (meta.pid !== child.pid) {
        // Another concurrent starter won the claim; remove our temporary log once our child exits.
        void exited.then(() => fs.rmSync(address.log, { force: true }));
        return { meta, reused: true };
      }
      return { meta, reused: false };
    }

    if (exitCode !== undefined) {
      const winner = readDaemonMeta(address.meta);
      if (winner !== undefined && (await isSocketListening(winner.socket))) {
        fs.rmSync(address.log, { force: true });
        return { meta: winner, reused: true };
      }
      // Keep polling ONLY while a live peer is actively claiming (fresh lock) or listening.
      // A stale lock or genuine crash fails immediately instead of waiting out BOOT_TIMEOUT_MS.
      const peerBooting = spawnError === undefined && (isLockFresh(address.lock) || (await isSocketListening(address.socket)));
      if (!peerBooting) {
        const log = readAndRemoveLog(address.log).trim();
        if (spawnError === undefined && log.includes('RUNNER_BUSY')) {
          throw new ConfigurationError('RUNNER_BUSY', log);
        }
        const detail = spawnError !== undefined ? spawnError.message : log;
        throw new InfrastructureError(
          'WORKER_INIT_FAILED',
          detail === '' ? `session daemon exited with code ${exitCode} before listening` : `session daemon failed to start:\n${detail}`,
        );
      }
    }

    if (Date.now() >= deadline) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      const log = readAndRemoveLog(address.log);
      throw new InfrastructureError(
        'WORKER_INIT_FAILED',
        log.trim() === '' ? 'session daemon did not start in time' : `session daemon did not start in time:\n${log.trim()}`,
      );
    }

    await (exitCode === undefined ? Promise.race([exited, sleep(CONNECT_POLL_MS)]) : sleep(CONNECT_POLL_MS));
  }
}

function readAndRemoveLog(logPath: string): string {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch {
    return '';
  } finally {
    fs.rmSync(logPath, { force: true });
  }
}

/**
 * Finds the live daemon for a command (`tools`, `call`, `close`, `list`).
 * When `session` is provided, checks the current scope first and falls back
 * to scanning the session directory so `--session <id>` works from any folder.
 */
export async function resolveLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}): Promise<DaemonMeta | undefined> {
  const { scope } = resolveSessionScope(options.cwd, options.configPath);
  const address = sessionAddress(scope, options.env);
  const local = readDaemonMeta(address.meta);
  const localAlive = local !== undefined && (await isSocketListening(local.socket));
  if (local !== undefined && !localAlive) {
    pruneStaleMeta(address.meta, local);
  }

  if (options.session !== undefined) {
    if (localAlive && local.sessions.includes(options.session)) return local;
    const match = findDaemonBySession(ensureSessionDir(options.env), options.session);
    if (match !== undefined) {
      if (await isSocketListening(match.meta.socket)) return match.meta;
      pruneStaleMeta(match.path, match.meta);
    }
    return localAlive ? local : undefined;
  }

  return localAlive ? local : undefined;
}

/** Requires a running daemon for `options`, throwing `NO_SESSION` when none is open. */
export async function requireLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}): Promise<DaemonMeta> {
  const meta = await resolveLiveDaemon(options);
  if (meta === undefined) {
    throw new ConfigurationError(
      'NO_SESSION',
      options.session === undefined
        ? 'no session is open; run e2e session open first'
        : `session "${options.session}" is not open; no matching session daemon is running`,
    );
  }
  return meta;
}

/** Sends one typed request to `meta`, handling handshake, notices, and cancellation. */
export function sendDaemonRequest<K extends RequestKind>(
  meta: DaemonMeta,
  version: string,
  body: DaemonRequestMap[K] & { readonly type: K },
  options: RequestOptions = {},
): Promise<DaemonReplyMap[K]> {
  const requestId = uuidv7();
  const request = { ...body, requestId } as DaemonRequest;
  const replySchema = REPLY_SCHEMAS[body.type];

  if (options.signal?.aborted === true) {
    return Promise.reject(cancelledError());
  }

  return new Promise<DaemonReplyMap[K]>((resolve, reject) => {
    let phase: 'hello' | 'request' = 'hello';
    let settled = false;
    let cancelTimer: NodeJS.Timeout | undefined;

    const socket = net.connect(meta.socket, () => {
      const hello: ClientHello = { type: 'hello', protocol: SESSION_PROTOCOL, version, token: meta.token };
      socket.write(`${JSON.stringify(hello)}\n`);
    });

    const finish = (outcome: { readonly ok: DaemonReplyMap[K] } | { readonly err: Error }): void => {
      if (settled) return;
      settled = true;
      if (cancelTimer !== undefined) clearTimeout(cancelTimer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.end();
      if ('ok' in outcome) resolve(outcome.ok);
      else reject(outcome.err);
    };

    const onAbort = (): void => {
      if (settled) return;
      if (phase === 'request' && !socket.destroyed && !socket.writableEnded) {
        socket.write(`${JSON.stringify({ type: 'cancel', requestId } satisfies DaemonRequest)}\n`);
        cancelTimer = setTimeout(() => {
          socket.destroy();
          finish({ err: cancelledError() });
        }, CANCEL_GRACE_MS);
        cancelTimer.unref();
      } else {
        socket.destroy();
        finish({ err: cancelledError() });
      }
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    socket.on('error', (cause) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        finish({ err: new ConfigurationError('NO_SESSION', 'no session daemon is running; run e2e session open first', { cause }) });
        return;
      }
      finish({ err: new InfrastructureError('WORKER_CRASH', `session daemon connection failed: ${cause.message}`, { cause }) });
    });

    socket.once('close', () => {
      if (!settled) {
        finish({ err: new InfrastructureError('WORKER_CRASH', 'session daemon closed the connection before answering') });
      }
    });

    readSocketLines(socket, (line) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply === undefined) {
        finish({ err: new InfrastructureError('WORKER_PROTOCOL', 'received an invalid reply from the session daemon') });
        return false;
      }

      if (reply.type === 'error') {
        finish({ err: new E2EError(reply.category, reply.code, reply.message) });
        return false;
      }

      if (phase === 'hello') {
        if (reply.type !== 'hello') {
          finish({ err: new InfrastructureError('WORKER_PROTOCOL', 'expected handshake reply from the session daemon') });
          return false;
        }
        phase = 'request';
        socket.write(`${JSON.stringify(request)}\n`);
        return true;
      }

      if (reply.type === 'notice') {
        options.onNotice?.(reply.level, reply.message);
        return true;
      }

      if ('requestId' in reply && reply.requestId === requestId) {
        if (options.signal?.aborted === true) {
          finish({ err: cancelledError() });
          return false;
        }
        const matched = replySchema.safeParse(reply);
        if (!matched.success) {
          finish({ err: new InfrastructureError('WORKER_PROTOCOL', `unexpected "${reply.type}" reply for "${body.type}" request`) });
          return false;
        }
        finish({ ok: matched.data as DaemonReplyMap[K] });
        return false;
      }

      return true;
    });
  });
}

/** Listed session entry with its owning daemon's scope and PID. */
export interface ListedSession extends SessionInfo {
  readonly pid: number;
  readonly scope: string;
}

/** A live daemon that could not be queried during `list --all` (e.g. protocol mismatch). */
export interface SkippedDaemon {
  readonly pid: number;
  readonly version: string;
  readonly scope: string;
  readonly reason: string;
}

/** Queries one live daemon for its open sessions. */
export async function listDaemonSessions(
  meta: DaemonMeta,
  version: string,
  signal?: AbortSignal,
): Promise<readonly ListedSession[]> {
  const reply = await sendDaemonRequest(meta, version, { type: 'list' }, { signal });
  return reply.sessions.map((session) => ({ ...session, pid: reply.pid, scope: reply.scope }));
}

/** Queries every live daemon in the session directory (pruning dead ones) and returns all live sessions plus any skipped daemons. */
export async function listAllSessions(
  version: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ readonly sessions: readonly ListedSession[]; readonly skipped: readonly SkippedDaemon[] }> {
  const dir = ensureSessionDir(env);
  const entries = listDaemonMetas(dir);
  const sessions: ListedSession[] = [];
  const skipped: SkippedDaemon[] = [];
  for (const entry of entries) {
    if (signal?.aborted === true) throw cancelledError();
    if (!(await isSocketListening(entry.meta.socket))) {
      pruneStaleMeta(entry.path, entry.meta);
      continue;
    }
    try {
      sessions.push(...(await listDaemonSessions(entry.meta, version, signal)));
    } catch (cause) {
      if (signal?.aborted) throw cancelledError();
      skipped.push({
        pid: entry.meta.pid,
        version: entry.meta.version,
        scope: entry.meta.scope,
        reason: errorMessage(cause),
      });
    }
  }
  return { sessions, skipped };
}
