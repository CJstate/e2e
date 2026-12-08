---
'@e2e-dev/web': patch
---

`context.newScreen()` never gives the test's `screen` or the active tab, even when the first tab closes while the new tab opens. Before, the new tab could become the first tab, so `newScreen()` returned the `screen` object, and it could also become the active tab. Now `screen` fails with `ACTION_FAILED` until the other tabs close, as the docs say for a closed first screen.
