/**
 * The tabs of one attempt, in the order they opened: which one is first
 * (`FIRST_SCREEN`, where the test's `screen` goes), and the id each has as a
 * screen of the engine contract. Which one is shown is the session binding's
 * page, so `AttemptSession` keeps it. `@e2e-dev/bidi` keeps the same rules
 * in its own `tab-set.ts`.
 */

import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { AttemptTab } from './attempt-session.ts';
import { invalidState } from './support.ts';
import { NO_PAGE_OPEN } from './tab-target.ts';

/** Who opened a tab: the attempt (its own page, `newTab`), the attempt behind the others (`blank`, for `screens.open`), or the app (`window.open`, a link with a target). */
export type TabOrigin = 'attempt' | 'blank' | 'app';

/** The failure of a call that names a tab that closed, or an id that names none: the two read the same once a tab is forgotten. */
export function closedScreen(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

export class TabSet {
  private list: AttemptTab[] = [];
  private readonly ids = new Map<AttemptTab, string>();
  private readonly byId = new Map<string, AttemptTab>();
  /** Counts the tabs of the attempt, so an id is never given twice in it. */
  private ordinal = 0;
  /** Kept once it has closed, so a call naming it fails instead of reading another tab. */
  private first: AttemptTab | undefined;
  /** Counts the tabs added and the blank tabs that finished opening: the clock `mark` reads. */
  private changes = 0;
  /** The tabs `screens.open` opened, with the `changes` count when each finished opening, or `Infinity` while it opens. */
  private readonly blank = new Map<AttemptTab, number>();

  /** The tabs whose close has not been read yet, in the order they opened. */
  get open(): readonly AttemptTab[] {
    return this.list;
  }

  /** Whether any tab has a page that is still open: a page can close a turn before its tab is dropped. */
  get anyOpen(): boolean {
    return this.list.some((tab) => !tab.page.isClosed());
  }

  /**
   * Takes a tab that opened. One the attempt opened is the first when there
   * has been none, or none is open, whatever closed before it. One the app
   * opened never is: whether it opened before or after the last tab closed
   * is the browser's event order, which decides nothing here.
   * Nor is a `blank` one, which `screens.open` opened behind the others:
   * the tab it opened behind can close while it opens.
   */
  add(tab: AttemptTab, origin: TabOrigin): void {
    if (origin === 'attempt' && this.awaitingFirst) this.first = tab;
    this.ordinal += 1;
    this.changes += 1;
    if (origin === 'blank') this.blank.set(tab, Number.POSITIVE_INFINITY);
    const id = `tab-${String(this.ordinal)}`;
    this.ids.set(tab, id);
    this.byId.set(id, tab);
    this.list.push(tab);
  }

  /** Forgets a tab that closed, with the nodes read on it. */
  drop(tab: AttemptTab): void {
    tab.refs.clear();
    const id = this.ids.get(tab);
    if (id === undefined) return;
    this.ids.delete(tab);
    this.byId.delete(id);
    this.blank.delete(tab);
    this.list.splice(this.list.indexOf(tab), 1);
  }

  /** Forgets every tab, and with them the first: the next one the attempt opens is the first. */
  dropAll(): void {
    for (const tab of this.list) tab.refs.clear();
    this.list = [];
    this.ids.clear();
    this.byId.clear();
    this.blank.clear();
    this.first = undefined;
  }

  /** Whether the next tab the attempt opens is the first: there has been none since the last start, or none is open. */
  get awaitingFirst(): boolean {
    return this.first === undefined || !this.anyOpen;
  }

  /** Records that a blank tab finished opening: `screens.open` is about to answer with it. */
  finishedOpening(tab: AttemptTab): void {
    if (!this.blank.has(tab)) return;
    this.changes += 1;
    this.blank.set(tab, this.changes);
  }

  /** The point in the attempt's tab changes that `openedBlankSince` compares with. */
  get mark(): number {
    return this.changes;
  }

  /** Whether `tab` is a blank tab that had not finished opening when `mark` was read. */
  openedBlankSince(tab: AttemptTab, mark: number): boolean {
    return (this.blank.get(tab) ?? 0) > mark;
  }

  /**
   * The tab a screen id names, `FIRST_SCREEN` among them. A tab that closed
   * is never answered with another. With no tab open the first one is not
   * lost: the next one the attempt opens takes its place.
   */
  named(screen: string): AttemptTab {
    if (screen === FIRST_SCREEN && this.awaitingFirst) throw invalidState(NO_PAGE_OPEN);
    const tab = screen === FIRST_SCREEN ? this.first : this.byId.get(screen);
    if (tab === undefined || !this.ids.has(tab)) throw closedScreen(screen);
    return tab;
  }

  has(tab: AttemptTab): boolean {
    return this.ids.has(tab);
  }

  /** The id an open tab has as a screen. */
  idOf(tab: AttemptTab): string {
    const id = this.ids.get(tab);
    if (id === undefined) throw new TestError('ACTION_FAILED', 'the tab has closed');
    return id;
  }

  isFirst(tab: AttemptTab): boolean {
    return this.first === tab;
  }
}
