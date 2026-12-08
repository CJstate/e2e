/** Compile-time assertions for the handle `desktop()` returns. */
import type { WindowScreen } from '@e2e-dev/core';
import { test as baseTest } from 'e2e';
import { desktop, test, type DesktopFixtures } from '../../src/index.ts';

void (desktop().platform satisfies 'macos' | 'windows' | undefined);
void (desktop().isolation satisfies 'attempt' | undefined);

declare const fixtures: DesktopFixtures;
void (fixtures.context.screens() satisfies Promise<readonly WindowScreen[]>);
void (fixtures.context.waitForScreen({ title: 'Settings' }) satisfies Promise<WindowScreen>);
// @ts-expect-error a desktop target hosts one context per test, so its context has no create().
void fixtures.context.create({ name: 'second' });
test('a desktop context has no create()', async ({ context }) => {
  await context.close();
  // @ts-expect-error the context a test gets is the engine's.
  await context.create({ name: 'second' });
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const desktopConfig = { targets: [{ engine: desktop() }] } as const;
const desktopConfigTest = baseTest.extend<{}, {}, typeof desktopConfig>();
desktopConfigTest('reads the desktop context', async ({ context }) => { await context.screens(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
desktopConfigTest.beforeAll(({ context }) => void context);
