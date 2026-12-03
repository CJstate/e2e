/**
 * Finds a published build of a native addon made from a given set of
 * sources (`source-hash.ts`): the platform package's newest versions on the
 * registry, each tarball checked against the integrity the registry states
 * and read for the stamp `place-native.ts` put beside the addon. A checkout
 * whose Rust sources a release, nightly, or canary already built takes that
 * build instead of compiling (`build-native.ts`), so it needs no Rust
 * toolchain.
 *
 * Each version's stamp is remembered in `<package>/.cache/published-stamps.json`,
 * so a version is downloaded at most once to learn it does not match.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { addonFile, type Addon } from './addons.ts';
import { stampFile } from './source-hash.ts';

/** The registry `npm` uses unless told otherwise. */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

/** How many of a package's newest versions are looked at: a match is the build of a recent release or nightly. */
const CANDIDATES = 8;

/** How long one registry request may take before the build compiles instead. */
const REQUEST_TIMEOUT_MS = 15_000;

/** A published build of the sources asked for. */
export interface PublishedBuild {
  readonly name: string;
  readonly version: string;
  readonly addon: Uint8Array;
}

/** What `findPublished` needs besides the addon, the platform, and the hash. */
export interface FindOptions {
  /** The registry's base URL; the one npm is configured with by default. */
  readonly registry?: string | undefined;
  /** Where the versions already looked at are remembered. */
  readonly cacheDir: string;
  readonly fetch?: typeof fetch;
}

interface Packument {
  readonly time?: Readonly<Record<string, string>>;
  readonly versions?: Readonly<Record<string, { readonly dist?: { readonly tarball?: string; readonly integrity?: string } }>>;
}

/**
 * The newest published build of `addon` for `platform` stamped with `hash`,
 * or why there is none: the package is not on the registry, no recent
 * version was built from these sources, or the registry could not be reached.
 */
export async function findPublished(addon: Addon, platform: string, hash: string, options: FindOptions): Promise<PublishedBuild | { readonly missing: string }> {
  const name = `@e2e-dev/${addon.package}-${platform}`;
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/?$/, '/');
  const get = options.fetch ?? fetch;
  let packument: Packument;
  try {
    const response = await get(`${registry}${name.replaceAll('/', '%2f')}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.status === 404) return { missing: `${name} is not on ${registry}` };
    if (!response.ok) return { missing: `${registry} answered ${response.status} for ${name}` };
    packument = (await response.json()) as Packument;
  } catch (cause) {
    return { missing: `${registry} could not be reached (${cause instanceof Error ? cause.message : String(cause)})` };
  }
  const known = readKnown(options.cacheDir);
  const versions = Object.keys(packument.versions ?? {})
    .toSorted((a, b) => Date.parse(packument.time?.[b] ?? '') - Date.parse(packument.time?.[a] ?? ''))
    .slice(0, CANDIDATES);
  let failure: string | undefined;
  try {
    for (const version of versions) {
      const key = `${name}@${version}`;
      if (key in known && known[key] !== hash) continue;
      const dist = packument.versions?.[version]?.dist;
      if (dist?.tarball === undefined || dist.integrity === undefined) continue;
      // One version that cannot be fetched or read does not end the search: an older one may still match.
      let entries: Map<string, Uint8Array>;
      try {
        const response = await get(dist.tarball, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`answered ${response.status}`);
        const tarball = new Uint8Array(await response.arrayBuffer());
        // The registry's own record of the tarball: a body that differs from it is not the published package.
        if (!matchesIntegrity(tarball, dist.integrity)) throw new Error('does not match the integrity the registry records');
        entries = untar(gunzipSync(tarball));
      } catch (cause) {
        failure = `${key} could not be read (${cause instanceof Error ? cause.message : String(cause)})`;
        continue;
      }
      const stamp = entries.get(`package/${stampFile(addon, platform)}`);
      known[key] = stamp === undefined ? null : Buffer.from(stamp).toString('utf8').trim();
      const file = entries.get(`package/${addonFile(addon, platform)}`);
      if (known[key] === hash && file !== undefined) return { name, version, addon: file };
    }
  } finally {
    writeKnown(options.cacheDir, known);
  }
  return { missing: `none of ${name}'s ${versions.length} newest versions was built from these sources${failure === undefined ? '' : `; ${failure}`}` };
}

/** Whether `bytes` match an SRI string the registry gives (`sha512-<base64>`; any algorithm it names that Node has). */
function matchesIntegrity(bytes: Uint8Array, integrity: string): boolean {
  return integrity.split(/\s+/).some((entry) => {
    const [algorithm, expected] = entry.split('-', 2);
    if (algorithm === undefined || expected === undefined || !['sha512', 'sha384', 'sha256'].includes(algorithm)) return false;
    return createHash(algorithm).update(bytes).digest('base64') === expected;
  });
}

/**
 * The regular files of a tar archive by path: ustar names with their prefix,
 * and the long paths a PAX header or a GNU long-name entry gives.
 */
export function untar(archive: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const text = (from: number, length: number): string => {
    const slice = archive.subarray(from, from + length);
    const end = slice.indexOf(0);
    return Buffer.from(end === -1 ? slice : slice.subarray(0, end)).toString('utf8');
  };
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= archive.length; ) {
    if (archive.subarray(offset, offset + 512).every((byte) => byte === 0)) break;
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(archive[offset + 156] ?? 0);
    const prefix = text(offset + 345, 155);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    const name = longName ?? (prefix === '' ? text(offset, 100) : `${prefix}/${text(offset, 100)}`);
    longName = undefined;
    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(Buffer.from(body).toString('utf8'))?.[1];
    } else if (type === 'L') {
      longName = text(offset + 512, size);
    } else if (type === '0' || type === '\0') {
      files.set(name, body);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The stamps of versions looked at before: the hash each was built from, or null for a version with none. */
function readKnown(cacheDir: string): Record<string, string | null> {
  const file = path.join(cacheDir, 'published-stamps.json');
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string | null>) : {};
  } catch {
    return {};
  }
}

function writeKnown(cacheDir: string, known: Record<string, string | null>): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(path.join(cacheDir, 'published-stamps.json'), `${JSON.stringify(known, null, 2)}\n`);
  } catch {
    // Only a cache: the next build looks again.
  }
}
