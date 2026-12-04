import { describe, expect, it } from 'vitest';
import { plainToolOutput, sanitizeToolInput } from '@e2e-dev/core/lib/cache/tool-call';

const identity = (text: string): string => text;

describe('tool inputs and outputs a recording keeps', () => {
  it('keeps a call that returned nothing as null, and one given no input as an empty input', () => {
    expect(plainToolOutput(undefined, identity)).toBeNull();
    expect(sanitizeToolInput(undefined, identity)).toEqual({});
  });

  it.each(['s3cret-token', 's3cret\ntoken', 's3cret"token', 's3cret\\token'])('refuses a configured secret %j in an input or an output', (secret) => {
    const redact = (text: string): string => text.replaceAll(secret, '<secret:tok>');
    expect(plainToolOutput({ code: secret }, redact)).toBeUndefined();
    expect(plainToolOutput({ [secret]: 'x' }, redact)).toBeUndefined();
    expect(sanitizeToolInput({ token: secret }, redact)).toBeUndefined();
  });

  it.each([
    ['a cycle', (() => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      return cyclic;
    })()],
    ['a Map', new Map([['a', 1]])],
    ['an Error', { error: new Error('boom') }],
    ['a Date', { at: new Date(0) }],
    ['a RegExp', { match: /x/u }],
    ['a Promise', { later: Promise.resolve(1) }],
    ['NaN', { count: Number.NaN }],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['a function', { run: () => 1 }],
    ['a bigint', { id: 1n }],
    ['an async iterable', (async function* () {
      yield 'x';
    })()],
    ['an array with a named property', Object.assign(['a'], { label: 'x' })],
    ['an array with a hole', Object.assign([1], { 2: 3 })],
  ])('refuses an output holding %s instead of bending it', (_label, output) => {
    expect(plainToolOutput(output, identity)).toBeUndefined();
  });

  it('keeps a long output string that a stored input would refuse', () => {
    const output = { code: '482910', body: 'x'.repeat(10_000) };
    expect(plainToolOutput(output, identity)).toEqual(output);
    expect(sanitizeToolInput(output, identity)).toBeUndefined();
  });

  it('keeps a __proto__ key as data', () => {
    const output: unknown = JSON.parse('{"__proto__":{"admin":true}}');
    expect(JSON.stringify(plainToolOutput(output, identity))).toBe('{"__proto__":{"admin":true}}');
    expect(Object.prototype).not.toHaveProperty('admin');
  });

  it('refuses an input that storing would change: a property set to undefined, an array with a named property, or -0', () => {
    expect(sanitizeToolInput({ item: 'book', note: undefined }, identity)).toBeUndefined();
    expect(sanitizeToolInput({ offset: -0 }, identity)).toBeUndefined();
    expect(sanitizeToolInput({ items: Object.assign(['book'], { label: 'x' }) }, identity)).toBeUndefined();
    expect(sanitizeToolInput({ item: 'book' }, identity)).toEqual({ item: 'book' });
  });
});
