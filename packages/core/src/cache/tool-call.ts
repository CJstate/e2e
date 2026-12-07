/** Read-only project-tool calls in a recording: their input and output as plain JSON. */

import { canonicalJson } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { MAX_TRACE_INPUT_CHARS } from './trace.ts';

/** Max serialized JSON size admitted for a recorded `callTool` input. */
const MAX_TRACE_TOOL_INPUT_BYTES = 16 * 1024;

/**
 * What a plain JSON value may hold. An input is stored on disk and replayed
 * verbatim, so its strings follow the trace input cap. An output is kept as
 * a digest only, so a long string (an email body) is fine there.
 */
type JsonLimits = { readonly maxDepth: number; readonly maxStringChars: number; readonly exact: boolean };

/**
 * An input is refused, not bent, where storing it would change it: an own
 * property set to `undefined`, which JSON leaves out, and `-0`, which it
 * writes as `0`. The stored input would differ from the one the recorded
 * call had, and a schema may read the two apart.
 */
const INPUT_LIMITS: JsonLimits = { maxDepth: 16, maxStringChars: MAX_TRACE_INPUT_CHARS, exact: true };
const OUTPUT_LIMITS: JsonLimits = { maxDepth: 32, maxStringChars: Number.POSITIVE_INFINITY, exact: false };

/**
 * `value` as plain JSON, or undefined when it is not plain JSON within
 * `limits`. Rejects what `JSON.stringify` would bend instead of keep: a
 * non-finite number (it writes `null`), a class instance such as a `Map`,
 * `Error`, `Date`, or `Promise` (it writes `{}` or a string), a function,
 * symbol, or bigint, a cycle, an array with a hole (it writes `null`) or
 * a named property (it leaves it out), and an object with a `toJSON`
 * method, enumerable or not (it writes what that returns). An `undefined`
 * object entry is left out, as JSON leaves it out, or refused when `limits`
 * is exact, and so is `-0`.
 */
function normalizePlainJson(value: unknown, limits: JsonLimits): JsonValue | undefined {
  const ancestors = new Set<object>();
  const walk = (current: unknown, depth: number): JsonValue | undefined => {
    if (depth > limits.maxDepth) return undefined;
    if (current === null || typeof current === 'boolean') return current;
    if (typeof current === 'number') return Number.isFinite(current) && !(limits.exact && Object.is(current, -0)) ? current : undefined;
    if (typeof current === 'string') return current.length <= limits.maxStringChars ? current : undefined;
    if (typeof current !== 'object' || ancestors.has(current)) return undefined;
    const proto: unknown = Object.getPrototypeOf(current);
    const isArray = Array.isArray(current);
    if (!isArray && proto !== Object.prototype && proto !== null) return undefined;
    // `JSON.stringify`, and so the model, reads what `toJSON` returns, which the walk below never sees.
    if ('toJSON' in current && typeof current.toJSON === 'function') return undefined;
    ancestors.add(current);
    try {
      if (isArray) {
        if (Object.keys(current).length !== current.length) return undefined;
        const items: JsonValue[] = [];
        for (const item of current) {
          const normalized = walk(item, depth + 1);
          if (normalized === undefined) return undefined;
          items.push(normalized);
        }
        return items;
      }
      const entries: [string, JsonValue][] = [];
      for (const [key, item] of Object.entries(current)) {
        if (item === undefined) {
          if (limits.exact) return undefined;
          continue;
        }
        const normalized = walk(item, depth + 1);
        if (normalized === undefined) return undefined;
        entries.push([key, normalized]);
      }
      // `fromEntries` defines each key, so a `__proto__` key stays an own property.
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(current);
    }
  };
  // A getter on a tool's output may throw; such an output is not cacheable, not a step failure.
  try {
    return walk(value, 0);
  } catch {
    return undefined;
  }
}

/**
 * Whether `redact` changes a key or a string or number anywhere in
 * `value`: it holds a configured secret. Each is checked as it is, not as
 * JSON text, which escapes a newline, a quote, or a backslash and so hides
 * a secret that holds one.
 */
export function holdsSecret(value: unknown, redact: (text: string) => string): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string' || typeof next === 'number') {
      const text = String(next);
      if (redact(text) !== text) return true;
    } else if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (next !== null && typeof next === 'object') {
      for (const [key, item] of Object.entries(next)) pending.push(key, item);
    }
  }
  return false;
}

/**
 * `json` as a recording keeps it, or undefined when there is none, its
 * canonical text is over `maxBytes`, or it holds a configured secret.
 */
function storable(json: JsonValue | undefined, redact: (text: string) => string, maxBytes = Number.POSITIVE_INFINITY): JsonValue | undefined {
  if (json === undefined) return undefined;
  const fits = maxBytes === Number.POSITIVE_INFINITY || Buffer.byteLength(canonicalJson(json), 'utf8') <= maxBytes;
  return fits && !holdsSecret(json, redact) ? json : undefined;
}

/** A tool's output as plain JSON, or undefined when it is not plain JSON or holds a configured secret. */
export function plainToolOutput(value: unknown, redact: (text: string) => string): JsonValue | undefined {
  return storable(normalizePlainJson(value === undefined ? null : value, OUTPUT_LIMITS), redact);
}

/** A tool's input as stored, or undefined when it is not plain JSON, is too large, or holds a configured secret. */
export function sanitizeToolInput(value: unknown, redact: (text: string) => string): JsonValue | undefined {
  return storable(normalizePlainJson(value === undefined ? {} : value, INPUT_LIMITS), redact, MAX_TRACE_TOOL_INPUT_BYTES);
}

/** A recorded `callTool` input, as read from disk, or undefined when it is not one. */
export function readToolInputJson(document: unknown): JsonValue | undefined {
  return storable(normalizePlainJson(document, INPUT_LIMITS), (text) => text, MAX_TRACE_TOOL_INPUT_BYTES);
}

/**
 * Whether `value`, a schema's parse of a recorded input, is that input
 * still. A schema that transforms its input already transformed the recorded
 * one, so parsing it again would hand `execute` a different input.
 */
export function sameToolInput(value: unknown, input: JsonValue): boolean {
  const json = normalizePlainJson(value, INPUT_LIMITS);
  return json !== undefined && canonicalJson(json) === canonicalJson(input);
}
