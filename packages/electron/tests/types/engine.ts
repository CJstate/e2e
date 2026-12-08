/** Compile-time assertions for the handle `electron()` returns. */
import { test as baseTest } from 'e2e';
import { electron, test, type ElectronScreen } from '../../src/index.ts';

// A literal platform keeps a config-typed `test` narrowing on `platform`: a
// `string` one would widen every target's `platform` to `string`.
void (electron().platform satisfies 'electron' | undefined);
void (electron().isolation satisfies 'attempt' | undefined);

test('a window the app opens on its own is a screen, waited for by title or URL', async ({ context }) => {
  const updates = await context.waitForScreen({ title: 'Updates', url: /updates\.html$/ });
  void (updates satisfies ElectronScreen);
  void (updates.reload() satisfies Promise<void>);
  void (updates.isActive() satisfies Promise<boolean>);
  void ((await context.screens())[0] satisfies ElectronScreen | undefined);
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const electronConfig = { targets: [{ engine: electron() }] } as const;
const electronConfigTest = baseTest.extend<{}, {}, typeof electronConfig>();
electronConfigTest('reads the electron context', async ({ context }) => { await context.screens(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
electronConfigTest.beforeAll(({ context }) => void context);
