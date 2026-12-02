/** Shared fixtures for the file store's tests: one test's step, its recording, and a store in a temp directory. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import type { ActionTrace, TraceProvenance } from '@e2e-dev/core/lib/cache/trace';

export const KEY = 'a'.repeat(64);
/** What a lock file holds: its holder's token. */
export const LOCK_TOKEN = 'c'.repeat(32);
export const OTHER_KEY = 'b'.repeat(64);
export const TEST_ID = 'tests/settings.e2e.ts::settings::upgrades%20the%20plan';
export const NAME = 'settings-upgrades-the-plan';
export const INSTRUCTION = 'upgrade the plan to {tier}';
const PARAMS = { tier: 'Pro' };

/** The step the recordings here are for, on `targetId`. */
export function step(targetId = 'web', overrides: Partial<TraceProvenance> = {}): TraceProvenance {
  return {
    testId: TEST_ID,
    targetId,
    instructionDigest: instructionDigest(INSTRUCTION),
    paramsDigest: paramsDigest(PARAMS),
    callIndex: 0,
    agent: 'default',
    instruction: INSTRUCTION,
    params: PARAMS,
    ...overrides,
  };
}

/** A recording of `step(targetId)`. */
export function payload(targetId = 'web', overrides: Partial<ActionTrace> = {}): ActionTrace {
  return {
    actions: [
      { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade', within: 'Plan' } },
      { name: 'type', summary: 'type "Pro" into textbox "Tier"', target: { role: 'textbox', name: 'Tier' }, value: 'Pro' },
      { name: 'pressKey', summary: 'press "Enter" on the focused field', key: 'Enter' },
      { name: 'back', summary: 'navigate back' },
    ],
    executor: { name: 'example-agent', version: '1' },
    recordedFor: step(targetId),
    summary: 'upgraded the plan',
    startPath: '/settings',
    endPath: '/settings',
    endAnchors: [{ role: 'status', text: 'Plan: Pro' }],
    goneAnchors: [{ role: 'button', name: 'Upgrade', position: { index: 0, of: 2 } }],
    endWaitMs: 11_234,
    ...overrides,
  };
}

/** Temp dirs `makeStore` creates; `removeStores` deletes them, so a run leaves nothing behind. */
const tempDirs: string[] = [];

/** Deletes every store `makeStore` made; call it after each test. */
export async function removeStores(): Promise<void> {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

/** A file store in a new temp directory. */
export async function makeStore(options: { maxBytes?: number; writable?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-trace-cache-'));
  tempDirs.push(directory);
  return {
    directory,
    store: new FileCacheStore({
      directory,
      maxBytes: options.maxBytes ?? MAX_CACHE_WIRE_BYTES,
      writable: options.writable ?? true,
    }),
  };
}

export const yamlPath = (directory: string, name = NAME) => path.join(directory, `${name}.yml`);
export const lockPath = (directory: string, name = NAME) => path.join(directory, `${name}.lock.json`);
