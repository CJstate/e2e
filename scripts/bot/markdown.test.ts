import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defang, defangLine } from './markdown.ts';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const TARGET = { repo: 'e2e-inc/e2e', sha: SHA };
const clean = (text: string): string => defang(text, TARGET);
const RUN = 'https://github.com/e2e-inc/e2e/actions/runs/12/job/34';
/** A zero-width space, written out so a test shows where one lands. */
const Z = '\u200B';

test('leaves plain prose, inline code, and an address inside the repository alone', () => {
  for (const text of [
    'The lock is **released** twice on timeout: see #123 (and #124).',
    `CI: ${RUN}`,
    'Uses `@e2e-dev/core`, `<div>`, `a[0]`, `$HOME`, and `[x](https://evil.example)`.',
    '- one ~~two~~\n- three\n\n> quoted',
  ]) {
    assert.equal(clean(text), text);
  }
});

test('links a code span that is a path and a line to the reviewed commit', () => {
  const blob = `https://github.com/e2e-inc/e2e/blob/${SHA}`;
  assert.equal(clean('see `packages/core/src/a_b.ts:12-20` and `README.md:3`'), `see [\`packages/core/src/a_b.ts:12-20\`](${blob}/packages/core/src/a_b.ts#L12-L20) and [\`README.md:3\`](${blob}/README.md#L3)`);
  for (const code of ['`../a.ts:1`', '`a.ts`', '`a.ts:x`', '`a b.ts:1`', '`https://evil.example:1`']) assert.equal(clean(code), code);
  // Behind a `!` it would be an image.
  assert.equal(clean('!`a.ts:1`'), '!`a.ts:1`');
});

test('breaks a mention wherever GitHub would link one', () => {
  assert.equal(clean('cc @octocat, /@a _@b_ (@e2e-inc/core) bob@_evil.example'), `cc @${Z}octocat, /@${Z}a _@${Z}b_ (@${Z}e2e-inc/core) bob@${Z}_evil.example`);
  assert.equal(clean('&#64;octocat &commat;octocat R&D'), `&amp;${Z}#64;octocat &amp;commat;octocat R&D`);
});

test('breaks every address but a plain page of the repository', () => {
  assert.equal(clean('see https://evil.example/a now'), `see https:${Z}//evil.example/a now`);
  assert.equal(clean('HTTP://evil.example Www.evil.example xmpp://evil'), `HTTP:${Z}//evil.example Www${Z}.evil.example xmpp:${Z}//evil`);
  assert.equal(clean('octocat/repo#12 octocat/repo\\#12'), `octocat/repo${Z}#12 octocat/repo\\${Z}#12`);
  for (const address of [
    'https://github.com/e2e-inc/e2e-evil/a',
    'https://github.com/e2e-inc/e2e/../../evil/repo',
    'https://github.com/e2e-inc/e2e/%2e%2e/%2E%2E/evil/repo',
    'https://github.com/e2e-inc/e2e/&period;&period;/evil',
    // GitHub reads an address on through these, into a path that climbs out.
    'https://github.com/e2e-inc/e2e/x(/../../evil/repo)',
  ]) {
    assert.ok(clean(address).startsWith(`https:${Z}//github.com/`), address);
  }
  assert.equal(clean(`${RUN}\`/../..\``), `${RUN.replace('://', `:${Z}//`)}\`/../..\``);
});

test('keeps no link or image the agent wrote, only its text', () => {
  assert.equal(clean('[docs](https://evil.example/a)'), `\\[docs\\](https:${Z}//evil.example/a)`);
  assert.equal(clean(`[run](${RUN})`), `\\[run\\](${RUN.replace('://', `:${Z}//`)})`);
  assert.equal(clean('![alt](//evil.example/p.png)'), '!\\[alt\\](//evil.example/p.png)');
  assert.equal(clean('[x][ref]\n\n[ref]: //evil.example'), '\\[x\\]\\[ref\\]\n\n\\[ref\\]: //evil.example');
  assert.equal(clean('\\[kept\\]'), '\\[kept\\]');
});

test('escapes raw HTML, character references, and math', () => {
  assert.equal(clean('<a href="//evil.example">x</a> <!-- x -->'), '&lt;a href="//evil.example">x&lt;/a> &lt;!-- x -->');
  assert.equal(clean('a < b && c, &#91;x&#93;'), `a &lt; b && c, &amp;${Z}#91;x&amp;${Z}#93;`);
  assert.equal(clean('$\\href{//evil.example}{x}$'), '\uFF04\\href{//evil.example}{x}\uFF04');
});

test('does not take for code what GitHub may render as prose', () => {
  // A pair cannot cross a line, and a backtick left alone is escaped so GitHub pairs none either.
  assert.equal(clean('foo `\n` @a `'), 'foo \\`\n` @a `');
  assert.equal(clean('`a\n@b `c'), `\\\`a\n@${Z}b \\\`c`);
  // An escaped backtick opens nothing.
  assert.equal(clean('\\`@a`'), `\\\`@${Z}a\\\``);
  // A table splits its cells before it reads code.
  assert.equal(clean('| ` | @a | ` |'), `| \\\` | @${Z}a | \\\` |`);
  // Inside a list item or a quote a fence ends with it, so it is not read as one.
  assert.equal(clean('- ```\n@b'), `- \\\`\\\`\\\`\n@${Z}b`);
  assert.equal(clean('x ~~~ y'), 'x \\~\\~\\~ y');
});

test('writes a fenced block out as escaped lines in a <pre>, which is code wherever it lands', () => {
  assert.equal(clean('Run:\n```sh\npnpm test <a> && echo @b\n\n```\nDone @c'), `Run:\n\n<pre>pnpm test &lt;a&gt; &amp;&amp; echo @b\n</pre>\n\nDone @${Z}c`);
  assert.equal(clean('~~~\n```\n</pre>@a\n~~~'), '<pre>```\n&lt;/pre&gt;@a</pre>');
  // GitHub and this file can disagree on which line opens and which closes; neither reading leaves prose raw.
  assert.equal(clean('x\n ~~~\n~~~\n@a\n~~~'), `x\n\n<pre></pre>\n\n@${Z}a\n\n<pre></pre>`);
  assert.equal(clean('x\n```\n@a'), 'x\n\n<pre>@a</pre>');
});

test('reads one line as one line', () => {
  assert.equal(defangLine('~~~ @a `b`', TARGET), `\\~\\~\\~ @${Z}a \`b\``);
});
