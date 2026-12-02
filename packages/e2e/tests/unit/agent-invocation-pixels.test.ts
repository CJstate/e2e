/** A judgment's wait for the model-sized pixels ends at its own deadline, not only at the attempt's cancellation. */

import { describe, expect, it, vi } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { WorkerModels } from '@e2e-dev/core/lib/run/worker-models';
import { processPng } from '@e2e-dev/util';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

// The addon's own call, under core's image module, so the module's wait is what the test holds to its deadline.
vi.mock('@e2e-dev/util', { spy: true });

/** An engine whose screenshot is too large for the model, so a judgment that looks at it resizes it first. */
const largeScreen = defineEngine({
  name: 'fake',
  version: '1',
  spiVersion: 1,
  observe: async (_context, options) =>
    snapshot(
      [{ ref: { id: 'n1', revision: '' }, role: 'text', name: 'Ready' }],
      options?.pixels === true
        ? { pixels: { data: new Uint8Array(8), mediaType: 'image/png', width: 2000, height: 1000, scale: 1 }, maskedRegionCount: 0 }
        : {},
    ),
});

/** The `agent` fixture of a real fixture graph on `largeScreen`, its attempt ending when `signal` aborts. */
function agentFor(signal: AbortSignal) {
  const model = installFakeModel(() => judgment(true, 'Ready is shown'));
  const config = resolveConfig(
    { targets: [{ name: 'fake', platform: 'custom', engine: largeScreen }], cache: 'off', agents: { default: { model } } },
    { projectRoot: process.cwd(), env: {} },
  );
  const steps = new StepRecorder('attempt');
  const { fixtures } = createFixtures({
    config,
    target: config.targets[0]!,
    session: createEngineSession({ engine: largeScreen, targetName: 'fake' }),
    steps,
    budget: new AttemptBudget(signal, new Deadline(60_000)),
    runId: 'run',
    attemptId: 'attempt',
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: [], index: 0, signal, memory: new Map() },
    artifacts: { dir: '/tmp', register: () => 'artifact', link: () => 'artifact' },
    priorSteps: () => steps.completed(),
    agentContext: undefined,
    saveSession: undefined,
    models: new WorkerModels(() => {}),
  });
  return fixtures.agent;
}

describe('agent.assert with vision', () => {
  it('fails with STEP_TIMEOUT at its deadline while the resize has not answered', async () => {
    // The resize runs on the addon's pool and never answers.
    vi.mocked(processPng).mockImplementationOnce((() => new Promise(() => undefined)) as unknown as typeof processPng);
    const agent = agentFor(new AbortController().signal);
    await expect(agent.assert('the screen says Ready', { vision: true, timeout: 50 })).rejects.toMatchObject({
      code: 'STEP_TIMEOUT',
      message: expect.stringContaining('agent.assert exceeded its 50 ms timeout'),
    });
    expect(processPng).toHaveBeenCalledOnce();
    expect(fakeCalls).toHaveLength(0);
  });

  it("ends with the attempt's cancellation when that comes first", async () => {
    const attempt = new AbortController();
    vi.mocked(processPng).mockImplementationOnce((() => {
      setImmediate(() => attempt.abort());
      return new Promise(() => undefined);
    }) as unknown as typeof processPng);
    const agent = agentFor(attempt.signal);
    await expect(agent.assert('the screen says Ready', { vision: true, timeout: 60_000 })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fakeCalls).toHaveLength(0);
  });
});
