/**
 * Puts the builds of a native addon a release made into its platform
 * packages (`packages/desktop/npm/darwin-*` for the desktop driver, `packages/util/npm/*` for `@e2e-dev/util`), each
 * stamped with its package's version, so their `prepublishOnly`
 * (`check-native.ts`) passes. Run after the version step, right before
 * publishing.
 *
 * An addon with `sources` (`addons.ts`) is taken only from builds of this checkout's sources: each build comes with
 * the stamp `build-native.ts` or the workflow wrote beside it (`<file>.<platform>.source`), and a build stamped with
 * another hash, or with none, is refused, so a release never ships an addon of another commit's Rust code with
 * this commit's JavaScript. The stamp goes into the platform package with the addon, so the published package says
 * what it was built from, and `build-native.ts` in a checkout can take it in place of a compile.
 *
 * Usage: `node scripts/native/place-native.ts <addon> <directory with the addon's .node files>`. A file may also sit
 * one directory down, the way `gh run download` leaves each artifact of a run in a directory of its own. With
 * `--dry-run` it only checks every build is there and stamped, so `pnpm run canary` stops before it versions and
 * builds.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findAddon, addonFile, platformPackageDir, replaceAddon, scriptArgs } from './addons.ts';
import { readStamp, sourceHash, stampFile } from './source-hash.ts';

const { values, positionals } = parseArgs({ args: scriptArgs(), allowPositionals: true, options: { 'dry-run': { type: 'boolean' } } });
const [name, source] = positionals;
const addon = findAddon(name);
if (source === undefined || source === '' || !existsSync(source)) throw new Error(`usage: place-native.ts ${addon.name} <directory with ${addon.file}.*.node>${source ? `; ${source} does not exist` : ''}`);
const expected = addon.sources === undefined ? undefined : sourceHash(addon);
if (addon.sources !== undefined && expected === undefined) throw new Error(`could not hash ${addon.name}'s sources: run this in a git checkout`);
for (const platform of Object.values(addon.targets)) {
  const fileName = addonFile(addon, platform);
  const subdirectories = readdirSync(source, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const file = [path.join(source, fileName), ...subdirectories.map((entry) => path.join(source, entry.name, fileName))].find((candidate) => existsSync(candidate));
  if (file === undefined) throw new Error(`${path.join(source, fileName)} is missing: the native build did not make it`);
  if (expected !== undefined) {
    const stamp = readStamp(path.join(path.dirname(file), stampFile(addon, platform)));
    if (stamp !== expected) {
      throw new Error(
        `${file} was built from ${stamp === undefined ? 'unknown sources (it has no stamp)' : `other sources (${stamp})`}, not this checkout's (${expected}): ` +
          `download the ${addon.name}-native-* artifacts of a CI run on this commit`,
      );
    }
  }
  if (values['dry-run'] === true) continue;
  const target = platformPackageDir(addon, platform);
  // Given the platform packages' own directory, the file is already in place, and replacing it would delete it.
  if (path.resolve(file) !== path.resolve(target, fileName)) replaceAddon(file, path.join(target, fileName));
  if (expected !== undefined) writeFileSync(path.join(target, stampFile(addon, platform)), `${expected}\n`);
  const { version } = JSON.parse(readFileSync(path.join(target, 'package.json'), 'utf8')) as { version: string };
  writeFileSync(path.join(target, '.build.json'), `${JSON.stringify({ version })}\n`);
  process.stdout.write(`placed ${file} in ${target} for ${version}\n`);
}
