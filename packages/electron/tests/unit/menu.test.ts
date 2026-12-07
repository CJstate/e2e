import { type OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { Budget } from '../../src/budget.ts';
import type { DesktopDriver, RawMenuItem } from '../../src/desktop-driver.ts';
import { matchMenuPath, menuItems, pressMenuPath } from '../../src/menu.ts';

const BAR: readonly RawMenuItem[] = [
  { title: 'Electron', enabled: true, checked: false, submenu: [{ title: 'Quit Electron', enabled: true, checked: false, shortcut: 'Meta+Q' }] },
  {
    title: 'File',
    enabled: true,
    checked: false,
    submenu: [
      { title: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      { title: 'Open Recent', enabled: true, checked: false, submenu: [{ title: 'notes.txt', enabled: true, checked: false }] },
      { title: 'Save', enabled: false, checked: false, shortcut: 'Meta+S' },
      { title: 'Autosave', enabled: true, checked: true },
    ],
  },
];

describe('menuItems', () => {
  it('names each item as Electron does, and leaves out what an item does not have', () => {
    expect(menuItems(BAR)[1]?.submenu?.slice(0, 2)).toEqual([
      { label: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      { label: 'Open Recent', enabled: true, checked: false, submenu: [{ label: 'notes.txt', enabled: true, checked: false }] },
    ]);
    // A native press refuses Meta+Q, so Quit lists none.
    expect(menuItems(BAR)[0]?.submenu?.[0]).toEqual({ label: 'Quit Electron', enabled: true, checked: false });
  });
});

describe('matchMenuPath', () => {
  it('matches a string exactly and a RegExp anywhere, level by level', () => {
    // With the labels of each level as read, which the driver checks before it presses.
    expect(matchMenuPath(BAR, ['File', 'Open…'])).toEqual({
      kind: 'item',
      labels: ['File', 'Open…'],
      titles: [
        ['Electron', 'File'],
        ['Open…', 'Open Recent', 'Save', 'Autosave'],
      ],
    });
    expect(matchMenuPath(BAR, [/^Fi/, 'Open Recent', /\.txt$/])).toMatchObject({ kind: 'item', labels: ['File', 'Open Recent', 'notes.txt'] });
    // A global RegExp matches the same every time: its `lastIndex` is not carried over.
    const global = /File/g;
    expect(matchMenuPath(BAR, [global, 'Autosave'])).toMatchObject({ kind: 'item' });
    expect(matchMenuPath(BAR, [global, 'Autosave'])).toMatchObject({ kind: 'item' });
    // A sticky one still matches only at the start of the label.
    expect(matchMenuPath(BAR, ['File', /ave/y])).toEqual({ kind: 'none', reason: 'the menu has no item "File" > "/ave/y"' });
    expect(matchMenuPath(BAR, ['File', /Auto/y])).toMatchObject({ kind: 'item', labels: ['File', 'Autosave'] });
  });

  it('says why nothing can be pressed yet: a missing, disabled, or submenu item', () => {
    expect(matchMenuPath(BAR, ['File', 'Open'])).toEqual({ kind: 'none', reason: 'the menu has no item "File" > "Open"' });
    expect(matchMenuPath(BAR, ['File', 'Save'])).toEqual({ kind: 'none', reason: '"File" > "Save" is disabled' });
    expect(matchMenuPath(BAR, ['File', 'Open Recent'])).toEqual({ kind: 'none', reason: '"File" > "Open Recent" opens a submenu: name an item in it' });
    expect(matchMenuPath(BAR, ['File', 'Autosave', 'More'])).toEqual({ kind: 'none', reason: '"File" > "Autosave" opens no submenu' });
  });

  it('refuses a level that matches more than one item', () => {
    expect(matchMenuPath(BAR, ['File', /^Open/])).toEqual({ kind: 'ambiguous', reason: '"File" > "/^Open/" matches 2 items ("Open…", "Open Recent"): name one exactly' });
  });
});

/** What the driver answers a press. */
type Envelope = Awaited<ReturnType<DesktopDriver['menuClick']>>;

/** A driver that answers each menu read and press from a script, recording the presses. */
function scripted(reads: readonly (readonly RawMenuItem[])[], presses: readonly Envelope[]) {
  const pressed: { readonly path: string[]; readonly titles: string[][] }[] = [];
  let read = 0;
  const driver: DesktopDriver = {
    status: () => ({ accessibility: true }),
    inputId: () => 1,
    cancelInput: () => undefined,
    menuBar: () => Promise.resolve({ ok: true, data: reads[Math.min(read++, reads.length - 1)] ?? [] }),
    menuClick: ({ path, titles }) => {
      pressed.push({ path, titles });
      return Promise.resolve(presses[pressed.length - 1] ?? { ok: true, data: {} });
    },
    press: () => Promise.resolve({ ok: true, data: {} }),
  };
  return { driver, pressed };
}

function budget(timeoutMs = 2_000): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs, runId: 'run', attemptId: 'attempt' } as OperationContext, 'electron.menu.click');
}

function refused(delivery: 'not_delivered' | 'delivered_unverified'): Envelope {
  return { ok: false, error: { code: 'ACTION_FAILED', message: '"File" changed since it was read', disposition: { delivery } } };
}

async function failure(work: Promise<unknown>): Promise<{ readonly code?: string; readonly message?: string } | undefined> {
  return await work.then(() => undefined, (cause: unknown) => cause as { code?: string; message?: string });
}

describe('pressMenuPath', () => {
  const NO_AUTOSAVE: readonly RawMenuItem[] = [{ ...BAR[1]!, submenu: BAR[1]!.submenu!.filter((item) => item.title !== 'Autosave') }];

  it('reads again until the path names an item, then presses it with the titles it was matched on', async () => {
    const { driver, pressed } = scripted([NO_AUTOSAVE, BAR], []);
    await pressMenuPath(driver, budget(), 1, ['File', /^Auto/]);
    expect(pressed).toEqual([{ path: ['File', 'Autosave'], titles: [['Electron', 'File'], ['Open…', 'Open Recent', 'Save', 'Autosave']] }]);
  });

  it('matches the path again on a new read when the driver pressed nothing because the menu changed', async () => {
    const { driver, pressed } = scripted([BAR], [refused('not_delivered')]);
    await pressMenuPath(driver, budget(), 1, ['File', 'Autosave']);
    expect(pressed).toHaveLength(2);
  });

  it('stops on a press that may have reached the app, a path one read matches twice, and one that never matches', async () => {
    expect(await failure(pressMenuPath(scripted([BAR], [refused('delivered_unverified')]).driver, budget(), 1, ['File', 'Autosave']))).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(await failure(pressMenuPath(scripted([BAR], []).driver, budget(), 1, ['File', /^Open/]))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(pressMenuPath(scripted([NO_AUTOSAVE], []).driver, budget(300), 1, ['File', 'Autosave']))).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('has no item') });
  });
});
