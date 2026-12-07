import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
} from '../../src/cli/session-args.ts';
import { sessionHints } from '../../src/session-tools/surface.ts';
import { redactJsonValue } from '../../src/session-tools/tools.ts';
import {
  ensureSessionDir,
  findDaemonBySession,
  pruneStaleMeta,
  readDaemonMeta,
  writeDaemonMeta,
  type DaemonMeta,
} from '../../src/session/socket.ts';
import { ClientHello, DaemonReply, DaemonRequest, SESSION_PROTOCOL } from '../../src/session/wire.ts';

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseEngineOption', () => {
  it('accepts a plain package name or a JSON FactoryRef', () => {
    expect(parseEngineOption('@e2e-dev/web')).toBe('@e2e-dev/web');
    expect(parseEngineOption('  @e2e-dev/mobile  ')).toBe('@e2e-dev/mobile');
    expect(
      parseEngineOption('{"package":"@e2e-dev/mobile","options":{"platform":"ios","device":{"package":"@e2e-dev/limrun"}}}'),
    ).toEqual({
      package: '@e2e-dev/mobile',
      options: { platform: 'ios', device: { package: '@e2e-dev/limrun' } },
    });
  });

  it('rejects blank strings, malformed JSON, and invalid FactoryRef objects', () => {
    expect(() => parseEngineOption('   ')).toThrow(/must name a package/);
    expect(() => parseEngineOption('{bad')).toThrow(/valid JSON object/);
    expect(() => parseEngineOption('{}')).toThrow(/factory object is invalid/);
    expect(() => parseEngineOption('{"package":"@e2e-dev/web","extra":1}')).toThrow(/factory object is invalid/);
  });
});

describe('parseAppOptions', () => {
  it('returns undefined when no app flags are given, merges sugar flags, and resolves relative appPath against client cwd', () => {
    expect(parseAppOptions({})).toBeUndefined();
    expect(parseAppOptions({ url: 'http://localhost:3000' })).toEqual({ url: 'http://localhost:3000' });
    expect(
      parseAppOptions({ app: '{"launchArguments":["--fast"]}', bundleId: 'com.example.app' }),
    ).toEqual({ launchArguments: ['--fast'], bundleId: 'com.example.app' });
    expect(parseAppOptions({ appPath: 'build/App.app' }, '/repo/sub')).toEqual({
      appPath: path.resolve('/repo/sub', 'build/App.app'),
    });
  });

  it('rejects duplicate keys between --app and sugar flags, and non-object JSON', () => {
    expect(() => parseAppOptions({ app: '{"url":"http://a"}', url: 'http://b' })).toThrow(/both --app and --url/);
    expect(() => parseAppOptions({ app: '{"bundleId":"a"}', bundleId: 'b' })).toThrow(/both --app and --bundle-id/);
    expect(() => parseAppOptions({ app: '["not-an-object"]' })).toThrow(/must be a JSON object/);
    expect(() => parseAppOptions({ app: '{bad' })).toThrow(/valid JSON object/);
  });
});

describe('parseCallArgs', () => {
  const noopIo = {
    readFile: (p: string) => `contents:${p}`,
    readStdin: async () => '{"target":"n1"}',
  };

  it('parses omitted args, positional JSON, stdin JSON, and --file entries', async () => {
    expect(await parseCallArgs(undefined, [], noopIo)).toEqual({});
    expect(await parseCallArgs('{"target":"n42"}', [], noopIo)).toEqual({ target: 'n42' });
    expect(await parseCallArgs('-', [], noopIo)).toEqual({ target: 'n1' });
    expect(
      await parseCallArgs('{"timeout":5000}', ['code=script.js'], noopIo),
    ).toEqual({ timeout: 5000, code: 'contents:script.js' });
    expect(
      await parseCallArgs(undefined, ['code=-'], { readFile: noopIo.readFile, readStdin: async () => 'return 1;' }),
    ).toEqual({ code: 'return 1;' });
  });

  it('rejects invalid JSON, non-objects, malformed --file, duplicate keys, and double stdin', async () => {
    await expect(parseCallArgs('[1,2]', [], noopIo)).rejects.toThrow(/must be a JSON object/);
    await expect(parseCallArgs('{bad', [], noopIo)).rejects.toThrow(/valid JSON object/);
    await expect(parseCallArgs(undefined, ['noequals'], noopIo)).rejects.toThrow(/<field>=<path>/);
    await expect(parseCallArgs('{"code":"x"}', ['code=a.js'], noopIo)).rejects.toThrow(/both JSON args and --file/);
    await expect(parseCallArgs('-', ['code=-'], noopIo)).rejects.toThrow(/only be read once/);
  });
});

describe('saveImagePart & formatSessionTable', () => {
  it('saves PNG bytes with 0o600 permissions and suffixes multiple images', () => {
    const dir = makeTemp('e2e-cli-img-');
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const single = saveImagePart(
      { data, mimeType: 'image/png' },
      { out: 'out/shot.png', index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(single.path).toBe(path.join(dir, 'out', 'shot.png'));
    expect(single.bytes).toBe(Buffer.byteLength('fake-png-bytes'));
    expect(fs.readFileSync(single.path, 'utf8')).toBe('fake-png-bytes');
    if (process.platform !== 'win32') {
      expect(fs.statSync(single.path).mode & 0o777).toBe(0o600);
    }
    expect(formatSavedImageLine(single)).toContain('Saved screenshot:');

    const second = saveImagePart(
      { data, mimeType: 'image/jpeg' },
      { out: 'multi.jpg', index: 1, total: 2, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(second.path).toBe(path.join(dir, 'multi-2.jpg'));
  });

  it('renders an empty message and aligned rows for session list', () => {
    expect(formatSessionTable([], Date.now())).toBe('No sessions open.');
    const now = Date.parse('2026-12-07T12:05:00.000Z');
    const table = formatSessionTable(
      [
        {
          id: '01a2507a',
          kind: 'standalone',
          target: 'web',
          platform: 'web',
          headed: false,
          actions: 3,
          openedAt: '2026-12-07T12:00:00.000Z',
          lastActivityAt: '2026-12-07T12:03:00.000Z',
          pid: 1234,
          scope: '/repo/e2e.config.ts',
        },
      ],
      now,
      false,
    );
    expect(table).toContain('SESSION');
    expect(table).toContain('01a2507a');
    expect(table).toContain('headless');
    expect(table).toContain('2m');
  });
});

describe('sessionHints', () => {
  it('uses CLI commands for cli gateway and preserves MCP phrasing for mcp', () => {
    const cli = sessionHints('cli');
    expect(cli.openName).toBe('e2e session open');
    expect(cli.closeName).toBe('e2e session close');
    expect(cli.callExample('observe')).toBe('e2e session call observe');
    expect(cli.toolDetailExample('tap')).toBe('e2e session tools tap');
    expect(cli.writingGuide).not.toContain('e2e://guide');

    const mcp = sessionHints('mcp');
    expect(mcp.openName).toBe('open_session');
    expect(mcp.closeName).toBe('close_session');
    expect(mcp.callExample('observe')).toBe('call {tool: "observe"}');
    expect(mcp.toolDetailExample('tap')).toBe('tools {tool: "tap"}');
  });
});

describe('wire schemas & socket metadata', () => {
  it('validates hello, requests, and typed replies, and redacts structured JSON while preserving image data', () => {
    expect(ClientHello.parse({ type: 'hello', protocol: SESSION_PROTOCOL, version: '0.26.0', token: 'abc' }).type).toBe('hello');
    expect(DaemonRequest.parse({ type: 'call', requestId: 'r1', tool: 'observe', args: {} }).type).toBe('call');
    expect(DaemonReply.parse({ type: 'closed', requestId: 'r1', text: 'done' }).type).toBe('closed');
    expect(DaemonRequest.safeParse({ type: 'unknown', requestId: 'r1' }).success).toBe(false);

    const redacted = redactJsonValue(
      {
        target: 'secret-val',
        content: [
          { type: 'text', text: 'saw secret-val' },
          { type: 'image', mimeType: 'image/png', data: 'secret-val' },
        ],
      },
      (text) => text.replaceAll('secret-val', '<redacted>'),
      (key, parent) => key === 'data' && parent['type'] === 'image',
    );
    expect(redacted).toEqual({
      target: '<redacted>',
      content: [
        { type: 'text', text: 'saw <redacted>' },
        { type: 'image', mimeType: 'image/png', data: 'secret-val' },
      ],
    });
  });

  it('refuses a session directory accessible by group or world on POSIX and indexes metadata by session ID', () => {
    const base = makeTemp('e2e-cli-sock-');
    const dir = path.join(base, 'sessions');
    expect(ensureSessionDir({ E2E_SESSION_DIR: dir })).toBe(dir);

    const meta: DaemonMeta = {
      id: 'abcd1234',
      pid: process.pid,
      version: '0.26.0',
      socket: path.join(dir, 'abcd1234.sock'),
      token: 'tok',
      cwd: base,
      scope: base,
      log: path.join(dir, 'abcd1234.log'),
      startedAt: new Date().toISOString(),
      sessions: ['sess-1', 'sess-2'],
    };
    const metaPath = path.join(dir, 'abcd1234.meta.json');
    writeDaemonMeta(metaPath, meta);
    expect(readDaemonMeta(metaPath)).toEqual(meta);
    expect(findDaemonBySession(dir, 'sess-2')?.meta.id).toBe('abcd1234');
    expect(findDaemonBySession(dir, 'missing')).toBeUndefined();

    // pruneStaleMeta refuses to delete metadata if pid or startedAt changed (replacement daemon won).
    pruneStaleMeta(metaPath, { pid: meta.pid + 1, startedAt: meta.startedAt });
    expect(readDaemonMeta(metaPath)).toEqual(meta);
    pruneStaleMeta(metaPath, { pid: meta.pid, startedAt: meta.startedAt });
    expect(readDaemonMeta(metaPath)).toBeUndefined();

    if (process.platform !== 'win32') {
      const insecure = path.join(base, 'insecure');
      fs.mkdirSync(insecure, { mode: 0o755 });
      fs.chmodSync(insecure, 0o755);
      expect(() => ensureSessionDir({ E2E_SESSION_DIR: insecure })).toThrow(/mode 0700/);
    }
  });
});
