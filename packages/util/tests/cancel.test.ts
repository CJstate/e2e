/** A call whose signal aborts while it waits for a worker is dropped, input and all, rather than run for nobody. */

import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import { decodePng, NativeImage, processPng } from '../src/index.ts';
import { random } from './random.ts';
import * as reference from './reference.ts';

/** An image of seeded noise, which encodes slowly: every row is filtered and compressed with nothing to repeat. */
function noise(width: number, height: number): NativeImage {
  const next = random(7);
  const data = new Uint8Array(width * height * 4).map(() => Math.floor(next() * 256));
  return NativeImage.fromRgba(data, width, height);
}

describe('cancellation', () => {
  it("starts nothing for a signal that has already aborted, and rejects with the signal's reason", async () => {
    const png = reference.encodePng({ width: 1, height: 1, data: new Uint8Array(4) });
    const reason = new Error('stopped');
    await expect(decodePng(png, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    await expect(processPng(png, { output: 'png' }, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("drops a queued call when its signal aborts, before the calls ahead of it finish, with the signal's reason", async () => {
    // Twice as many slow calls as there are workers, so some of them are still queued or running when the last call
    // waits behind all of them.
    const image = noise(1500, 1500);
    const settled: string[] = [];
    const ahead = Array.from({ length: availableParallelism() * 2 }, () => image.encode().then(() => settled.push('ahead')));
    const controller = new AbortController();
    const reason = new Error('stopped');
    const queued = image.compare(image, { threshold: 0.1, maxDiffPixels: undefined, maxDiffPixelRatio: undefined }, { signal: controller.signal }).then(
      () => settled.push('queued ran'),
      (error: unknown) => settled.push(error === reason ? 'queued dropped' : `queued failed: ${String(error)}`),
    );
    controller.abort(reason);
    await queued;
    expect(settled).toEqual(['queued dropped']);
    await Promise.all(ahead);
  });

  it('settles as usual with a signal that never aborts', async () => {
    const png = reference.encodePng({ width: 2, height: 1, data: new Uint8Array(8).fill(255) });
    const image = await decodePng(png, { signal: new AbortController().signal });
    expect([image.width, image.height]).toEqual([2, 1]);
    expect(await processPng(png, { output: 'image' }, { signal: new AbortController().signal })).toBeInstanceOf(NativeImage);
  });
});
