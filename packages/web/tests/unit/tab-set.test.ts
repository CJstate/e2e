import { FIRST_SCREEN } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { AttemptTab } from '../../src/attempt-session.ts';
import { TabSet } from '../../src/tab-set.ts';

/** A tab whose page closes when `close` is called, as the browser closes it a turn before the session drops the tab. */
function tab() {
  let closed = false;
  const clear = vi.fn();
  const made = { page: { isClosed: () => closed }, refs: { clear } } as unknown as AttemptTab;
  return { tab: made, clear, close: () => { closed = true; } };
}

describe('TabSet', () => {
  it('makes a tab of the attempt the first when there has been none or none is open, and a tab of the app never', () => {
    const tabs = new TabSet();
    const [app, own, later, last] = [tab(), tab(), tab(), tab()];
    tabs.add(app.tab, 'app');
    expect(tabs.isFirst(app.tab)).toBe(false);
    tabs.add(own.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(own.tab);
    tabs.add(later.tab, 'attempt');
    expect(tabs.isFirst(later.tab)).toBe(false);
    for (const each of [app, own, later]) tabs.drop(each.tab);
    expect(() => tabs.named(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('no app page is open') }));
    tabs.add(last.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(last.tab);
  });

  it('gives the same first screen whether a tab of the app joined before or after the last tab closed', () => {
    for (const order of ['joined, then closed', 'closed, then joined'] as const) {
      const tabs = new TabSet();
      const [own, app] = [tab(), tab()];
      tabs.add(own.tab, 'attempt');
      if (order === 'joined, then closed') tabs.add(app.tab, 'app');
      own.close();
      tabs.drop(own.tab);
      if (order === 'closed, then joined') tabs.add(app.tab, 'app');
      expect(tabs.isFirst(app.tab), order).toBe(false);
      expect(() => tabs.named(FIRST_SCREEN), order).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' }));
    }
  });

  it('never makes a blank tab the first one, though the last tab closed before it was added', () => {
    for (const order of ['closed, not yet dropped', 'closed and dropped'] as const) {
      const tabs = new TabSet();
      const [own, blank, next] = [tab(), tab(), tab()];
      tabs.add(own.tab, 'attempt');
      own.close();
      if (order === 'closed and dropped') tabs.drop(own.tab);
      tabs.add(blank.tab, 'blank');
      tabs.drop(own.tab);
      expect(tabs.isFirst(blank.tab), order).toBe(false);
      expect(tabs.awaitingFirst, order).toBe(false);
      expect(() => tabs.named(FIRST_SCREEN), order).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' }));
      // Once the blank tab closes too, the next tab the attempt opens is the first.
      blank.close();
      tabs.drop(blank.tab);
      expect(tabs.awaitingFirst, order).toBe(true);
      tabs.add(next.tab, 'attempt');
      expect(tabs.named(FIRST_SCREEN), order).toBe(next.tab);
    }
  });

  it('tells a blank tab that had not finished opening at a mark from every other tab', () => {
    const tabs = new TabSet();
    const [own, before, app, opening, after] = [tab(), tab(), tab(), tab(), tab()];
    tabs.add(own.tab, 'attempt');
    tabs.add(before.tab, 'blank');
    tabs.finishedOpening(before.tab);
    tabs.add(opening.tab, 'blank');
    const mark = tabs.mark;
    tabs.add(app.tab, 'app');
    tabs.add(after.tab, 'blank');
    tabs.finishedOpening(opening.tab);
    tabs.finishedOpening(after.tab);
    expect([own, before, app, opening, after].map((each) => tabs.openedBlankSince(each.tab, mark))).toEqual([false, false, false, true, true]);
    // A blank tab that finished opening before a later mark counts as any other tab there.
    expect(tabs.openedBlankSince(after.tab, tabs.mark)).toBe(false);
    tabs.drop(after.tab);
    expect(tabs.openedBlankSince(after.tab, mark)).toBe(false);
  });

  it('counts a tab whose page closed as not open before it is dropped', () => {
    const tabs = new TabSet();
    const [own, next] = [tab(), tab()];
    tabs.add(own.tab, 'attempt');
    own.close();
    expect(tabs.anyOpen).toBe(false);
    expect(() => tabs.named(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    tabs.add(next.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(next.tab);
  });

  it('gives each tab one id for the attempt, and none to a tab it does not hold', () => {
    const tabs = new TabSet();
    const [first, second, third] = [tab(), tab(), tab()];
    tabs.add(first.tab, 'attempt');
    tabs.add(second.tab, 'app');
    expect([tabs.idOf(first.tab), tabs.idOf(second.tab)]).toEqual(['tab-1', 'tab-2']);
    expect(tabs.named('tab-2')).toBe(second.tab);
    tabs.drop(second.tab);
    tabs.drop(second.tab);
    expect(second.clear).toHaveBeenCalled();
    expect(tabs.has(second.tab)).toBe(false);
    expect(() => tabs.idOf(second.tab)).toThrow(expect.objectContaining({ code: 'ACTION_FAILED' }));
    // A tab that closed and an id that never named one read the same.
    for (const id of ['tab-2', 'tab-99']) {
      expect(() => tabs.named(id)).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' }));
    }
    tabs.add(third.tab, 'attempt');
    expect(tabs.idOf(third.tab)).toBe('tab-3');
    expect(tabs.open).toEqual([first.tab, third.tab]);
  });

  it('forgets every tab and the first with them', () => {
    const tabs = new TabSet();
    const [own, app, next] = [tab(), tab(), tab()];
    tabs.add(own.tab, 'attempt');
    tabs.dropAll();
    expect(own.clear).toHaveBeenCalled();
    expect(tabs.open).toEqual([]);
    // A tab of the app that joins before the attempt's next page does not hold the first place against it.
    tabs.add(app.tab, 'app');
    tabs.add(next.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(next.tab);
  });
});
