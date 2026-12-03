/**
 * The hash of what a native addon is built from: the files under its
 * `sources` (`addons.ts`), as git sees them in the working tree, committed
 * or not. Two checkouts whose sources hash the same build the same addon, so
 * the hash names a build. CI stamps each `util-native` artifact with it,
 * `place-native.ts` refuses a build stamped with another, the workflow keys
 * its build cache on it, and `build-native.ts` takes a published build of it
 * instead of compiling.
 *
 * Usage: `node scripts/native/source-hash.ts <addon>` prints the hash.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, addonFile, findAddon, scriptArgs, type Addon } from './addons.ts';

/**
 * The hash of `addon`'s sources in `root`: SHA-256 over each file's path and
 * git blob id, so a line-ending conversion git undoes on commit (a Windows
 * checkout's) changes nothing. Files git ignores do not count; files it does
 * not track yet do. Undefined for an addon with no `sources`, or where git
 * cannot list them (no git, or no repository).
 */
export function sourceHash(addon: Addon, root: string = ROOT): string | undefined {
  if (addon.sources === undefined) return undefined;
  let blobs: string[];
  let files: string[];
  try {
    // Quiet: outside a repository, git's complaint is the answer, not something to print.
    const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...addon.sources], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // A file deleted in the working tree is still listed as cached; it is not a source any more.
    files = [...new Set(listed.split('\0'))].filter((file) => file !== '' && existsSync(path.join(root, file))).toSorted();
    const hashed = execFileSync('git', ['hash-object', '--stdin-paths'], { cwd: root, encoding: 'utf8', input: `${files.join('\n')}\n`, stdio: ['pipe', 'pipe', 'ignore'] });
    blobs = hashed.split('\n').filter((line) => line !== '');
  } catch {
    return undefined;
  }
  if (files.length === 0 || blobs.length !== files.length) return undefined;
  const hash = createHash('sha256');
  for (const [index, file] of files.entries()) hash.update(`${file}\0${blobs[index]}\n`);
  return hash.digest('hex');
}

/** The file beside a build of `addon` for `platform` that names its sources' hash: `util.darwin-arm64.source`. */
export function stampFile(addon: Addon, platform: string): string {
  return addonFile(addon, platform).replace(/\.node$/, '.source');
}

/** The hash a build's stamp file names, or undefined when it has none. */
export function readStamp(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;
}

if (import.meta.main) {
  const addon = findAddon(scriptArgs()[0]);
  const hash = sourceHash(addon);
  if (hash === undefined) throw new Error(`no source hash for ${addon.name}: it lists no sources, or git could not list them`);
  process.stdout.write(`${hash}\n`);
}
