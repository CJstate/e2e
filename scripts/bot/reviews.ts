/** The reviews the bot has already posted, for the scripts that must not post one twice. */

import { rest } from '../review-label/github.ts';

/** The account the `e2e-oss-bot` App posts as. */
const BOT_LOGIN = 'e2e-oss-bot[bot]';

interface PostedReview {
  commit_id: string;
  user: { login: string } | null;
}

/** The commits of pull request `number` the bot has reviewed. */
export async function reviewedHeads(number: number): Promise<string[]> {
  const heads: string[] = [];
  for (let page = 1; ; page++) {
    const batch = (await rest(`/pulls/${number}/reviews?per_page=100&page=${page}`)) as PostedReview[];
    for (const review of batch) if (review.user?.login === BOT_LOGIN) heads.push(review.commit_id);
    if (batch.length < 100) return heads;
  }
}
