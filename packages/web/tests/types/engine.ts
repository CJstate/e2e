/** Compile-time assertions for the handle `web()` returns: named by this package, accepted wherever an engine handle is. */
import type { EngineHandle } from '@e2e-dev/core/engine';
import { test as baseTest } from 'e2e';
import { test, web, type WebEngine, type WebFixtures } from '../../src/index.ts';
import type { WebEngine as EntryWebEngine } from '../../src/engine-entry.ts';

void (web() satisfies WebEngine);
void (web() satisfies EngineHandle<WebFixtures>);
declare const handle: EngineHandle<WebFixtures>;
void (handle satisfies WebEngine);
void (handle satisfies EntryWebEngine);
void (web().platform satisfies 'web' | undefined);
void (web().isolation satisfies 'attempt' | undefined);

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
test.beforeAll(({ platform }) => void platform);
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const webConfig = { targets: [{ engine: web() }] } as const;
const webConfigTest = baseTest.extend<{}, {}, typeof webConfig>();
webConfigTest('reads the web context', async ({ context }) => { await context.newScreen(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
webConfigTest.beforeAll(({ context }) => void context);
