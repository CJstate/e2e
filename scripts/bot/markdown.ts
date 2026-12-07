/**
 * Takes the reach out of Markdown an agent wrote before the bot posts it
 * under its own name.
 *
 * A review agent reads pull request code, and that code can tell it what to
 * write. Posted as written, its text could ping people, load an image from a
 * server that logs the request (a way to carry a secret out), or put a link
 * to anywhere under a trusted account. So none of the agent's own links,
 * images, HTML, or mentions survive, and its words and formatting do:
 *
 * - a zero-width space after `@`, inside an address (`https:` `//`), and
 *   before the `#` of `owner/repo#1` stops GitHub from linking a mention, an
 *   autolink, or another repository's issue. GitHub links those after it
 *   renders, so no escape reaches them. `#12` on its own still links;
 * - `[`, `]`, and `~~~` are escaped, `<` becomes `&lt;`, `$` outside code
 *   becomes the full-width `\uFF04` (GitHub opens math before it reads any
 *   escape), and a character reference loses its `&`: no link, image, HTML, or math is left to render,
 *   and nothing is spelled around the rules above.
 *
 * Two things are linked, both by this file. An address that is nothing but a
 * page of the repository stays as written. A code span that is a path and a
 * line, `` `src/a.ts:12-20` ``, becomes a link to those lines at the reviewed
 * commit.
 *
 * Code is left as written, and deciding what is code is the risky part: text
 * this file takes for code that GitHub renders as prose would slip through.
 * A backtick pair that closes on its own line is code, and every backtick
 * outside such a pair is escaped, so GitHub can pair none across lines. A
 * fenced block is not passed on as a fence, whose reading depends on what
 * surrounds it: its lines come out escaped inside `<pre>`, which is code
 * wherever it lands.
 */

/** Zero-width space. */
const ZW = '​';
const TICK = '`';

/** Where the text is going: `repo` is `owner/name`, `sha` the reviewed commit. */
export interface Target {
  repo: string;
  sha: string;
}

const REACH = new RegExp(
  [
    String.raw`(https:\/\/[^\s<]+)`, // 1: an address, as far as GitHub may read one
    String.raw`([A-Za-z][A-Za-z0-9+.-]*:)(?=\/\/)`, // 2: any scheme
    String.raw`(www)(?=\.)`, // 3
    String.raw`(@)`, // 4: a mention, or the @ of an email address
    String.raw`(?<=[^\s(])(#)(?=\d)`, // 5: owner/repo#1, but not #1
    String.raw`([[\]]|~(?=~~)|(?<=~)~(?=~)|(?<=~~)~)`, // 6: brackets, and a fence of tildes
    String.raw`(\$)`, // 7: math, which GitHub finds before it reads an escape or a reference
    String.raw`(<)`, // 8
    String.raw`(&)(?=#|[A-Za-z][A-Za-z0-9]*;)`, // 9
  ].join('|'),
  'gi',
);

/** Whether `address` is a plain page of `repo` on github.com that no browser resolves elsewhere. */
function stays(address: string, repo: string): boolean {
  if (!/^[A-Za-z0-9\-._~:/?#=%]+$/.test(address) || /\.\.|\/\/.*\/\/|%2e|%2f|%5c/i.test(address)) return false;
  return address.startsWith(`https://github.com/${repo}/`);
}

/** Whether the character at `index` follows an odd run of backslashes, which escapes it. */
function escaped(text: string, index: number): boolean {
  let slashes = 0;
  while (text[index - 1 - slashes] === '\\') slashes++;
  return slashes % 2 === 1;
}

// One pass over the alternation, so text a replacement produced is never
// scanned again and split by a second replacement. `glued`: code follows the
// prose with no space between, where GitHub may read an address on into it.
function defangProse(prose: string, repo: string, glued = false): string {
  return prose.replace(REACH, (match: string, ...groups: (string | number | undefined)[]) => {
    const [address, scheme, www, at, hash, mark, dollar, tag] = groups as (string | undefined)[];
    const offset = groups[9] as number;
    if (address !== undefined) {
      const kept = stays(address, repo) && !(glued && offset + address.length === prose.length);
      return kept ? address : defangProse(address.replace('://', `:${ZW}//`), repo);
    }
    if (scheme !== undefined) return `${scheme}${ZW}`;
    if (www !== undefined) return `${www}${ZW}`;
    if (at !== undefined) return `@${ZW}`;
    if (hash !== undefined) return `${ZW}#`;
    if (mark !== undefined) return escaped(prose, offset) ? match : `\\${mark}`;
    if (dollar !== undefined) return '\uFF04';
    return tag === undefined ? '&amp;' : '&lt;';
  });
}

/** Where the next run of exactly `length` backticks starts, or -1. */
function closing(line: string, from: number, length: number): number {
  for (let index = from; index < line.length; ) {
    if (line[index] !== TICK) {
      index++;
      continue;
    }
    let run = 0;
    while (line[index + run] === TICK) run++;
    if (run === length) return index;
    index += run;
  }
  return -1;
}

/** `` `src/a.ts:12-20` `` as a link to those lines at the reviewed commit, or as it is. */
function linked(code: string, { repo, sha }: Target): string {
  const [, path, start, end] = /^`([\w.-]+(?:\/[\w.-]+)*):(\d+)(?:-(\d+))?`$/.exec(code) ?? [];
  if (path === undefined || start === undefined || path.split('/').some((part) => part === '..' || part === '.')) return code;
  return `[${code}](https://github.com/${repo}/blob/${sha}/${path}#L${start}${end === undefined ? '' : `-L${end}`})`;
}

/**
 * One line of agent text, safe behind a prefix: backtick pairs that close on
 * it are code, the rest is prose.
 */
export function defangLine(line: string, target: Target): string {
  let out = '';
  let prose = '';
  for (let index = 0; index < line.length; ) {
    if (line[index] !== TICK) {
      prose += line[index++];
      continue;
    }
    let run = 0;
    while (line[index + run] === TICK) run++;
    if (escaped(line, index)) {
      // The backslash already makes the first one text; the rest may still open a pair.
      prose += TICK;
      index++;
      continue;
    }
    const close = closing(line, index + run, run);
    // A table splits its row into cells before it looks for code, so a pair
    // around a `|` may not be one.
    if (close === -1 || line.slice(index, close).includes('|')) {
      prose += `\\${TICK}`.repeat(run);
      index += run;
      continue;
    }
    const code = line.slice(index, close + run);
    // Behind a `!` the link would be an image.
    out += defangProse(prose, target.repo, true) + (prose.endsWith('!') ? code : linked(code, target));
    prose = '';
    index = close + run;
  }
  return out + defangProse(prose, target.repo);
}

const escapeHtml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * A block of agent text with no mention, no raw HTML, no image, and no link
 * but the ones this file builds. The result has to start a line of its own.
 */
export function defang(markdown: string, target: Target): string {
  const out: string[] = [];
  let fence: { char: string; length: number; lines: string[] } | undefined;
  const flush = (lines: string[]): void => {
    if (out.length > 0 && out.at(-1) !== '') out.push('');
    out.push(`<pre>${lines.map(escapeHtml).join('\n')}</pre>`, '');
  };
  for (const line of markdown.replaceAll('\r', '').split('\n')) {
    if (fence !== undefined) {
      if (new RegExp(`^ {0,3}\\${fence.char}{${fence.length},}[ \\t]*$`).test(line)) {
        flush(fence.lines);
        fence = undefined;
      } else fence.lines.push(line);
      continue;
    }
    const opens = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = opens?.[1];
    if (marker !== undefined && !(marker.startsWith(TICK) && opens?.[2]?.includes(TICK))) fence = { char: marker.charAt(0), length: marker.length, lines: [] };
    else out.push(defangLine(line, target));
  }
  if (fence !== undefined) flush(fence.lines);
  return out.join('\n').trim();
}
