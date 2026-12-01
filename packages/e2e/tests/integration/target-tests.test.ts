/**
 * A target's own `tests` globs: the files a target runs in place of the
 * config's `tests`, the way a Playwright project's `testMatch` and
 * `testIgnore` pick its specs. `e2e list` and `e2e run` agree on the pairs,
 * a test outside a target's globs has no pair on it, and a target without
 * `tests` keeps the config's.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { contentsUnder, createProject, listExisting, runExistingWithConfigFile, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const projects: FixtureProject[] = [];

afterEach(() => {
  for (const created of projects.splice(0)) created.cleanup();
});

const test = (title: string, options = ''): string =>
  `import { test } from 'e2e';\ntest(${JSON.stringify(title)}, ${options === '' ? '' : `${options}, `}async () => {});\n`;

const FILES = {
  'tests/api/users.e2e.ts': test('api users'),
  'tests/ui/home.e2e.ts': test('ui home'),
  'api-only/health.e2e.ts': test('api health'),
};

/** A fake target with `extra` keys spliced in, as config source. */
const fakeTarget = (name: string, extra = ''): string =>
  `{ name: '${name}', platform: 'fake', engine: createFakeEngine({ state: true }).engine, app: FAKE_APP${extra} }`;

/** A file-backed config on the fake engine with `targets` as source. */
const configSource = (targets: readonly string[], extra = ''): string => `import type { E2EConfig } from 'e2e';
import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [${targets.join(', ')}],
  workers: 1,
  cache: 'off',${extra}
} satisfies E2EConfig;
`;

const SETUP = "import { test } from 'e2e';\ntest.setup('sign in', { sessions: ['member'] }, async ({ session }) => { await session.save('member'); });\n";

const SPLIT = [
  fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'api-only/**/*.e2e.ts']"),
  fakeTarget('ui', ", tests: ['tests/**/*.e2e.ts', '!tests/api/**']"),
  fakeTarget('all'),
];

/** `[target, title]` for every pair that runs, sorted. */
function runPairs(pairs: readonly { readonly target: string; readonly title: string; readonly disposition: string }[]): string[][] {
  return pairs.filter((pair) => pair.disposition === 'run').map((pair) => [pair.target, pair.title]).toSorted((a, b) => a.join().localeCompare(b.join()));
}

/**
 * The run environment the cases control: the caller's, without CI, APP_URL,
 * or any E2E_ variable, so the developer's shell cannot decide a case.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('E2E_') && !['CI', 'GITHUB_ACTIONS', 'APP_URL'].includes(name)));
  return { ...env, CI: '' };
}

/** `e2e <args>` through the built CLI in `dir`, in the clean environment. */
function cli(dir: string, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: cleanEnv(), encoding: 'utf8' });
}

/** A run of the project's own config in the clean environment. */
function runIt(created: FixtureProject, runOptions: Parameters<typeof runExistingWithConfigFile>[1]['runOptions'] = {}) {
  return runExistingWithConfigFile(created, { runOptions: { env: cleanEnv(), ...runOptions } });
}

/** A test that fails until `marker` exists beside it. */
const failsUntil = (title: string, marker: string): string =>
  `import { existsSync } from 'node:fs';\nimport { test } from 'e2e';\ntest(${JSON.stringify(title)}, async () => { if (!existsSync(new URL(${JSON.stringify(`./${marker}`)}, import.meta.url))) throw new Error('not yet'); });\n`;

function project(files: Readonly<Record<string, string>>): FixtureProject {
  const created = createProject(files);
  projects.push(created);
  return created;
}

describe('a target with its own tests', () => {
  it('lists each test only on the targets whose globs match its file, and a target without tests on the config globs', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const { pairs } = await listExisting(created, { env: cleanEnv() });
    expect(pairs.map((pair) => [pair.target, pair.title, pair.disposition]).toSorted((a, b) => a.join().localeCompare(b.join()))).toEqual([
      ['all', 'api users', 'run'],
      ['all', 'ui home', 'run'],
      ['api', 'api health', 'run'],
      ['api', 'api users', 'run'],
      ['ui', 'ui home', 'run'],
    ]);
  });

  it('keeps pairing every test with each target on the config globs (guard: as on main)', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('one'), fakeTarget('two')]) });
    const { pairs } = await listExisting(created, { env: cleanEnv() });
    expect(runPairs(pairs)).toEqual([
      ['one', 'api users'],
      ['one', 'ui home'],
      ['two', 'api users'],
      ['two', 'ui home'],
    ]);
  });

  it('runs exactly the pairs list shows, in the report too', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.results.map((result) => [result.target.name, result.test.title, result.status]).toSorted((a, b) => a.join().localeCompare(b.join()))).toEqual([
      ['all', 'api users', 'passed'],
      ['all', 'ui home', 'passed'],
      ['api', 'api health', 'passed'],
      ['api', 'api users', 'passed'],
      ['ui', 'ui home', 'passed'],
    ]);
  });

  it('narrows a positional to the targets that match the file it names', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const { pairs } = await listExisting(created, { env: cleanEnv(), files: ['tests/api/users.e2e.ts'] });
    expect(runPairs(pairs)).toEqual([['all', 'api users'], ['api', 'api users']]);
  });

  it('keeps the failures of the targets --target left out for the next --last-failed', async () => {
    const created = project({
      'tests/api/a.e2e.ts': failsUntil('api a', 'fixed'),
      'tests/ui/u.e2e.ts': failsUntil('ui u', 'never'),
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'tests/api/fixed'), '');
    const narrowed = await runIt(created, { lastFailed: true, targetIds: ['api'] });
    expect(narrowed.exitCode).toBe(0);
    expect(narrowed.report.run.carried?.results.map((result) => [result.targetId, result.titlePath.join(' > '), result.status])).toEqual([['ui', 'ui u', 'failed']]);
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.report.run.errors).toEqual([]);
    expect(rerun.results.filter((result) => result.selected !== false).map((result) => [result.target.name, result.test.title, result.status])).toEqual([['ui', 'ui u', 'failed']]);
  });

  it('carries no failure for a target whose globs no longer find the file', async () => {
    const created = project({
      'tests/api/a.e2e.ts': failsUntil('api a', 'never'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui')]),
    });
    expect((await runIt(created)).results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed'], ['ui', 'failed']]);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: ['tests/**/*.e2e.ts', '!tests/api/**']")]));
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed']]);
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
  });

  it('refuses a session consumer whose setup file no selected target matches, naming its own globs', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'")]),
    });
    const outcome = await runIt(created);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.report.run.errors.map((error) => error.message).join('\n')).toContain(
      'no setup test produces it; no collected setup test declares a session; target "api" runs its own tests globs ("tests/api/**/*.e2e.ts"), so a setup test is collected for it only from a file they match',
    );
  });

  it('refuses a session consumer whose setup file only another target matches', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/setup/*.e2e.ts'")]),
    });
    const outcome = await runIt(created);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.report.run.errors.map((error) => error.message).join('\n')).toContain(
      'test "api users" in tests/api/users.e2e.ts consumes session "member" on target "api", but its setup test "sign in" is in tests/setup/auth.e2e.ts, which the target\'s tests globs do not match; add tests/setup/auth.e2e.ts to target "api" tests',
    );
  });

  it('runs the setup when the target matches its file', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'tests/setup/*.e2e.ts']")]),
    });
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.filter((result) => result.status === 'passed').map((result) => result.test.title).toSorted()).toEqual(['api users', 'sign in']);
  });

  it('runs the busy target beside one whose globs find no file, with a notice naming that target', async () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('idle', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const notices: string[] = [];
    const outcome = await runIt(created, { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(notices).toContain('target "idle" runs no test: its tests globs ("nowhere/**/*.e2e.ts") pair with none of the collected tests');
    expect(notices.filter((message) => message.includes('runs no test'))).toHaveLength(1);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report.run.targets.map((target) => target.id)).toEqual(['api', 'idle']);
    expect(outcome.results.map((result) => [result.target.name, result.test.title, result.status])).toEqual([['api', 'api users', 'passed']]);
  });

  it('redacts a configured secret written into an idle target\'s glob, in the notice and everywhere the run writes', async () => {
    const value = 'zz-fake-glob-secret-1';
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('idle', `, tests: 'nowhere-${value}/**/*.e2e.ts'`)], `\n  secrets: { tok: '${value}' },`),
    });
    const notices: string[] = [];
    const outcome = await runIt(created, { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(outcome.exitCode).toBe(0);
    expect(notices).toContain('target "idle" runs no test: its tests globs ("nowhere-<secret:tok>/**/*.e2e.ts") pair with none of the collected tests');
    const terminal = cli(created.dir, ['run']);
    expect(terminal.status).toBe(0);
    expect(terminal.stdout + terminal.stderr).toContain('nowhere-<secret:tok>');
    expect(terminal.stdout + terminal.stderr).not.toContain(value);
    expect(contentsUnder(path.join(created.dir, '.e2e')).filter(([, text]) => text.includes(value)).map(([file]) => file)).toEqual([]);
  });

  it('redacts a configured secret from every config error that quotes a glob, a directory, or the output', () => {
    const value = 'zz-fake-glob-secret-2';
    const secrets = `\n  secrets: { tok: '${value}' },`;
    const cases: [string, Record<string, string>, string][] = [
      [configSource([fakeTarget('api', `, tests: ['!${value}/**']`)], secrets), {}, 'target "api" tests'],
      [configSource([fakeTarget('api', `, tests: ['tests/{${value},b}/**/*.e2e.ts']`)], secrets), {}, 'target "api" tests'],
      [configSource([fakeTarget('api', `, tests: './${value}'`)], secrets), { [`${value}/x.e2e.ts`]: test('x') }, 'target "api" tests entry'],
      [configSource([fakeTarget('api', `, tests: 'out/${value}/**/*.e2e.ts'`)], `${secrets}\n  output: 'out',`), {}, 'output "out"'],
      // The config's own globs had the same leak on main.
      [configSource([fakeTarget('api')], `${secrets}\n  output: 'out',`).replace("tests: 'tests/**/*.e2e.ts'", `tests: 'out/${value}/**/*.e2e.ts'`), {}, 'output "out"'],
    ];
    for (const [config, extra, label] of cases) {
      const created = project({ ...FILES, ...extra, 'e2e.config.ts': config });
      for (const args of [['list'], ['run', '--reporter', 'json']]) {
        const result = cli(created.dir, args);
        expect(result.status).toBe(2);
        expect(result.stdout + result.stderr).toContain(label);
        expect(result.stdout + result.stderr).toContain('<secret:tok>');
        expect(result.stdout + result.stderr).not.toContain(value);
      }
      // A config that fails to resolve writes no .e2e; search everything the runs left beside the config.
      expect(contentsUnder(created.dir).filter(([file, text]) => !file.endsWith('e2e.config.ts') && !file.endsWith(`${value}/x.e2e.ts`) && text.includes(value)).map(([file]) => file)).toEqual([]);
    }
    // With a second, invalid declaration the secrets cannot be read, so the error about them stands in.
    const broken = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', `, tests: ['!${value}/**']`)], `\n  secrets: { tok: '${value}', bad: 'x' },`) });
    for (const args of [['list'], ['run', '--reporter', 'json']]) {
      const result = cli(broken.dir, args);
      expect(result.status).toBe(2);
      expect(result.stdout + result.stderr).toMatch(/secrets\.bad|"bad"/);
      expect(result.stdout + result.stderr).not.toContain(value);
    }
  });

  it('refuses one session name produced by two targets\' own setup files, naming the rule', async () => {
    const created = project({
      'tests/admin/setup.e2e.ts': SETUP,
      'tests/shop/setup.e2e.ts': SETUP,
      'e2e.config.ts': configSource([fakeTarget('admin', ", tests: 'tests/admin/**/*.e2e.ts'"), fakeTarget('shop', ", tests: 'tests/shop/**/*.e2e.ts'")]),
    });
    await expect(listExisting(created, { env: cleanEnv() })).rejects.toThrow(
      'session "member" has duplicate producers: setup::tests/admin/setup.e2e.ts::sign%20in and setup::tests/shop/setup.e2e.ts::sign%20in; a session name is one setup test\'s in the whole config, also across targets with their own tests, so name the two apart',
    );
  });

  it('refuses a target tests entry that is not a glob, naming the target', async () => {
    const number = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', tests: 5')]) });
    await expect(listExisting(number, { env: cleanEnv() })).rejects.toThrow(/target "api" tests must be a glob or a list of globs/);
    const exclusions = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['!tests/ui/**']")]) });
    await expect(listExisting(exclusions, { env: cleanEnv() })).rejects.toThrow(/target "api" tests has only "!" exclusions/);
  });

  it('takes a .only on a test only an unselected target runs as one the run did not name; a broken import fails the run, as on main', async () => {
    const focused = project({
      ...FILES,
      'tests/ui/focus.e2e.ts': "import { test } from 'e2e';\ntest.only('ui focused', async () => {});\n",
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    await expect(listExisting(focused, { env: cleanEnv(), targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'api health'], ['api', 'api users']]);
    await expect(listExisting(focused, { env: { ...cleanEnv(), CI: 'true' }, targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'api health'], ['api', 'api users']]);
    const broken = project({
      ...FILES,
      'tests/ui/broken.e2e.ts': "import { test } from 'e2e';\nthrow new Error('half-written ui spec');\n",
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    const api = await runIt(broken, { targetIds: ['api'] });
    expect(api.report.run.errors.map((error) => [error.code, error.message.includes('tests/ui/broken.e2e.ts')])).toEqual([['COLLECTION_ERROR', true]]);
  });

  it('runs on a target only the tests its grep takes and its grepInvert leaves, setups kept, with --grep filtering further', async () => {
    const created = project({
      ...FILES,
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/ui/account.e2e.ts': test('ui account', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('smoke', ', grep: [/home/, /account/, /users/], grepInvert: /users/'), fakeTarget('all')]),
    });
    const listing = listExisting(created, { env: cleanEnv() });
    // The setup runs on smoke for ui account's session, though its title matches no grep.
    await expect(listing.then(({ pairs }) => runPairs(pairs).filter(([target]) => target === 'smoke'))).resolves.toEqual([['smoke', 'sign in'], ['smoke', 'ui account'], ['smoke', 'ui home']]);
    const { pairs } = await listing;
    expect(runPairs(pairs).filter(([target]) => target === 'all')).toEqual([['all', 'api users'], ['all', 'sign in'], ['all', 'ui account'], ['all', 'ui home']]);
    const narrowed = await listExisting(created, { env: cleanEnv(), grep: [/home/], targets: ['smoke'] });
    expect(runPairs(narrowed.pairs)).toEqual([['smoke', 'ui home']]);
    const outcome = await runIt(created, { targetIds: ['smoke'] });
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.filter((result) => result.status === 'passed').map((result) => result.test.title).toSorted()).toEqual(['sign in', 'ui account', 'ui home']);
  });

  it('keeps a serial group whole on a target whose grep takes one member, as --grep does', async () => {
    const created = project({
      'tests/flow.e2e.ts': `import { test } from 'e2e';
let initialized = false;
test.describe('flow', { serial: true }, () => {
  test('step a', async () => { initialized = true; });
  test('step b', async () => { if (!initialized) throw new Error('step a did not run'); });
});
test('other', async () => {});
`,
      'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step b/')]),
    });
    await expect(listExisting(created, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'step a'], ['g', 'step b']]);
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.map((result) => [result.test.title, result.status])).toEqual([['step a', 'passed'], ['step b', 'passed']]);
  });

  it('keeps a serial group only for a member that can run, as --grep does: a skipped match pulls no sibling in', async () => {
    const flow = (skip: boolean): string => `import { test } from 'e2e';
test.describe('flow', { serial: true }, () => {
  test('cleanup', async () => {});
  test.describe('checks', ${skip ? '{ skip: true }, ' : ''}() => {
    test('smoke', async () => {});
  });
});
test('smoke elsewhere', async () => {});
`;
    const skipped = project({ 'tests/flow.e2e.ts': flow(true), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /smoke/')]) });
    await expect(listExisting(skipped, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'smoke elsewhere']]);
    const viaCli = await listExisting(skipped, { env: cleanEnv(), grep: [/smoke/], config: undefined });
    expect(runPairs(viaCli.pairs).filter(([, title]) => title === 'cleanup')).toEqual([]);
    const runnable = project({ 'tests/flow.e2e.ts': flow(false), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /smoke/')]) });
    await expect(listExisting(runnable, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'cleanup'], ['g', 'smoke'], ['g', 'smoke elsewhere']]);
  });

  it('takes a .only on a test the target\'s grep keeps off as one the run did not name', async () => {
    const created = project({
      'tests/a.e2e.ts': "import { test } from 'e2e';\ntest('smoke login', async () => {});\ntest.only('slow export', async () => {});\n",
      'e2e.config.ts': configSource([fakeTarget('smoke', ', grep: /smoke/'), fakeTarget('all')]),
    });
    await expect(listExisting(created, { env: cleanEnv(), targets: ['smoke'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['smoke', 'smoke login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['smoke'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['smoke', 'smoke login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['all'] })).rejects.toThrow(/\.only is rejected in CI/);
  });

  it('matches a frozen or a global RegExp in grep the same on every test', async () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('frozen', ', grep: Object.freeze(/users|home/)'), fakeTarget('global', ', grep: /users|home/g')]),
    });
    await expect(listExisting(created, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([
      ['frozen', 'api users'],
      ['frozen', 'ui home'],
      ['global', 'api users'],
      ['global', 'ui home'],
    ]);
  });

  it('keeps main\'s reason for a file with setup tests only, and says a grepInvert leaves no title', () => {
    const setupOnly = project({ 'tests/setup-only.e2e.ts': SETUP, 'e2e.config.ts': configSource([fakeTarget('api')]) });
    const listed = cli(setupOnly.dir, ['list']);
    expect(listed.stderr).toContain('1 setup tests, which run only for the sessions selected tests need');
    expect(listed.stderr).not.toContain('registered no tests');
    const inverted = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', grepInvert: /./')]) });
    expect(cli(inverted.dir, ['list']).stderr).toContain('NO_TESTS: target "api" pairs with none of the selected tests: grepInvert /./ (target "api") leaves none of their titles');
  });

  it('refuses a target grep that is not a RegExp, naming the target and not the value', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ", grep: 'users'")]) });
    await expect(listExisting(created, { env: cleanEnv() })).rejects.toThrow('target "api" grep must be a RegExp or a non-empty list of RegExps, got a string');
    const empty = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', grepInvert: []')]) });
    await expect(listExisting(empty, { env: cleanEnv() })).rejects.toThrow('target "api" grepInvert must be a RegExp or a non-empty list of RegExps');
  });

  it('says a target\'s grep matches nothing, notes it in a run, and stops carrying a failure its grep now keeps off', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('api a', 'never'),
      'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api'), fakeTarget('ui', ', grep: /nothing/')]));
    const listed = cli(created.dir, ['list', '--target', 'ui']);
    expect(listed.stderr).toContain('NO_TESTS: target "ui" pairs with none of the selected tests: grep /nothing/ (target "ui") leaves none of their titles; change the target\'s grep or grepInvert');
    const notices: string[] = [];
    const rerun = await runIt(created, { lastFailed: true, onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(notices).toContain('target "ui" runs no test: its tests globs ("tests/**/*.e2e.ts") and grep /nothing/ pair with none of the collected tests');
    expect(rerun.results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed']]);
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
  });

  it('says which files of the selected target register no test', () => {
    const created = project({
      'tests/api/users.e2e.ts': test('api users'),
      'tests/ui/empty.e2e.ts': "import 'e2e';\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/ui/**/*.e2e.ts'")]),
    });
    const listed = cli(created.dir, ['list', '--target', 'ui']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: tests/ui/empty.e2e.ts registered no tests');
  });

  it('points the no-file hint at where tests are set, and a JavaScript near miss at its own directory', () => {
    const declared = project({
      'tests/a.test.ts': "export {};\n",
      'e2e.config.ts': configSource([fakeTarget('one', ", tests: 'tests/**/*.e2e.ts'"), fakeTarget('two', ", tests: 'tests/**/*.e2e.ts'")]),
    });
    const listed = cli(declared.dir, ['list']);
    expect(listed.stderr).toContain('rename to *.e2e.ts, or set tests on targets "one", "two" to a glob that matches');
    expect(listed.stderr).not.toContain('tests in the config');
    const javascript = project({ 'api/a.e2e.js': "export {};\n", 'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'api/**/*.e2e.ts'")]) });
    expect(cli(javascript.dir, ['list']).stderr).toContain('set tests on target "api" to a glob such as "api/**/*.e2e.js"');
  });

  it('keeps a failure only on the targets that still find a file that no longer collects', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('a', 'never'),
      'tests/b.e2e.ts': test('b'),
      'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api', ", tests: ['tests/**/*.e2e.ts', '!tests/a.e2e.ts']"), fakeTarget('ui')]));
    writeFileSync(path.join(created.dir, 'tests/a.e2e.ts'), "import { test } from 'e2e';\nthrow new Error('now broken');\n");
    const rerun = await runIt(created, { lastFailed: true, passWithNoTests: true, files: ['tests/b.e2e.ts'] });
    expect(rerun.report.run.carried?.results.map((result) => [result.targetId, result.file])).toEqual([['ui', 'tests/a.e2e.ts']]);
  });

  it('drops from the folded report a failure on a target the config no longer declares', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('a', 'fixed'),
      'e2e.config.ts': configSource([fakeTarget('one'), fakeTarget('two')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('one')]));
    writeFileSync(path.join(created.dir, 'tests/fixed'), '');
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.exitCode).toBe(0);
    const folded = JSON.parse(readFileSync(path.join(created.dir, '.e2e', 'report-with-reruns.json'), 'utf8')) as { run: { status: string; results: { targetId: string }[] } };
    expect(folded.run.results.map((result) => result.targetId)).toEqual(['one']);
    expect(folded.run.status).toBe('passed');
  });

  it('names every list and where to set it when no glob finds a file, and a near miss under a target\'s own glob', () => {
    const empty = project({
      'api/login.test.ts': "export {};\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'api/**/*.e2e.ts'"), fakeTarget('web')]),
    });
    const listed = cli(empty.dir, ['list']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: no test file matched "api/**/*.e2e.ts" (target "api"); "tests/**/*.e2e.ts" (target "web")');
    expect(listed.stderr).toContain('found api/login.test.ts, which the pattern does not match: rename to *.e2e.ts, or set tests on target "api" and tests in the config to a glob that matches');
  });

  it('names a target\'s own ! entry for a positional no target finds', () => {
    const created = project({
      'tests/wip/draft.e2e.ts': test('draft'),
      'tests/api/users.e2e.ts': test('api users'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['tests/**/*.e2e.ts', '!tests/wip/**']")]),
    });
    const listed = cli(created.dir, ['list', 'tests/wip/draft.e2e.ts']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: no test file matched tests/wip/draft.e2e.ts (excluded by the tests entry "!tests/wip/**"); the targets\' tests globs discovered tests/api/users.e2e.ts');
  });

  it('lists through the built CLI, a target matching no file left with no pairs', () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('empty', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const listed = cli(created.dir, ['list', '--reporter', 'json']);
    expect(listed.stderr).toBe('');
    expect(listed.status).toBe(0);
    const output = JSON.parse(listed.stdout) as { pairs: { target: string; title: string }[] };
    expect(output.pairs.map((pair) => [pair.target, pair.title])).toEqual([['api', 'api users']]);
  });

  it('says which target runs nothing in NO_TESTS: a target whose globs match no file, a file only another target runs', () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([...SPLIT.slice(0, 2), fakeTarget('empty', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const empty = cli(created.dir, ['list', '--target', 'empty']);
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain('NO_TESTS: target "empty" runs no test file: "nowhere/**/*.e2e.ts" matches none of the files the other targets run; set tests on target "empty"');
    const elsewhere = cli(created.dir, ['list', '--target', 'ui', 'tests/api/users.e2e.ts']);
    expect(elsewhere.status).toBe(2);
    expect(elsewhere.stderr).toContain(
      'NO_TESTS: tests/api/users.e2e.ts (run by target "api"; excluded by the tests entry "!tests/api/**") is not in the tests globs of target "ui"; run it on the target that runs it, or add it to the tests of target "ui"',
    );
    // A positional that names the project's only file still gets the file's own reason.
    const only = project({ 'tests/api/users.e2e.ts': test('api users'), 'e2e.config.ts': configSource(SPLIT.slice(0, 2)) });
    expect(cli(only.dir, ['list', '--target', 'ui', 'tests/api/users.e2e.ts']).stderr).toContain('tests/api/users.e2e.ts (run by target "api"; excluded by the tests entry "!tests/api/**") is not in the tests globs of target "ui"');
  });
});
