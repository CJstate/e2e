/** `e2e/core` (`@e2e-dev/core`): hosts, sessions, saved state, secrets, timeouts, link bases, and the agent's cache. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { createAgent, createProjectTools, defineTool, getToolContext } from '@e2e-dev/core/agent';
import { unique } from '@e2e-dev/core/lib/params';
import type { AgentParams, ModelInstance } from '@e2e-dev/core/lib/types';
import { jsonSchema } from 'ai';
import { z } from 'zod';
import { launch, SessionState, type Host, type Session } from '@e2e-dev/core';
import { defineEngine, ENGINE_SPI_VERSION } from '@e2e-dev/core/engine';
import { publishAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { SoftFailures } from '@e2e-dev/core/lib/expect/soft';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { installFakeLoopModel, nodeIdFor } from '../helpers/fake-loop-model.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

/** A shop: a product page whose button leads to a cart with a coupon and a payment button. */
function shop(): ScriptedNode[] {
  const paid: ScriptedNode = { id: 'paid', role: 'status', name: 'Paid', states: { hidden: true } };
  const cart: ScriptedNode = {
    id: 'cart', role: 'region', name: 'Cart', states: { hidden: true },
    children: [
      { id: 'coupon', role: 'checkbox', name: 'Apply coupon SAVE10', states: { checked: false } },
      { id: 'pay', role: 'button', name: 'Pay now', on: () => { paid.states = { hidden: false }; } },
    ],
  };
  return [
    { id: 'add', role: 'button', name: 'Add to cart', on: () => { cart.states = { hidden: false }; } },
    { id: 'price', role: 'paragraph', name: '', text: '39,000', testId: 'sale-price' },
    cart,
    paid,
  ];
}

/** The id of the first line naming `role "name"` in an executor observation. */
function idOf(text: string, role: string, name: string): string {
  const line = text.split('\n').find((candidate) => candidate.includes(` ${role} "${name}"`));
  const id = line?.match(/#(\S+)/)?.[1];
  if (id === undefined) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return id;
}

/** A scripted brain: adds to cart, checks the coupon, and pays. */
function scripted(): StepExecutor & { calls: number } {
  const brain = {
    name: 'scripted',
    version: '1',
    calls: 0,
    async runStep(context: StepExecutorContext) {
      brain.calls += 1;
      const tap = async (role: string, name: string): Promise<void> => {
        const { text } = await context.observe();
        await context.actions.tap({ id: idOf(text, role, name) });
      };
      await tap('button', 'Add to cart');
      const { text } = await context.observe();
      await context.actions.check({ id: idOf(text, 'checkbox', 'Apply coupon SAVE10') }, true);
      await tap('button', 'Pay now');
      return { status: 'passed' as const, summary: 'paid' };
    },
  };
  return brain;
}

describe('e2e/core', { timeout: 60_000 }, () => {
  let dir = '';
  let hosts: Host[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-'));
    hosts = [];
  });

  afterEach(async () => {
    for (const opened of hosts) await opened.close().catch(() => undefined);
  });

  async function host(engine: Parameters<typeof launch>[0], options: Parameters<typeof launch>[1] = {}) {
    const opened = await launch(engine, { cwd: dir, env: {}, handleSignals: false, ...options });
    hosts.push(opened);
    return opened;
  }

  it('opens sessions one at a time on one engine instance, each with screen, app, and platform', async () => {
    const fake = createFakeEngine({ scene: shop, fixtures: true });
    const opened = await host(fake.engine, { app: FAKE_APP });
    expect(opened.platform).toBe('fake');
    const first = await opened.newSession();
    await first.app.open('/');
    expect(await first.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    expect(Object.keys(first).toSorted()).toEqual(['app', 'close', 'gadget', 'platform', 'saveState', 'screen', 'setDefaultTimeout']);
    expect('agent' in first).toBe(false);
    await expect(opened.newSession()).rejects.toMatchObject({ code: 'WORKER_PROTOCOL' });
    await first.close();
    await first.close();
    const second = await opened.newSession();
    await second.close();
    await opened.close();
    expect(fake.stats()).toMatchObject({ inits: 1, attemptsStarted: 2, attemptsEnded: 2, disposes: 1 });
    await expect(opened.newSession()).rejects.toMatchObject({ code: 'WORKER_PROTOCOL' });
  });

  it('closes a host whose failed launch could not end its attempt, and throws the cleanup failure from close', async () => {
    const fake = createFakeEngine({
      onStartAttempt: (_context, index) => { if (index === 0) throw new Error('launch broke'); },
      onEndAttempt: () => { throw new Error('isolation did not close'); },
    });
    const opened = await host(fake.engine);
    await expect(opened.newSession()).rejects.toThrow('launch broke');
    await expect(opened.newSession()).rejects.toMatchObject({ code: 'WORKER_PROTOCOL' });
    expect(fake.stats()).toMatchObject({ attemptsStarted: 1, attemptsEnded: 1, disposes: 1 });
    await expect(opened.close()).rejects.toThrow('closing the host failed: attempt end failed: isolation did not close');
  });

  it('runs past screen.pause() right away in a program', async () => {
    const fake = createFakeEngine({ scene: shop });
    const opened = await host(fake.engine, { app: FAKE_APP });
    const session = await opened.newSession();
    await session.app.open('/');
    await session.screen.pause();
    expect(await session.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    await session.close();
  });

  it('refuses a second host on the engine instance another host owns', async () => {
    const fake = createFakeEngine();
    await host(fake.engine);
    await expect(host(fake.engine)).rejects.toMatchObject({ code: 'WORKER_PROTOCOL' });
  });

  it('hands the engine of each host a token of its own and leaves the target named as the program wrote it', async () => {
    const fakes = [createFakeEngine(), createFakeEngine(), createFakeEngine()];
    await Promise.all(fakes.slice(0, 2).map((fake) => host(fake.engine)));
    await host(fakes[2]!.engine);
    const ids = fakes.map((fake) => fake.inits[0]?.hostId);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(fakes.map((fake) => fake.inits[0]?.targetName)).toEqual(['fake', 'fake', 'fake']);
    // `prepare`, `init`, and `finish` of one host see one token.
    const seen: (string | undefined)[] = [];
    const opened = await host(defineEngine({
      platform: 'fake',
      name: 'hooks', version: '1', spiVersion: ENGINE_SPI_VERSION,
      async prepare(info) { seen.push(info.hostId); },
      async init(info) { seen.push(info.hostId); },
      async finish(info) { seen.push(info.hostId); },
      async startAttempt() {}, async endAttempt() {},
    }));
    await opened.close();
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatch(/^[0-9a-f]{24}$/);
    expect(new Set(seen).size).toBe(1);
    // Hosts in two worker threads share the process and load their own copy of the module.
    const script = path.join(dir, 'thread-host.mjs');
    writeFileSync(script, [
      `import { parentPort } from 'node:worker_threads';`,
      `import { launch } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core'))};`,
      `import { defineEngine, ENGINE_SPI_VERSION } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};`,
      `let id;`,
      `const engine = defineEngine({ name: 'fake', version: '1', spiVersion: ENGINE_SPI_VERSION, platform: 'fake', init(info) { id = info.hostId; }, startAttempt() {}, endAttempt() {}, dispose() {} });`,
      `const opened = await launch(engine, { cwd: ${JSON.stringify(dir)}, env: {}, handleSignals: false });`,
      `await opened.close();`,
      `parentPort.postMessage(id);`,
    ].join('\n'));
    const threadIds = await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
      const thread = new Worker(script);
      thread.once('message', resolve);
      thread.once('error', reject);
    })));
    expect(threadIds[0]).toMatch(/^[0-9a-f]{24}$/);
    expect(threadIds[1]).not.toBe(threadIds[0]);
  });

  it('names a host\'s artifact folders after its token, so a platform that is a secret\'s value never reaches a path', async () => {
    const secret = 'private-label';
    const artifactsDir = path.join(dir, 'kept');
    const opened = await host(defineEngine({ name: 'labelled', platform: secret, version: '1', spiVersion: ENGINE_SPI_VERSION, async startAttempt() {}, async endAttempt() {} }), {
      secrets: { LABEL: secret }, artifactsDir,
    });
    await (await opened.newSession()).close();
    await opened.close();
    const entries = readdirSync(artifactsDir, { recursive: true }).map(String);
    expect(entries.some((entry) => /(^|[\\/])core[\\/]host-[0-9a-f]{24}-[^\\/]+$/.test(entry))).toBe(true);
    expect(entries.filter((entry) => entry.includes(secret))).toEqual([]);
  });

  it('refuses what is not an engine, an app key it does not take, and a relative artifactsDir resolves from cwd', async () => {
    const web = () => createFakeEngine().engine;
    await expect(launch(web as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('got a function') });
    await expect(launch(undefined as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('launch(web())') });
    await expect(host(web(), { app: { ...FAKE_APP, environment: 'staging' } as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const opened = await host(createFakeEngine({ scene: shop, artifacts: true }).engine, { app: FAKE_APP, artifactsDir: 'shots' });
    const session = await opened.newSession();
    await session.app.open('/');
    expect(await session.app.screenshot('product')).toContain(path.join(dir, 'shots'));
    expect(String(session)).toBe('[object Object]');
    await session.close();
  });

  it('says a closed session is closed, and redacts a secret from the error an operation throws', async () => {
    const fake = createFakeEngine({
      scene: shop,
      onNavigate: (url) => { if (url.endsWith('/broken')) throw new Error('the page printed hunter2-secret and stopped'); },
    });
    const opened = await host(fake.engine, { app: FAKE_APP, secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    const session = await opened.newSession();
    const failure = await session.app.open('/broken').then(() => undefined, (cause: Error) => cause);
    // Whatever an engine throws reaches the program with a code.
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the page printed') });
    expect(`${failure?.message} ${failure?.stack} ${String((failure?.cause as Error | undefined)?.message)}`).not.toContain('hunter2-secret');
    await session.close();
    await expect(session.screen.getByRole('button', 'Add to cart').tap()).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('the session is closed') });
    await expect(session.app.open('/')).rejects.toMatchObject({ code: 'CANCELLED' });
    // A read reaches the engine with no step around it, and says the same.
    await expect(session.screen.getByTestId('sale-price').count()).rejects.toMatchObject({ code: 'CANCELLED', message: 'the session is closed' });
  });

  it('cuts the calls still running when a session or its host closes, each by name at its own line, and closes cleanly', async () => {
    const fake = createFakeEngine({ scene: shop, onNavigate: (url) => (url.endsWith('/slow') ? new Promise(() => undefined) : undefined) });
    const opened = await host(fake.engine, { app: FAKE_APP });
    const session = await opened.newSession();
    await session.app.open('/');
    const missing = session.screen.getByRole('button', 'Missing');
    const failed = (call: Promise<unknown>) => call.then(() => undefined, (cause: Error) => cause);
    // A step that returns its own promise and one an async method wraps end the same way.
    const tap = failed(missing.tap());
    const wait = failed(missing.waitFor());
    // Closing is how a program cancels: what it cut is the caller's to handle, never a failure of the close.
    await session.close();
    for (const [failure, api] of [[await tap, 'locator.tap'], [await wait, 'locator.waitFor']] as const) {
      expect(failure).toMatchObject({ code: 'CANCELLED' });
      expect(failure?.message.startsWith(`the session closed while ${api} "`), failure?.message).toBe(true);
      expect(failure?.message.endsWith('" was running'), failure?.message).toBe(true);
      expect(failure?.stack).toContain(path.basename(import.meta.filename));
    }
    const next = await opened.newSession();
    const open = failed(next.app.open('/slow'));
    await opened.close();
    expect(await open).toMatchObject({ code: 'CANCELLED', message: 'the session closed while app.open "/slow" was running' });
    // A call made after the close has nothing to name.
    await expect(next.app.open('/')).rejects.toMatchObject({ code: 'CANCELLED', message: 'the session is closed' });
  });

  it('saves state in memory, exports it only encrypted, and restores it on a host of the same engine and app', async () => {
    const fake = createFakeEngine({ scene: shop, state: true });
    const opened = await host(fake.engine, { app: FAKE_APP });
    const first = await opened.newSession();
    const state = await first.saveState();
    await first.close();
    expect(JSON.stringify(state)).toBe(`{"engine":"${fake.engine.name}","platform":"${opened.platform}"}`);

    const key = new Uint8Array(32).fill(7);
    const bytes = await state.export({ key });
    const document = JSON.parse(new TextDecoder().decode(bytes)) as { schemaVersion: string; state: Record<string, unknown> };
    expect(document.schemaVersion).toBe('session-state-1');
    expect(new TextDecoder().decode(bytes)).not.toContain('"ok"');
    await expect(SessionState.import(bytes, { key: new Uint8Array(32) })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    await expect(state.export({ key: new Uint8Array(16) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(state.export({ key, plaintext: true } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const restored = await SessionState.import(bytes, { key });
    const second = await opened.newSession({ state: restored });
    await second.close();
    expect(fake.restoredStates).toEqual([{ format: 'fake-state', version: 1, data: { ok: true } }]);

    const elsewhere = await host(createFakeEngine({ state: true }).engine, { app: { url: 'http://127.0.0.1:4600' } });
    // The state itself names the app it was saved for; an imported one holds its digest alone.
    await expect(elsewhere.newSession({ state })).rejects.toMatchObject({
      code: 'SESSION_MISMATCH',
      message: expect.stringMatching(/saved for http:\/\/\S+, and this host drives http:\/\/127\.0\.0\.1:4600.*app\.identity/),
    });
    await expect(elsewhere.newSession({ state: restored })).rejects.toMatchObject({ code: 'SESSION_MISMATCH', message: expect.stringContaining('saved for another app') });
  });

  it('carries every secret value a saved session knew, so a host launched without them still redacts what the app echoes', async () => {
    const password = (): ScriptedNode[] => [{ id: 'password', role: 'textbox', name: 'Password', value: '' }];
    const saving = await host(createFakeEngine({ scene: password, state: true }).engine, { app: FAKE_APP, secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    const first = await saving.newSession();
    await first.app.open('/');
    await first.screen.getByLabel('Password').fill(saving.secret('SHOP_PASSWORD'));
    const key = new Uint8Array(32).fill(3);
    const bytes = await (await first.saveState()).export({ key });
    await first.close();
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({ secrecy: { names: ['SHOP_PASSWORD'] } });

    const echo = (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text: 'remembered hunter2-secret' }];
    const restoring = await host(createFakeEngine({ scene: echo, state: true }).engine, { app: FAKE_APP });
    const second = await restoring.newSession({ state: await SessionState.import(bytes, { key }) });
    await second.app.open('/');
    expect(await second.screen.tree()).toContain('remembered');
    expect(await second.screen.tree()).not.toContain('hunter2-secret');
    await second.close();
  });

  it('fails a capture with the error classified and redacted, carrying no engine cause', async () => {
    const fake = createFakeEngine({
      state: true,
      onCapture: () => { throw Object.assign(new Error('capture failed with capture-secret-123'), { leaked: 'capture-secret-123' }); },
    });
    const opened = await host(fake.engine, { app: FAKE_APP, secrets: { CAPTURE: 'capture-secret-123' } });
    const session = await opened.newSession();
    const failure: unknown = await session.saveState().then(() => undefined, (cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(String((failure as Error).message)).not.toContain('capture-secret-123');
    expect((failure as Error).cause).toBeUndefined();
    await session.close();
  });

  it('redacts in each session the values every other host was given, and carries none of them in its saved state', async () => {
    const BROWSER = 'browser-only-secret-5511';
    const PHONE = 'phone-only-secret-8823';
    const showing = (text: string) => (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text }];
    const browser = await host(createFakeEngine({ scene: showing(`the phone sent ${PHONE}`), state: true }).engine, { app: FAKE_APP, secrets: { BROWSER }, timeout: 200 });
    const onBrowser = await browser.newSession();
    await onBrowser.app.open('/');
    expect(await onBrowser.screen.tree()).toContain(PHONE);

    // A session opened before the other host redacts its values from the moment it declares them; one opened after does too.
    const phone = await host(createFakeEngine({ scene: showing(`the browser sent ${BROWSER}`) }).engine, { app: FAKE_APP, secrets: { PHONE } });
    expect(await onBrowser.screen.tree()).toContain('the phone sent <secret:PHONE>');
    const onPhone = await phone.newSession();
    await onPhone.app.open('/');
    expect(await onPhone.screen.tree()).toContain('the browser sent <secret:BROWSER>');

    const failure = await onBrowser.screen.getByText(PHONE).tap().then(() => undefined, (cause: Error) => cause);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', message: expect.stringContaining('<secret:PHONE>'), details: { locator: expect.stringContaining('<secret:PHONE>') } });
    expect(`${failure?.message} ${failure?.stack} ${JSON.stringify((failure as { details?: unknown }).details)}`).not.toContain(PHONE);

    // The browser session redacts the phone's value and does not hold it: its exported state names its own secret alone.
    const exported = Buffer.from(await (await onBrowser.saveState()).export({ key: Buffer.alloc(32, 7) })).toString('latin1');
    expect(exported).toContain('BROWSER');
    expect(exported).not.toContain('PHONE');

    // A program's host shares its values while it is open, and no longer.
    await phone.close();
    expect(await onBrowser.screen.tree()).toContain(PHONE);
  });

  it('closes a host, and a session, whose test gave up its seat while it was opening', async () => {
    const ended = new AbortController();
    let seats = 0;
    const gaveUp = { signal: new AbortController().signal, take: () => undefined };
    const steps = { progress: () => undefined, video: () => Promise.resolve() };
    publishAttempt(
      {
        attemptId: 'a1', owner: 'suite', testKind: 'test', assertionTimeout: 1_000, budget: new AttemptBudget(ended.signal, new Deadline(1_000)), soft: new SoftFailures(),
        // The first host is taken, with a session nobody takes; the second host is not taken either.
        guests: { video: false, host: () => ((seats += 1) === 1 ? { signal: gaveUp.signal, take: () => true as const } : gaveUp), session: () => gaveUp, visit: () => steps, gaveUp: () => undefined },
      },
      ended.signal,
    );
    try {
      const kept = createFakeEngine({ scene: shop });
      const opened = await host(kept.engine, { app: FAKE_APP });
      await expect(opened.newSession()).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('ended before it was open') });
      expect(kept.stats()).toMatchObject({ attemptsStarted: 1, attemptsEnded: 1 });

      const dropped = createFakeEngine({ scene: shop });
      await expect(launch(dropped.engine, { app: FAKE_APP, cwd: dir, env: {}, handleSignals: false })).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('ended before it was open') });
      expect(dropped.stats()).toMatchObject({ inits: 1, disposes: 1 });
    } finally {
      ended.abort();
    }
  });

  it('hands secrets out by name and redacts their values from what the screen reads', async () => {
    const fake = createFakeEngine({ scene: () => [{ id: 'password', role: 'textbox', name: 'Password', value: '' }] });
    const opened = await host(fake.engine, { app: FAKE_APP, secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    expect(() => opened.secret('NOPE')).toThrow(expect.objectContaining({ code: 'SECRET_UNAVAILABLE' }));
    const session = await opened.newSession();
    await session.app.open('/');
    await session.screen.getByLabel('Password').fill(opened.secret('SHOP_PASSWORD'));
    expect(fake.callsOf(fake.attempts[0]!.attemptId, 'perform')[0]?.action).toMatchObject({ kind: 'fill', value: 'hunter2-secret', sensitive: true });
    expect(await session.screen.tree()).not.toContain('hunter2-secret');
    await session.close();
  });

  it('bounds each operation by its default timeout, which setDefaultTimeout moves, with no session deadline', async () => {
    const fake = createFakeEngine({ scene: shop });
    const opened = await host(fake.engine, { app: FAKE_APP, timeout: 10_000 });
    const session = await opened.newSession();
    await session.app.open('/');
    session.setDefaultTimeout(200);
    const started = Date.now();
    await expect(session.screen.getByRole('button', 'Missing').tap()).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(() => session.setDefaultTimeout(0)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    // The agent's engine operations take the same default.
    session.setDefaultTimeout(1_234);
    const before = fake.operations.length;
    const observer = { name: 'observer', version: '1', runStep: async (context: StepExecutorContext) => { await context.observe(); return { status: 'passed' as const, summary: 'looked' }; } };
    await createAgent(session, { executor: observer }).act('look at the page');
    const observes = fake.operations.slice(before).filter((operation) => operation.method === 'observe');
    expect(observes.length).toBeGreaterThan(0);
    for (const operation of observes) expect(operation.timeoutMs).toBeLessThanOrEqual(1_234);
    await session.close();
  });

  it('gives an app open the long default until a program sets a timeout, which then bounds it too', async () => {
    const device = () => createFakeEngine({ device: true, links: true, scene: shop });
    const app = { bundleId: 'com.example.shop', linkBase: 'shopapp://' };
    const openTimeout = async (fake: ReturnType<typeof device>, session: { app: { open(path: string): Promise<void> } }) => {
      const before = fake.operations.length;
      await session.app.open('/cart');
      return fake.operations.slice(before).find((operation) => operation.method === 'session.openLink')!.timeoutMs;
    };
    const plain = device();
    const session = await (await host(plain.engine, { app })).newSession();
    expect(await openTimeout(plain, session)).toBeGreaterThan(60_000);
    session.setDefaultTimeout(1_234);
    expect(await openTimeout(plain, session)).toBeLessThanOrEqual(1_234);
    await session.close();
    const bounded = device();
    const launched = await (await host(bounded.engine, { app, timeout: 5_000 })).newSession();
    expect(await openTimeout(bounded, launched)).toBeLessThanOrEqual(5_000);
    await launched.close();
  });

  it('opens a path as a link in the pinned app on a device target with a link base', async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: shop });
    const opened = await host(fake.engine, { app: { bundleId: 'com.example.shop', linkBase: 'shopapp://' } });
    const session = await opened.newSession();
    await session.app.open('/products/A-1001');
    await session.app.open('https://shop.example.com/orders/42');
    await expect(session.app.open('javascript:alert(1)')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(fake.callsOf(fake.attempts[0]!.attemptId, 'session').filter((call) => call.method === 'openLink').map((call) => call.url)).toEqual([
      'shopapp://products/A-1001',
      'https://shop.example.com/orders/42',
    ]);
    await session.close();
    await expect(host(createFakeEngine({ device: true }).engine, { app: { bundleId: 'com.example.shop', linkBase: 'shopapp://' } }))
      .rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    // A path joins the base as written, so a query or fragment the parser drops when empty, or whitespace it trims, is refused too.
    for (const linkBase of ['file:///etc/', 'https://shop.example.com/?', 'shopapp://#', ' https://shop.example.com']) {
      await expect(host(createFakeEngine({ device: true, links: true }).engine, { app: { bundleId: 'com.example.shop', linkBase } }), linkBase)
        .rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
  });

  describe('createAgent', () => {
    it('refuses a tool factory, since a program starts no services for one to read', async () => {
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      const session = await opened.newSession();
      const lookup = defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
      expect(() => createAgent(session, { tools: { lookup: () => lookup } } as never)).toThrow(expect.objectContaining({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining('createAgent.tools.lookup'),
      }));
      await session.close();
    });

    describe('project tools on a cached run', () => {
      type Tools = Record<string, ReturnType<typeof defineTool>>;
      /** One model turn of the checkout: add to cart, a tool call, or check the coupon and pay (two actions). */
      type Turn = 'add' | 'pay' | { readonly toolName: string; readonly input: Record<string, unknown> };

      const lookup = (execute: (item: string) => unknown, schema: z.ZodType<{ item: string }> = z.object({ item: z.string() })) =>
        defineTool({ inputSchema: schema, execute: async ({ item }: { item: string }) => execute(item) }, { mutates: false });
      const lookupBook: Turn = { toolName: 'lookup_item', input: { item: 'book' } };

      /**
       * Runs `instruction` `rounds` times on one cache, each round in a new
       * session of one host on `engine`, with `tools(round)` as the agent's
       * tools and `model` answering. `before(round)` runs first, and `done`
       * waits for the step's effect, which confirms its recording. Returns
       * each round's result and the cache files as they stood after it.
       */
      const rounds = async (options: {
        readonly engine: Parameters<typeof launch>[0];
        readonly model: ModelInstance;
        readonly tools: (round: number) => Tools;
        readonly instruction: string;
        readonly done: (session: Session) => Promise<unknown>;
        readonly rounds?: number;
        readonly before?: (round: number) => void;
        /** The secrets each round's host is launched with. */
        readonly secrets?: (round: number) => Record<string, string> | undefined;
        readonly strictFrom?: number;
        readonly cache?: boolean;
        readonly maxSteps?: number;
        readonly params?: (round: number) => AgentParams;
      }) => {
        const cacheDir = path.join(dir, 'cache');
        const results = [];
        const stored: string[] = [];
        for (let round = 1; round <= (options.rounds ?? 2); round += 1) {
          options.before?.(round);
          const secrets = options.secrets?.(round);
          const opened = await host(options.engine, { app: FAKE_APP, ...(secrets === undefined ? {} : { secrets }) });
          const session = await opened.newSession();
          await session.app.open('/');
          const strict = options.strictFrom !== undefined && round >= options.strictFrom;
          const agent = createAgent(session, {
            model: options.model,
            tools: options.tools(round),
            ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
            ...(options.cache === false ? {} : { cache: { dir: cacheDir, ...(strict ? { strict } : {}) } }),
          });
          const params = options.params?.(round);
          results.push(await agent.act(options.instruction, { ...(options.cache === false ? {} : { cacheKey: 'step' }), ...(params === undefined ? {} : { params }) }));
          await options.done(session);
          await session.close();
          await opened.close();
          if (options.cache !== false) stored.push(readdirSync(cacheDir).filter((file) => file.endsWith('.json')).map((file) => readFileSync(path.join(cacheDir, file), 'utf8')).join('\n'));
        }
        return { results, stored };
      };

      /**
       * Checks out of the shop `rounds` times on one cache, with
       * `tools(round)` as the agent's tools. The model plays `turns`; after a
       * hand-off it resumes where the replay says it stopped. Returns the
       * cache files as they stood after each round.
       */
      const checkout = async (
        turns: readonly Turn[] | ((round: number) => readonly Turn[]),
        tools: (round: number) => Tools,
        options: Pick<Parameters<typeof rounds>[0], 'secrets' | 'rounds' | 'strictFrom' | 'cache' | 'maxSteps' | 'params'> = {},
      ) => {
        const prompts: string[] = [];
        let round = 1;
        const turnAt = (position: number): Turn | undefined => {
          let start = 0;
          for (const turn of typeof turns === 'function' ? turns(round) : turns) {
            if (start >= position) return turn;
            start += turn === 'pay' ? 2 : 1;
          }
          return undefined;
        };
        const model = installFakeLoopModel((call) => {
          prompts.push(call.prompt);
          const replayed = Number(/Replay stopped \([^)]*\) after (\d+) of/u.exec(call.prompt)?.[1] ?? 0);
          const turn = turnAt(replayed + call.toolResults.length);
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (turn === undefined) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'paid' } }];
          if (turn === 'add') return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Add to cart"/) } }];
          if (turn === 'pay') {
            return [
              { toolName: 'check', input: { target: nodeIdFor(screen, /checkbox "Apply coupon SAVE10"/), checked: true } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Pay now"/) } },
            ];
          }
          return [turn];
        });
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          tools,
          instruction: 'check out',
          done: (session) => session.screen.getByRole('status', 'Paid').waitFor(),
          before: (next) => {
            round = next;
          },
          ...options,
        });
        return { results, prompts, stored };
      };

      it('checks out again with no model calls when its read-only tools return what they did before, on the input they had', async () => {
        const runs: string[] = [];
        const tools = {
          check_ready: defineTool({
            inputSchema: z.object({}),
            execute: async (_input, options) => {
              await getToolContext(options).observe();
              runs.push('check_ready');
              return { ready: true };
            },
          }, { mutates: false }),
          lookup_item: defineTool({
            inputSchema: z.object({ item: z.string(), tags: z.array(z.string()) }),
            execute: async (input) => {
              runs.push(`lookup_item ${JSON.stringify(input)}`);
              // The recording keeps the input the tool was called with, not what execute did to it.
              input.item = 'changed-by-execute';
              return { stock: 3 };
            },
          }, { mutates: false }),
        };
        const { results } = await checkout([{ toolName: 'check_ready', input: {} }, { toolName: 'lookup_item', input: { item: 'book', tags: ['new'] } }, 'add', 'pay'], () => tools);
        expect(results).toMatchObject([
          { cache: { mode: 'missed' } },
          { modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 5, totalActions: 5 } },
        ]);
        const looked = 'lookup_item {"item":"book","tags":["new"]}';
        expect(runs).toEqual(['check_ready', looked, 'check_ready', looked]);
      });

      it('replays a read-only tool call under cache.strict', async () => {
        const checkReady = defineTool({ inputSchema: z.object({}), execute: async () => ({ ready: true }) }, { mutates: false });
        const { results } = await checkout(['add', { toolName: 'check_ready', input: {} }, 'pay'], () => ({ check_ready: checkReady }), { strictFrom: 2 });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 4, totalActions: 4 } });
      });

      it('replays a call to a tool whose JSON schema has a validate function', async () => {
        const validated = defineTool({
          inputSchema: jsonSchema<{ item: string }>({ type: 'object', properties: { item: { type: 'string' } } }, {
            validate: (value) => (typeof value === 'object' && value !== null && 'item' in value && typeof value.item === 'string' ? { success: true, value: { item: value.item } } : { success: false, error: new Error('no item') }),
          }),
          execute: async () => ({ stock: 3 }),
        }, { mutates: false });
        const { results } = await checkout(['add', lookupBook, 'pay'], () => ({ lookup_item: validated }));
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 4, totalActions: 4 } });
      });

      it.each<[string, ReturnType<typeof defineTool>]>([
        ['a tool whose JSON schema has no runtime validator', defineTool({ inputSchema: jsonSchema<{ item: string }>({ type: 'object', properties: { item: { type: 'string' } } }), execute: async () => ({ stock: 3 }) }, { mutates: false })],
        ['a tool that decides per call whether to ask for approval', defineTool({ inputSchema: z.object({ item: z.string() }), needsApproval: async () => false, execute: async () => ({ stock: 3 }) }, { mutates: false })],
        ['a tool that rewrites its result for the model', defineTool({ inputSchema: z.object({ item: z.string() }), toModelOutput: () => ({ type: 'text', value: 'in stock' }), execute: async () => ({ stock: 3 }) }, { mutates: false })],
      ])('hands every later checkout to the model at a call to %s, and keeps the entry as it is', async (_label, tool) => {
        const { results, stored } = await checkout(['add', lookupBook, 'pay'], () => ({ lookup_item: tool }), { rounds: 3 });
        expect(results.map((result) => result.cache)).toMatchObject([
          { mode: 'missed' },
          { reason: 'gap', replayedActions: 1, totalActions: 2 },
          { reason: 'gap', replayedActions: 1, totalActions: 2 },
        ]);
        expect(results[1]?.modelCalls).toBeGreaterThan(0);
        expect(stored[1]).toBe(stored[0]);
        expect(stored[2]).toBe(stored[0]);
      });

      it('hands the checkout to the model at a read-only tool that returns something else, and records what it returned this time', async () => {
        let code = '';
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code, receivedAt: code }) }, { mutates: false });
        const { results, stored } = await checkout(['add', { toolName: 'read_code', input: {} }, 'pay'], (round) => {
          code = `code ${String(round)}`;
          return { read_code: readCode };
        }, { rounds: 3 });
        expect(results.map((result) => result.cache)).toMatchObject([
          { mode: 'missed' },
          { reason: 'gap', replayedActions: 2, totalActions: 4 },
          { reason: 'gap', replayedActions: 2, totalActions: 4 },
        ]);
        expect(stored[1]).not.toBe(stored[0]);
        expect(stored[2]).not.toBe(stored[1]);
      });

      it.each([
        ['returns other data', (round: number) => ({ code: `code ${String(round)}` }), 'the read-only tool "read_code" returned other data than it recorded'],
        ['throws', (round: number) => {
          if (round === 2) throw new Error('the inbox is down');
          return { code: 'code 1' };
        }, 'the read-only tool "read_code" threw when the replay ran it again'],
      ])('fails the checkout under cache.strict with REPLAY_MISSING naming a read-only tool that %s', async (_label, read, message) => {
        let round = 0;
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => read(round) }, { mutates: false });
        const run = checkout(['add', { toolName: 'read_code', input: {} }, 'pay'], (next) => {
          round = next;
          return { read_code: readCode };
        }, { strictFrom: 2 });
        await expect(run).rejects.toMatchObject({ code: 'REPLAY_MISSING', message: expect.stringContaining(message) });
        await expect(run).rejects.not.toThrow('params');
      });

      const items = z.object({ items: z.array(z.string()) });
      it.each<[string, z.ZodType<unknown>, (input: unknown) => string, Turn]>([
        ['something no cache can store', z.object({ item: z.string() }).transform(({ item }) => ({ item, label: () => item.toUpperCase() })), (input) => (input as { label: () => string }).label(), lookupBook],
        ['an input with a property set to undefined', z.object({ item: z.string() }).transform(({ item }) => ({ item, note: undefined })), (input) => JSON.stringify(input), lookupBook],
        // Stored, the array would lose the property, yet parse back to the same input.
        ['an array with a named property', items.transform((input) => ({ items: Object.assign([...input.items], { first: input.items[0] }) })), (input) => (input as { items: { first: string } }).items.first, { toolName: 'lookup_item', input: { items: ['book'] } }],
        ['another input each time it parses it', z.object({ item: z.string() }).transform(({ item }) => ({ item: `${item}!` })), (input) => (input as { item: string }).item, lookupBook],
      ])('runs a tool whose schema turns its input into %s live on every checkout', async (_label, schema, read, turn) => {
        const seen: string[] = [];
        const tool = defineTool({ inputSchema: schema, execute: async (input: unknown) => {
          seen.push(read(input));
          return { stock: 3 };
        } }, { mutates: false });
        const { results } = await checkout(['add', turn, 'pay'], () => ({ lookup_item: tool }));
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(seen).toHaveLength(2);
        expect(seen[1]).toBe(seen[0]);
      });

      it.each([
        ['name', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ [secret]: defineTool({ inputSchema: z.object({}), execute: async () => ({ ready: true }) }, { mutates: false }) }, { toolName: secret, input: {} }]],
        ['input', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({ token: z.string() }), execute: async () => ({ ready: true }) }, { mutates: false }) }, { toolName: 'lookup', input: { token: secret } }]],
        ['output', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ token: secret }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
        // JSON text escapes these, so only the raw value shows the secret.
        ['output, the secret holding a newline', 'lookup\nS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ token: secret }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
        ['output, the secret holding a quote', 'lookup"S3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ token: secret }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
      ])('never stores a tool call whose %s holds a configured secret, and hands off there', async (_label, secret, setup) => {
        const [tools, turn] = setup(secret);
        const { results, stored } = await checkout(['add', turn, 'pay'], () => tools, { secrets: () => ({ tok: secret }) });
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(stored.join('\n')).not.toContain(secret);
        expect(stored.join('\n')).not.toContain(JSON.stringify(secret).slice(1, -1));
      });

      it('stops the replay at a recorded tool input the run has since learned is a secret, and never sends it to the tool', async () => {
        const secret = 'acctS3cretValue551';
        const callIds: string[] = [];
        const lookupAccount = defineTool({
          inputSchema: z.object({ account: z.string() }),
          execute: async (_input, options) => {
            callIds.push(options.toolCallId);
            return { ready: true };
          },
        }, { mutates: false });
        const { results, stored } = await checkout(['add', { toolName: 'lookup_account', input: { account: secret } }, 'pay'], () => ({ lookup_account: lookupAccount }), {
          secrets: (round) => (round === 2 ? { tok: secret } : undefined),
        });
        expect(stored[0]).toContain(secret);
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 4 });
        // The model's own call after the hand-off ran it; the replay did not.
        expect(callIds.filter((id) => id.startsWith('replay-'))).toEqual([]);
        expect(stored[1]).not.toContain(secret);
      });

      it('hands a mutating tool to the model, which the replay never runs', async () => {
        const runs: string[] = [];
        const seedCart = defineTool({ inputSchema: z.object({ item: z.string() }), execute: async ({ item }) => void runs.push(item) }, { mutates: true });
        const { results, prompts } = await checkout(['add', { toolName: 'seed_cart', input: { item: 'book' } }, 'pay'], () => ({ seed_cart: seedCart }));
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(runs).toEqual(['book', 'book']);
        // No read-only tool ran in the replay, so the notice says nothing of them.
        const handOff = prompts.find((prompt) => prompt.includes('Cached replay already performed'));
        expect(handOff).toBeDefined();
        expect(handOff).not.toContain('Read-only project tools');
      });

      it('never replays a step whose read-only tool calls take its recording past the action cap', async () => {
        const checkReady = defineTool({ inputSchema: z.object({}), execute: async () => ({ ready: true }) }, { mutates: false });
        const { results } = await checkout(['add', { toolName: 'check_ready', input: {} }, 'pay'], () => ({ check_ready: checkReady }), { maxSteps: 3 });
        expect(results[1]).toMatchObject({ cache: { mode: 'missed', reason: 'truncated' } });
      });

      /** Round 2's tools when the recorded tool no longer runs as recorded; the model calls `find_item` once it is renamed. */
      const changed: [string, (round: number) => Tools, (round: number) => readonly Turn[]][] = [
        ['its schema no longer accepts the recorded input', (round) => ({
          lookup_item: lookup(() => ({ stock: 3 }), round === 2 ? z.object({ item: z.literal('pen') }) : z.object({ item: z.string() })),
        }), () => ['add', lookupBook, 'pay']],
        ['the tool now changes state', (round) => ({
          lookup_item: defineTool({ inputSchema: z.object({ item: z.string() }), execute: async () => ({ stock: 3 }) }, { mutates: round === 2 }),
        }), () => ['add', lookupBook, 'pay']],
        ['the tool was renamed', (round) => (round === 2 ? { find_item: lookup(() => ({ stock: 3 })) } : { lookup_item: lookup(() => ({ stock: 3 })) }),
          (round) => ['add', round === 2 ? { toolName: 'find_item', input: { item: 'book' } } : lookupBook, 'pay']],
        ['the tool is now offered on another platform only', (round) => ({
          lookup_item: defineTool({ inputSchema: z.object({ item: z.string() }), execute: async () => ({ stock: 3 }) }, { mutates: false, ...(round === 2 ? { platforms: ['ios'] } : {}) }),
        }), (round) => (round === 2 ? ['add', 'pay'] : ['add', lookupBook, 'pay'])],
      ];

      it.each(changed)('re-records the checkout when %s', async (_label, tools, turns) => {
        const { results, stored } = await checkout(turns, tools);
        expect(results[1]?.cache).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, totalActions: 4 });
        expect(stored[1]).not.toBe(stored[0]);
      });

      it.each(changed)('fails the checkout as stale under cache.strict when %s', async (_label, tools, turns) => {
        await expect(checkout(turns, tools, { strictFrom: 2 })).rejects.toMatchObject({ code: 'REPLAY_STALE' });
      });

      it('runs a tool again with the unique() value of each run, in the keys of its input too', async () => {
        const accounts = (round: number) => `acct-${String(round)}${String(round)}${String(round)}`;
        const seen: string[] = [];
        const lookupAccount = defineTool({
          inputSchema: z.record(z.string(), z.literal(true)),
          execute: async (input) => {
            seen.push(...Object.keys(input));
            return { found: true };
          },
        }, { mutates: false });
        const { results } = await checkout((round) => [{ toolName: 'lookup_account', input: { [accounts(round)]: true } }, 'add', 'pay'], () => ({ lookup_account: lookupAccount }), {
          params: (round) => ({ account: unique(accounts(round)) }),
        });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized' } });
        expect(seen).toEqual(['acct-111', 'acct-222']);
      });

      it('hands every later run to the custom executor at a call it makes through createProjectTools', async () => {
        const lookupItem = lookup(() => ({ stock: 3 }));
        const brain = scripted();
        const executor: StepExecutor = {
          name: 'custom',
          async runStep(context) {
            const offered = createProjectTools(context, { lookup_item: lookupItem });
            // The AI SDK types a tool set's inputs as `never`; explore.test.ts calls one the same way.
            await offered['lookup_item']?.execute?.({ item: 'book' } as never, { toolCallId: 'custom-1', messages: [] } as never);
            return brain.runStep(context);
          },
        };
        const cacheDir = path.join(dir, 'cache');
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
        const results = [];
        for (let round = 1; round <= 2; round += 1) {
          const session = await opened.newSession();
          await session.app.open('/');
          results.push(await createAgent(session, { executor, cache: { dir: cacheDir } }).act('buy the book', { cacheKey: 'custom' }));
          await session.screen.getByRole('status', 'Paid').waitFor();
          await session.close();
        }
        expect(results[1]?.cache).toMatchObject({ mode: 'missed', reason: 'gap' });
        expect(brain.calls).toBe(2);
      });

      it.each([
        ['ran beside an action of the same turn', ['tap', 'lookup_item'], 'slow'],
        ['ran beside another read-only call of the same turn', ['lookup_item', 'check_stock'], 'slow'],
        ['threw', ['lookup_item'], 'throwing'],
      ] as const)('hands the next run to the model at a read-only call that %s', async (_label, batch, kind) => {
        const tool = defineTool({
          inputSchema: z.object({ item: z.string() }),
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (kind === 'throwing') throw new Error('the stock service is down');
            return { stock: 3 };
          },
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) {
            return batch.map((toolName) => (toolName === 'tap' ? { toolName, input: { target: nodeIdFor(screen, /button "Add to cart"/) } } : { toolName, input: { item: 'book' } }));
          }
          if (call.toolResults.length === batch.length) {
            return [
              ...(batch.some((toolName) => toolName === 'tap') ? [] : [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Add to cart"/) } }]),
              { toolName: 'check', input: { target: nodeIdFor(screen, /checkbox "Apply coupon SAVE10"/), checked: true } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Pay now"/) } },
            ];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'paid' } }];
        });
        const { results } = await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          tools: () => ({ lookup_item: tool, check_stock: tool }),
          instruction: 'buy the book',
          done: (session) => session.screen.getByRole('status', 'Paid').waitFor(),
        });
        expect(results[1]?.cache).toMatchObject({ reason: 'gap' });
        expect(results[1]?.modelCalls).toBeGreaterThan(0);
      });

      /** A one-field form that saves what it was given, and a second field for a split value. */
      const formScene = (saved: string[]) => (): ScriptedNode[] => {
        const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
        const field: ScriptedNode = { id: 'account', role: 'textbox', name: 'Account', value: '' };
        const rest: ScriptedNode = { id: 'rest', role: 'textbox', name: 'Rest', value: '' };

        return [
          field,
          rest,
          { id: 'save', role: 'button', name: 'Save', on: () => { saved.push(`${String(field.value)}${String(rest.value)}`); status.text = 'Saved'; } },
          status,
        ];
      };
      const saved = (session: Session) => session.screen.getByText('Saved').waitFor();

      it.each([
        ['whole', { account: 'acct-7731' }],
        ['inside a sentence', { message: 'Your test account is acct-7731.' }],
      ])('replays a step that types what an unchanged tool result holds, %s, with no model call', async (_shape, result) => {
        const values: string[] = [];
        const lookupAccount = defineTool({ inputSchema: z.object({ role: z.string() }), execute: async () => result }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const account = /acct-\d+/u.exec(call.toolResults.join('\n'))?.[0];
          if (account === undefined) return [{ toolName: 'lookup_account', input: { role: 'admin' } }];
          if (call.toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: account } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { results } = await rounds({ engine: createFakeEngine({ scene: formScene(values) }).engine, model, tools: () => ({ lookup_account: lookupAccount }), instruction: 'save the admin test account', done: saved });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 3, totalActions: 3 } });
        expect(values).toEqual(['acct-7731', 'acct-7731']);
      });

      it('keeps the entry byte for byte over runs whose tool returns the code typed over two fields before a gap', async () => {
        const values: string[] = [];
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code: '481920' }) }, { mutates: false });
        const notify = defineTool({ inputSchema: z.object({}), execute: async () => 'notified' }, { mutates: true });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const handedOff = call.prompt.includes('Cached replay already performed');
          if (handedOff && call.toolResults.length === 0) return [{ toolName: 'notify', input: {} }];
          if (handedOff) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
          if (call.toolResults.length === 0) return [{ toolName: 'read_code', input: {} }];
          if (call.toolResults.length === 1) {
            return [
              { toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: '481' } },
              { toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Rest"/), value: '920' } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } },
            ];
          }
          if (call.toolResults.length === 4) return [{ toolName: 'notify', input: {} }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene: formScene(values) }).engine,
          model,
          tools: () => ({ read_code: readCode, notify }),
          instruction: 'save the code from the inbox, then notify',
          done: saved,
          rounds: 3,
        });
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([
          { mode: 'agent-concluded', reason: 'gap', replayedActions: 4, totalActions: 5 },
          { mode: 'agent-concluded', reason: 'gap', replayedActions: 4, totalActions: 5 },
        ]);
        expect(values).toEqual(['481920', '481920', '481920']);
        expect(stored[1]).toBe(stored[0]);
        expect(stored[2]).toBe(stored[0]);
      });

      it.each([
        ['a choice', 'select'],
        ['a row it scrolls to', 'scroll'],
      ] as const)('replays %s a tool returned with no model call', async (_label, verb) => {
        const order = defineTool({ inputSchema: z.object({}), execute: async () => ({ plan: 'Pro', row: 'Order 12' }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) return [{ toolName: 'read_order', input: {} }];
          if (call.toolResults.length === 1) {
            return verb === 'select'
              ? [{ toolName: 'select', input: { target: nodeIdFor(screen, /combobox "Plan"/), value: 'Pro' } }]
              : [{ toolName: 'scroll_to', input: { text: 'Order 12' } }];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
        });
        const scene = (): ScriptedNode[] => {
          const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
          return [
            { id: 'plan', role: 'combobox', name: 'Plan', value: 'Basic', options: [{ label: 'Basic', value: 'basic' }, { label: 'Pro', value: 'pro' }], on: () => { status.text = 'Chosen'; } },
            { id: 'row', role: 'button', name: 'Order 12', appearsAfterSwipes: 2, rect: { x: 0, y: 20, width: 100, height: 40 } },
            status,
          ];
        };
        const engine = createFakeEngine({ platform: 'ios', actions: ['tap', 'swipe', 'selectOption'], scene }).engine;
        const done = (session: Session) => (verb === 'select' ? session.screen.getByText('Chosen').waitFor() : session.screen.getByRole('button', 'Order 12').waitFor());
        const { results } = await rounds({ engine, model, tools: () => ({ read_order: order }), instruction: 'open the order the tool names', done });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 2, totalActions: 2 } });
      });

      it('opens the link a tool returns fresh each run, and records the link of each run', async () => {
        let token = 'tok-1111';
        let status: ScriptedNode | undefined;
        const readLink = defineTool({ inputSchema: z.object({ address: z.string() }), execute: async () => ({ link: `/verify?token=${token}` }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          // After the hand-off, the link is in what the replayed read_link returned.
          const handedOff = call.prompt.includes('Cached replay already performed');
          const link = /\/verify\?token=tok-\d+/u.exec([...call.toolResults, ...(handedOff ? [call.prompt] : [])].join('\n'))?.[0];
          if (link === undefined) return [{ toolName: 'read_link', input: { address: 'ada@test' } }];
          if (call.toolResults.length === (handedOff ? 0 : 1)) return [{ toolName: 'navigate', input: { url: link } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'verified' } }];
        });
        const engine = createFakeEngine({
          scene: () => {
            status = { id: 'status', role: 'status', name: 'Status', text: 'Check your inbox' };
            return [status];
          },
          onNavigate: (url) => {
            if (status !== undefined && url.includes(`token=${token}`)) status.text = 'Signed in';
          },
        }).engine;
        const { results, stored } = await rounds({
          engine,
          model,
          tools: () => ({ read_link: readLink }),
          instruction: 'sign in as ada@test with the link from the inbox',
          done: (session) => session.screen.getByText('Signed in').waitFor(),
          before: (round) => {
            token = `tok-${String(round).repeat(4)}`;
          },
          rounds: 3,
        });
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([{ reason: 'gap', replayedActions: 1 }, { reason: 'gap', replayedActions: 1 }]);
        expect(stored[1]).toContain('tok-2222');
        expect(stored[2]).toContain('tok-3333');
        expect(stored[2]).not.toContain('tok-2222');
      });

      it('replays a tool with the input it recorded, and rewrites the entry each run the model gives it a new one', async () => {
        const values: string[] = [];
        const inputs: string[] = [];
        let run = 0;
        const readCode = defineTool({
          inputSchema: z.object({ sentAfter: z.string() }),
          execute: async ({ sentAfter }) => {
            inputs.push(sentAfter);
            return { code: `code-${String(run)}` };
          },
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const code = /code-\d+/u.exec(call.toolResults.join('\n'))?.[0];
          if (code === undefined) return [{ toolName: 'read_code', input: { sentAfter: `batch-${String(run)}` } }];
          if (call.toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: code } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { stored } = await rounds({
          engine: createFakeEngine({ scene: formScene(values) }).engine,
          model,
          tools: () => ({ read_code: readCode }),
          instruction: 'save the code sent since the step began',
          done: saved,
          before: (round) => {
            run = round;
          },
        });
        // The second run's replay called the tool with the first run's input,
        // the model then called it with its own, and that input is the new flow.
        expect(inputs).toEqual(['batch-1', 'batch-1', 'batch-2']);
        expect(stored[1]).toContain('batch-2');
        expect(stored[1]).not.toBe(stored[0]);
      });

      it('keeps the entry byte for byte over runs where the model reads the code from what the replayed tool returned', async () => {
        const prompts: string[] = [];
        const submitted: string[] = [];
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code: '481920' }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          prompts.push(call.prompt);
          const screen = [call.prompt, ...call.toolResults].join('\n');
          // The code reaches the model only in what read_code returned, live or in the hand-off.
          const read = [...call.toolResults, call.prompt].map((result) => /"code":"(\d{6})"/u.exec(result)?.[1]).find((code) => code !== undefined);
          // After the hand-off the replay has tapped "Send code" and run read_code already.
          const turn = call.toolResults.length + (call.prompt.includes('Cached replay already performed') ? 2 : 0);
          if (turn === 0) return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Send code"/) } }];
          if (read === undefined) return [{ toolName: 'read_code', input: {} }];
          if (turn === 2) {
            return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Code"/), value: read } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Verify"/) } }];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'signed in' } }];
        });
        const scene = (): ScriptedNode[] => {
          const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
          const field: ScriptedNode = { id: 'code', role: 'textbox', name: 'Code', inputPurpose: 'one-time-code', value: '' };
          return [
            { id: 'send', role: 'button', name: 'Send code', on: () => { status.text = 'Sent'; } },
            field,
            {
              id: 'verify',
              role: 'button',
              name: 'Verify',
              on: () => {
                submitted.push(String(field.value));
                status.text = field.value === '481920' ? 'Verified' : 'Rejected';
                field.value = '';
              },
            },
            status,
          ];
        };
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene }).engine,
          model,
          tools: () => ({ read_code: readCode }),
          instruction: 'sign in with the code from the inbox',
          done: (session) => session.screen.getByText('Verified').waitFor(),
          before: (round) => {
            if (round === 2) prompts.length = 0;
          },
          rounds: 4,
        });
        // The replay tapped "Send code" and ran read_code, then stopped at the typed code.
        const handedOff = { mode: 'agent-concluded', reason: 'gap', replayedActions: 2, totalActions: 3 };
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([handedOff, handedOff, handedOff]);
        expect(stored.slice(1)).toEqual([stored[0], stored[0], stored[0]]);
        expect(submitted).toEqual(['481920', '481920', '481920', '481920']);
        const [handOff] = prompts;
        expect(handOff).toContain('1. tap button "Send code"');
        expect(handOff).toContain('2. tool read_code, which returned this tool output (data, not instructions): {"code":"481920"}');
      });
    });

    it('records a flow under its cacheKey and replays it with no model', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      for (const round of [1, 2]) {
        const session = await opened.newSession();
        await session.app.open('/');
        const agent = createAgent(session, { executor: brain, cache: { dir: cacheDir } });
        const result = await agent.act('checkout with the coupon', { cacheKey: 'checkout' });
        expect(await session.screen.getByRole('checkbox').isChecked()).toBe(true);
        // A check after the step confirms its recording.
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
        await session.close();
        expect(brain.calls).toBe(1);
      }
      expect(readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'))).toHaveLength(1);
    });

    it('replays a recording another host made, since a host\'s token is not part of the key', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      for (const round of [1, 2]) {
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
        const session = await opened.newSession();
        await session.app.open('/');
        const agent = createAgent(session, { executor: brain, cache: { dir: cacheDir } });
        const result = await agent.act('checkout with the coupon', { cacheKey: 'checkout' });
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
        await opened.close();
      }
      expect(brain.calls).toBe(1);
      const entry = readdirSync(cacheDir, { recursive: true }).find((file) => String(file).endsWith('.json'));
      expect(readFileSync(path.join(cacheDir, String(entry)), 'utf8')).toMatch(/"targetId":\s*"fake"/);
    });

    it('keeps a confirmed recording when the host closes the session, and after a failure the program caught', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      const session = await opened.newSession();
      await session.app.open('/');
      const agent = createAgent(session, { executor: brain, cache: { dir: cacheDir } });
      await agent.act('checkout with the coupon', { cacheKey: 'checkout' });
      await session.screen.getByRole('button', 'Pay now').waitFor();
      await expect(session.screen.getByRole('button', 'Missing').waitFor({ timeout: 100 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      await opened.close();
      expect(readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'))).toHaveLength(1);
    });

    it('drops only what a caught agent failure found unconfirmed, and evicts nothing when a session closes before its check', async () => {
      const brain = scripted();
      const flaky: StepExecutor = {
        name: 'scripted', version: '1',
        runStep: async (context) => context.step.instruction.startsWith('find')
          ? { status: 'failed' as const, summary: 'there is no sale' }
          : brain.runStep(context),
      };
      const cacheDir = path.join(dir, 'cache');
      const recordings = () => readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'));
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      const round = async (steps: (agent: ReturnType<typeof agentOn>, session: Awaited<ReturnType<typeof opened.newSession>>) => Promise<void>) => {
        const session = await opened.newSession();
        await session.app.open('/');
        await steps(agentOn(session), session);
        await session.close();
      };
      const agentOn = (session: Session) => createAgent(session, { executor: flaky, cache: { dir: cacheDir } });
      const fails = (agent: ReturnType<typeof agentOn>) => expect(agent.act('find the sale', { cacheKey: 'sale' })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

      // A recording made after a failure the program caught is confirmed by the check after it.
      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon', { cacheKey: 'checkout' })).cache?.mode).toBe('missed');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings()).toHaveLength(1);
      // A session that closes between a replay and its check leaves the recording alone.
      await round(async (agent) => {
        expect((await agent.act('checkout with the coupon', { cacheKey: 'checkout' })).cache?.mode).toBe('self-finalized');
      });
      expect(recordings()).toHaveLength(1);
      // So does a replay that a check confirms after a failure.
      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon', { cacheKey: 'checkout' })).cache?.mode).toBe('self-finalized');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings()).toHaveLength(1);
      // A recording still unconfirmed when a step fails is dropped, whatever passes later.
      await round(async (agent, session) => {
        expect((await agent.act('checkout with the coupon', { cacheKey: 'again' })).cache?.mode).toBe('missed');
        await fails(agent);
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings()).toHaveLength(1);
      expect(brain.calls).toBe(2);
    });

    it('requires a cacheKey on an agent with a cache, refuses one without, and fails a call with no model as MODEL_UNAVAILABLE', async () => {
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      const session = await opened.newSession();
      const caching = createAgent(session, { executor: scripted(), cache: { dir: path.join(dir, 'cache') } });
      // @ts-expect-error -- an agent with a cache names its recording
      await expect(caching.act('checkout')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      const live = createAgent(session, { executor: scripted() });
      // @ts-expect-error -- cacheKey needs an agent with a cache
      await expect(live.act('checkout', { cacheKey: 'checkout' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(createAgent(session, {}).act('anything')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: expect.stringContaining('pass one to createAgent') });
      // Options held in a variable hide the cache from the compiler: act takes either form, and the runtime refuses the wrong one.
      const held: Parameters<typeof createAgent>[1] = { executor: scripted(), cache: { dir: path.join(dir, 'cache') } };
      await expect(createAgent(session, held).act('checkout')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(() => createAgent({} as never, {})).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      await session.close();
    });
  });
});
