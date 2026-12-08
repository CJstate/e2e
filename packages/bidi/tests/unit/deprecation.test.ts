/**
 * The deprecated tab handles (`browser.tabs()`, `waitForPopup()`, `newTab()`)
 * keep working and write one `e2e: [warning]` line naming the replacement
 * the first time each is called in the process, and nothing after.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import { createBrowserFixture } from '../../src/browser.ts';
import type { BidiSurface } from '../../src/surface.ts';
import type { Tab } from '../../src/tab.ts';

const REMOVAL = 'Removed no earlier than June 7, 2027.';
const APIS = ['browser.tabs()', 'browser.waitForPopup()', 'browser.newTab()'];

const operation = (): OperationContext => ({ signal: new AbortController().signal, timeoutMs: 1_000, runId: 'r', attemptId: 'a', origin: 'test' });

/** A browser fixture over a surface that holds its tabs in a list, the newest shown. */
function browserOverTabs() {
  const open: Tab[] = [{ closed: false } as Tab];
  const add = (): Tab => {
    const tab = { closed: false } as Tab;
    open.push(tab);
    return tab;
  };
  const surface = {
    openTabs: () => [...open],
    shownTab: () => open.at(-1),
    failOnDialog: () => undefined,
    openTab: async () => add(),
    waitForPopup: async (trigger: () => Promise<void>) => {
      await trigger();
      return add();
    },
  } as unknown as BidiSurface;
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
    const trigger = vi.fn(async () => undefined);
    const tab = await browser.waitForPopup(trigger);
    expect(tab.isActive()).toBe(true);
    await browser.waitForPopup(trigger);
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `e2e: [warning] browser.waitForPopup() is deprecated. Use \`context.waitForScreen()\`, and \`activate()\` on the screen it gives when the agent or \`browser\` must act on it. ${REMOVAL}\n`,
    );
  });

  it('warns once for browser.newTab() and still opens a tab', async () => {
    const browser = browserOverTabs();
    const tab = await browser.newTab();
    expect(tab.isActive()).toBe(true);
    expect(await browser.newTab()).not.toBe(tab);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `e2e: [warning] browser.newTab() is deprecated. Use \`context.newScreen()\`, and \`activate()\` on the screen it gives. ${REMOVAL}\n`,
    );
  });
});
