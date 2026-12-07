/**
 * Session daemon addressing and metadata indexing on top of the shared local
 * socket primitives (`internal/local-socket.ts`).
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { discoverConfig } from '../config/load.ts';
import { ensurePrivateDir } from '../internal/local-socket.ts';

/** The scope a session daemon serves: its config file path, or its working directory when configless. */
export interface SessionScope {
  /** Absolute canonical key hashed for the socket name (config file path, or resolved cwd). */
  readonly scope: string;
  /** Project root directory (config directory when discovered, else resolved cwd). */
  readonly root: string;
  /** Discovered config path, if any. */
  readonly configPath: string | undefined;
}

/** Files and socket path for one daemon scope. */
export interface SessionAddress {
  readonly id: string;
  readonly dir: string;
  readonly socket: string;
  readonly lock: string;
  readonly meta: string;
  readonly log: string;
}

const DaemonMetaSchema = z.object({
  id: z.string().min(1),
  pid: z.number().int().positive(),
  version: z.string().min(1),
  socket: z.string().min(1),
  token: z.string().min(1),
  cwd: z.string().min(1),
  scope: z.string().min(1),
  log: z.string().min(1),
  startedAt: z.string().min(1),
  sessions: z.array(z.string()).readonly(),
});

export type DaemonMeta = z.infer<typeof DaemonMetaSchema>;

/** Resolves the daemon scope from `cwd` and optional `--config`: config file path when one exists, else `cwd`. */
export function resolveSessionScope(cwd: string, configPath?: string): SessionScope {
  const discovered = discoverConfig(cwd, configPath);
  if (discovered.configPath !== undefined) {
    const resolved = path.resolve(discovered.configPath);
    return { scope: resolved, root: path.dirname(resolved), configPath: resolved };
  }
  const resolved = path.resolve(cwd);
  return { scope: resolved, root: resolved, configPath: undefined };
}

/** Returns the user-private directory holding session sockets, metadata, and logs. */
export function ensureSessionDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['E2E_SESSION_DIR'];
  let dir: string;
  if (override !== undefined && override.trim() !== '') {
    dir = path.resolve(override);
  } else if (process.platform === 'win32') {
    dir = path.join(env['LOCALAPPDATA'] ?? os.tmpdir(), 'e2e', 'sessions');
  } else {
    const uid = process.getuid?.();
    dir = path.join(os.tmpdir(), uid === undefined ? 'e2e-session' : `e2e-session-${uid}`);
  }
  return ensurePrivateDir(dir);
}

/** Computes socket, lock, metadata, and log paths for `scope`. */
export function sessionAddress(scope: string, env: NodeJS.ProcessEnv = process.env): SessionAddress {
  const dir = ensureSessionDir(env);
  const id = createHash('sha256').update(path.resolve(scope)).digest('hex').slice(0, 16);
  let socket: string;
  if (process.platform === 'win32') {
    const pipeHash = createHash('sha256').update(`${dir}\0${os.userInfo().username}\0${path.resolve(scope)}`).digest('hex').slice(0, 16);
    socket = String.raw`\\.\pipe\e2e-session-${pipeHash}`;
  } else {
    socket = path.join(dir, `${id}.sock`);
  }
  return {
    id,
    dir,
    socket,
    lock: path.join(dir, `${id}.lock`),
    meta: path.join(dir, `${id}.meta.json`),
    log: path.join(dir, `${id}-${process.pid}.log`),
  };
}

/** Generates a 256-bit hex bearer token for daemon IPC authentication. */
export function generateDaemonToken(): string {
  return randomBytes(32).toString('hex');
}

/** Writes daemon metadata atomically with mode 0o600 so readers never see a half-written JSON file. */
export function writeDaemonMeta(metaPath: string, meta: DaemonMeta): void {
  const tmp = `${metaPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, metaPath);
}

/** Reads and validates one daemon metadata file; returns undefined when absent or unreadable. */
export function readDaemonMeta(metaPath: string): DaemonMeta | undefined {
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const parsed = DaemonMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Lists every valid daemon metadata entry in `dir`. */
export function listDaemonMetas(dir: string): readonly { readonly path: string; readonly meta: DaemonMeta }[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const metas: { readonly path: string; readonly meta: DaemonMeta }[] = [];
  for (const name of entries) {
    if (!name.endsWith('.meta.json')) continue;
    const full = path.join(dir, name);
    const meta = readDaemonMeta(full);
    if (meta !== undefined) metas.push({ path: full, meta });
  }
  return metas;
}

/** Finds the daemon metadata entry currently hosting `sessionId`, if any. */
export function findDaemonBySession(dir: string, sessionId: string): { readonly path: string; readonly meta: DaemonMeta } | undefined {
  return listDaemonMetas(dir).find((entry) => entry.meta.sessions.includes(sessionId));
}

/**
 * Removes `metaPath` ONLY if it still describes the exact dead daemon `expected`
 * (`pid` and `startedAt` unchanged), so a racing replacement daemon's fresh
 * metadata is never deleted. Clients never unlink socket files: `claimSocket`
 * reclaims dead sockets under the exclusive scope lock.
 */
export function pruneStaleMeta(metaPath: string, expected: Pick<DaemonMeta, 'pid' | 'startedAt'>): void {
  const current = readDaemonMeta(metaPath);
  if (current !== undefined && current.pid === expected.pid && current.startedAt === expected.startedAt) {
    fs.rmSync(metaPath, { force: true });
  }
}
