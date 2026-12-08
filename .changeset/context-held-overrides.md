---
'@e2e-dev/core': patch
'e2e': patch
---

The test's own `context` holds the `test.extend()` overrides of `app`, `screen`, and `agent`, so `context.app === app` holds with an override too, and a call through `context.app` runs it. Code that names `context` sets those overrides up as if it named them. A context `context.create()` makes keeps its own fixtures.
