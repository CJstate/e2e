/**
 * Runtime handlers for the `e2e session` CLI subcommands (`open`, `list`,
 * `tools`, `call`, `close`, and hidden `__serve`). Lazy-imported by `cli/index.ts`
 * so `e2e run`, `e2e list`, and `--help` never load session or daemon code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { classifyError, codedMessage, ConfigurationError, E2EError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import {
  ensureDaemon,
  listAllSessions,
  listDaemonSessions,
  requireLiveDaemon,
  resolveLiveDaemon,
  sendDaemonRequest,
  type ListedSession,
  type SkippedDaemon,
} from '../session/client.ts';
import type { OpenSessionOptions } from '../session/host.ts';
import { ensureSessionDir, resolveSessionScope } from '../session/socket.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
  type SavedImage,
} from './session-args.ts';

export interface SessionOpenFlags {
  readonly config?: string | undefined;
  readonly target?: string | undefined;
  readonly headed?: boolean | undefined;
  readonly path?: string | undefined;
  readonly test?: string | undefined;
  readonly attach?: string | undefined;
  readonly engine?: string | undefined;
  readonly app?: string | undefined;
  readonly url?: string | undefined;
  readonly bundleId?: string | undefined;
  readonly appPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionListFlags {
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionToolsFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCallFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly file?: readonly string[] | undefined;
  readonly out?: string | undefined;
  readonly inlineImages?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCloseFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionServeFlags {
  readonly scope: string;
  readonly log?: string | undefined;
  readonly config?: string | undefined;
  readonly maxSessions?: number | undefined;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function readAllStdin(signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    };
    const cleanup = (): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (cause: Error): void => {
      cleanup();
      reject(cause);
    };
    const onAbort = (): void => {
      cleanup();
      process.stdin.pause();
      reject(cancelledError());
    };
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    process.stdin.resume();
  });
}

/** Runs one CLI session subcommand with SIGINT/SIGTERM cancellation and consistent error reporting. */
async function runSessionCommand(json: boolean, body: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await body(controller.signal);
  } catch (cause) {
    const effective = controller.signal.aborted ? new E2EError('interrupted', 'CANCELLED', 'interrupted') : cause;
    const error = classifyError(effective);
    if (json) {
      writeJson({ ok: false, code: error.code, category: error.category, message: redactError(error.message) });
    } else {
      process.stderr.write(`${redactError(codedMessage(effective))}\n`);
    }
    return exitCodeForCategory(error.category);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** `e2e session open`: boots or reuses the scope daemon and opens a live session. */
export function runSessionOpen(version: string, flags: SessionOpenFlags): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, async (signal) => {
    const cwd = process.cwd();
    const engine = flags.engine === undefined ? undefined : parseEngineOption(flags.engine);
    const app = parseAppOptions(
      { app: flags.app, url: flags.url, bundleId: flags.bundleId, appPath: flags.appPath },
      cwd,
    );
    const resolvedConfig = flags.config === undefined ? undefined : path.resolve(cwd, flags.config);
    const scopeInfo = engine !== undefined ? { scope: path.resolve(cwd), configPath: undefined } : resolveSessionScope(cwd, resolvedConfig);
    const effectiveConfig = resolvedConfig ?? scopeInfo.configPath;

    const { meta, reused } = await ensureDaemon({
      cwd,
      scope: scopeInfo.scope,
      configPath: effectiveConfig,
      maxSessions: flags.maxSessions,
      env: process.env,
      signal,
    });

    if (reused && !json) {
      process.stderr.write(`Using running session daemon (pid ${meta.pid}, started with its initial environment).\n`);
      if (flags.maxSessions !== undefined) {
        process.stderr.write(`Warning: --max-sessions ${flags.maxSessions} applies only when starting a new daemon; pid ${meta.pid} keeps its existing limit.\n`);
      }
    }

    const openOptions: OpenSessionOptions = {
      ...(flags.attach === undefined ? {} : { attach: flags.attach, cwd }),
      ...(flags.target === undefined ? {} : { target: flags.target }),
      ...(resolvedConfig === undefined ? {} : { config: resolvedConfig }),
      ...(flags.headed === undefined ? {} : { headed: flags.headed }),
      ...(flags.path === undefined ? {} : { path: flags.path }),
      ...(flags.test === undefined ? {} : { test: flags.test }),
      ...(engine === undefined ? {} : { engine }),
      ...(app === undefined ? {} : { app }),
    };

    const reply = await sendDaemonRequest(
      meta,
      version,
      { type: 'open', options: openOptions },
      {
        signal,
        onNotice: (level, message) => {
          if (!json) process.stderr.write(`[${level}] ${message}\n`);
        },
      },
    );

    if (json) {
      writeJson({
        ok: true,
        sessionId: reply.sessionId,
        target: reply.target,
        ...(reply.platform === undefined ? {} : { platform: reply.platform }),
        ...(reply.engine === undefined ? {} : { engine: reply.engine }),
        headed: reply.headed,
        ...(reply.outputDir === undefined ? {} : { outputDir: reply.outputDir }),
        pid: meta.pid,
        reusedDaemon: reused,
        text: reply.text,
      });
    } else {
      process.stdout.write(`${reply.text}\n`);
    }
    return 0;
  });
}

/** `e2e session list`: lists open sessions for the current scope or across all live daemons (`--all`). */
export function runSessionList(version: string, flags: SessionListFlags): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, async (signal) => {
    let sessions: readonly ListedSession[];
    let skipped: readonly SkippedDaemon[] = [];

    if (flags.all === true) {
      const result = await listAllSessions(version, process.env, signal);
      sessions = result.sessions;
      skipped = result.skipped;
    } else {
      const meta = await resolveLiveDaemon({ cwd: process.cwd(), configPath: flags.config, env: process.env });
      sessions = meta === undefined ? [] : await listDaemonSessions(meta, version, signal);
    }

    if (json) {
      writeJson({ ok: true, sessions, ...(skipped.length > 0 ? { skipped } : {}) });
    } else {
      process.stdout.write(`${formatSessionTable(sessions, Date.now(), process.stdout.isTTY === true)}\n`);
      for (const daemon of skipped) {
        process.stderr.write(`Warning: skipped daemon pid ${daemon.pid} (e2e ${daemon.version}, ${daemon.scope}): ${daemon.reason}\n`);
      }
    }
    return 0;
  });
}

/** `e2e session tools [tool]`: lists tools available in an open session or prints one tool's schema. */
export function runSessionTools(version: string, tool: string | undefined, flags: SessionToolsFlags): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, async (signal) => {
    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
    });
    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'tools',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        ...(tool === undefined ? {} : { tool }),
      },
      { signal },
    );

    if (json) {
      const { text: _text, ...structured } = reply.catalog;
      writeJson({ ok: true, ...structured });
    } else {
      process.stdout.write(`${reply.catalog.text}\n`);
    }
    return 0;
  });
}

/** `e2e session call <tool> [args]`: invokes a catalog tool on a live session. */
export function runSessionCall(
  version: string,
  tool: string,
  positionalArgs: string | undefined,
  flags: SessionCallFlags,
): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, async (signal) => {
    const args = await parseCallArgs(positionalArgs, flags.file ?? [], {
      readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
      readStdin: () => readAllStdin(signal),
    });

    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
    });

    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'call',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        tool,
        args,
      },
      { signal },
    );

    const fallbackDir = ensureSessionDir(process.env);
    const imageParts = reply.result.content.filter((part) => part.type === 'image');
    const savedImages: SavedImage[] = [];
    let imageIndex = 0;

    const textLines: string[] = [];
    const jsonContent: Record<string, unknown>[] = [];

    for (const part of reply.result.content) {
      if (part.type === 'text') {
        textLines.push(part.text);
        jsonContent.push({ type: 'text', text: part.text });
      } else if (json && flags.inlineImages === true && flags.out === undefined) {
        jsonContent.push({ type: 'image', mimeType: part.mimeType, data: part.data });
      } else {
        const saved = saveImagePart(part, {
          out: flags.out,
          index: imageIndex,
          total: imageParts.length,
          sessionId: reply.sessionId,
          outputDir: reply.outputDir,
          fallbackDir,
          cwd: process.cwd(),
        });
        imageIndex += 1;
        savedImages.push(saved);
        textLines.push(formatSavedImageLine(saved));
        jsonContent.push({
          type: 'image',
          mimeType: saved.mimeType,
          path: saved.path,
          bytes: saved.bytes,
          ...(flags.inlineImages === true ? { data: part.data } : {}),
        });
      }
    }

    const failed = reply.result.isError === true;
    if (json) {
      writeJson({
        ok: !failed,
        sessionId: reply.sessionId,
        tool,
        ...(reply.errorCode === undefined ? {} : { errorCode: reply.errorCode }),
        ...(reply.errorCategory === undefined ? {} : { errorCategory: reply.errorCategory }),
        content: jsonContent,
        ...(savedImages.length > 0 ? { savedImages } : {}),
      });
    } else if (textLines.length > 0) {
      const stream = failed ? process.stderr : process.stdout;
      stream.write(`${textLines.join('\n')}\n`);
    }

    if (!failed) return 0;
    return reply.errorCategory === undefined ? 1 : exitCodeForCategory(reply.errorCategory);
  });
}

/** `e2e session close`: closes one session (or all with `--all`), shutting down the daemon when empty. */
export function runSessionClose(version: string, flags: SessionCloseFlags): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, async (signal) => {
    const meta = await resolveLiveDaemon({
      cwd: process.cwd(),
      configPath: flags.config,
      session: flags.session,
      env: process.env,
    });

    if (meta === undefined) {
      if (flags.session !== undefined) {
        throw new ConfigurationError('NO_SESSION', `session "${flags.session}" is not open; no matching session daemon is running`);
      }
      const text = 'No session is open.';
      if (json) writeJson({ ok: true, closed: false, text });
      else process.stdout.write(`${text}\n`);
      return 0;
    }

    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'close',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        ...(flags.all === true ? { all: true } : {}),
      },
      { signal },
    );

    if (json) writeJson({ ok: true, closed: true, text: reply.text });
    else process.stdout.write(`${reply.text}\n`);
    return 0;
  });
}

/** Hidden `e2e session __serve` entry point run by the detached background daemon. */
export async function runSessionServe(version: string, flags: SessionServeFlags, telemetry: Telemetry): Promise<number> {
  // The detached daemon is not a user CLI invocation; session events report its usage instead.
  telemetry.discardSession();
  const { serveSessionDaemon } = await import('../session/daemon.ts');
  try {
    return await serveSessionDaemon({
      cwd: process.cwd(),
      scope: flags.scope,
      configPath: flags.config,
      maxSessions: flags.maxSessions,
      env: process.env,
      version,
      logPath: flags.log,
      telemetry,
    });
  } catch (cause) {
    process.stderr.write(`e2e session: ${redactError(errorMessage(cause))}\n`);
    return exitCodeForCategory(classifyError(cause).category);
  }
}
