import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReview } from './review.ts';

const SHA = 'a'.repeat(40);
const valid = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ version: 1, pr: 7, sha: SHA, summary: 'Fine.', ...overrides });
const problems = (value: unknown): string => {
  try {
    parseReview(value);
  } catch (error) {
    return String(error);
  }
  return '';
};

test('accepts the smallest review and fills in the empty lists', () => {
  assert.deepEqual(parseReview(valid()), { version: 1, pr: 7, sha: SHA, summary: 'Fine.', earlier: [], findings: [], verified: [], maintainer: [], actions: {} });
});

test('keeps every field of a full review', () => {
  const review = valid({
    earlier: [{ finding: 'Lock released twice', state: 'fixed' }],
    findings: [{ severity: 'must-fix', title: 'Races', body: 'Two runs.', path: 'packages/core/src/a.ts', line: 9, startLine: 4 }, { severity: 'nit', title: 'Typo' }],
    verified: ['Ran the suite.'],
    maintainer: ['Accept the default?'],
    actions: { ready: false, decision: 'New package' },
    walkthrough: 'Adds a lock.',
  });
  assert.deepEqual(parseReview(review), review);
});

test('refuses anything that is not a review, and lists every problem at once', () => {
  assert.match(problems([]), /expected an object/);
  const message = problems({ version: 2, pr: '7', sha: 'abc', summary: ' ', extra: 1 });
  for (const part of ['extra: unknown field', 'version: expected 1', 'pr: expected', 'sha: expected', 'summary: expected non-empty text']) assert.ok(message.includes(part), part);
});

test('refuses a finding that could not be rendered safely', () => {
  const finding = (overrides: Record<string, unknown>): string => problems(valid({ findings: [{ severity: 'must-fix', title: 'T', ...overrides }] }));
  assert.match(finding({ severity: 'blocker' }), /findings\[0\]\.severity/);
  assert.match(finding({ title: 'x'.repeat(301) }), /findings\[0\]\.title: longer than 300/);
  assert.match(finding({ line: 3 }), /findings\[0\]\.line: needs a path/);
  assert.match(finding({ path: 'a.ts', line: 3, startLine: 5 }), /findings\[0\]\.startLine/);
  assert.match(finding({ path: 'a.ts', line: 1.5 }), /findings\[0\]\.line: expected a line number/);
  assert.match(finding({ url: 'https://evil.example' }), /findings\[0\]\.url: unknown field/);
  for (const path of ['../a.ts', 'a/.../b.ts', 'a//b.ts', '/etc/passwd', 'a b.ts', 'a).ts', 'a\\b.ts']) assert.match(finding({ path }), /expected a repository-relative path/, path);
});

test('refuses actions it does not know and lists that are too long', () => {
  assert.match(problems(valid({ actions: { merge: true } })), /actions\.merge: unknown field/);
  assert.match(problems(valid({ actions: { ready: 'yes' } })), /actions\.ready/);
  assert.match(problems(valid({ verified: Array.from({ length: 41 }, () => 'x') })), /verified: more than 40 entries/);
  assert.match(problems(valid({ earlier: [{ finding: 'x', state: 'done' }] })), /earlier\[0\]\.state/);
  assert.match(problems(valid({ earlier: [{ finding: 'x', state: 'open', url: 'y' }] })), /earlier\[0\]\.url: unknown field/);
  assert.match(problems(valid({ verified: Array.from({ length: 6 }, () => 'x'.repeat(6000)) })), /holds 36005 characters of text, over the 30000 allowed/);
});
