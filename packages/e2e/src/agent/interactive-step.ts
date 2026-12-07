/**
 * An agent step driven from outside the model loop. A dev-loop host
 * (`e2e mcp`) opens one, runs bodies against its context (observations,
 * grammar actions, project tools) one at a time for as long as the session
 * lasts, and ends it when the session closes. The step is dispatched like any
 * `agent.act()`: it is recorded on the attempt, runs under the step clock and
 * the attempt's cancellation, fills secrets under the same authorization, and
 * hard-stops the same way; only the brain is the host instead of a model.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResolvedAgentConfig } from '@e2e-dev/core/lib/config/agent';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import type { AgentParams } from '@e2e-dev/core/lib/types';
import { dispatchAgentStep, type DispatchAgent } from '@e2e-dev/core/lib/agent/act';
import { validateParams } from '@e2e-dev/core/lib/agent/act-validation';
import type { StepExecutor, StepExecutorContext, StepVerdict } from '@e2e-dev/core/lib/agent/executor';
import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';

/** Action and model-call budgets a host-driven step never reaches; the timeout is the real bound. */
const UNBOUNDED = 1_000_000;

export interface InteractiveStepOptions {
  /** What the step records as its instruction. */
  readonly instruction: string;
  /** Step parameters; a `Secret` value declares a credential the step may fill. */
  readonly params?: AgentParams | undefined;
  /** How long the step may live, in milliseconds. */
  readonly timeout: number;
}

export interface InteractiveStep {
  readonly context: StepExecutorContext;
  /** Runs one body inside the step, after every body submitted before it; `signal` cancels just this call. */
  run<Value>(body: (context: StepExecutorContext) => Promise<Value>, signal?: AbortSignal): Promise<Value>;
  /** Ends the step with the host's verdict and waits for it to be recorded; bodies still queued are refused. */
  end(verdict: StepVerdict): Promise<void>;
  /** Settles when the step has ended for any reason: `end`, its timeout, or a hard stop. */
  readonly done: Promise<{ readonly error?: unknown }>;
}

/**
 * Opens a step and resolves once its context is available. The step's agent
 * is the run's agent with the host as executor, so the configured model is
 * never resolved and the budgets a model loop needs do not apply.
 */
export async function openInteractiveStep(runtime: AgentContext, options: InteractiveStepOptions): Promise<InteractiveStep> {
  const { projected, secrets, templates } = validateParams(options.params, 'session');
  const callSignal = new AsyncLocalStorage<AbortSignal>();
  const executor = new HostExecutor(callSignal);
  const config: ResolvedAgentConfig = { ...runtime.config.agent, maxSteps: UNBOUNDED, maxModelCalls: UNBOUNDED };
  const agent: DispatchAgent = { name: executor.name, config, executor, agentContext: undefined };
  const done: Promise<{ readonly error?: unknown }> = dispatchAgentStep(
    runtime,
    {
      api: 'session',
      kind: 'act',
      instruction: options.instruction,
      params: projected,
      secrets,
      templates,
      defaultFailureCode: 'ACTION_FAILED',
      timeout: options.timeout,
      maxSteps: undefined,
      maxModelCalls: undefined,
      agent: undefined,
      callSignal: () => callSignal.getStore(),
    },
    agent,
  ).then(
    () => ({}),
    (error: unknown) => ({ error }),
  );
  const context = await Promise.race([
    executor.opened,
    done.then((outcome) => {
      throw outcome.error ?? new Error('the step ended before it started');
    }),
  ]);
  return {
    context,
    run: (body, signal) => executor.submit(body, signal),
    end: async (verdict) => {
      executor.finish(verdict);
      await done;
    },
    done,
  };
}

interface Job {
  run: (context: StepExecutorContext) => Promise<unknown>;
  signal: AbortSignal | undefined;
  settle: (outcome: { value?: unknown; error?: unknown }) => void;
}

/**
 * The executor behind an interactive step: `runStep` hands its context out
 * and then runs, one at a time and in order, every job the host submits,
 * until the host finishes the step or the harness stops it. Jobs run inside
 * the step's async scope, so the recorder attributes their events to the step.
 */
class HostExecutor implements StepExecutor {
  readonly name = 'session-host';
  readonly version = '1';
  readonly cache = 'off' as const;
  private readonly jobs: Job[] = [];
  private wake: (() => void) | undefined;
  private verdict: StepVerdict | undefined;
  private stopped: unknown | undefined;
  private resolveContext!: (context: StepExecutorContext) => void;
  /** The step context, once the harness opened the step. */
  readonly opened: Promise<StepExecutorContext> = new Promise((resolve) => {
    this.resolveContext = resolve;
  });

  constructor(private readonly callSignal: AsyncLocalStorage<AbortSignal>) {}

  async runStep(context: StepExecutorContext): Promise<StepVerdict> {
    this.resolveContext(context);
    const onAbort = (): void => this.stop(context.signal.reason ?? new Error('the step was stopped'));
    context.signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (this.verdict === undefined && this.stopped === undefined) {
        const job = this.jobs.shift();
        if (job === undefined) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
          continue;
        }
        if (job.signal?.aborted === true) {
          job.settle({ error: abortError(job.signal, cancelledError) });
          continue;
        }
        const activeSignal = job.signal === undefined ? context.signal : AbortSignal.any([context.signal, job.signal]);
        try {
          // Always await the body to completion inside the per-call signal scope:
          // abandoning a cancelled run_code or action early would let the next job
          // interleave with its teardown and screen observation.
          const value = await this.callSignal.run(activeSignal, () => job.run(context));
          job.settle({ value });
        } catch (error) {
          job.settle({ error });
        }
      }
    } finally {
      context.signal.removeEventListener('abort', onAbort);
      this.drain();
    }
    if (this.verdict !== undefined) return this.verdict;
    throw this.stopped;
  }

  submit<Value>(run: (context: StepExecutorContext) => Promise<Value>, signal?: AbortSignal): Promise<Value> {
    if (this.verdict !== undefined || this.stopped !== undefined) {
      return Promise.reject(new ConfigurationError('NO_SESSION', 'the session has ended; open a new session'));
    }
    if (signal?.aborted === true) {
      return Promise.reject(abortError(signal, cancelledError));
    }
    return new Promise<Value>((resolve, reject) => {
      this.jobs.push({
        run,
        signal,
        settle: (outcome) => (outcome.error === undefined ? resolve(outcome.value as Value) : reject(outcome.error)),
      });
      this.wakeUp();
    });
  }

  finish(verdict: StepVerdict): void {
    this.verdict ??= verdict;
    this.wakeUp();
  }

  private stop(reason: unknown): void {
    this.stopped ??= reason;
    this.wakeUp();
  }

  private wakeUp(): void {
    this.wake?.();
    this.wake = undefined;
  }

  private drain(): void {
    const reason = new ConfigurationError('NO_SESSION', 'the session ended before this call ran');
    for (const job of this.jobs.splice(0)) job.settle({ error: reason });
  }
}
