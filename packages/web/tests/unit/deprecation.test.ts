/**
 * The deprecated tab handles (`browser.tabs()`, `waitForPopup()`, `newTab()`)
 * keep working and write one `e2e: [warning]` line naming the replacement
 * the first time each is called in the process, and nothing after.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { createBrowserFixture } from '../../src/browser.ts';

const REMOVAL = 'Removed no earlier than June 7, 2027.';
const APIS = ['browser.tabs()', 'browser.waitForPopup()', 'browser.newTab()'];

const operation = (): OperationContext => ({ signal: new AbortController().signal, timeoutMs: 1_000, runId: 'r', attemptId: 'a', origin: 'test' });

/** A browser fixture over a surface that holds its tabs in a list, the newest shown. */
function browserOverTabs() {
  const open = [{ page: { url: () => 'https://example.test/' } }];
  const add = () => {
    const tab = { page: { url: () => 'about:blank' } };
    open.push(tab);
    return tab;
  };
  const surface = {
    latch: {},
    browserIdentity: () => undefined,
    tabs: () => [...open],
    shownTab: () => open.at(-1),
    guard: async (current: OperationContext, _label: string, call: (current: OperationContext) => Promise<unknown>) => await call(current),
    nextPopup: () => ({ loading: () => undefined, opened: Promise.resolve().then(add) }),
    newTab: async () => add(),
  } as unknown as PlaywrightSurface;
  return createBrowserFixture(surface, {
    operation,
    fixture: (_name: string, value: unknown) => value,
    expectable: (value: unknown) => value,
  } as unknown as EngineFixtureContext);
}

describe('deprecated tab handles', () => {
  let stderr: MockInstance<typeof process.stderr.write>;
  beforeEach(() => {
    for (const api of APIS) Reflect.deleteProperty(process, Symbol.for(`e2e.deprecated.${api}`));
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => stderr.mockRestore());

  it('warns once for browser.tabs() and still lists the tabs', () => {
    const browser = browserOverTabs();
    expect(browser.tabs()).toHaveLength(1);
    expect(browser.tabs()).toHaveLength(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(`e2e: [warning] browser.tabs() is deprecated. Use \`context.screens()\`. ${REMOVAL}\n`);
  });

  it('warns once for browser.waitForPopup() and still gives the tab the trigger opened', async () => {
    const browser = browserOverTabs();
    const tab = await browser.waitForPopup(async () => undefined);
    expect(tab.isActive()).toBe(true);
    await browser.waitForPopup(async () => undefined);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `e2e: [warning] browser.waitForPopup() is deprecated. Use \`context.waitForScreen()\`, and \`activate()\` on the screen it gives when the agent or \`browser\` must act on it. ${REMOVAL}\n`,
    );
  });

  it('warns once for browser.newTab() and still opens a tab', async () => {
    const browser = browserOverTabs();
    const tab = await browser.newTab();
    expect(tab.isActive()).toBe(true);
    await browser.newTab();
    expect(browser.tabs()).toHaveLength(3);
    expect(stderr.mock.calls.map(([line]) => line)).toEqual([
      `e2e: [warning] browser.newTab() is deprecated. Use \`context.newScreen()\`, and \`activate()\` on the screen it gives. ${REMOVAL}\n`,
      `e2e: [warning] browser.tabs() is deprecated. Use \`context.screens()\`. ${REMOVAL}\n`,
    ]);
  });
});
