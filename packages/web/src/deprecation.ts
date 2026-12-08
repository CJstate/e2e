/**
 * The runtime notice of a deprecated fixture method, which CONTRIBUTING.md's
 * stability policy asks of every deprecation besides its JSDoc tag and
 * changelog entry. Written like `expect.poll`'s `interval` warning in `e2e`.
 */

/**
 * Writes `e2e: [warning] <api> is deprecated. <replacement>` to stderr the
 * first time `api` is called in this process, and nothing after. The flag
 * lives on `process` under a registered symbol, so two installed copies of an
 * engine share it. Each worker is a process of its own, so a run warns at
 * most once per worker.
 */
export function warnDeprecated(api: string, replacement: string): void {
  const key = Symbol.for(`e2e.deprecated.${api}`);
  if (Reflect.get(process, key) === true) return;
  Object.defineProperty(process, key, { value: true, configurable: true });
  process.stderr.write(`e2e: [warning] ${api} is deprecated. ${replacement}\n`);
}
