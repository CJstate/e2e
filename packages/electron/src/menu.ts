/**
 * `electron.menu`: the app's menu bar as the desktop driver reads it on
 * macOS, and the path of labels `electron.menu.click()` names, matched
 * against it.
 */

import type { RawMenuItem } from './desktop-driver.ts';
import type { ElectronMenuItem } from './fixtures.ts';

/** The menu bar as a test reads it. */
export function menuItems(raw: readonly RawMenuItem[]): ElectronMenuItem[] {
  return raw.map((item) => ({
    label: item.title,
    enabled: item.enabled,
    checked: item.checked,
    ...(item.shortcut === undefined ? {} : { shortcut: item.shortcut }),
    ...(item.submenu === undefined ? {} : { submenu: menuItems(item.submenu) }),
  }));
}

/**
 * What a path matched: the exact labels to press, with the labels of every
 * item at each level of the read they were chosen on, or why it matched no
 * single item that runs something.
 */
export type MenuMatch =
  | { readonly kind: 'item'; readonly labels: string[]; readonly titles: string[][] }
  /** Nothing to press yet: the item is missing, disabled, or opens a submenu. A later read may differ. */
  | { readonly kind: 'none'; readonly reason: string }
  /** A level that matched more than one item: the test must name one. */
  | { readonly kind: 'ambiguous'; readonly reason: string };

function matches(label: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string') return label === pattern;
  // A global or sticky RegExp keeps `lastIndex` between tests: a copy, with every flag, starts from 0 every time.
  return new RegExp(pattern).test(label);
}

function quoted(path: readonly string[]): string {
  return path.map((label) => JSON.stringify(label)).join(' > ');
}

/**
 * Matches a path, one string (exact) or RegExp per level from the menu bar
 * down, against the menu bar. The item it ends on must be enabled and run
 * something rather than open a submenu.
 */
export function matchMenuPath(items: readonly RawMenuItem[], path: readonly (string | RegExp)[]): MenuMatch {
  const labels: string[] = [];
  const titles: string[][] = [];
  let level: readonly RawMenuItem[] = items;
  for (const [index, pattern] of path.entries()) {
    titles.push(level.map((item) => item.title));
    const found = level.filter((item) => matches(item.title, pattern));
    const shown = quoted([...labels, String(pattern)]);
    if (found.length > 1) return { kind: 'ambiguous', reason: `${shown} matches ${found.length} items (${found.map((item) => JSON.stringify(item.title)).join(', ')}): name one exactly` };
    const [item] = found;
    if (item === undefined) return { kind: 'none', reason: `the menu has no item ${shown}` };
    labels.push(item.title);
    const last = index === path.length - 1;
    if (!last && item.submenu === undefined) return { kind: 'none', reason: `${quoted(labels)} opens no submenu` };
    if (last && item.submenu !== undefined) return { kind: 'none', reason: `${quoted(labels)} opens a submenu: name an item in it` };
    if (last && !item.enabled) return { kind: 'none', reason: `${quoted(labels)} is disabled` };
    level = item.submenu ?? [];
  }
  return { kind: 'item', labels, titles };
}
