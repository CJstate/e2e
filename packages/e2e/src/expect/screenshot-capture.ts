/**
 * One `toHaveScreenshot` capture: the engine's observation pixels at one
 * image pixel per viewport pixel, so a screenshot is the same size on every
 * device density, cut to the subject's box when there is one, the masks
 * painted over.
 */

import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, decodePng, pngSize, processPng, type Image, type ImageBox } from '@e2e-dev/core/lib/internal/image';
import type { ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { isNodeVisible } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';

/** What one call captures. */
export interface CaptureRequest {
  readonly api: string;
  /** The locator whose box is kept; undefined keeps the whole screen. */
  readonly subject: LocatorExpression | undefined;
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
  // An E2EError, so the image module's wait rejects with this very reason, which tells it from a cancellation.
  const closed = new InfrastructureError('OPERATION_TIMEOUT', 'the image work ran past the read window');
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

/**
 * Captures for one call. The subject is scrolled into view once, the first
 * time it is found; a subject that is not there yet is a capture still
 * missing, so the call's poll keeps waiting and fails as an assertion. A
 * capture the deadline cut short throws, and the poll judges it as it judges
 * any read it cut off. `signal` ends the wait for the native decode and
 * resample, which also ends with the read window (`withinWindow`).
 */
export function screenshotCapturer(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, signal: AbortSignal): () => Promise<Capture> {
  const state = { scrolled: !context.engine.session.actions.has('scrollIntoView') };
  return () => captureOnce(context, request, reads, signal, state);
}

/** One capture; `state.scrolled` records that the subject was scrolled into view. */
async function captureOnce(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, signal: AbortSignal, state: { scrolled: boolean }): Promise<Capture> {
  const { engine } = context;
  const shown = request.subject === undefined ? 'screen' : describeExpression(request.subject);
  let box: ImageBox | undefined;
  if (request.subject !== undefined) {
    let { node } = await engine.tryRead(request.subject, reads);
    if (node !== null && !state.scrolled) {
      try {
        await engine.performUntil(request.subject, { kind: 'scrollIntoView' }, reads.deadline);
      } catch (cause) {
        if (!isE2EError(cause) || cause.code !== 'LOCATOR_NOT_FOUND') throw cause;
      }
      state.scrolled = true;
      ({ node } = await engine.tryRead(request.subject, reads));
    }
    if (node === null) return { missing: `no node matches ${shown}` };
    if (!isNodeVisible(node) || node.rect === undefined) return { missing: `${shown} is not visible` };
    box = node.rect;
  }
  const observation = await reads.read((timeoutMs) => engine.session.observe(engine.readOperation(timeoutMs), { pixels: true, comparable: true }));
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
  let crop: ImageBox | undefined;
  if (box !== undefined) {
    crop = clipBox(size, box);
    if (crop === undefined) {
      // A header with a broken image after it fails as the decoder says so, not as a locator off screen.
      const checked = await withinWindow(reads, signal, (bounded) => decodePng(pixels.data, bounded));
      return { missing: checked === PAST_WINDOW ? PROCESSING_PAST_WINDOW : `${shown} is outside the viewport` };
    }
  }
  const origin = crop ?? { x: 0, y: 0 };
  const boxes: ImageBox[] = [];
  for (const mask of request.masks) {
    for (const node of await engine.readAllNow(mask, reads)) {
      if (isNodeVisible(node) && node.rect !== undefined) boxes.push({ ...node.rect, x: node.rect.x - origin.x, y: node.rect.y - origin.y });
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
