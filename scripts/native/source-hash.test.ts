import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { addonFile, findAddon, ROOT } from './addons.ts';
import { sourceHash, stampFile } from './source-hash.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'e2e-source-hash-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** An addon whose sources are a crate directory and a lockfile, in `root`. */
const addon = { ...findAddon('util'), sources: ['crates/a', 'Cargo.lock'] };

/** A git repository holding `files`, all committed. */
function repository(name: string, files: Readonly<Record<string, string>>): string {
  const root = path.join(scratch, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '--quiet');
  git('add', '--all');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--message', 'sources');
  return root;
}

describe('sourceHash', () => {
  const files = { 'crates/a/src/lib.rs': 'fn a() {}\n', 'Cargo.lock': 'lock\n', 'README.md': 'docs\n', '.gitignore': 'crates/a/target/\n' };

  it('is the same for the same sources, wherever they are checked out', () => {
    assert.equal(sourceHash(addon, repository('one', files)), sourceHash(addon, repository('two', files)));
  });

  it('changes with a source, committed or not, and with a new file among the sources', () => {
    const root = repository('edited', files);
    const before = sourceHash(addon, root);
    writeFileSync(path.join(root, 'crates/a/src/lib.rs'), 'fn a() { 1; }\n');
    const edited = sourceHash(addon, root);
    assert.notEqual(edited, before);
    writeFileSync(path.join(root, 'crates/a/src/new.rs'), 'fn b() {}\n');
    assert.notEqual(sourceHash(addon, root), edited);
  });

  it('ignores files outside the sources and files git ignores', () => {
    const root = repository('unrelated', files);
    const before = sourceHash(addon, root);
    writeFileSync(path.join(root, 'README.md'), 'more docs\n');
    mkdirSync(path.join(root, 'crates/a/target'), { recursive: true });
    writeFileSync(path.join(root, 'crates/a/target/build.o'), 'object');
    assert.equal(sourceHash(addon, root), before);
  });

  it('drops a source deleted from the working tree', () => {
    const root = repository('deleted', { ...files, 'crates/a/src/old.rs': 'fn old() {}\n' });
    rmSync(path.join(root, 'crates/a/src/old.rs'));
    assert.equal(sourceHash(addon, root), sourceHash(addon, repository('without', files)));
  });

  it('is undefined outside a git repository and for an addon with no sources', () => {
    const plain = path.join(scratch, 'plain');
    mkdirSync(plain);
    assert.equal(sourceHash(addon, plain), undefined);
    assert.equal(sourceHash(findAddon('desktop')), undefined);
  });
});

describe('place-native.ts', () => {
  const util = findAddon('util');
  const platforms = Object.values(util.targets);

  /** Runs place-native.ts --dry-run over a directory of builds, each stamped by `stamp`. */
  function place(name: string, stamp: (platform: string) => string | undefined): ReturnType<typeof spawnSync> {
    const directory = path.join(scratch, name);
    for (const platform of platforms) {
      // One artifact per directory, the way `gh run download` leaves them.
      const artifact = path.join(directory, `util-native-${platform}`);
      mkdirSync(artifact, { recursive: true });
      writeFileSync(path.join(artifact, addonFile(util, platform)), 'addon');
      const hash = stamp(platform);
      if (hash !== undefined) writeFileSync(path.join(artifact, stampFile(util, platform)), `${hash}\n`);
    }
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts/native/place-native.ts'), 'util', directory, '--dry-run'], { cwd: ROOT, encoding: 'utf8' });
  }

  const current = sourceHash(util);

  it("takes builds stamped with this checkout's sources", () => {
    const run = place('matching', () => current);
    assert.equal(run.status, 0, String(run.stderr));
  });

  it('refuses a build of other sources, and one with no stamp', () => {
    const other = place('other', (platform) => (platform === 'linux-x64-musl' ? '0'.repeat(64) : current));
    assert.notEqual(other.status, 0);
    assert.match(String(other.stderr), /util\.linux-x64-musl\.node was built from other sources \(0{64}\), not this checkout's/);
    const unstamped = place('unstamped', (platform) => (platform === 'win32-arm64-msvc' ? undefined : current));
    assert.notEqual(unstamped.status, 0);
    assert.match(String(unstamped.stderr), /util\.win32-arm64-msvc\.node was built from unknown sources \(it has no stamp\)/);
  });
});
