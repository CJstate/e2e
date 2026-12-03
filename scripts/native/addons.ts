/**
 * The NAPI addons the Cargo workspace (`crates/`) builds, and where each one
 * goes: the crate that builds it, the npm package whose loader takes a
 * checkout build, and the platform packages a release ships it in. The
 * scripts beside this file take an addon's name as their first argument.
 */

import { copyFileSync, rmSync } from 'node:fs';
import path from 'node:path';

/** The repository root, which is also the Cargo workspace root. */
export const ROOT = path.join(import.meta.dirname, '..', '..');

interface AddonSpec {
  /** The crate under `crates/` that builds the addon, a `cdylib`. */
  readonly crate: string;
  /** The npm package that loads the addon, a directory under `packages/`. */
  readonly package: string;
  /** The addon's file name before the platform: `<file>.<platform>.node`. */
  readonly file: string;
  /**
   * The target triples the addon ships for, each to its NAPI-RS platform
   * name. Each platform is one npm package, `@e2e-dev/<package>-<platform>`,
   * in `packages/<package>/npm/<platform>`.
   */
  readonly targets: Readonly<Record<string, string>>;
  /**
   * The TypeScript file a build with `--types` writes the addon's functions
   * and argument objects into, in the package. The package's loader is
   * typed by it, so a call or an option the Rust code no longer takes fails
   * the typecheck wherever the package names it in a call. Absent for an
   * addon whose package types its loader by hand (`util`): a build with
   * `--types` refuses it.
   */
  readonly types?: string;
  /**
   * The imports that file starts with: the types the crate's `ts_return_type`
   * attributes name, which the package writes by hand.
   */
  readonly typeImports?: readonly string[];
  /**
   * Every path, relative to the repository root, whose content a build of
   * the addon depends on: its crates, the workspace's Cargo files and
   * toolchain, and the scripts, actions, and workflow that build, check,
   * and load it. Their hash
   * (`source-hash.ts`) names what a build was made from, so a release takes
   * only builds of the commit it ships, CI reuses a build of the same
   * sources, and a checkout takes the published build of its sources instead
   * of compiling. Absent for an addon that uses none of that (`desktop`).
   */
  readonly sources?: readonly string[];
}

const ADDONS: Readonly<Record<string, AddonSpec>> = {
  desktop: {
    crate: 'e2e-desktop-napi',
    package: 'desktop',
    file: 'desktop',
    targets: { 'aarch64-apple-darwin': 'darwin-arm64', 'x86_64-apple-darwin': 'darwin-x64' },
    types: 'src/native.ts',
    typeImports: ["import type { Envelope, Launched, RawWindow } from './driver.ts';", "import type { RawSnapshot } from './nodes.ts';"],
  },
  util: {
    crate: 'e2e-util-napi',
    package: 'util',
    file: 'util',
    targets: {
      'aarch64-apple-darwin': 'darwin-arm64',
      'x86_64-apple-darwin': 'darwin-x64',
      'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
      'x86_64-unknown-linux-musl': 'linux-x64-musl',
      'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
      'aarch64-unknown-linux-musl': 'linux-arm64-musl',
      'x86_64-pc-windows-msvc': 'win32-x64-msvc',
      'aarch64-pc-windows-msvc': 'win32-arm64-msvc',
    },
    sources: [
      'crates/e2e-util',
      'crates/e2e-util-napi',
      'Cargo.toml',
      'Cargo.lock',
      'rust-toolchain.toml',
      '.cargo/config.toml',
      'scripts/native/addons.ts',
      'scripts/native/build-native.ts',
      'scripts/native/cargo.ts',
      // A build CI reuses skips its checks and its load, so the scripts that run them count too.
      'scripts/native/check-build.ts',
      'scripts/native/probe-util.ts',
      '.github/actions/rust-toolchain',
      '.github/actions/load-x64-addon',
      '.github/scripts/build-glibc.sh',
      '.github/scripts/build-musl.sh',
      '.github/workflows/util-native.yml',
    ],
  },
};

/** An addon with its paths resolved against the repository root. */
export interface Addon extends AddonSpec {
  readonly name: string;
  /** The crate's directory. */
  readonly crateDir: string;
  /** The npm package's directory, where a checkout build goes. */
  readonly packageDir: string;
}

/** The addon a script was asked for, or an error naming the ones there are. */
export function findAddon(name: string | undefined): Addon {
  // Own keys only: `constructor` and the like are not addons.
  const spec = name !== undefined && Object.hasOwn(ADDONS, name) ? ADDONS[name] : undefined;
  if (name === undefined || spec === undefined) throw new Error(`name an addon first: one of ${Object.keys(ADDONS).join(', ')}`);
  return {
    ...spec,
    name,
    crateDir: path.join(ROOT, 'crates', spec.crate),
    packageDir: path.join(ROOT, 'packages', spec.package),
  };
}

/** The addon's file name for one platform: `desktop.darwin-arm64.node`. */
export function addonFile(addon: Addon, platform: string): string {
  return `${addon.file}.${platform}.node`;
}

/** The directory of the platform package that ships the addon for one platform. */
export function platformPackageDir(addon: Addon, platform: string): string {
  return path.join(ROOT, 'packages', addon.package, 'npm', platform);
}

/** NAPI-RS's name for this machine's platform, the one an addon's loader asks for: `darwin-arm64`, `linux-x64-gnu`. */
export function hostPlatform(): string {
  const { platform: os, arch } = process;
  if (os === 'linux') {
    const glibc = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
    return `linux-${arch}-${glibc === undefined ? 'musl' : 'gnu'}`;
  }
  if (os === 'win32') return `win32-${arch}-msvc`;
  return `${os}-${arch}`;
}

/**
 * The script's own arguments. pnpm passes a `--` before them through, which
 * separates nothing here.
 */
export function scriptArgs(): string[] {
  return process.argv.slice(2).filter((arg) => arg !== '--');
}

/**
 * Copies an addon over an older one as a new file. macOS keeps the code
 * signature it checked for a file, so an addon overwritten in place gets the
 * next process that loads it killed (exit 137).
 */
export function replaceAddon(from: string, to: string): void {
  rmSync(to, { force: true });
  copyFileSync(from, to);
}
