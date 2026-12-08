/**
 * The deprecated window handles (`electron.windows()`, `activeWindow()`,
 * `waitForWindow()`, `window()`) keep working and write one
 * `e2e: [warning]` line naming the replacement the first time each is called
 * in the process, and nothing after.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import { createElectronFixture } from '../../src/electron.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import type { AppWindow } from '../../src/windows.ts';

const REMOVAL = 'Removed no earlier than June 7, 2027.';
const APIS = ['electron.windows()', 'electron.activeWindow()', 'electron.waitForWindow()', 'electron.window()'];

const operation = (): OperationContext => ({ signal: new AbortController().signal, timeoutMs: 1_000, runId: 'r', attemptId: 'a', origin: 'test' });

/** An electron fixture over a surface with a main window and a settings window, the main one shown. */
function electronOverWindows() {
  const main = { page: { url: () => 'file:///app/index.html', isClosed: () => false } } as unknown as AppWindow;
  const settings = { page: { url: () => 'file:///app/settings.html', isClosed: () => false } } as unknown as AppWindow;
  const surface = {
    shownWindow: () => main,
    isActiveWindow: (window: AppWindow) => window === main,
    openWindows: () => [main, settings],
    waitForWindow: async (trigger: () => Promise<void>) => {
      await trigger();
      return settings;
    },
    findWindow: async () => settings,
  } as unknown as ElectronSurface;
  return createElectronFixture(surface, {
    operation,
    timeouts: { test: 30_000, action: 1_000, assertion: 1_000 },
    fixture: (_name: string, value: unknown) => value,
    expectable: (value: unknown) => value,
  } as unknown as EngineFixtureContext);
}

describe('deprecated window handles', () => {
  let stderr: MockInstance<typeof process.stderr.write>;
  beforeEach(() => {
    for (const api of APIS) Reflect.deleteProperty(process, Symbol.for(`e2e.deprecated.${api}`));
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => stderr.mockRestore());

  const warning = (api: string, replacement: string): string => `e2e: [warning] ${api} is deprecated. ${replacement} ${REMOVAL}\n`;

  it('warns once for electron.windows() and still lists the windows', () => {
    const electron = electronOverWindows();
    expect(electron.windows().map((window) => window.url())).toHaveLength(2);
    electron.windows();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(warning('electron.windows()', 'Use `context.screens()`.'));
  });

  it('warns once for electron.activeWindow() and still gives the shown window', () => {
    const electron = electronOverWindows();
    expect(electron.activeWindow().isActive()).toBe(true);
    electron.activeWindow();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(warning('electron.activeWindow()', 'Use `isActive()` on the screens `context.screens()` gives.'));
  });

  it('warns once for electron.waitForWindow() and still gives the window the trigger opened', async () => {
    const electron = electronOverWindows();
    const trigger = vi.fn(async () => undefined);
    expect(await (await electron.waitForWindow(trigger)).url()).toBe('file:///app/settings.html');
    await electron.waitForWindow(trigger);
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      warning('electron.waitForWindow()', 'Use `context.waitForScreen()`, and `activate()` on the screen it gives when the agent or `electron` must act on it.'),
    );
  });

  it('warns once for electron.window() and still finds the window', async () => {
    const electron = electronOverWindows();
    expect(await (await electron.window({ title: 'Settings' })).url()).toBe('file:///app/settings.html');
    await electron.window({ url: /settings/ });
    expect(stderr).toHaveBeenCalledExactlyOnceWith(warning('electron.window()', 'Use `context.waitForScreen({ title, url })`.'));
  });
});
