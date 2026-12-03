import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findAddon } from './addons.ts';
import { findPublished, untar } from './fetch-native.ts';

const util = findAddon('util');
const NAME = '@e2e-dev/util-linux-x64-gnu';
const scratch = mkdtempSync(path.join(tmpdir(), 'e2e-fetch-native-'));
const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

/** A platform package tarball the way npm packs one: everything under `package/`. */
function tarball(version: string, stamp: string | undefined): Uint8Array {
  const dir = path.join(scratch, `pack-${version}`, 'package');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: NAME, version }));
  writeFileSync(path.join(dir, 'util.linux-x64-gnu.node'), `addon ${version}`);
  if (stamp !== undefined) writeFileSync(path.join(dir, 'util.linux-x64-gnu.source'), `${stamp}\n`);
  const file = path.join(scratch, `${version}.tgz`);
  execFileSync('tar', ['-czf', file, '-C', path.dirname(dir), 'package']);
  return readFileSync(file);
}

const integrity = (bytes: Uint8Array): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

// Newest first: 3.0.0 is another build, 2.0.0 this one, 1.0.0 this one too but older, 0.9.0 claims a wrong integrity.
const tarballs: Record<string, Uint8Array> = { '3.0.0': tarball('3.0.0', OTHER), '2.0.0': tarball('2.0.0', HASH), '1.0.0': tarball('1.0.0', HASH), '0.9.0': tarball('0.9.0', HASH) };
const requests: string[] = [];
let server: Server;
let registry: string;
let lying = false;
let broken = false;

before(async () => {
  server = createServer((request, response) => {
    requests.push(request.url ?? '');
    if (request.url === `/${NAME.replaceAll('/', '%2f')}`) {
      const versions = Object.fromEntries(Object.entries(tarballs).map(([version, bytes]) => [version, {
        dist: { tarball: `${registry}tarballs/${version}.tgz`, integrity: integrity(lying && version === '2.0.0' ? new Uint8Array(1) : bytes) },
      }]));
      const time = { '3.0.0': '2026-12-03T00:00:00Z', '2.0.0': '2026-12-02T00:00:00Z', '1.0.0': '2026-12-01T00:00:00Z', '0.9.0': '2026-11-30T00:00:00Z' };
      response.end(JSON.stringify({ name: NAME, versions, time }));
      return;
    }
    const version = /^\/tarballs\/(.+)\.tgz$/.exec(request.url ?? '')?.[1];
    if (version !== undefined && version in tarballs) {
      if (broken && version === '2.0.0') response.statusCode = 500;
      response.end(tarballs[version]);
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe('findPublished', () => {
  it('takes the newest version built from the sources, skipping a newer build of others', async () => {
    requests.length = 0;
    const found = await findPublished(util, 'linux-x64-gnu', HASH, { registry, cacheDir: path.join(scratch, 'cache-a') });
    assert.ok('addon' in found, JSON.stringify(found));
    assert.equal(found.version, '2.0.0');
    assert.equal(Buffer.from(found.addon).toString(), 'addon 2.0.0');
    assert.deepEqual(requests.slice(1), ['/tarballs/3.0.0.tgz', '/tarballs/2.0.0.tgz']);
  });

  it('downloads a version it has looked at and found built from other sources only once', async () => {
    const cacheDir = path.join(scratch, 'cache-b');
    await findPublished(util, 'linux-x64-gnu', HASH, { registry, cacheDir });
    requests.length = 0;
    await findPublished(util, 'linux-x64-gnu', HASH, { registry, cacheDir });
    assert.ok(!requests.includes('/tarballs/3.0.0.tgz'), requests.join(', '));
  });

  it('refuses a tarball whose bytes are not the ones the registry records', async () => {
    lying = true;
    try {
      const found = await findPublished(util, 'linux-x64-gnu', HASH, { registry, cacheDir: path.join(scratch, 'cache-c') });
      assert.ok('addon' in found);
      assert.equal(found.version, '1.0.0');
    } finally {
      lying = false;
    }
  });

  it('looks at an older version when a newer one cannot be fetched, and says so when none matches', async () => {
    broken = true;
    try {
      const found = await findPublished(util, 'linux-x64-gnu', HASH, { registry, cacheDir: path.join(scratch, 'cache-e') });
      assert.ok('addon' in found, JSON.stringify(found));
      assert.equal(found.version, '1.0.0');
      const none = await findPublished(util, 'linux-x64-gnu', 'c'.repeat(64), { registry, cacheDir: path.join(scratch, 'cache-f') });
      assert.deepEqual(none, { missing: `none of ${NAME}'s 4 newest versions was built from these sources; ${NAME}@2.0.0 could not be read (answered 500)` });
    } finally {
      broken = false;
    }
  });

  it('says why when no version matches, the package is missing, or the registry is unreachable', async () => {
    const none = await findPublished(util, 'linux-x64-gnu', 'c'.repeat(64), { registry, cacheDir: path.join(scratch, 'cache-d') });
    assert.deepEqual(none, { missing: `none of ${NAME}'s 4 newest versions was built from these sources` });
    const missing = await findPublished(util, 'darwin-arm64', HASH, { registry, cacheDir: path.join(scratch, 'cache-d') });
    assert.deepEqual(missing, { missing: `@e2e-dev/util-darwin-arm64 is not on ${registry}` });
    const unreachable = await findPublished(util, 'linux-x64-gnu', HASH, { registry: 'http://127.0.0.1:1/', cacheDir: path.join(scratch, 'cache-d') });
    assert.ok('missing' in unreachable && unreachable.missing.startsWith('http://127.0.0.1:1/ could not be reached'), JSON.stringify(unreachable));
  });
});

describe('untar', () => {
  it('reads a path too long for a ustar name from its PAX header', () => {
    const dir = path.join(scratch, 'long', 'package', 'a'.repeat(60), 'b'.repeat(60));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'file.txt'), 'deep');
    const file = path.join(scratch, 'long.tar');
    execFileSync('tar', ['-cf', file, '-C', path.join(scratch, 'long'), 'package']);
    const entries = untar(readFileSync(file));
    assert.equal(Buffer.from(entries.get(`package/${'a'.repeat(60)}/${'b'.repeat(60)}/file.txt`) ?? '').toString(), 'deep');
  });
});
