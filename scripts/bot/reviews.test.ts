import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { reviewedHeads } from './reviews.ts';

beforeEach(() => {
  process.env.GITHUB_TOKEN = 'test-token';
  process.env.GITHUB_REPOSITORY = 'e2e-inc/e2e';
});
afterEach(() => mock.restoreAll());

const review = (login: string | null, commit: string) => ({ commit_id: commit, user: login === null ? null : { login } });

/** Answers each page of a PR's reviews from `pages` and collects the URLs asked for. */
function stubReviews(pages: unknown[][]): string[] {
  const asked: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname}${url.search}`);
    return Response.json(pages[Number(url.searchParams.get('page')) - 1] ?? []);
  });
  return asked;
}

test('counts only the reviews the bot itself posted', async () => {
  stubReviews([[review('e2e-oss-bot[bot]', 'a'), review('octocat', 'b'), review('e2e-oss-bot', 'c'), review(null, 'd'), review('e2e-oss-bot[bot]', 'e')]]);
  assert.deepEqual(await reviewedHeads(7), ['a', 'e']);
});

test('reads on while a page comes back full', async () => {
  const asked = stubReviews([Array.from({ length: 100 }, () => review('octocat', 'x')), [review('e2e-oss-bot[bot]', 'late')]]);
  assert.deepEqual(await reviewedHeads(7), ['late']);
  assert.deepEqual(asked, ['/repos/e2e-inc/e2e/pulls/7/reviews?per_page=100&page=1', '/repos/e2e-inc/e2e/pulls/7/reviews?per_page=100&page=2']);
});
