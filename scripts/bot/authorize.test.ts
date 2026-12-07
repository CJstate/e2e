import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandRequest, decide, parseTeam, type CommandPayload, type Subject } from './authorize.ts';

const team = parseTeam('ada\n# a comment\nGrace # lead\n\n');
const pr = (overrides: Partial<Subject> = {}): Subject => ({ state: 'OPEN', isDraft: false, author: 'ada', head: 'h2', blockers: [], reviewedHeads: ['h1'], ...overrides });
const payload = (overrides: { issue?: Partial<CommandPayload['issue']>; comment?: Partial<CommandPayload['comment']> } = {}): CommandPayload => ({
  issue: { number: 7, state: 'open', pull_request: {}, ...overrides.issue },
  comment: { body: '/review', user: { login: 'Ada' }, ...overrides.comment },
});

test('reads the team file without comments, blanks, or case', () => {
  assert.deepEqual([...team], ['ada', 'grace']);
});

test('reviews a green head of a team PR with the code running', () => {
  assert.deepEqual(decide({ kind: 'ci' }, pr(), team), { review: true, task: 'review', mode: 'execute', repeat: false });
  assert.deepEqual(decide({ kind: 'ci' }, pr({ author: 'GRACE' }), team), { review: true, task: 'review', mode: 'execute', repeat: false });
});

test('reviews a PR from outside the team without running its code', () => {
  for (const author of ['mallory', null]) assert.deepEqual(decide({ kind: 'ci' }, pr({ author }), team), { review: true, task: 'review', mode: 'read-only', repeat: false });
});

test('waits when CI did not ask for a review of this head', () => {
  const reason = (overrides: Partial<Subject>): string => {
    const decision = decide({ kind: 'ci' }, pr(overrides), team);
    return decision.review ? '' : decision.reason;
  };
  assert.match(reason({ state: 'MERGED' }), /not open/);
  assert.match(reason({ isDraft: true }), /draft/);
  assert.match(reason({ reviewedHeads: ['h1', 'h2'] }), /already has a review/);
  assert.match(reason({ blockers: ['failing checks: `spec`', '1 workflow run(s) still running'] }), /2 blocker/);
});

test('takes a command only from a maintainer, whatever the state of CI', () => {
  const blocked = pr({ isDraft: true, blockers: ['x'], reviewedHeads: ['h2'] });
  assert.deepEqual(decide({ kind: 'command', task: 'walkthrough', commenter: 'Ada' }, blocked, team), { review: true, task: 'walkthrough', mode: 'execute', repeat: true });
  assert.deepEqual(decide({ kind: 'command', task: 'review', commenter: 'mallory' }, blocked, team), { review: false, reason: 'the command did not come from a maintainer' });
  assert.deepEqual(decide({ kind: 'command', task: 'review', commenter: 'ada' }, pr({ state: 'CLOSED' }), team), { review: false, reason: 'the PR is not open' });
  assert.deepEqual(decide({ kind: 'manual' }, blocked, team), { review: true, task: 'review', mode: 'execute', repeat: true });
});

test('runs code from outside the team only at the commit the maintainer named', () => {
  const head = 'abcdef0123456789abcdef0123456789abcdef01';
  const outside = pr({ author: 'mallory', head });
  const command = (commit?: string) => decide({ kind: 'command', task: 'review', commenter: 'ada', ...(commit === undefined ? {} : { commit }) }, outside, team);
  assert.deepEqual(command(head.slice(0, 10)), { review: true, task: 'review', mode: 'execute', repeat: true });
  assert.deepEqual(command(head), { review: true, task: 'review', mode: 'execute', repeat: true });
  for (const commit of [undefined, head.slice(0, 9)]) assert.match(JSON.stringify(command(commit)), /has to name the head commit/);
  assert.deepEqual(decide({ kind: 'manual' }, outside, team), { review: true, task: 'review', mode: 'read-only', repeat: true });
  // The author pushed after the maintainer read the code.
  assert.match(JSON.stringify(command('1234567890')), /not the head/);
  assert.match(JSON.stringify(decide({ kind: 'command', task: 'review', commenter: 'ada', commit: '1234567' }, pr({ head }), team)), /not the head/);
});

test('reads a command that stands alone in a comment on an open PR', () => {
  assert.deepEqual(commandRequest(payload()), { number: 7, task: 'review', commenter: 'Ada' });
  assert.deepEqual(commandRequest(payload({ comment: { body: ' /walkthrough\r\n' } })), { number: 7, task: 'walkthrough', commenter: 'Ada' });
  assert.deepEqual(commandRequest(payload({ comment: { body: '/review abcdef0123' } })), { number: 7, task: 'review', commenter: 'Ada', commit: 'abcdef0123' });
  for (const body of ['/review please', 'ok\n/review', '/ready', '/reviewer', '/review abc', '/review ABCDEF0123']) assert.equal(commandRequest(payload({ comment: { body } })), undefined, body);
  assert.equal(commandRequest(payload({ issue: { pull_request: undefined } })), undefined);
  assert.equal(commandRequest(payload({ issue: { state: 'closed' } })), undefined);
  assert.equal(commandRequest(payload({ comment: { user: null } })), undefined);
});
