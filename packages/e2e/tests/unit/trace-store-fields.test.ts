/**
 * The file store's YAML keeps every trace-1 field. Its renderer and reader
 * spell each field by hand, so a field added to the trace types and not to
 * them makes a recording that no longer reads back, and the store then
 * writes nothing for its step. The field lists here are exhaustive by type:
 * a new field fails the package typecheck until a fixture below sets it,
 * and the round trip fails until the YAML carries it.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import type {
  ActionTrace,
  RecordedAction,
  RecordedModel,
  TraceKeyContext,
  TracePointEnd,
  TracePosition,
  TraceProvenance,
  TraceTargetDescriptor,
  TraceViewport,
} from '@e2e-dev/core/lib/cache/trace';
import { makeStore, removeStores, step } from '../helpers/trace-store.ts';

afterEach(removeStores);

/** Every field of `T`, optional ones too, each named once. */
type Fields<T> = { readonly [K in keyof T]-?: true };

/** The action variant (or variants' shared interface) that `name` belongs to. */
type ActionNamed<N extends RecordedAction['name'], A = RecordedAction> = A extends { readonly name: infer M } ? (N extends M ? A : never) : never;

const ACTION_FIELDS: { readonly [N in RecordedAction['name']]: Fields<ActionNamed<N>> } = {
  tap: { name: true, summary: true, target: true, modifiers: true },
  doubleTap: { name: true, summary: true, target: true, modifiers: true },
  longPress: { name: true, summary: true, target: true, modifiers: true },
  secondaryTap: { name: true, summary: true, target: true, modifiers: true },
  hover: { name: true, summary: true, target: true, modifiers: true },
  scrollTo: { name: true, summary: true, target: true, modifiers: true },
  type: { name: true, summary: true, target: true, value: true },
  typeSecret: { name: true, summary: true, target: true, secret: true },
  press: { name: true, summary: true, target: true, key: true },
  select: { name: true, summary: true, target: true, value: true },
  check: { name: true, summary: true, target: true, checked: true },
  upload: { name: true, summary: true, target: true, paths: true },
  drag: { name: true, summary: true, target: true, destination: true },
  scroll: { name: true, summary: true, direction: true, target: true, times: true, spans: true },
  scrollUntil: { name: true, summary: true, text: true, direction: true, target: true, spans: true },
  navigate: { name: true, summary: true, url: true },
  back: { name: true, summary: true },
  resize: { name: true, summary: true, size: true },
  switchTab: { name: true, summary: true, tab: true },
  closeTab: { name: true, summary: true, tab: true },
  tapAt: { name: true, summary: true, point: true, within: true, viewport: true },
  hoverAt: { name: true, summary: true, point: true, within: true, viewport: true },
  dragAt: { name: true, summary: true, from: true, to: true, viewport: true },
  typeText: { name: true, summary: true, value: true, replace: true },
  pressKey: { name: true, summary: true, key: true },
  dismissKeyboard: { name: true, summary: true },
  tool: { name: true, summary: true, derived: true },
};

/** Fields a node verb may not carry: only the clicking ones hold key modifiers. */
const NOT_ON: Readonly<Partial<Record<RecordedAction['name'], readonly string[]>>> = {
  longPress: ['modifiers'],
  hover: ['modifiers'],
  scrollTo: ['modifiers'],
};

const DESCRIPTOR_FIELDS: Fields<TraceTargetDescriptor> = {
  role: true,
  name: true,
  text: true,
  testId: true,
  placeholder: true,
  selector: true,
  inputPurpose: true,
  within: true,
  position: true,
  twinsWithoutTestId: true,
  countedOnEarlierLook: true,
  states: true,
  value: true,
};

const TRACE_FIELDS: Fields<ActionTrace> = {
  actions: true,
  executor: true,
  recordedFor: true,
  recordedBy: true,
  summary: true,
  startPath: true,
  endPath: true,
  endAnchors: true,
  goneAnchors: true,
  endWaitMs: true,
  truncated: true,
  keyedBy: true,
};

const PROVENANCE_FIELDS: Fields<TraceProvenance> = {
  testId: true,
  targetId: true,
  instructionDigest: true,
  paramsDigest: true,
  callIndex: true,
  agent: true,
  identityDigest: true,
  instruction: true,
  params: true,
};

const EXECUTOR_FIELDS: Fields<ActionTrace['executor']> = { name: true, version: true };

/** The types nested inside the ones above, each checked against every value of it the fixtures hold. */
const POSITION_FIELDS: Fields<TracePosition> = { index: true, of: true };
const POINT_FIELDS: Fields<TracePointEnd['point']> = { x: true, y: true };
const WITHIN_FIELDS: Fields<NonNullable<TracePointEnd['within']>> = { target: true, fx: true, fy: true };
const VIEWPORT_FIELDS: Fields<TraceViewport> = { width: true, height: true };
const MODEL_FIELDS: Fields<RecordedModel> = { provider: true, model: true };
const KEY_CONTEXT_FIELDS: Fields<TraceKeyContext> = {
  cacheSchema: true,
  policyVersion: true,
  project: true,
  platform: true,
  engineName: true,
  engineSpiVersion: true,
  appIdentity: true,
  agentContextDigest: true,
};

const button: TraceTargetDescriptor = { role: 'button', name: 'Set up', testId: 'setup-2', within: 'Billing', twinsWithoutTestId: true, countedOnEarlierLook: true };
const textbox: TraceTargetDescriptor = { role: 'textbox', name: 'Email', placeholder: 'you@example.com', inputPurpose: 'email', selector: 'form > input:nth-child(2)' };
const row: TraceTargetDescriptor = { role: 'row', text: 'Invoice 12', position: { index: 1, of: 3 }, countedOnEarlierLook: true };
const toggle: TraceTargetDescriptor = { role: 'switch', name: 'Autopay', states: ['checked', 'pressed'], value: 'on' };
const descriptors = [button, textbox, row, toggle];

const ACTIONS: readonly RecordedAction[] = [
  { name: 'tap', summary: 'tap', target: button, modifiers: ['Shift', 'Meta'] },
  { name: 'doubleTap', summary: 'double tap', target: row, modifiers: ['Alt'] },
  { name: 'secondaryTap', summary: 'secondary tap', target: row, modifiers: ['Control'] },
  { name: 'longPress', summary: 'long press', target: row },
  { name: 'hover', summary: 'hover', target: button },
  { name: 'scrollTo', summary: 'scroll to', target: row },
  { name: 'type', summary: 'type', target: textbox, value: 'ada@example.com' },
  { name: 'typeSecret', summary: 'type secret', target: textbox, secret: 'password' },
  { name: 'press', summary: 'press', target: textbox, key: 'Enter' },
  { name: 'select', summary: 'select', target: textbox, value: 'Monthly' },
  { name: 'check', summary: 'check', target: toggle, checked: true },
  { name: 'check', summary: 'uncheck', target: toggle, checked: false },
  { name: 'upload', summary: 'upload', target: textbox, paths: ['fixtures/a.pdf', 'fixtures/b.pdf'] },
  { name: 'drag', summary: 'drag', target: row, destination: button },
  { name: 'scroll', summary: 'scroll', direction: 'down', target: row, times: 3, spans: 0.5 },
  { name: 'scroll', summary: 'scroll', direction: 'up' },
  { name: 'scrollUntil', summary: 'scroll until', text: 'Invoice 40', direction: 'down', target: row, spans: 1 },
  { name: 'scrollUntil', summary: 'scroll until', text: 'Top', direction: 'up' },
  { name: 'navigate', summary: 'navigate', url: '/billing?tab=invoices' },
  { name: 'back', summary: 'back' },
  { name: 'resize', summary: 'resize', size: { width: 1280, height: 720 } },
  { name: 'switchTab', summary: 'switch tab', tab: 1 },
  { name: 'closeTab', summary: 'close tab', tab: 0 },
  { name: 'tapAt', summary: 'tap at', point: { x: 12, y: 34 }, viewport: { width: 1280, height: 720 }, within: { target: button, fx: 0.25, fy: 0.75 } },
  { name: 'hoverAt', summary: 'hover at', point: { x: 56.5, y: 78 }, viewport: { width: 1280, height: 720 }, within: { target: toggle, fx: 1, fy: 0.5 } },
  { name: 'hoverAt', summary: 'hover at', point: { x: 9, y: 9 }, viewport: { width: 1280, height: 720 } },
  {
    name: 'dragAt',
    summary: 'drag at',
    from: { point: { x: 1, y: 2 }, within: { target: row, fx: 0, fy: 1 } },
    to: { point: { x: 300, y: 400 } },
    viewport: { width: 1280, height: 720 },
  },
  { name: 'typeText', summary: 'type text', value: 'hello\nworld', replace: true },
  { name: 'typeText', summary: 'type text', value: 'again', replace: false },
  { name: 'pressKey', summary: 'press key', key: 'Escape' },
  { name: 'dismissKeyboard', summary: 'dismiss keyboard' },
  { name: 'tool', summary: 'tool lookupOrder' },
  { name: 'tool', summary: 'tool type (run-time value)', derived: 'whole-node' },
];

const INSTRUCTION = 'set up autopay for {email}';
const PARAMS = { email: 'ada@example.com', plan: { tier: 'Pro', seats: 3 } };

const TRACE: ActionTrace = {
  actions: ACTIONS,
  executor: { name: 'example-agent', version: '2.1.0' },
  recordedFor: step('web', {
    instruction: INSTRUCTION,
    instructionDigest: instructionDigest(INSTRUCTION),
    params: PARAMS,
    paramsDigest: paramsDigest(PARAMS),
    callIndex: 1,
    agent: 'billing',
    identityDigest: 'f'.repeat(64),
  }),
  recordedBy: { provider: 'openai', model: 'gpt-test' },
  summary: 'autopay is on',
  startPath: '/settings',
  endPath: '/billing',
  endAnchors: [toggle, { role: 'status', text: 'Autopay: on' }],
  goneAnchors: [button],
  endWaitMs: 4_000,
  truncated: true,
  keyedBy: {
    cacheSchema: 'trace-1',
    policyVersion: 'policy-9',
    project: 'billing',
    platform: 'web',
    engineName: 'web',
    engineSpiVersion: 3,
    appIdentity: 'http://127.0.0.1:3000/',
    agentContextDigest: 'e'.repeat(64),
  },
};

/** The fields `values` set, across all of them. */
function setFields(values: readonly object[]): Set<string> {
  return new Set(values.flatMap((value) => Object.entries(value).flatMap(([key, field]) => (field === undefined ? [] : [key]))));
}

/** What the YAML keeps of an action: everything but a summary, which a read writes again from the action, except a gap's. */
function kept(trace: ActionTrace): unknown {
  return { ...trace, actions: trace.actions.map((action) => (action.name === 'tool' ? action : { ...action, summary: undefined })) };
}

describe('the YAML of a recording', () => {
  it('has a fixture setting every field of every trace-1 type', () => {
    for (const [name, fields] of Object.entries(ACTION_FIELDS)) {
      const set = setFields(ACTIONS.filter((action) => action.name === name));
      const expected = Object.keys(fields).filter((field) => !(NOT_ON[name as RecordedAction['name']] ?? []).includes(field));
      expect([...set].toSorted(), name).toEqual(expected.toSorted());
    }
    expect([...setFields(descriptors)].toSorted()).toEqual(Object.keys(DESCRIPTOR_FIELDS).toSorted());
    expect([...setFields([TRACE])].toSorted()).toEqual(Object.keys(TRACE_FIELDS).toSorted());
    expect([...setFields([TRACE.recordedFor!])].toSorted()).toEqual(Object.keys(PROVENANCE_FIELDS).toSorted());
    expect([...setFields([TRACE.executor])].toSorted()).toEqual(Object.keys(EXECUTOR_FIELDS).toSorted());
    const ends = ACTIONS.flatMap((action): TracePointEnd[] => (action.name === 'tapAt' || action.name === 'hoverAt' ? [action] : action.name === 'dragAt' ? [action.from, action.to] : []));
    const viewports = ACTIONS.flatMap((action): TraceViewport[] => ('viewport' in action ? [action.viewport] : action.name === 'resize' ? [action.size] : []));
    const nested: readonly [string, readonly object[], object][] = [
      ['position', descriptors.flatMap((descriptor) => (descriptor.position === undefined ? [] : [descriptor.position])), POSITION_FIELDS],
      ['point', ends.map((end) => end.point), POINT_FIELDS],
      ['within', ends.flatMap((end) => (end.within === undefined ? [] : [end.within])), WITHIN_FIELDS],
      ['viewport', viewports, VIEWPORT_FIELDS],
      ['recordedBy', [TRACE.recordedBy!], MODEL_FIELDS],
      ['keyedBy', [TRACE.keyedBy!], KEY_CONTEXT_FIELDS],
    ];
    for (const [name, values, fields] of nested) {
      expect(values.length, name).toBeGreaterThan(0);
      expect([...setFields(values)].toSorted(), name).toEqual(Object.keys(fields).toSorted());
    }
  });

  it('writes a recording that sets every field, and reads all of it back', async () => {
    const { store } = await makeStore();
    const key = 'd'.repeat(64);
    expect(await store.write(key, TRACE)).toBeDefined();
    const read = await store.read(key, TRACE.recordedFor);
    expect(read.status).toBe('hit');
    expect(read.status === 'hit' && kept(read.entry.payload)).toEqual(kept(TRACE));
  });
});
