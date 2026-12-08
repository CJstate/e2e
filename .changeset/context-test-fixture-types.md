---
'@e2e-dev/core': patch
'e2e': patch
---

`test.extend<{}, {}, typeof config>()` no longer offers `context` to `beforeAll`, `afterAll`, or a worker fixture on a target whose engine keeps its state between tests, such as `mobile()`. `context` is a test fixture on every engine, so the runner refused such a hook at collection while it compiled.
