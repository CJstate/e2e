---
'@e2e-dev/desktop': patch
---

A desktop window matches no `url` filter. `context.screens({ url })` and `context.waitForScreen({ url })` matched a window by its app name and title, as if that were its URL.
