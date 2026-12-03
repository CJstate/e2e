/**
 * One `toHaveScreenshot` capture: the engine's observation pixels of the
 * viewport or the whole page at one image pixel per CSS pixel, so a
 * screenshot is the same size on every device density, cut to the subject's
 * box or the clip when there is one, the masks painted over.
 */

import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, decodePng, pngSize, processPng, type Image, type ImageBox } from '@e2e-dev/core/lib/internal/image';
import { clipOutsideViewport, describeClip, type ScreenshotRegion } from '@e2e-dev/core/lib/internal/screenshot-region';
import { cancelledError, type ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { isNodeVisible } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotTarget } from './screenshot-call.ts';

/** What one call captures. */
export interface CaptureRequest {
  readonly api: string;
  readonly target: ScreenshotTarget;
  readonly masks: readonly LocatorExpression[];
  readonly maskColor: readonly [number, number, number];
}

/** One capture, or why there is none yet. */
export type Capture = { readonly image: Image } | { readonly missing: string };

/** What `withinWindow` returns for image work the read window closed on. */
export const PAST_WINDOW: unique symbol = Symbol('past the read window');

/**
 * Runs native image work the way an engine read runs: on the read window's
 * time from now (`reads.timeoutMs()`). Work that waited behind other
 * screenshots on the addon's pool can answer long after the matcher's
 * timeout, and a match that late is not a pass, so the window closing first
 * returns `PAST_WINDOW` and the poll goes on to its timeout. `signal`
 * aborting fails the work as itself.
 */
export async function withinWindow<T>(reads: ReadWindow, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof PAST_WINDOW> {
  // An E2EError, so the image module's wait rejects with this very reason; its identity tells it from the caller's cancellation, and it never leaves this function.
  const closed = cancelledError();
  const window = new AbortController();
  const timer = setTimeout(() => window.abort(closed), reads.timeoutMs());
  try {
    return await work(AbortSignal.any([signal, window.signal]));
  } catch (error) {
    if (error === closed) return PAST_WINDOW;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Why a capture whose image work the read window closed on has no image. */
const PROCESSING_PAST_WINDOW = 'processing the last screenshot ran past the timeout';

/** What one capture keeps: the viewport or the whole page, cut to a box when there is one. */
interface Cut {
  readonly fullPage: boolean;
  readonly keep: Keep | undefined;
}

/** A box to cut, in the image's CSS pixels, and what a box with nothing in the image comes to. */
interface Keep {
  readonly box: ImageBox;
  /** What a box with nothing in an image of `size` (in CSS pixels) comes to. */
  outside(size: { readonly width: number; readonly height: number }): Capture;
}

/**
 * Captures for one call. A locator's match is scrolled into view once, the
 * first time it is found; a match that is not there yet is a capture still
 * missing, so the call's poll keeps waiting and fails as an assertion. A
 * capture the deadline cut short throws, and the poll judges it as it judges
 * any read it cut off. `signal` ends the wait for the native decode and
 * resample, which also ends with the read window (`withinWindow`).
 */
export function screenshotCapturer(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, signal: AbortSignal): () => Promise<Capture> {
  const state = { scrolled: !context.engine.session.actions.has('scrollIntoView') };
  return () => captureOnce(context, request, reads, signal, state);
}

/** One capture; `state.scrolled` records that a locator's match was scrolled into view. */
async function captureOnce(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, signal: AbortSignal, state: { scrolled: boolean }): Promise<Capture> {
  const { engine } = context;
  const { target } = request;
  const cut = target.kind === 'locator' ? await matchCut(context, target.expression, reads, state) : regionCut(request.api, target.region);
  if ('missing' in cut) return cut;
  const observation = await reads.read((timeoutMs) => engine.session.observe(engine.readOperation(timeoutMs), {
    pixels: true,
    comparable: true,
    ...(cut.fullPage ? { fullPage: true } : {}),
  }));
  if (observation.kind === 'semantic' && observation.pixelsWithheld !== undefined) {
    throw new ConfigurationError('POLICY_DENIED', `${request.api} could not prove every secure field on screen was masked, so the screenshot is not kept`);
  }
  const { pixels } = observation;
  if (pixels === undefined) return { missing: 'the engine returned no screenshot' };
  const scale = pixels.scale > 0 ? pixels.scale : 1;
  const raw = pngSize(pixels.data);
  // Bytes that are not a PNG fail as the decoder says so.
  if (raw === undefined) {
    const image = await withinWindow(reads, signal, (bounded) => decodePng(pixels.data, bounded));
    return image === PAST_WINDOW ? { missing: PROCESSING_PAST_WINDOW } : { image };
  }
  const size = { width: Math.max(1, Math.round(raw.width / scale)), height: Math.max(1, Math.round(raw.height / scale)) };
  // How far the page is scrolled on a full page: where the viewport, and every node rect, sits in the image.
  const scroll = pixels.scroll ?? { x: 0, y: 0 };
  let crop: ImageBox | undefined;
  if (cut.keep !== undefined) {
    crop = clipBox(size, cut.keep.box);
    if (crop === undefined) {
      // A header with a broken image after it fails as the decoder says so, not as a box outside the image.
      const checked = await withinWindow(reads, signal, (bounded) => decodePng(pixels.data, bounded));
      return checked === PAST_WINDOW ? { missing: PROCESSING_PAST_WINDOW } : cut.keep.outside(size);
    }
  }
  const corner = crop ?? { x: 0, y: 0 };
  const boxes: ImageBox[] = [];
  for (const mask of request.masks) {
    for (const node of await engine.readAllNow(mask, reads)) {
      if (isNodeVisible(node) && node.rect !== undefined) boxes.push({ ...node.rect, x: node.rect.x + scroll.x - corner.x, y: node.rect.y + scroll.y - corner.y });
    }
  }
  // One native call: decode, resample to one image pixel per viewport pixel, cut, paint.
  const image = await withinWindow(reads, signal, (bounded) => processPng(pixels.data, {
    resize: size,
    ...(crop === undefined ? {} : { crop }),
    ...(boxes.length === 0 ? {} : { fill: { boxes, color: request.maskColor } }),
    output: 'image',
  }, bounded));
  return image === PAST_WINDOW ? { missing: PROCESSING_PAST_WINDOW } : { image };
}

/**
 * The cut of a region of the screen. A clip with nothing of the viewport
 * inside it fails at once, since the viewport does not grow while the call
 * waits; one past the end of a page is missing, since the page may still.
 */
function regionCut(api: string, { fullPage, clip }: ScreenshotRegion): Cut {
  if (clip === undefined) return { fullPage, keep: undefined };
  return {
    fullPage,
    keep: {
      box: clip,
      outside: (size) => {
        if (!fullPage) throw clipOutsideViewport(api, clip, size);
        return { missing: `clip ${describeClip(clip)} is outside the ${size.width}x${size.height} page` };
      },
    },
  };
}

/** The cut of a locator's one match, scrolled into view the first time it is found; `missing` while it is not there or not visible. */
async function matchCut(context: ScreenContext, expression: LocatorExpression, reads: ReadWindow, state: { scrolled: boolean }): Promise<Cut | { readonly missing: string }> {
  const { engine } = context;
  const shown = describeExpression(expression);
  let { node } = await engine.tryRead(expression, reads);
  if (node !== null && !state.scrolled) {
    try {
      await engine.performUntil(expression, { kind: 'scrollIntoView' }, reads.deadline);
    } catch (cause) {
      if (!isE2EError(cause) || cause.code !== 'LOCATOR_NOT_FOUND') throw cause;
    }
    state.scrolled = true;
    ({ node } = await engine.tryRead(expression, reads));
  }
  if (node === null) return { missing: `no node matches ${shown}` };
  if (!isNodeVisible(node) || node.rect === undefined) return { missing: `${shown} is not visible` };
  return { fullPage: false, keep: { box: node.rect, outside: () => ({ missing: `${shown} is outside the viewport` }) } };
}
