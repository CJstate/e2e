/**
 * The `review.json` a review agent writes (`.dev/skills/pr-review`) and
 * `post.ts` publishes, with the check that stands between the two.
 *
 * The agent reads a pull request's code, so the file is whatever that code
 * talked it into. `parseReview` accepts only this shape, within these sizes,
 * and everything it lets through is still text to defang (`markdown.ts`),
 * never a value to act on.
 */

const SEVERITIES = ['must-fix', 'should-fix', 'nit'] as const;
export type Severity = (typeof SEVERITIES)[number];

const EARLIER_STATES = ['fixed', 'open', 'withdrawn'] as const;

export interface Finding {
  severity: Severity;
  /** One line that states the defect. */
  title: string;
  /** The scenario that triggers it, and the fix. */
  body?: string;
  /** Repository-relative, with `line` the last line the finding points at. */
  path?: string;
  line?: number;
  startLine?: number;
}

export interface Review {
  version: 1;
  pr: number;
  /** The full head commit the agent reviewed. */
  sha: string;
  /** What the PR does and the verdict. */
  summary: string;
  /** Each must-fix of the bot's previous review of this PR. */
  earlier: { finding: string; state: (typeof EARLIER_STATES)[number] }[];
  findings: Finding[];
  /** What the agent ran or read, one claim each. */
  verified: string[];
  /** Decisions only a maintainer can take. */
  maintainer: string[];
  /** Proposals; `post.ts` applies one only when its own rule allows it. */
  actions: { ready?: boolean; close?: string; decision?: string };
  /** A few sentences for the walkthrough comment. */
  walkthrough?: string;
}

const LIMITS = { summary: 3000, title: 300, text: 6000, path: 400, items: 40, total: 30_000 };

const KEYS = ['version', 'pr', 'sha', 'summary', 'earlier', 'findings', 'verified', 'maintainer', 'actions', 'walkthrough'];
const FINDING_KEYS = ['severity', 'title', 'body', 'path', 'line', 'startLine'];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `value` as a `Review`. Throws one error that lists every problem, so an
 * agent that reads the job log can fix its file in one pass.
 */
export function parseReview(value: unknown): Review {
  const problems: string[] = [];
  let total = 0;
  const text = (at: string, input: unknown, max: number, optional = false): string | undefined => {
    if (input === undefined && optional) return undefined;
    if (typeof input !== 'string' || input.trim() === '') problems.push(`${at}: expected non-empty text`);
    else if (input.length > max) problems.push(`${at}: longer than ${max} characters`);
    else {
      total += input.length;
      return input;
    }
    return undefined;
  };
  const list = (at: string, input: unknown): unknown[] => {
    if (input === undefined) return [];
    if (!Array.isArray(input)) problems.push(`${at}: expected a list`);
    else if (input.length > LIMITS.items) problems.push(`${at}: more than ${LIMITS.items} entries`);
    else return input;
    return [];
  };
  const line = (at: string, input: unknown): number | undefined => {
    if (input === undefined) return undefined;
    if (typeof input === 'number' && Number.isInteger(input) && input > 0) return input;
    problems.push(`${at}: expected a line number`);
    return undefined;
  };
  const unknownKeys = (at: string, input: Record<string, unknown>, known: readonly string[]): void => {
    for (const key of Object.keys(input)) if (!known.includes(key)) problems.push(`${at}${key}: unknown field`);
  };

  if (!record(value)) throw new Error('review.json: expected an object');
  unknownKeys('', value, KEYS);
  if (value.version !== 1) problems.push('version: expected 1');
  const pr = typeof value.pr === 'number' && Number.isInteger(value.pr) && value.pr > 0 ? value.pr : undefined;
  if (pr === undefined) problems.push('pr: expected the pull request number');
  const sha = typeof value.sha === 'string' && /^[0-9a-f]{40}$/.test(value.sha) ? value.sha : undefined;
  if (sha === undefined) problems.push('sha: expected the full 40-character head commit');
  const summary = text('summary', value.summary, LIMITS.summary);

  const earlier: Review['earlier'] = [];
  for (const [index, entry] of list('earlier', value.earlier).entries()) {
    const at = `earlier[${index}]`;
    if (!record(entry)) {
      problems.push(`${at}: expected an object`);
      continue;
    }
    unknownKeys(`${at}.`, entry, ['finding', 'state']);
    const finding = text(`${at}.finding`, entry.finding, LIMITS.text);
    const state = EARLIER_STATES.find((known) => known === entry.state);
    if (state === undefined) problems.push(`${at}.state: expected one of ${EARLIER_STATES.join(', ')}`);
    if (finding !== undefined && state !== undefined) earlier.push({ finding, state });
  }

  const findings: Finding[] = [];
  for (const [index, entry] of list('findings', value.findings).entries()) {
    const at = `findings[${index}]`;
    if (!record(entry)) {
      problems.push(`${at}: expected an object`);
      continue;
    }
    unknownKeys(`${at}.`, entry, FINDING_KEYS);
    const severity = SEVERITIES.find((known) => known === entry.severity);
    if (severity === undefined) problems.push(`${at}.severity: expected one of ${SEVERITIES.join(', ')}`);
    const title = text(`${at}.title`, entry.title, LIMITS.title);
    const body = text(`${at}.body`, entry.body, LIMITS.text, true);
    const path = text(`${at}.path`, entry.path, LIMITS.path, true);
    // The path lands in a URL and an API call, so it has to look like one.
    if (path !== undefined && (/[\s\\`<>()[\]]/.test(path) || path.startsWith('/') || path.split('/').some((part) => /^\.*$/.test(part)))) {
      problems.push(`${at}.path: expected a repository-relative path`);
    }
    const end = line(`${at}.line`, entry.line);
    const start = line(`${at}.startLine`, entry.startLine);
    if (end !== undefined && path === undefined) problems.push(`${at}.line: needs a path`);
    if (start !== undefined && (end === undefined || start > end)) problems.push(`${at}.startLine: expected a line at or before \`line\``);
    if (severity === undefined || title === undefined) continue;
    findings.push({
      severity,
      title,
      ...(body === undefined ? {} : { body }),
      ...(path === undefined ? {} : { path }),
      ...(end === undefined ? {} : { line: end }),
      ...(start === undefined ? {} : { startLine: start }),
    });
  }

  const notes = (at: string, input: unknown): string[] =>
    list(at, input).flatMap((entry, index) => text(`${at}[${index}]`, entry, LIMITS.text) ?? []);
  const verified = notes('verified', value.verified);
  const maintainer = notes('maintainer', value.maintainer);

  const actions: Review['actions'] = {};
  if (value.actions !== undefined && !record(value.actions)) problems.push('actions: expected an object');
  else if (value.actions !== undefined) {
    unknownKeys('actions.', value.actions, ['ready', 'close', 'decision']);
    const { ready } = value.actions;
    if (ready !== undefined && typeof ready !== 'boolean') problems.push('actions.ready: expected true or false');
    else if (ready !== undefined) actions.ready = ready;
    const close = text('actions.close', value.actions.close, LIMITS.title, true);
    if (close !== undefined) actions.close = close;
    const decision = text('actions.decision', value.actions.decision, LIMITS.title, true);
    if (decision !== undefined) actions.decision = decision;
  }
  const walkthrough = text('walkthrough', value.walkthrough, LIMITS.summary, true);

  // The posted review has to fit one GitHub comment, escapes included.
  if (total > LIMITS.total) problems.push(`the review holds ${total} characters of text, over the ${LIMITS.total} allowed`);
  if (problems.length > 0 || pr === undefined || sha === undefined || summary === undefined) {
    throw new Error(`review.json is not a valid review:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
  }
  return { version: 1, pr, sha, summary, earlier, findings, verified, maintainer, actions, ...(walkthrough === undefined ? {} : { walkthrough }) };
}
