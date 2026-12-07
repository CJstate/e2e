import { describe, expect, it } from 'vitest';
import type { RawMenuItem } from '../../src/desktop-driver.ts';
import { matchMenuPath, menuItems } from '../../src/menu.ts';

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
