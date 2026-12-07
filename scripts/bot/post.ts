/**
 * Publishes the review an agent wrote, for the last job of
 * `.github/workflows/bot-review.yml`: the only job that holds the
 * `e2e-oss-bot` App's token, and one that runs no PR code.
 *
 *   PR=<number> SHA=<head> node scripts/bot/post.ts <artifact dir> [--repeat] [--dry-run]
 *
 * The artifact comes from a job that ran the PR's code, so nothing in it is
 * trusted. `PR` and `SHA` come from `authorize.ts`, and a `review.json` that
 * names another PR or commit is refused. The file has to pass `parseReview`,
 * its text is defanged (`markdown.ts`), and the review is dropped when the PR
 * has moved past the reviewed commit. The review is always a comment: the
 * bot never approves and never requests changes.
 *
 * A commit gets one review, however many runs reach this script for it,
 * as long as the workflow lets one run at a time post for a PR: the check
 * below reads and then writes.
 * `--repeat` posts another, for a review a maintainer asked for
 * (`repeat` from `authorize.ts`). `--dry-run` writes what it would post to
 * the job summary and posts nothing.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rest } from '../review-label/github.ts';
import { render, type ChangedFile, type Rendered } from './body.ts';
import { parseReview, type Review } from './review.ts';
import { reviewedHeads } from './reviews.ts';

const CHECK_NAME = 'e2e-bot review';

async function changedFiles(number: number): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  for (let page = 1; ; page++) {
    const batch = (await rest(`/pulls/${number}/files?per_page=100&page=${page}`)) as ChangedFile[];
    files.push(...batch);
    if (batch.length < 100) return files;
  }
}

function tally({ counts }: Rendered): string {
  return `${counts['must-fix']} must fix, ${counts['should-fix']} should fix, ${counts.nit} nit(s)`;
}

function preview(review: Review, rendered: Rendered): string {
  const inline = rendered.comments.map(({ path, line, body }) => `#### ${path}:${line}\n\n${body}`);
  return [
    `### Review of #${review.pr} at \`${review.sha.slice(0, 9)}\` (dry run, nothing posted)`,
    tally(rendered),
    rendered.body,
    ...(inline.length > 0 ? ['### Inline comments', ...inline] : []),
    '### Proposed actions',
    `\`\`\`json\n${JSON.stringify(review.actions, null, 2)}\n\`\`\``,
  ].join('\n\n');
}

const { PR, SHA, GITHUB_REPOSITORY: repo, GITHUB_STEP_SUMMARY: summary } = process.env;
const dir = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
const repeat = process.argv.includes('--repeat');
const number = Number(PR);
if (!dir || !repo || !SHA || !Number.isInteger(number) || number <= 0) {
  process.stderr.write('usage: PR=<number> SHA=<head> GITHUB_REPOSITORY=<owner/name> node scripts/bot/post.ts <artifact dir> [--repeat] [--dry-run]\n');
  process.exit(2);
}

const review = parseReview(JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8')));
if (review.pr !== number || review.sha !== SHA) {
  process.stderr.write(`review.json is for #${review.pr} at ${review.sha}, not #${number} at ${SHA}\n`);
  process.exit(1);
}
const pr = (await rest(`/pulls/${number}`)) as { state: string; head: { sha: string } };
if (pr.state !== 'open' || pr.head.sha !== SHA) {
  console.log(`#${number} is closed or has moved past ${SHA}; nothing to post`);
  process.exit(0);
}

const files = await changedFiles(number);
const rendered = render(review, repo, files);
if (dryRun) {
  const text = preview(review, rendered);
  if (summary) appendFileSync(summary, `${text}\n`);
  else console.log(text);
  process.exit(0);
}

const submit = ({ body, comments }: Rendered): Promise<unknown> =>
  rest(`/pulls/${number}/reviews`, { method: 'POST', body: { commit_id: SHA, event: 'COMMENT', body, comments } });
// Two CI workflows that finish together both get here, and so does a rerun
// of a job that failed after the review went out.
// The check is skipped with the review, or it would report this run's
// findings next to the review of another. A run that posted its review and
// then failed on the check therefore leaves the commit without one: the
// review is what counts, and the check only mirrors it.
if (!repeat && (await reviewedHeads(number)).includes(SHA)) {
  console.log(`${SHA} already has a review; not posting another`);
  process.exit(0);
}
try {
  await submit(rendered);
} catch (error) {
  // GitHub refuses the whole review when one inline comment misses the diff,
  // so the second try carries every finding in the body instead.
  if (rendered.comments.length === 0 || !String(error).includes(': 422 ')) throw error;
  console.log('GitHub refused the inline comments; posting the findings in the body');
  await submit(render(review, repo, []));
}
await rest('/check-runs', {
  method: 'POST',
  body: {
    name: CHECK_NAME,
    head_sha: SHA,
    status: 'completed',
    // Never a failure: the review informs the merge, the gates decide it.
    conclusion: rendered.counts['must-fix'] > 0 ? 'neutral' : 'success',
    output: { title: tally(rendered), summary: `Review of \`${SHA.slice(0, 9)}\` posted on #${number}.` },
  },
});
console.log(`#${number} at ${SHA}: ${tally(rendered)}`);
