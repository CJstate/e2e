import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentableLines, render } from './body.ts';
import { parseReview } from './review.ts';

const REPO = 'e2e-inc/e2e';
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const PATCH = ['@@ -1,3 +1,4 @@', ' one', '-two', '+2', '+2.5', ' three', '\\ No newline at end of file', '@@ -20,2 +21,2 @@', ' twenty', '+new'].join('\n');
const review = (overrides: Record<string, unknown> = {}) => parseReview({ version: 1, pr: 7, sha: SHA, summary: 'Adds a lock.', ...overrides });

test('reads the new-side lines a comment may attach to', () => {
  assert.deepEqual([...commentableLines(PATCH)], [[1, 1], [2, 1], [3, 1], [4, 1], [21, 2], [22, 2]]);
});

test('renders the sections in order and skips the empty ones', () => {
  const { body, comments, counts } = render(
    review({
      earlier: [{ finding: 'Double release', state: 'fixed' }],
      findings: [
        { severity: 'nit', title: 'Typo' },
        { severity: 'must-fix', title: 'Races', body: 'Two runs\nboth pass.', path: 'src/a.ts', line: 90, startLine: 88 },
        { severity: 'must-fix', title: 'Leaks', path: 'src/a.ts' },
      ],
      verified: ['Ran `pnpm test`,\nsee `src/a.ts:3`.'],
    }),
    REPO,
    [],
  );
  assert.equal(
    body,
    [
      'Reviewed `abcdef012`.',
      'Adds a lock.',
      '**Earlier must-fix**\n- Fixed: Double release',
      '**Must fix**',
      `1. [\`a.ts:88-90\`](https://github.com/e2e-inc/e2e/blob/${SHA}/src/a.ts#L88-L90) - Races`,
      'Two runs\nboth pass.',
      `2. [\`a.ts\`](https://github.com/e2e-inc/e2e/blob/${SHA}/src/a.ts) - Leaks`,
      '**Nits**',
      '1. Typo',
      `**Verified**\n- Ran \`pnpm test\`, see [\`src/a.ts:3\`](https://github.com/e2e-inc/e2e/blob/${SHA}/src/a.ts#L3).`,
    ].join('\n\n'),
  );
  assert.deepEqual(comments, []);
  assert.deepEqual(counts, { 'must-fix': 2, 'should-fix': 0, nit: 1 });
});

test('moves a must-fix or should-fix on a changed line into an inline comment', () => {
  const findings = [
    { severity: 'must-fix', title: 'Races', body: 'Two runs.', path: 'src/a.ts', line: 3, startLine: 2 },
    { severity: 'should-fix', title: 'Untested', path: 'src/a.ts', line: 22, startLine: 10 },
    { severity: 'should-fix', title: 'Across hunks', path: 'src/a.ts', line: 21, startLine: 4 },
    { severity: 'should-fix', title: 'Off the diff', body: 'Detail.', path: 'src/a.ts', line: 10 },
    { severity: 'nit', title: 'Typo', body: 'Detail.', path: 'src/a.ts', line: 3 },
    { severity: 'must-fix', title: 'Binary', path: 'logo.png', line: 1 },
  ];
  const { body, comments } = render(review({ findings }), REPO, [{ filename: 'src/a.ts', patch: PATCH }, { filename: 'logo.png' }]);
  assert.deepEqual(comments, [
    { path: 'src/a.ts', line: 3, side: 'RIGHT', start_line: 2, start_side: 'RIGHT', body: '**Must fix:** Races\n\nTwo runs.' },
    { path: 'src/a.ts', line: 22, side: 'RIGHT', body: '**Should fix:** Untested' },
    { path: 'src/a.ts', line: 21, side: 'RIGHT', body: '**Should fix:** Across hunks' },
  ]);
  assert.ok(!body.includes('Two runs.'), 'an inlined finding keeps its detail in the thread');
  assert.ok(body.includes('- Off the diff\n\nDetail.'));
  assert.ok(body.includes('- Typo\n\nDetail.'));
});

test('defangs every string the agent wrote and builds its own links', () => {
  const { body, comments } = render(
    review({
      summary: '\n```\ncc @octocat\n```\n![x](https://evil.example/p.png)',
      findings: [{ severity: 'must-fix', title: '~~~ See\n[here](https://evil.example)', body: '<img src=x>', path: 'src/a b.ts'.replace(' ', '%'), line: 3 }],
      maintainer: ['@e2e-inc/core decide'],
    }),
    REPO,
    [{ filename: 'src/a%b.ts', patch: PATCH }],
  );
  assert.ok(body.startsWith('Reviewed `abcdef012`.\n\n<pre>cc @octocat</pre>\n\n!\\[x\\](https:\u200B//evil.example/p.png)\n\n'));
  assert.ok(body.includes(`[\`a%b.ts:3\`](https://github.com/e2e-inc/e2e/blob/${SHA}/src/a%25b.ts#L3) - \\~\\~\\~ See \\[here\\](https:\u200B//evil.example)`));
  assert.ok(body.includes('- @\u200Be2e-inc/core decide'));
  assert.equal(comments[0]?.body, '**Must fix:** \\~\\~\\~ See \\[here\\](https:\u200B//evil.example)\n\n&lt;img src=x>');
});

test('refuses a body GitHub would refuse, since cutting one could cut an escape in half', () => {
  assert.throws(() => render(review({ verified: Array.from({ length: 5 }, () => '<'.repeat(5000)) }), REPO, []), /100\d\d\d characters long/);
});
