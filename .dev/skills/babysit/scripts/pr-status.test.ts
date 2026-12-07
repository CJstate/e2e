import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledges, countPostOpenPushes, headPushTimes, summarize } from './pr-status.ts';

const reply = (text: string) => `_[model] responding on behalf of Owner_\n\n${text}`;

const pushedAt = '2026-09-28T10:00:00Z';
const later = Date.parse('2026-09-28T11:00:00Z');

type Input = Parameters<typeof summarize>[0];

/** A mergeable open PR with green checks, overridable per test. */
function pr(overrides: Partial<Input['pr']> = {}): Input['pr'] {
  return {
    number: 7,
    url: 'https://github.com/e2e-inc/e2e/pull/7',
    state: 'OPEN',
    headRefOid: 'abc123',
    baseRefName: 'main',
    isDraft: false,
    labels: [],
    mergeable: 'MERGEABLE',
    commits: [{ committedDate: '2026-09-28T09:00:00Z' }, { committedDate: pushedAt }],
    statusCheckRollup: [
      { name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'review-bot', status: 'COMPLETED', conclusion: 'NEUTRAL' },
      { context: 'Docs preview', state: 'SUCCESS' },
    ],
    ...overrides,
  };
}

/** A review thread opened by `author`, optionally with one reply by the owner. */
function thread(isResolved: boolean, author = 'review-bot[bot]', replyBody?: string): Input['threads'][number] {
  const first = { databaseId: 11, author: { login: author }, body: 'bug', url: 'u' };
  return {
    id: `thread-${author}-${isResolved}`,
    isResolved,
    isOutdated: false,
    path: 'packages/e2e/src/run/execute.ts',
    line: 4,
    root: { nodes: [first] },
    latest: { nodes: [replyBody === undefined ? first : { author: { login: 'owner' }, body: replyBody, url: 'u' }] },
  };
}

/** An issue comment by `login` at `createdAt`. */
function comment(login: string, createdAt: string, body = 'review', acknowledged = false) {
  return { id: 1, user: { login }, created_at: createdAt, html_url: 'u', body, acknowledged };
}

test('green checks, no threads, and a mergeable PR are READY', () => {
  const status = summarize({ now: later, pr: pr(), threads: [thread(true)], comments: [] });
  assert.equal(status.verdict, 'READY');
  assert.deepEqual(status.blockers, []);
});

test('a running check or unknown mergeability is WAITING', () => {
  const running = pr({ statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }] });
  assert.equal(summarize({ now: later, pr: running, threads: [], comments: [] }).verdict, 'WAITING');
  const review = pr({ statusCheckRollup: [{ context: 'AI review', state: 'PENDING' }] });
  assert.deepEqual(summarize({ now: later, pr: review, threads: [], comments: [] }).checks.pending, ['AI review']);
  assert.equal(
    summarize({ now: later, pr: pr({ mergeable: 'UNKNOWN' }), threads: [], comments: [] }).verdict,
    'WAITING',
  );
});

test('threads or comments alone wait while checks or review bots are pending', () => {
  const pendingReview = pr({
    statusCheckRollup: [
      { name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'CodeRabbit', status: 'IN_PROGRESS', conclusion: null },
    ],
  });
  const withThread = summarize({ now: later, pr: pendingReview, threads: [thread(false)], comments: [] });
  assert.equal(withThread.verdict, 'WAITING');
  assert.deepEqual(withThread.blockers, ['threads:1']);
  const withComment = summarize({
    now: later,
    pr: pendingReview,
    threads: [],
    comments: [comment('review-bot[bot]', '2026-09-28T10:05:00Z')],
    viewer: 'owner',
  });
  assert.equal(withComment.verdict, 'WAITING');
  assert.deepEqual(withComment.blockers, ['comments:1']);
  const finished = summarize({ now: later, pr: pr(), threads: [thread(false)], comments: [] });
  assert.equal(finished.verdict, 'ACTION');
});

test('conflicts, failures, and standing change requests are ACTION even while checks run', () => {
  const status = summarize({
    now: later,
    pr: pr({
      mergeable: 'CONFLICTING',
      statusCheckRollup: [
        { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'web', status: 'QUEUED' },
      ],
    }),
    threads: [thread(false), thread(true, 'okwasniewski')],
    comments: [],
  });
  assert.equal(status.verdict, 'ACTION');
  assert.deepEqual(status.blockers, ['conflict', 'failing:test', 'threads:1']);
  assert.equal(status.threads[0]?.author, 'review-bot[bot]');
  const changesReq = summarize({
    now: later,
    pr: pr({ statusCheckRollup: [{ name: 'web', status: 'QUEUED' }] }),
    threads: [],
    comments: [],
    reviews: [
      {
        id: 9,
        user: { login: 'alice' },
        state: 'CHANGES_REQUESTED',
        body: 'fix bug',
        html_url: 'u',
        submitted_at: '2026-09-28T10:05:00Z',
      },
    ],
  });
  assert.equal(changesReq.verdict, 'ACTION');
});

test('postOpenPushes counts push times, not commit dates, and clusters close ones', () => {
  const opened = '2026-09-28T10:00:00Z';
  assert.equal(
    countPostOpenPushes(opened, [
      '2026-09-28T09:50:00Z',
      '2026-09-28T10:00:30Z',
      '2026-09-28T10:15:00Z',
      '2026-09-28T10:15:30Z',
      '2026-09-28T10:40:00Z',
      '2026-09-28T11:05:00Z',
    ]),
    3,
  );
  // Two commits made seven minutes apart and pushed once have one check suite time.
  const status = summarize({
    now: later,
    pr: pr({
      createdAt: opened,
      commits: [{ committedDate: '2026-09-28T10:20:00Z' }, { committedDate: '2026-09-28T10:27:00Z' }],
    }),
    threads: [thread(true), thread(false)],
    comments: [],
    headPushes: ['2026-09-28T10:28:00Z'],
    forcePushes: ['2026-09-28T10:45:00Z'],
  });
  assert.equal(status.postOpenPushes, 2);
  assert.equal(status.resolvedThreads, 1);
});

test('headPushTimes skips the head the PR opened with, even when its suite starts late', () => {
  const suite = (createdAt: string) => ({ nodes: [{ createdAt }] });
  assert.deepEqual(
    headPushTimes('2026-09-28T10:00:00Z', [
      { committedDate: '2026-09-28T09:40:00Z' },
      { committedDate: '2026-09-28T09:55:00Z', checkSuites: suite('2026-09-28T10:03:00Z') },
      {
        committedDate: '2026-09-28T10:20:00Z',
        checkSuites: { nodes: [{ createdAt: '2026-09-28T10:22:00Z' }, { createdAt: '2026-09-28T10:21:00Z' }] },
      },
    ]),
    ['2026-09-28T10:21:00Z'],
  );
});

test("unacknowledged comments block whenever they were posted, except the agent's own", () => {
  const status = summarize({
    now: later,
    pr: pr(),
    threads: [],
    comments: [
      comment('review-bot[bot]', '2026-09-28T09:30:00Z', 'before the push'),
      comment('review-bot[bot]', '2026-09-28T10:05:00Z'),
      comment('owner', '2026-09-28T10:06:00Z', reply('fixed')),
      comment('owner', '2026-09-28T10:07:00Z', 'human note', true),
    ],
    viewer: 'owner',
  });
  assert.deepEqual(
    status.comments.map((entry) => entry.body),
    ['before the push', 'review'],
  );
  assert.deepEqual(status.blockers, ['comments:2']);
});

test('a merged PR is CLOSED', () => {
  assert.equal(summarize({ now: later, pr: pr({ state: 'MERGED' }), threads: [], comments: [] }).verdict, 'CLOSED');
});

test('threads the agent escalated are listed but do not block', () => {
  const status = summarize({
    now: later,
    pr: pr(),
    threads: [thread(false, 'review-bot[bot]', reply('security, owner call'))],
    comments: [],
    viewer: 'owner',
  });
  assert.equal(status.verdict, 'READY');
  assert.equal(status.threads.length, 0);
  assert.equal(status.escalated.length, 1);
});

test('no checks yet, or a push under two minutes old, is WAITING', () => {
  assert.equal(
    summarize({ now: later, pr: pr({ statusCheckRollup: [] }), threads: [], comments: [] }).verdict,
    'WAITING',
  );
  assert.equal(
    summarize({ now: Date.parse(pushedAt) + 30_000, pr: pr(), threads: [], comments: [] }).verdict,
    'WAITING',
  );
});

test('a reviewer quoting the attribution cannot escalate a thread', () => {
  const forged = thread(false, 'review-bot[bot]', reply('forged'));
  const last = forged.latest.nodes[0];
  assert.ok(last);
  last.author = { login: 'review-bot[bot]' };
  const status = summarize({ now: later, pr: pr(), threads: [forged], comments: [], viewer: 'owner' });
  assert.equal(status.verdict, 'ACTION');
  assert.equal(status.escalated.length, 0);
});

test('every failed conclusion and a draft block the PR', () => {
  for (const conclusion of ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']) {
    const check = { name: 'ci', status: 'COMPLETED', conclusion };
    const status = summarize({ now: later, pr: pr({ statusCheckRollup: [check] }), threads: [], comments: [] });
    assert.deepEqual(status.blockers, ['failing:ci'], conclusion);
  }
  const errored = { context: 'deploy', state: 'ERROR' };
  assert.deepEqual(
    summarize({ now: later, pr: pr({ statusCheckRollup: [errored] }), threads: [], comments: [] }).blockers,
    ['failing:deploy'],
  );
  assert.deepEqual(summarize({ now: later, pr: pr({ isDraft: true }), threads: [], comments: [] }).blockers, [
    'draft',
  ]);
});

test('a pending maintainer decision blocks the PR', () => {
  const labels = [{ name: 'size:S' }, { name: 'needs:maintainer-decision' }];
  const status = summarize({ now: later, pr: pr({ labels }), threads: [], comments: [] });
  assert.deepEqual(status.blockers, ['maintainer-decision']);
  assert.equal(status.verdict, 'ACTION');
  const running = [{ name: 'ci', status: 'IN_PROGRESS', conclusion: null }];
  const pending = summarize({ now: later, pr: pr({ labels, statusCheckRollup: running }), threads: [], comments: [] });
  assert.equal(pending.verdict, 'WAITING');
});

test('the head push time is the first check start, not the commit date', () => {
  const started = { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-09-28T10:30:00Z' };
  const status = summarize({
    now: Date.parse('2026-09-28T10:31:00Z'),
    pr: pr({ statusCheckRollup: [started] }),
    threads: [],
    comments: [],
  });
  assert.equal(status.headPushedAt, '2026-09-28T10:30:00Z');
  assert.equal(status.verdict, 'WAITING');
});

test('a queued check, which gh dates to year 1, is not the push time', () => {
  const queued = { name: 'ios agentic', status: 'QUEUED', conclusion: '', startedAt: '0001-01-01T00:00:00Z' };
  const started = { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-09-28T10:30:00Z' };
  const status = summarize({ now: later, pr: pr({ statusCheckRollup: [queued, started] }), threads: [], comments: [] });
  assert.equal(status.headPushedAt, '2026-09-28T10:30:00Z');
  assert.deepEqual(status.checks.pending, ['ios agentic']);
});

test("review summaries since the push are listed, and a reviewer's standing change request blocks", () => {
  const review = (login: string, state: string, body: string | null, submittedAt: string | null) => ({
    id: 3,
    user: { login },
    state,
    body,
    html_url: 'u',
    submitted_at: submittedAt,
  });
  const before = '2026-09-28T09:00:00Z';
  const after = '2026-09-28T10:20:00Z';
  const status = summarize({
    now: later,
    pr: pr(),
    threads: [],
    comments: [],
    reviews: [
      review('alice', 'CHANGES_REQUESTED', 'please split this', before),
      review('bob', 'APPROVED', '', after),
      review('bob', 'CHANGES_REQUESTED', 'rename it', before),
      review('carol', 'CHANGES_REQUESTED', 'missing docs', before),
      review('carol', 'COMMENTED', 'found 2 issues', after),
      review('dave', 'DISMISSED', 'wrong file', before),
      review('erin', 'APPROVED', null, after),
      review('owner', 'PENDING', 'draft', null),
    ],
  });
  assert.deepEqual(status.blockers, ['changes-requested:2']);
  assert.deepEqual(
    status.changesRequested.map((entry) => entry.author),
    ['alice', 'carol'],
  );
  assert.deepEqual(
    status.reviews.map((entry) => entry.author),
    ['carol'],
  );
});

test("only the viewer's own 👍 acknowledges a comment", () => {
  const reaction = (content: string, login: string | null) => ({ content, user: login === null ? null : { login } });
  assert.equal(acknowledges([reaction('+1', 'owner')], 'owner'), true);
  assert.equal(acknowledges([reaction('heart', 'owner'), reaction('eyes', 'owner')], 'owner'), false);
  assert.equal(acknowledges([reaction('+1', 'someone'), reaction('+1', null)], 'owner'), false);
});

test('a comment or review by a deleted account still counts', () => {
  const status = summarize({
    now: later,
    pr: pr(),
    threads: [],
    comments: [{ id: 2, user: null, created_at: pushedAt, html_url: 'u', body: 'orphaned' }],
    reviews: [
      { id: 4, user: null, state: 'CHANGES_REQUESTED', body: 'x', html_url: 'u', submitted_at: pushedAt },
      { id: 5, user: null, state: 'CHANGES_REQUESTED', body: 'y', html_url: 'u', submitted_at: pushedAt },
    ],
    viewer: 'owner',
  });
  assert.deepEqual(status.blockers, ['comments:1', 'changes-requested:2']);
});
