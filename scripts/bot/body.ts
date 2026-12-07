/**
 * Turns a parsed `review.json` into the one review `post.ts` submits: a body
 * in the shape the team's reviews settled on, and an inline comment for each
 * must-fix and should-fix that points at a line of the diff.
 *
 * Every string the agent wrote goes through `markdown.ts` first. A string
 * that shares its line with text written here is cut down to one line, and
 * one that keeps its lines starts a block of its own, so nothing the agent
 * wrote depends on what stands around it.
 */

import { defang, defangLine, type Target } from './markdown.ts';
import type { Finding, Review, Severity } from './review.ts';

/** GitHub refuses a comment over 65,536 characters. */
const MAX_BODY = 65_000;

const HEADINGS: Record<Severity, string> = { 'must-fix': 'Must fix', 'should-fix': 'Should fix', nit: 'Nits' };
const EARLIER: Record<Review['earlier'][number]['state'], string> = { fixed: 'Fixed', open: 'Still open', withdrawn: 'Withdrawn' };

/** A changed file as `GET /pulls/{n}/files` lists it; `patch` is absent for a binary or very large file. */
export interface ChangedFile {
  filename: string;
  patch?: string;
}

export interface InlineComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

export interface Rendered {
  body: string;
  comments: InlineComment[];
  /** How many findings of each severity the review holds. */
  counts: Record<Severity, number>;
}

/**
 * The new-side line numbers of `patch` a review comment may attach to, each
 * with the index of its hunk: GitHub refuses a comment whose range crosses
 * from one hunk into another.
 */
export function commentableLines(patch: string): Map<number, number> {
  const lines = new Map<number, number>();
  let next: number | undefined;
  let hunks = 0;
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk?.[1] !== undefined) {
      next = Number(hunk[1]);
      hunks++;
    } else if (next === undefined || row.startsWith('-') || row.startsWith('\\')) continue;
    else lines.set(next++, hunks);
  }
  return lines;
}

function permalink({ repo, sha }: Target, { path, line, startLine }: Finding): string | undefined {
  if (path === undefined) return undefined;
  const name = path.split('/').at(-1) ?? path;
  const range = line === undefined ? '' : startLine === undefined || startLine === line ? `#L${line}` : `#L${startLine}-L${line}`;
  const label = line === undefined ? name : `${name}:${startLine === undefined || startLine === line ? line : `${startLine}-${line}`}`;
  // In backticks, so nothing in a file name reads as Markdown. `parseReview` lets no backtick into a path.
  return `[\`${label}\`](https://github.com/${repo}/blob/${sha}/${path.split('/').map(encodeURIComponent).join('/')}${range})`;
}

/** The review to submit for `review` on `repo` (`owner/name`), given the files the PR changes. */
export function render(review: Review, repo: string, files: readonly ChangedFile[]): Rendered {
  const target: Target = { repo, sha: review.sha };
  const block = (text: string): string => defang(text.trim(), target);
  const line = (text: string): string => defangLine(text.replace(/\s+/g, ' ').trim(), target);
  const diff = new Map(files.map(({ filename, patch }) => [filename, patch === undefined ? undefined : commentableLines(patch)]));
  const comments: InlineComment[] = [];
  const counts: Rendered['counts'] = { 'must-fix': 0, 'should-fix': 0, nit: 0 };
  const sections: string[] = [`Reviewed \`${review.sha.slice(0, 9)}\`.`, block(review.summary)];

  if (review.earlier.length > 0) {
    sections.push(['**Earlier must-fix**', ...review.earlier.map(({ finding, state }) => `- ${EARLIER[state]}: ${line(finding)}`)].join('\n'));
  }
  for (const severity of ['must-fix', 'should-fix', 'nit'] as const) {
    const found = review.findings.filter((entry) => entry.severity === severity);
    if (found.length > 0) sections.push(`**${HEADINGS[severity]}**`);
    for (const [index, finding] of found.entries()) {
      counts[severity]++;
      const title = line(finding.title);
      const detail = finding.body === undefined ? '' : block(finding.body);
      const link = permalink(target, finding);
      const lines = finding.path === undefined ? undefined : diff.get(finding.path);
      const inline = severity !== 'nit' && finding.path !== undefined && finding.line !== undefined && lines?.has(finding.line) === true;
      if (inline && finding.path !== undefined && finding.line !== undefined) {
        const spans = finding.startLine !== undefined && finding.startLine !== finding.line && lines?.get(finding.startLine) === lines?.get(finding.line);
        comments.push({
          path: finding.path,
          line: finding.line,
          side: 'RIGHT',
          ...(spans && finding.startLine !== undefined ? { start_line: finding.startLine, start_side: 'RIGHT' as const } : {}),
          body: `**${HEADINGS[severity]}:** ${title}${detail === '' ? '' : `\n\n${detail}`}`,
        });
      }
      // Each finding is a list of one that starts at its own number, so its
      // detail can follow as a block at the start of the line.
      sections.push(`${index + 1}. ${link === undefined ? '' : `${link} - `}${title}`);
      if (!inline && detail !== '') sections.push(detail);
    }
  }
  for (const [heading, notes] of [['Verified', review.verified], ['For the maintainer', review.maintainer]] as const) {
    if (notes.length > 0) sections.push([`**${heading}**`, ...notes.map((note) => `- ${line(note)}`)].join('\n'));
  }

  const body = sections.join('\n\n');
  // Cutting it could cut an escape in half and bring back what `markdown.ts` took out.
  if (body.length > MAX_BODY) throw new Error(`the review is ${body.length} characters long, over the ${MAX_BODY} GitHub takes`);
  return { body, comments, counts };
}
