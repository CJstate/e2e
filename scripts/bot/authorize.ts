/**
 * Decides whether the bot reviews a pull request now, and how, for the first
 * job of `.github/workflows/bot-review.yml`.
 *
 * Three events ask: a CI workflow finished on a PR (`workflow_run`), a
 * maintainer commented `/review` or `/walkthrough` (`issue_comment`), or
 * someone with write access started the workflow by hand
 * (`workflow_dispatch`, with a `pr` input).
 *
 * The answer carries a mode. `execute` lets the agent run the PR's code and
 * is for PRs by the team and for reviews a maintainer asked for. Every other
 * PR gets `read-only`, where the agent reads files and runs nothing, so code
 * from outside the team never runs next to a model key unasked.
 *
 * A comment names no commit, and an outside author can push between the
 * maintainer reading the code and the job starting. So a command on such a
 * PR has to name the commit it vouches for, in full: an author who picks
 * both commits can make two that share a short prefix.
 *
 * Reads the event from `GITHUB_EVENT_PATH`, the PR live, and the team from
 * `.github/team.txt` in the default branch checkout. Never checks out or
 * runs PR code. Writes `review`, `number`, `sha`, `task`, `mode`, and
 * `repeat` to `GITHUB_OUTPUT`.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { ciBlockers } from '../review-label/gates.ts';
import { snapshot } from '../review-label/snapshot.ts';
import { triggeringPullRequest } from '../workflow-run/pull-request.ts';
import { reviewedHeads } from './reviews.ts';

/** A full commit id: how much of one a command has to spell out to vouch for it. */
const FULL_COMMIT = 40;

export type Task = 'review' | 'walkthrough';

export type Trigger = { kind: 'ci' } | { kind: 'manual' } | { kind: 'command'; task: Task; commenter: string; commit?: string };

export interface Subject {
  /** GraphQL `PullRequestState`. */
  state: string;
  isDraft: boolean;
  author: string | null;
  head: string;
  /** Why CI on the head is not green; empty once it is. */
  blockers: string[];
  /** The commits the bot already reviewed on this PR. */
  reviewedHeads: string[];
}

/** `repeat`: a maintainer asked, so the commit gets a review even when it has one. */
export type Decision = { review: false; reason: string } | { review: true; task: Task; mode: 'execute' | 'read-only'; repeat: boolean };

/** The slice of an `issue_comment` payload a command is read from. */
export interface CommandPayload {
  issue: { number: number; state: string; pull_request?: unknown };
  comment: { body: string; user: { login: string } | null };
}

/** The logins in `.github/team.txt`, lowercased: one per line, `#` starts a comment. */
export function parseTeam(text: string): Set<string> {
  const logins = text.split('\n').map((line) => line.replace(/#.*/, '').trim().toLowerCase());
  return new Set(logins.filter((login) => login !== ''));
}

/** The command a comment gives, or undefined when it is anything but a command alone on an open PR. */
export function commandRequest({ issue, comment }: CommandPayload): { number: number; task: Task; commenter: string; commit?: string } | undefined {
  if (issue.pull_request === undefined || issue.state !== 'open' || comment.user === null) return undefined;
  const [, task, commit] = /^\/(review|walkthrough)(?: +([0-9a-f]{7,40}))?$/.exec(comment.body.trim()) ?? [];
  if (task !== 'review' && task !== 'walkthrough') return undefined;
  return { number: issue.number, task, commenter: comment.user.login, ...(commit === undefined ? {} : { commit }) };
}

export function decide(trigger: Trigger, pr: Subject, team: ReadonlySet<string>): Decision {
  if (pr.state !== 'OPEN') return { review: false, reason: 'the PR is not open' };
  const fromTeam = pr.author !== null && team.has(pr.author.toLowerCase());
  if (trigger.kind === 'command') {
    if (!team.has(trigger.commenter.toLowerCase())) return { review: false, reason: 'the command did not come from a maintainer' };
    if (trigger.commit !== undefined && !pr.head.startsWith(trigger.commit)) return { review: false, reason: 'the command names a commit that is not the head' };
    if (!fromTeam && (trigger.commit === undefined || trigger.commit.length < FULL_COMMIT)) {
      return { review: false, reason: `a command on a PR from outside the team has to name the head commit in full, all ${FULL_COMMIT} characters` };
    }
    return { review: true, task: trigger.task, mode: 'execute', repeat: true };
  }
  // A dispatch names no commit either, so it runs outside code no more than CI does.
  if (trigger.kind === 'manual') return { review: true, task: 'review', mode: fromTeam ? 'execute' : 'read-only', repeat: true };
  if (pr.isDraft) return { review: false, reason: 'the PR is a draft' };
  if (pr.reviewedHeads.includes(pr.head)) return { review: false, reason: 'this commit already has a review' };
  if (pr.blockers.length > 0) return { review: false, reason: `CI is not green on this commit: ${pr.blockers.length} blocker(s)` };
  return { review: true, task: 'review', mode: fromTeam ? 'execute' : 'read-only', repeat: false };
}

/** The trigger and the PR number the event names, or undefined when it names none. */
async function request(event: string, payload: unknown): Promise<{ trigger: Trigger; number: number } | undefined> {
  if (event === 'workflow_run') {
    const pr = await triggeringPullRequest();
    return pr === undefined ? undefined : { trigger: { kind: 'ci' }, number: pr.number };
  }
  if (event === 'issue_comment') {
    const command = commandRequest(payload as CommandPayload);
    if (command === undefined) return undefined;
    const { number, ...rest } = command;
    return { trigger: { kind: 'command', ...rest }, number };
  }
  if (event === 'workflow_dispatch') {
    const number = Number((payload as { inputs?: { pr?: string } }).inputs?.pr);
    return Number.isInteger(number) && number > 0 ? { trigger: { kind: 'manual' }, number } : undefined;
  }
  return undefined;
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output } = process.env;
  if (!event || !eventPath || !output) {
    process.stderr.write('GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, and GITHUB_OUTPUT are required\n');
    process.exit(2);
  }
  const skip = (reason: string): never => {
    console.log(`no review: ${reason}`);
    appendFileSync(output, 'review=false\n');
    process.exit(0);
  };
  const asked = await request(event, JSON.parse(readFileSync(eventPath, 'utf8')));
  if (asked === undefined) skip('the event names no pull request to review');
  else {
    const { trigger, number } = asked;
    const pr = await snapshot(number);
    // The run of the newer head settles a PR that moved while it was read.
    if (pr.moved) skip(`#${number} got a push while it was being checked`);
    const decision = decide(
      trigger,
      { state: pr.state, isDraft: pr.isDraft, author: pr.author, head: pr.head, blockers: ciBlockers(pr), reviewedHeads: await reviewedHeads(number) },
      parseTeam(readFileSync('.github/team.txt', 'utf8')),
    );
    if (!decision.review) skip(`#${number}: ${decision.reason}`);
    else {
      console.log(`#${number} at ${pr.head}: ${decision.task}, ${decision.mode}`);
      appendFileSync(output, `review=true\nnumber=${number}\nsha=${pr.head}\ntask=${decision.task}\nmode=${decision.mode}\nrepeat=${decision.repeat}\n`);
    }
  }
}
