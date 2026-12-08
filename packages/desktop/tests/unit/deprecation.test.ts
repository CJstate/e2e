/**
 * The deprecated window handles (`desktop.windows()`, `waitForWindow()`,
 * `window()`) keep working and write one `e2e: [warning]` line naming the
 * replacement the first time each is called in the process, and nothing
 * after.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import { createDesktopFixture } from '../../src/desktop.ts';
import type { DesktopSurface, OpenWindow } from '../../src/surface.ts';

const REMOVAL = 'Removed no earlier than June 7, 2027.';
const APIS = ['desktop.windows()', 'desktop.waitForWindow()', 'desktop.window()'];

const operation = (timeoutMs = 1_000): OperationContext => ({ signal: new AbortController().signal, timeoutMs, runId: 'r', attemptId: 'a', origin: 'test' });

/** A desktop fixture over a surface whose app shows a sign-in window, and a controls window once a trigger opened it. */
function desktopOverWindows() {
  const open: OpenWindow[] = [{ id: 'w-main', title: 'Sign In', active: true, readable: true } as OpenWindow];
  const surface = {
    platform: 'macos',
    windows: async () => [...open],
    activateWindow: async () => undefined,
  } as unknown as DesktopSurface;
  const desktop = createDesktopFixture(surface, {
    operation,
    fixture: (_name: string, value: unknown) => value,
  } as unknown as EngineFixtureContext);
  const openControls = async (): Promise<void> => {
    open.push({ id: `w-controls-${open.length}`, title: 'Controls', active: false, readable: true } as OpenWindow);
  };
  return { desktop, openControls };
}

describe('deprecated window handles', () => {
  let stderr: MockInstance<typeof process.stderr.write>;
  beforeEach(() => {
    for (const api of APIS) Reflect.deleteProperty(process, Symbol.for(`e2e.deprecated.${api}`));
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => stderr.mockRestore());

  const warning = (api: string, replacement: string): string => `e2e: [warning] ${api} is deprecated. ${replacement} ${REMOVAL}\n`;

  it('warns once for desktop.windows() and still lists the windows', async () => {
    const { desktop } = desktopOverWindows();
    const [main] = await desktop.windows();
    expect(await main!.title()).toBe('Sign In');
    expect(await desktop.windows()).toHaveLength(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(warning('desktop.windows()', 'Use `context.screens()`.'));
  });

  it('warns once for desktop.waitForWindow() and still gives the window the trigger opened', async () => {
    const { desktop, openControls } = desktopOverWindows();
    const opened = await desktop.waitForWindow(openControls);
    expect(opened).not.toBe(await desktop.waitForWindow(openControls));
    expect(stderr).toHaveBeenCalledWith(
      warning('desktop.waitForWindow()', 'Use `context.waitForScreen()`, and `activate()` on the screen it gives when the agent or `desktop.keyboard` must act on it.'),
    );
    expect(stderr).toHaveBeenCalledOnce();
  });

  it('warns once for desktop.window() and still finds the window', async () => {
    const { desktop } = desktopOverWindows();
    const main = await desktop.window({ title: 'Sign In' });
    expect(await desktop.window({ title: /sign/i })).toBe(main);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(warning('desktop.window()', 'Use `context.waitForScreen({ title })`.'));
  });
});
