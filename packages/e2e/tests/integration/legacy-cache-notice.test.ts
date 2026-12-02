/** A run says once when the cache directory still holds entries an older e2e wrote, which no run reads. */

import { describe, expect, it } from 'vitest';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { runProject } from '../helpers/run-project.ts';
import type { E2EConfig } from '../../src/index.ts';

const TEST = `import { test } from 'e2e';

test('opens the app', async ({ app }) => {
  await app.open('/');
});
`;

/** Two entries in the layout before recordings were kept per test, and a file of the user's own. */
const FILES = {
  'tests/app.e2e.ts': TEST,
  [`.e2e/cache/${'a'.repeat(64)}.json`]: '{}',
  [`.e2e/cache/${'b'.repeat(64)}.json`]: '{}',
  '.e2e/cache/notes.json': '{}',
};

/** The run's notices about itself, from a run of `files` under `config`. */
async function runNotices(files: Readonly<Record<string, string>>, config: Partial<E2EConfig>): Promise<string[]> {
  const notices: string[] = [];
  const { outcome, project } = await runProject(files, {
    appUrl: FAKE_APP_URL,
    config,
    runOptions: { onEvent: (event) => { if (event.type === 'notice' && event.target === 'run') notices.push(event.message); } },
  });
  try {
    expect(outcome.status).toBe('passed');
    return notices;
  } finally {
    project.cleanup();
  }
}

describe('old replay cache entries', () => {
  it('are named once, with how to record them again', async () => {
    const notices = await runNotices(FILES, engineConfig(createFakeEngine().engine));
    expect(notices).toEqual([
      '.e2e/cache holds 2 files in the replay cache format of an older e2e, one <key>.json per entry, which no run reads, so the steps recorded there run live; run e2e cache clear, then record them again in a read-write run with strict cache off (clear deletes the new recordings too)',
    ]);
  }, 60_000);

  it('are not named when the cache is off, or when there are none', async () => {
    expect(await runNotices(FILES, { ...engineConfig(createFakeEngine().engine), cache: 'off' })).toEqual([]);
    expect(await runNotices({ 'tests/app.e2e.ts': TEST }, engineConfig(createFakeEngine().engine))).toEqual([]);
  }, 60_000);
});
