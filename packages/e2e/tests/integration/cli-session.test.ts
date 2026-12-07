/**
 * `e2e session` end to end: drives the built CLI (`dist/cli/bin.js`) against a
 * real fixture project and a configless engine session.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');

const SECRET_VALUE = 'sk-cli-session-SUPERSECRET-9999';

const CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

// Config stdout must be captured and redacted into the daemon log, never corrupting CLI output.
console.log('config-boot-secret: ${SECRET_VALUE}');

export default {
  targets: [{ name: 'web', engine: web(), app: { url: process.env.APP_URL! } }],
  credentials: { admin: { username: 'admin', password: 'admin-pass' } },
  secrets: { apiKey: '${SECRET_VALUE}' },
} satisfies E2EConfig;
`;

const SECRET_TARGET_CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ name: 'target-${SECRET_VALUE}', engine: web(), app: { url: process.env.APP_URL! } }],
  secrets: { apiKey: '${SECRET_VALUE}', protocolWord: 'opened' },
} satisfies E2EConfig;
`;

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string },
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.end(options.input);
    }
    child.once('error', reject);
    child.once('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

let app: FixtureApp;
let project: FixtureProject;
const sessionDirs: string[] = [];

function makeSessionDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-sess-'));
  fs.chmodSync(dir, 0o700);
  sessionDirs.push(dir);
  return dir;
}

function baseEnv(sessionDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    APP_URL: app.url,
    E2E_SESSION_DIR: sessionDir,
    E2E_TELEMETRY_DISABLED: '1',
    E2E_NO_UPDATE_CHECK: '1',
  };
}

beforeAll(async () => {
  app = await startFixtureApp();
  project = createProject({
    'e2e.config.ts': CONFIG,
    'secret-target.config.ts': SECRET_TARGET_CONFIG,
    'nested/dir/placeholder.txt': 'ok\n',
  });
});

afterEach(() => {
  for (const dir of sessionDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.meta.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { pid?: number };
        if (typeof meta.pid === 'number') process.kill(meta.pid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
  }
});

afterAll(async () => {
  for (const dir of sessionDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  project?.cleanup();
  await app?.close();
});

describe('e2e session CLI gateway', () => {
  it('runs a full session lifecycle (open, list, tools, observe, screenshot, run_code, close) and auto-exits the daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const openData = JSON.parse(opened.stdout) as {
      ok: boolean;
      sessionId: string;
      target: string;
      platform: string;
      reusedDaemon: boolean;
      text: string;
    };
    expect(openData.ok).toBe(true);
    expect(openData.target).toBe('web');
    expect(openData.platform).toBe('web');
    expect(openData.reusedDaemon).toBe(false);
    expect(openData.text).toContain('e2e session call observe');
    expect(openData.text).not.toContain('open_session');
    expect(openData.text).not.toContain(SECRET_VALUE);

    const toolsJson = await runCli(['session', 'tools', '--json'], { cwd: project.dir, env });
    expect(toolsJson.status, toolsJson.stderr).toBe(0);
    const catalog = JSON.parse(toolsJson.stdout) as { ok: boolean; kind: string; tools: { name: string }[] };
    expect(catalog.kind).toBe('list');
    expect(catalog.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['observe', 'tap', 'run_code']));

    const tapDetail = await runCli(['session', 'tools', 'tap'], { cwd: project.dir, env });
    expect(tapDetail.status, tapDetail.stderr).toBe(0);
    expect(tapDetail.stdout).toContain('Arguments (JSON Schema):');
    expect(tapDetail.stdout).toContain('"target"');

    const shotPath = path.join(project.dir, 'saved-shot.png');
    const shot = await runCli(['session', 'call', 'screenshot', '--out', shotPath], { cwd: project.dir, env });
    expect(shot.status, shot.stderr).toBe(0);
    expect(shot.stdout).toContain(`Saved screenshot: ${shotPath}`);
    expect(fs.statSync(shotPath).size).toBeGreaterThan(100);

    const code = await runCli(['session', 'call', 'run_code', '--file', 'code=-'], {
      cwd: project.dir,
      env,
      input: `console.log("leaked:", ${JSON.stringify(SECRET_VALUE)}); return "ok";`,
    });
    expect(code.status, code.stderr).toBe(0);
    expect(code.stdout).toContain('Returned: "ok"');
    expect(code.stdout).toContain('<secret:apiKey>');
    expect(code.stdout).not.toContain(SECRET_VALUE);

    const closed = await runCli(['session', 'close'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.stdout).toContain(`Session ${openData.sessionId} closed`);

    let remaining: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      remaining = fs.readdirSync(sessionDir);
      if (remaining.length === 0) break;
      await sleep(100);
    }
    expect(remaining).toEqual([]);

    const afterClose = await runCli(['session', 'call', 'observe'], { cwd: project.dir, env });
    expect(afterClose.status).toBe(2);
    expect(afterClose.stderr).toContain('NO_SESSION');
  });

  it('routes subdirectory calls, relative --config paths on a reused daemon, and --session from another directory', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const nestedDir = path.join(project.dir, 'nested', 'dir');

    const first = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(first.status, first.stderr).toBe(0);
    const firstData = JSON.parse(first.stdout) as { sessionId: string; pid: number };

    // Reusing the daemon from a subdirectory with a relative --config path resolves against the client cwd.
    const second = await runCli(['session', 'open', '--config', '../../e2e.config.ts', '--json'], { cwd: nestedDir, env });
    expect(second.status, second.stderr).toBe(0);
    const secondData = JSON.parse(second.stdout) as { sessionId: string; pid: number; reusedDaemon: boolean };
    expect(secondData.reusedDaemon).toBe(true);
    expect(secondData.pid).toBe(firstData.pid);

    const listed = await runCli(['session', 'list', '--json'], { cwd: nestedDir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const listData = JSON.parse(listed.stdout) as { sessions: { id: string }[] };
    expect(listData.sessions.map((s) => s.id)).toEqual([firstData.sessionId, secondData.sessionId]);

    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-elsewhere-'));
    try {
      const obs = await runCli(['session', 'call', 'observe', '--session', firstData.sessionId], { cwd: elsewhere, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }

    const closed = await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('maps error categories to CLI exit codes (POLICY_DENIED -> 2, UNKNOWN_TOOL -> 2, INVALID_ARGUMENT -> 2, LOCATOR_NOT_FOUND -> 1)', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);

    try {
      const denied = await runCli(['session', 'call', 'navigate', '{"url":"file:///etc/passwd"}'], { cwd: project.dir, env });
      expect(denied.status).toBe(2);
      expect(denied.stderr).toContain('POLICY_DENIED');

      const unknown = await runCli(['session', 'call', 'not_a_real_tool'], { cwd: project.dir, env });
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain('UNKNOWN_TOOL');

      const badArgs = await runCli(['session', 'call', 'tap', '{"wrong":1}'], { cwd: project.dir, env });
      expect(badArgs.status).toBe(2);
      expect(badArgs.stderr).toContain('INVALID_ARGUMENT');
      expect(badArgs.stderr).toContain('e2e session tools tap');

      const badNode = await runCli(['session', 'call', 'tap', '{"target":"n99999"}'], { cwd: project.dir, env });
      expect(badNode.status).toBe(1);
      expect(badNode.stderr).toContain('LOCATOR_NOT_FOUND');
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });

  it('redacts secrets from structured metadata without corrupting protocol discriminators', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    // secret-target.config.ts also declares secret "opened" (matching the reply type discriminator):
    // open --json must still parse cleanly while redacting the target name secret.
    const opened = await runCli(['session', 'open', '--config', 'secret-target.config.ts', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    expect(opened.stdout).not.toContain(SECRET_VALUE);
    expect(opened.stdout).toContain('<secret:apiKey>');

    const listed = await runCli(['session', 'list', '--config', 'secret-target.config.ts', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).not.toContain(SECRET_VALUE);
    expect(listed.stdout).toContain('<secret:apiKey>');

    await runCli(['session', 'close', '--config', 'secret-target.config.ts', '--all'], { cwd: project.dir, env });
  });

  it('handles concurrent e2e session open calls without failing or orphaning the winning daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const [a, b] = await Promise.all([
      runCli(['session', 'open', '--json'], { cwd: project.dir, env }),
      runCli(['session', 'open', '--json'], { cwd: project.dir, env }),
    ]);
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);

    const dataA = JSON.parse(a.stdout) as { sessionId: string; pid: number };
    const dataB = JSON.parse(b.stdout) as { sessionId: string; pid: number };
    expect(dataA.pid).toBe(dataB.pid);
    expect(dataA.sessionId).not.toBe(dataB.sessionId);

    const listed = await runCli(['session', 'list', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const { sessions } = JSON.parse(listed.stdout) as { sessions: { id: string }[] };
    expect(sessions.map((s) => s.id).toSorted()).toEqual([dataA.sessionId, dataB.sessionId].toSorted());

    const closed = await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('never deletes the winning daemon socket or metadata when a second daemon is refused', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { sessionId } = JSON.parse(opened.stdout) as { sessionId: string };

    // Attempt to start a duplicate daemon for the exact same scope; it must exit 2 without touching the live daemon's files.
    const dup = await runCli(
      ['session', '__serve', '--scope', path.join(project.dir, 'e2e.config.ts')],
      { cwd: project.dir, env },
    );
    expect(dup.status).toBe(2);

    const listed = await runCli(['session', 'list', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const { sessions } = JSON.parse(listed.stdout) as { sessions: { id: string }[] };
    expect(sessions.map((s) => s.id)).toEqual([sessionId]);

    await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
  });

  it('opens a configless session with --engine and --url in a directory without e2e.config.ts', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-bare-'));
    fs.symlinkSync(path.join(project.dir, 'node_modules'), path.join(bareDir, 'node_modules'), 'dir');

    try {
      const opened = await runCli(['session', 'open', '--engine', '@e2e-dev/web', '--url', app.url], { cwd: bareDir, env });
      expect(opened.status, opened.stderr).toBe(0);
      expect(opened.stdout).toContain('no config file: one target on @e2e-dev/web');

      const obs = await runCli(['session', 'call', 'observe'], { cwd: bareDir, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');

      const closed = await runCli(['session', 'close'], { cwd: bareDir, env });
      expect(closed.status, closed.stderr).toBe(0);
    } finally {
      fs.rmSync(bareDir, { recursive: true, force: true });
    }
  });

  it('recovers from stale metadata and socket files left behind by a killed daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { pid } = JSON.parse(opened.stdout) as { pid: number };
    process.kill(pid, 'SIGKILL');

    await sleep(200);
    const reopened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(reopened.status, reopened.stderr).toBe(0);
    const second = JSON.parse(reopened.stdout) as { ok: boolean; pid: number };
    expect(second.ok).toBe(true);
    expect(second.pid).not.toBe(pid);

    const closed = await runCli(['session', 'close'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('cancels an in-flight call on SIGINT with exit 130 while keeping the session alive', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);

    const marker = path.join(sessionDir, 'run-code-started');
    const code = `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, '1'); await new Promise((r) => setTimeout(r, 30000));`;

    try {
      const child = spawn(
        process.execPath,
        [CLI, 'session', 'call', 'run_code', JSON.stringify({ code, timeout: 30000 })],
        { cwd: project.dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      for (let i = 0; i < 100 && !fs.existsSync(marker); i += 1) {
        await sleep(50);
      }
      expect(fs.existsSync(marker)).toBe(true);

      child.kill('SIGINT');

      const exitCode = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      expect(exitCode).toBe(130);

      const obs = await runCli(['session', 'call', 'observe'], { cwd: project.dir, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });
});
