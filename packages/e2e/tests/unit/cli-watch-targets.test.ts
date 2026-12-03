import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import picocolors from 'picocolors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { RunOptions, RunOutcome } from '../../src/run/runner.ts';
import { SignalLadder } from '../../src/cli/signals.ts';
import { DEBOUNCE_MS, watchSession, type WatchFn } from '../../src/cli/watch.ts';

const pc = picocolors.createColors(false);

/** A watcher stand-in that remembers its listeners by root. */
function fakeWatch(listeners: Map<string, (event: string, filename: string | null) => void>): WatchFn {
  return (dir, _options, listener) => {
    listeners.set(dir, listener);
    return { close: () => undefined, on: () => undefined };
  };
}

// A watch session over targets with their own `tests` globs; cli-watch.test.ts holds the session's other cases.
describe('watchSession with target tests globs', () => {
  let root: string;
  let configPath: string;
  const loaded = (): RunOutcome['config'] =>
    ({ projectRoot: root, configPath, tests: ['tests/**/*.e2e.ts'], targets: [{ name: 'web', tests: ['tests/**/*.e2e.ts'] }], reporters: ['list'], output: '.e2e', cache: { dir: path.join(root, '.e2e', 'cache') } }) as unknown as RunOutcome['config'];
  const outcome = (exitCode: number, config: RunOutcome['config']): RunOutcome => ({ exitCode, config }) as unknown as RunOutcome;
  /** Lets the session's microtasks settle without a timer firing. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(path.join(tmpdir(), 'e2e-watch-targets-'));
    configPath = path.join(root, 'e2e.config.ts');
    mkdirSync(path.join(root, 'tests'));
    writeFileSync(path.join(root, 'tests', 'a.e2e.ts'), '');
    writeFileSync(configPath, '');
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('under --target, watches every target\'s directories, reruns a file a selected target takes, and the selection for another target\'s file', async () => {
    mkdirSync(path.join(root, 'tests', 'api'));
    mkdirSync(path.join(root, 'tests', 'ui'));
    writeFileSync(path.join(root, 'tests', 'api', 'a.e2e.ts'), '');
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const split = (): RunOutcome['config'] =>
      ({
        ...(loaded() as object),
        targets: [
          { name: 'api', tests: ['tests/api/**/*.e2e.ts'] },
          { name: 'ui', tests: ['tests/**/*.e2e.ts', '!tests/api/**'] },
        ],
      }) as unknown as RunOutcome['config'];
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, split());
    };
    const signals = new SignalLadder();
    const written: string[] = [];
    const failures = new Map<string, (error: Error) => void>();
    const session = watchSession({
      base: { files: [], configPath: undefined, targetIds: ['api'] },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: (text) => written.push(text),
      writeError: () => undefined,
      pc,
      clear: true,
      watch: (dir, _options, listener) => {
        listeners.set(dir, listener);
        return { close: () => undefined, on: (_event, onError) => failures.set(dir, onError) };
      },
    });
    await settle();
    // The ui target's tests/ is watched too, so a repaired import there is seen.
    expect([...listeners.keys()]).toEqual([root, path.join(root, 'tests')]);
    listeners.get(path.join(root, 'tests'))!('change', path.join('api', 'a.e2e.ts'));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.files).toEqual(['tests/api/a.e2e.ts']);
    // A file only the unselected ui target takes is a source: the selection reruns whole. Its path
    // holds a value the run registered as a secret, which the banner redacts as all run output is.
    const value = 'zz-fake-watch-secret-4';
    registerStaticSecrets(new Map([['tok', { name: 'tok', purpose: 'generic-secret', value }]]));
    mkdirSync(path.join(root, 'tests', 'ui', value));
    writeFileSync(path.join(root, 'tests', 'ui', value, 'u.e2e.ts'), '');
    listeners.get(path.join(root, 'tests'))!('change', path.join('ui', value, 'u.e2e.ts'));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(3);
    expect(runs[2]!.files).toEqual([]);
    expect(written).toContain('\x1b[2J\x1b[3J\x1b[H RERUN  tests/ui/<secret:tok>/u.e2e.ts x3\n\n');
    // So does the line naming a watch that failed, whose error quotes the path.
    failures.get(path.join(root, 'tests'))!(new Error(`EACCES: permission denied, watch '${path.join('tests', 'ui', value)}'`));
    expect(written).toContain(`stopped watching ${path.join(root, 'tests')}: EACCES: permission denied, watch '${path.join('tests', 'ui', '<secret:tok>')}'; the keys still rerun\n`);
    expect(written.join('')).not.toContain(value);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it('watches again when a config change moves a target\'s globs', async () => {
    mkdirSync(path.join(root, 'tests', 'api'));
    mkdirSync(path.join(root, 'tests', 'ui'));
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const scoped = (glob: string): RunOutcome['config'] => ({ ...(loaded() as object), targets: [{ name: 'api', tests: [glob] }] }) as unknown as RunOutcome['config'];
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, scoped(runs.length === 1 ? 'tests/api/**/*.e2e.ts' : 'tests/ui/**/*.e2e.ts'));
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: [], configPath: undefined },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    expect(listeners.has(path.join(root, 'tests', 'ui'))).toBe(false);
    listeners.get(root)!('change', 'e2e.config.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(runs).toHaveLength(2);
    expect(listeners.has(path.join(root, 'tests', 'ui'))).toBe(true);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it('watches again when only the selected target\'s globs move, so a save is read with its new ones', async () => {
    mkdirSync(path.join(root, 'tests', 'a'));
    mkdirSync(path.join(root, 'tests', 'b'));
    writeFileSync(path.join(root, 'tests', 'b', 'x.e2e.ts'), '');
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const [a, b] = ['tests/a/**/*.e2e.ts', 'tests/b/**/*.e2e.ts'];
    const withTargets = (targets: readonly { name: string; tests: string[] }[]): RunOutcome['config'] => ({ ...(loaded() as object), targets }) as unknown as RunOutcome['config'];
    // Every target's lists stay [a, b]; only the selected api moves from b to a, and b becomes web's.
    const before = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [b] }]);
    const after = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [a] }, { name: 'web', tests: [b] }]);
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, runs.length === 1 ? before : after);
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: [], configPath: undefined, targetIds: ['api'] },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    listeners.get(root)!('change', 'e2e.config.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(runs).toHaveLength(2);
    listeners.get(path.join(root, 'tests', 'b'))!('change', 'x.e2e.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(3);
    expect(runs[2]!.files).toEqual([]);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it('watches again when only an unselected target\'s globs move, so a save in its new directory reruns the selection', async () => {
    for (const dir of ['a', 'b', 'c']) mkdirSync(path.join(root, 'tests', dir));
    writeFileSync(path.join(root, 'tests', 'c', 'x.e2e.ts'), '');
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const withTargets = (targets: readonly { name: string; tests: string[] }[]): RunOutcome['config'] => ({ ...(loaded() as object), targets }) as unknown as RunOutcome['config'];
    // The selected api keeps tests/b; only ui, which the session does not run, moves from tests/a to tests/c.
    const api = { name: 'api', tests: ['tests/b/**/*.e2e.ts'] };
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, withTargets([{ name: 'ui', tests: [runs.length === 1 ? 'tests/a/**/*.e2e.ts' : 'tests/c/**/*.e2e.ts'] }, api]));
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: [], configPath: undefined, targetIds: ['api'] },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    expect(listeners.has(path.join(root, 'tests', 'c'))).toBe(false);
    listeners.get(root)!('change', 'e2e.config.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(runs).toHaveLength(2);
    expect(listeners.has(path.join(root, 'tests', 'c'))).toBe(true);
    listeners.get(path.join(root, 'tests', 'c'))!('change', 'x.e2e.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(3);
    expect(runs[2]!.files).toEqual([]);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it('reads a save that waited out the config rerun with the globs that rerun loaded', async () => {
    mkdirSync(path.join(root, 'tests', 'a'));
    mkdirSync(path.join(root, 'tests', 'b'));
    writeFileSync(path.join(root, 'tests', 'b', 'x.e2e.ts'), '');
    const [a, b] = ['tests/a/**/*.e2e.ts', 'tests/b/**/*.e2e.ts'];
    const withTargets = (targets: readonly { name: string; tests: string[] }[]): RunOutcome['config'] => ({ ...(loaded() as object), targets }) as unknown as RunOutcome['config'];
    const before = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [b] }]);
    const moved = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [a] }, { name: 'web', tests: [b] }]);
    /** The third run's files: a config change, then a save of tests/b/x.e2e.ts while the rerun it started is in flight. */
    const filesAfter = async (reloaded: RunOutcome['config']): Promise<readonly string[] | undefined> => {
      const listeners = new Map<string, (event: string, filename: string | null) => void>();
      const runs: RunOptions[] = [];
      let finish: (() => void) | undefined;
      const run = async (options: RunOptions): Promise<RunOutcome> => {
        runs.push(options);
        if (runs.length === 2) await new Promise<void>((resolve) => (finish = resolve));
        return outcome(0, runs.length === 1 ? before : reloaded);
      };
      const signals = new SignalLadder();
      const session = watchSession({
        base: { files: [], configPath: undefined, targetIds: ['api'] },
        cwd: root,
        signals,
        run,
        stdin: undefined,
        write: () => undefined,
        writeError: () => undefined,
        pc,
        clear: true,
        watch: fakeWatch(listeners),
      });
      await settle();
      listeners.get(root)!('change', 'e2e.config.ts');
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      listeners.get(path.join(root, 'tests', 'b'))!('change', 'x.e2e.ts');
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(runs).toHaveLength(2);
      finish!();
      await settle();
      expect(runs).toHaveLength(3);
      signals.escalate(() => undefined);
      await expect(session).resolves.toBe(0);
      return runs[2]!.files;
    };
    // The save was read as api's file under the old globs. The rerun moved api to tests/a, so the selection reruns, as a save after it does.
    expect(await filesAfter(moved)).toEqual([]);
    // With the globs unchanged, the file is still api's and runs alone.
    expect(await filesAfter(before)).toEqual(['tests/b/x.e2e.ts']);
    // So it does when the rerun moved only what the run writes: the watcher starts again, and no glob read the save differently.
    expect(await filesAfter({ ...(before as object), output: 'out' } as unknown as RunOutcome['config'])).toEqual(['tests/b/x.e2e.ts']);
  });

  it('keeps a save still waiting out its debounce when the rerun it arrived in replaces the watcher', async () => {
    mkdirSync(path.join(root, 'tests', 'a'));
    mkdirSync(path.join(root, 'tests', 'b'));
    writeFileSync(path.join(root, 'tests', 'b', 'x.e2e.ts'), '');
    const [a, b] = ['tests/a/**/*.e2e.ts', 'tests/b/**/*.e2e.ts'];
    const withTargets = (targets: readonly { name: string; tests: string[] }[]): RunOutcome['config'] => ({ ...(loaded() as object), targets }) as unknown as RunOutcome['config'];
    const before = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [b] }]);
    const moved = withTargets([{ name: 'ui', tests: [a] }, { name: 'api', tests: [a] }, { name: 'web', tests: [b] }]);
    /** The third run's files: a config change, then a save of tests/b/x.e2e.ts that the rerun outlasts by less than the debounce. */
    const filesAfter = async (reloaded: RunOutcome['config']): Promise<readonly string[] | undefined> => {
      const listeners = new Map<string, (event: string, filename: string | null) => void>();
      const runs: RunOptions[] = [];
      let finish: (() => void) | undefined;
      const run = async (options: RunOptions): Promise<RunOutcome> => {
        runs.push(options);
        if (runs.length === 2) await new Promise<void>((resolve) => (finish = resolve));
        return outcome(0, runs.length === 1 ? before : reloaded);
      };
      const signals = new SignalLadder();
      const session = watchSession({
        base: { files: [], configPath: undefined, targetIds: ['api'] },
        cwd: root,
        signals,
        run,
        stdin: undefined,
        write: () => undefined,
        writeError: () => undefined,
        pc,
        clear: true,
        watch: fakeWatch(listeners),
      });
      await settle();
      listeners.get(root)!('change', 'e2e.config.ts');
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(runs).toHaveLength(2);
      // The save is still in the watcher's debounce when the run ends.
      listeners.get(path.join(root, 'tests', 'b'))!('change', 'x.e2e.ts');
      finish!();
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(runs).toHaveLength(3);
      signals.escalate(() => undefined);
      await expect(session).resolves.toBe(0);
      return runs[2]!.files;
    };
    // The rerun moved api's globs, so the watcher is replaced: its waiting save is read first, and the selection reruns.
    expect(await filesAfter(moved)).toEqual([]);
    // With the scope unchanged the watcher stays, and the save runs alone once its debounce ends.
    expect(await filesAfter(before)).toEqual(['tests/b/x.e2e.ts']);
  });
});
