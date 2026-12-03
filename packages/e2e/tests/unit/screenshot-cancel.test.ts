/**
 * `toHaveScreenshot` decodes, resamples, compares, and encodes on the addon's
 * pool, work that cannot be stopped once it starts. An attempt cancelled
 * while it runs ends the step as cancelled, not as what the work answers
 * later, and an encode it outlives must not leave the file behind. Work that
 * answers after the matcher's timeout is not a pass either.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { encodeRgbaPng } from '../helpers/rgba-png.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { decodePng, NativeImage, processPng } from '@e2e-dev/util';

// The addon's own calls, under core's image module, so the module's wait is what cancellation has to end.
vi.mock('@e2e-dev/util', { spy: true });

const VIEWPORT = { width: 2560, height: 1440 };
const ROOT: SemanticNode = { ref: { id: 'root', revision: '' }, role: 'document' };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e2e-screenshot-cancel-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Every file under `root`, relative to it. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

/** The path a test named `shot` keeps its `home` screenshot at, under `project`. */
function storedFile(project: string): string {
  return path.join(project, 'tests', 'shot.e2e.ts-snapshots', 'home-fake.png');
}

/** A screen that shows `png` and keeps screenshots under `dir`, its attempt ending when `signal` aborts. */
function screenFor(png: Uint8Array, signal: AbortSignal, ci: boolean): ReturnType<typeof screenOver>['screen'] {
  const project = path.join(dir, 'project');
  const artifacts = path.join(dir, 'artifacts');
  const { screen } = screenOver({
    locate: (expression) => resolveExpression(expression, [ROOT]),
    observe: () => {
      return snapshot([ROOT], { viewport: VIEWPORT, pixels: { data: png, mediaType: 'image/png', width: VIEWPORT.width, height: VIEWPORT.height, scale: 1 } });
    },
    timeoutMs: 5_000,
    signal,
    screenshots: {
      projectRoot: project,
      directory: path.dirname(storedFile(project)),
      suffix: '-fake',
      titlePath: ['shot'],
      update: false,
      ci,
      written: new WrittenScreenshots(path.join(dir, 'results')),
      artifacts: { dir: artifacts, register: (_kind, relativePath) => relativePath, link: (url) => url },
    },
  });
  return screen;
}

describe('toHaveScreenshot cancelled while it encodes', () => {
  it.each([
    ['writes no stored screenshot', false],
    ['attaches nothing in CI', true],
  ])('%s', async (_title, ci) => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    const controller = new AbortController();
    const encode = vi.spyOn(NativeImage.prototype, 'encode');
    encode.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort();
      return png;
    });
    const screen = screenFor(png, controller.signal, ci);
    await expect(expectFixture(screen).toHaveScreenshot('home')).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(encode).toHaveBeenCalledOnce();
    expect([dir].flatMap(filesUnder)).toEqual([]);
  });
});

describe('toHaveScreenshot cancelled while the addon works', () => {
  /** A call that never answers and cancels the attempt once it has started. */
  function hangAndCancel(controller: AbortController): () => Promise<never> {
    return () => {
      setImmediate(() => controller.abort());
      return new Promise<never>(() => undefined);
    };
  }

  it.each([
    // A cancelled read of a good stored screenshot must not report it as a broken PNG to delete.
    ['decoding the stored screenshot', true, (controller: AbortController) => vi.mocked(decodePng).mockImplementationOnce(hangAndCancel(controller))],
    ['resampling the capture', false, (controller: AbortController) => vi.mocked(processPng).mockImplementationOnce(hangAndCancel(controller))],
    ['comparing the capture', true, (controller: AbortController) => vi.spyOn(NativeImage.prototype, 'compare').mockImplementationOnce(hangAndCancel(controller))],
  ])('ends as cancelled while %s', async (_title, stored, hang) => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    const controller = new AbortController();
    const file = storedFile(path.join(dir, 'project'));
    if (stored) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, png);
    }
    const call = hang(controller);
    const screen = screenFor(png, controller.signal, false);
    await expect(expectFixture(screen).toHaveScreenshot('home')).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(call).toHaveBeenCalledOnce();
    // The stored screenshot is kept as it was, and nothing is written or attached beside it.
    expect([dir].flatMap(filesUnder)).toEqual(stored ? [path.relative(dir, file)] : []);
    if (stored) expect(readFileSync(file)).toEqual(Buffer.from(png));
  });
});

describe('toHaveScreenshot whose image work answers after its timeout', () => {
  // Long enough that decoding and resampling a real capture finishes on a loaded machine, so only the work a test delays is late.
  const TIMEOUT = 1_500;
  /** When delayed work answers: well past the read window, which is the timeout plus the slowest read. */
  const LATE = 4_000;

  /** A stored screenshot of `png` under the project, and a screen that shows `png` too. */
  function storedScreen(png: Uint8Array): ReturnType<typeof screenFor> {
    const file = storedFile(path.join(dir, 'project'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, png);
    return screenFor(png, new AbortController().signal, false);
  }

  it('fails a match the comparison returns after the timeout, which a later answer must not turn into a pass', async () => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    // The comparison waits behind other screenshots on the addon's pool and answers "match" well after the timeout.
    const compare = vi.spyOn(NativeImage.prototype, 'compare').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ kind: 'match', diffPixels: 0 }), LATE)),
    );
    const screen = storedScreen(png);
    await expect(expectFixture(screen).toHaveScreenshot('home', { timeout: TIMEOUT })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('comparing the last screenshot ran past the timeout'),
    });
    expect(compare).toHaveBeenCalledOnce();
  });

  it('fails as out of time when resampling the capture never answers', async () => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    vi.mocked(processPng).mockImplementationOnce(() => new Promise<never>(() => undefined));
    const screen = storedScreen(png);
    await expect(expectFixture(screen).toHaveScreenshot('home', { timeout: 100 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('processing the last screenshot ran past the timeout'),
    });
  });

  it('says a later comparison ran past the timeout when it fails on an earlier mismatch', async () => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    vi.spyOn(NativeImage.prototype, 'compare')
      .mockImplementationOnce(() => Promise.resolve({ kind: 'pixels', diffPixels: 7, ratio: 0.0001 }))
      .mockImplementation(() => new Promise<never>(() => undefined));
    const screen = storedScreen(png);
    const failed = expectFixture(screen).toHaveScreenshot('home', { timeout: TIMEOUT });
    await expect(failed).rejects.toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('7 pixels') });
    await expect(failed).rejects.toMatchObject({ message: expect.stringContaining('comparing a later screenshot ran past the timeout') });
  });

  it('says the comparison of the last two screenshots ran past the timeout when the screen did not settle', async () => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    // The screen differs once, then every comparison waits behind other screenshots; the one the failure's own diff makes still answers.
    vi.spyOn(NativeImage.prototype, 'compare')
      .mockImplementationOnce(() => Promise.resolve({ kind: 'pixels', diffPixels: 7, ratio: 0.0001 }))
      .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ kind: 'pixels', diffPixels: 7, ratio: 0.0001 }), LATE)));
    const screen = screenFor(png, new AbortController().signal, false);
    const failed = expectFixture(screen).toHaveScreenshot('home', { timeout: TIMEOUT });
    await expect(failed).rejects.toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('never held still') });
    await expect(failed).rejects.toMatchObject({ message: expect.stringContaining('comparing the last two screenshots ran past the timeout, so whether they were the same is not known') });
  });

  it('fails .not as out of time when the comparison never answers, rather than waiting on it', async () => {
    const png = encodeRgbaPng({ ...VIEWPORT, data: new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(200) });
    vi.spyOn(NativeImage.prototype, 'compare').mockImplementation(() => new Promise<never>(() => undefined));
    const screen = storedScreen(png);
    await expect(expectFixture(screen).not.toHaveScreenshot('home', { timeout: TIMEOUT })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('comparing the last screenshot ran past the timeout'),
    });
  });
});
