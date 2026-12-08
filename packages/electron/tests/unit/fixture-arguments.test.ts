import type { EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { createElectronFixture } from '../../src/electron.ts';
import type { ElectronSurface } from '../../src/surface.ts';

/** A context whose fixtures are the plain objects given: the checks under test run before any timeout would. */
function plainContext(): EngineFixtureContext {
  const signal = new AbortController().signal;
  return {
    timeouts: { test: 30_000, action: 5_000, assertion: 5_000 },
    signal,
    operation: (timeoutMs?: number) => ({ signal, timeoutMs: timeoutMs ?? 5_000, runId: 'run', attemptId: 'attempt', origin: 'test' }) as OperationContext,
    expectable: <T extends object>(target: T) => target,
    fixture: <T extends object>(_name: string, surface: T) => surface,
  } as unknown as EngineFixtureContext;
}

/** The fixture over a surface that records the native and menu calls it is asked for, which the checks run before on every OS. */
function fixture() {
  const surface = { pressKey: vi.fn((_key: string) => Promise.resolve()), pressNativeKey: vi.fn((_key: string) => Promise.resolve()), clickMenu: vi.fn(() => Promise.resolve()) };
  return { surface, electron: createElectronFixture(surface as unknown as ElectronSurface, plainContext()) };
}

describe('electron.keyboard.press({ native })', () => {
  it('presses natively only for true, and refuses anything but a boolean before any press', async () => {
    const { surface, electron } = fixture();
    await electron.keyboard.press('a', { native: true });
    await electron.keyboard.press('b');
    expect(surface.pressNativeKey).toHaveBeenCalledTimes(1);
    expect(surface.pressNativeKey.mock.calls[0]?.[0]).toBe('a');
    expect(surface.pressKey).toHaveBeenCalledTimes(1);
    expect(surface.pressKey.mock.calls[0]?.[0]).toBe('b');
    await expect(electron.keyboard.press('a', { native: 'true' as unknown as boolean })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('takes a boolean') });
    expect(surface.pressNativeKey).toHaveBeenCalledTimes(1);
    expect(surface.pressKey).toHaveBeenCalledTimes(1);
  });
});

describe('electron.menu.click(path)', () => {
  it('takes a non-empty path of strings and RegExps, and refuses any other before it reads the menu', async () => {
    const { surface, electron } = fixture();
    await electron.menu.click(['File', /^Save/]);
    expect(surface.clickMenu).toHaveBeenCalledTimes(1);
    // A hole reads as undefined, which `every` alone would skip.
    const holed: string[] = [];
    holed[1] = 'Save';
    for (const path of [[], 'File', ['File', 1], holed, [undefined]] as unknown as string[][]) {
      await expect(electron.menu.click(path), JSON.stringify(path)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining("the item's path") });
    }
    expect(surface.clickMenu).toHaveBeenCalledTimes(1);
  });
});
