/** The file store's lock: writers of one test take turns, a dead writer's lock and half-written pair are recovered, and readers wait their turn. */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { holdsFileLock, withFileLock } from '@e2e-dev/core/lib/cache/file-lock';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import type { TraceProvenance } from '@e2e-dev/core/lib/cache/trace';
import { KEY, LOCK_TOKEN, lockPath, makeStore, NAME, OTHER_KEY, payload, removeStores, step, yamlPath } from '../helpers/trace-store.ts';

afterEach(removeStores);

describe('FileCacheStore lock', () => {
  it('writes a test whose name carries its hash under the lock that clearing and evicting take', async () => {
    const { directory, store } = await makeStore();
    const testId = 'tests/login.e2e.ts::%E3%83%AD%E3%82%B0%E3%82%A4%E3%83%B3';
    let wrote = false;
    let writing: Promise<void> | undefined;
    await withFileLock(path.join(directory, '.login.writing'), async () => {
      writing = store.write(KEY, payload('web', { recordedFor: step('web', { testId }) })).then(() => {
        wrote = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(wrote).toBe(false);
    });
    await writing;
    expect(wrote).toBe(true);
    expect((await store.read(KEY, step('web', { testId }))).status).toBe('hit');
  });

  it('writes two targets of one test at once without losing either', async () => {
    const { store } = await makeStore();
    const targets = ['web', 'ios', 'android', 'desktop'];
    await Promise.all(targets.map((targetId, index) => store.write(String(index).repeat(64), payload(targetId))));
    for (const [index, targetId] of targets.entries()) {
      expect((await store.read(String(index).repeat(64), step(targetId))).status).toBe('hit');
    }
  });

  it('takes over the lock a writer that died holding it left behind', async () => {
    const { directory, store } = await makeStore();
    const stale = path.join(directory, `.${NAME}.writing`);
    await writeFile(stale, LOCK_TOKEN, 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(stale, old, old);
    expect(await store.write(KEY, payload())).toBeDefined();
    expect(await readdir(directory)).not.toContain(`.${NAME}.writing`);
  });

  it('never takes over an old file at the lock path that has something in it', async () => {
    const { directory, store } = await makeStore();
    const foreign = path.join(directory, `.${NAME}.writing`);
    await writeFile(foreign, 'pid 42\n', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(foreign, old, old);
    let settled = false;
    const pending = store.write(KEY, payload()).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    expect(await readFile(foreign, 'utf8')).toBe('pid 42\n');
    await rm(foreign);
    expect(await pending).toBeDefined();
  });

  it('knows when a stalled holder lost its lock, and leaves the successor\'s in place', async () => {
    const { directory } = await makeStore();
    const lock = path.join(directory, '.test.writing');
    await withFileLock(lock, async () => {
      expect(await holdsFileLock(lock)).toBe(true);
      // Taken over while this holder stalled past the stale age: the file there now is another writer's.
      await rm(lock);
      await writeFile(lock, LOCK_TOKEN, 'utf8');
      expect(await holdsFileLock(lock)).toBe(false);
    });
    expect(await readdir(directory)).toEqual(['.test.writing']);
  });

  it('lets one of several processes at a time take over a stale lock', async () => {
    const { directory } = await makeStore();
    const lock = path.join(directory, '.test.writing');
    await writeFile(lock, LOCK_TOKEN, 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    // Each process creates a marker while it holds the lock; a second holder at once fails to create it.
    const holder = `
      import { open, unlink } from 'node:fs/promises';
      import { withFileLock } from '@e2e-dev/core/lib/cache/file-lock';
      const marker = ${JSON.stringify(path.join(directory, 'held'))};
      await withFileLock(${JSON.stringify(lock)}, async () => {
        await (await open(marker, 'wx')).close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await unlink(marker);
      });
    `;
    const codes = await Promise.all(
      Array.from({ length: 4 }, () =>
        new Promise<number | null>((resolve) => {
          spawn(process.execPath, ['--input-type=module', '-e', holder], { cwd: process.cwd(), stdio: 'ignore' }).on('exit', resolve);
        }),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0]);
  });

  it('takes over the empty lock of a writer that died before writing its token', async () => {
    const { directory, store } = await makeStore();
    const lock = path.join(directory, `.${NAME}.writing`);
    await writeFile(lock, '', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    expect(await store.write(KEY, payload())).toBeDefined();
    expect((await store.read(KEY, step())).status).toBe('hit');
  });

  describe('a writer killed between the two renames of a pair', () => {
    /** Records `trace` (by default a second recording) in a child process that kills itself as it renames onto a file ending `dies`. */
    async function killedWriter(directory: string, dies: string, key = OTHER_KEY, trace = payload('ios')): Promise<void> {
      const script = `
        import fsp from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const rename = fsp.rename;
        fsp.rename = (from, to) => {
          if (String(to).endsWith(${JSON.stringify(dies)})) {
            process.kill(process.pid, 'SIGKILL');
            return new Promise(() => undefined);
          }
          return rename(from, to);
        };
        syncBuiltinESMExports();
        const { FileCacheStore } = await import('@e2e-dev/core/lib/cache/store');
        const store = new FileCacheStore({ directory: ${JSON.stringify(directory)}, maxBytes: ${String(MAX_CACHE_WIRE_BYTES)}, writable: true });
        await store.write(${JSON.stringify(key)}, ${JSON.stringify(trace)});
      `;
      const signal = await new Promise<NodeJS.Signals | null>((resolve) => {
        spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: 'ignore' }).on('exit', (_code, killedBy) => resolve(killedBy));
      });
      expect(signal).toBe('SIGKILL');
      // The dead writer's lock goes stale like any other.
      const stale = path.join(directory, `.${NAME}.writing`);
      const old = new Date(Date.now() - 60_000);
      await utimes(stale, old, old);
    }

    it('finishes publishing the new pair when the next run opens it', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      await killedWriter(directory, '.lock.json');
      // The new YAML sits beside the old lock: what a reader would take for an edit.
      expect(await readFile(yamlPath(directory), 'utf8')).toContain('ios:');
      expect(JSON.parse(await readFile(lockPath(directory), 'utf8')).entries).toHaveLength(1);
      expect((await store.read(OTHER_KEY, step('ios'))).status).toBe('hit');
      expect((await store.read(KEY, step())).status).toBe('hit');
      expect(JSON.parse(await readFile(lockPath(directory), 'utf8')).entries).toHaveLength(2);
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
    });

    it('keeps the last complete pair when it died before replacing either file', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      await killedWriter(directory, '.yml');
      expect((await store.read(KEY, step())).status).toBe('hit');
      expect((await store.read(OTHER_KEY, step('ios'))).status).toBe('miss');
      expect(JSON.parse(await readFile(lockPath(directory), 'utf8')).entries).toHaveLength(1);
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
      expect(await store.write(OTHER_KEY, payload('ios'))).toBeDefined();
    });

    it("finishes the pair of a test whose name collided, under that test's own name", async () => {
      const { directory, store } = await makeStore();
      const otherTest = 'tests/settings.e2e.ts::settings::upgrades%20the%20plan!';
      const other = (targetId: string): TraceProvenance => step(targetId, { testId: otherTest });
      const third = 'c'.repeat(64);
      await store.write(KEY, payload());
      await store.write(OTHER_KEY, payload('web', { recordedFor: other('web') }));
      await killedWriter(directory, '.lock.json', third, payload('ios', { recordedFor: other('ios') }));
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
      expect((await store.read(third, other('ios'))).status).toBe('hit');
      expect((await store.read(OTHER_KEY, other('web'))).status).toBe('hit');
      expect((await store.read(KEY, step())).status).toBe('hit');
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
    });

    // Root reads anything, and Windows ignores the mode: neither has a YAML it cannot open.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps the record while the YAML cannot be read, and finishes the pair once it can', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      await killedWriter(directory, '.lock.json');
      await chmod(yamlPath(directory), 0o000);
      try {
        expect((await store.read(OTHER_KEY, step('ios'))).status).not.toBe('hit');
        expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
      } finally {
        await chmod(yamlPath(directory), 0o600);
      }
      expect((await store.read(OTHER_KEY, step('ios'))).status).toBe('hit');
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
    });

    it('settles nothing when not writable, and reads the pair as it is', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      await killedWriter(directory, '.lock.json');
      const reader = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
      expect((await reader.read(OTHER_KEY, step('ios'))).status).toBe('miss');
      expect(JSON.parse(await readFile(lockPath(directory), 'utf8')).entries).toHaveLength(1);
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
    });

    it('finishes the pair when publishing the lock failed and so did putting the old YAML back', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      // The lock's rename fails, and from then on so does every write: the rollback cannot restore the old YAML.
      const script = `
        import fsp from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const { rename, writeFile } = fsp;
        let full = false;
        const enospc = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
        fsp.rename = (from, to) => {
          if (String(to).endsWith('.lock.json')) {
            full = true;
            return Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }));
          }
          return rename(from, to);
        };
        fsp.writeFile = (...args) => (full ? Promise.reject(enospc()) : writeFile(...args));
        syncBuiltinESMExports();
        const { FileCacheStore } = await import('@e2e-dev/core/lib/cache/store');
        const store = new FileCacheStore({ directory: ${JSON.stringify(directory)}, maxBytes: ${String(MAX_CACHE_WIRE_BYTES)}, writable: true });
        await store.write(${JSON.stringify(OTHER_KEY)}, ${JSON.stringify(payload('ios'))}).then(() => process.exit(0), () => process.exit(3));
      `;
      const code = await new Promise<number | null>((resolve) => {
        spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: 'ignore' }).on('exit', resolve);
      });
      expect(code).toBe(3);
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
      expect((await store.read(OTHER_KEY, step('ios'))).status).toBe('hit');
      expect((await store.read(KEY, step())).status).toBe('hit');
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
    });

    it('leaves a pair a checkout replaced since the writer that left the record died', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      const written = await readFile(lockPath(directory), 'utf8');
      // Its writer died after both renames, before it removed its record.
      const sha = (text: string) => createHash('sha256').update(text).digest('hex');
      const record = { name: NAME, yamlDigest: sha(await readFile(yamlPath(directory), 'utf8')), lock: written, replaces: null };
      await writeFile(path.join(directory, `.${NAME}.pending`), JSON.stringify(record), 'utf8');
      // Another branch checked out: the same recording under another key.
      const branch = await makeStore();
      await branch.store.write(OTHER_KEY, payload());
      await writeFile(lockPath(directory), await readFile(lockPath(branch.directory), 'utf8'), 'utf8');
      const next = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
      expect((await next.read(OTHER_KEY, step())).status).toBe('hit');
      expect((await next.read(KEY, step())).status).toBe('miss');
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toEqual([]);
    });

    it('keeps the record, and the lock, while the lock there is too big to read', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      const sha = (text: string) => createHash('sha256').update(text).digest('hex');
      const record = { name: NAME, yamlDigest: sha(await readFile(yamlPath(directory), 'utf8')), lock: '{}', replaces: null };
      await writeFile(path.join(directory, `.${NAME}.pending`), JSON.stringify(record), 'utf8');
      // A checkout brought a lock over the cap this store reads.
      const big = `${await readFile(lockPath(directory), 'utf8')}${' '.repeat(20_000)}`;
      await writeFile(lockPath(directory), big, 'utf8');
      const capped = new FileCacheStore({ directory, maxBytes: 10_000, writable: true });
      expect((await capped.read(KEY, step())).status).toBe('invalid');
      expect(await readFile(lockPath(directory), 'utf8')).toBe(big);
      expect((await readdir(directory)).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
    });

    it('leaves a file at the record path that is not a record a writer left', async () => {
      const { directory, store } = await makeStore();
      await store.write(KEY, payload());
      const foreign = path.join(directory, `.${NAME}.pending`);
      await writeFile(foreign, '{"upload":"queued"}', 'utf8');
      expect((await store.read(KEY, step())).status).toBe('hit');
      expect(await readFile(foreign, 'utf8')).toBe('{"upload":"queued"}');
    });
  });

  it('reads, even when not writable, only once a writer of the test is done', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload());
    // Another process holds the test's lock, halfway through replacing its files.
    const held = path.join(directory, `.${NAME}.writing`);
    await writeFile(held, LOCK_TOKEN, 'utf8');
    const readOnly = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
    let settled = false;
    const pending = readOnly.read(KEY, step()).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    await rm(held);
    expect((await pending).status).toBe('hit');
  });

  it('lists without waiting on a lock beside files the store never wrote', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload());
    await writeFile(path.join(directory, 'aaa.yml'), 'on: push\n', 'utf8');
    await writeFile(path.join(directory, '.aaa.writing'), 'pid 42\n', 'utf8');
    const started = Date.now();
    expect((await store.list()).map((file) => file.name)).toEqual([NAME]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('lists a test only once a writer of it is done', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload());
    const held = path.join(directory, `.${NAME}.writing`);
    await writeFile(held, LOCK_TOKEN, 'utf8');
    let settled = false;
    const pending = store.list().finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    await rm(held);
    expect((await pending).map((file) => file.name)).toEqual([NAME]);
  });

  it('clears a pair under its test\'s lock, as it is once a writer is done', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload());
    const held = path.join(directory, `.${NAME}.writing`);
    await writeFile(held, LOCK_TOKEN, 'utf8');
    let settled = false;
    const pending = store.clear(NAME).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // While the writer holds the lock, the clear waits and the pair stays as the writer may be rewriting it.
    expect(settled).toBe(false);
    expect((await readdir(directory)).toSorted()).toEqual([`.${NAME}.writing`, `${NAME}.lock.json`, `${NAME}.yml`]);
    await rm(held);
    expect(await pending).toBe(2);
    expect(await readdir(directory)).toEqual([]);
  });
});
