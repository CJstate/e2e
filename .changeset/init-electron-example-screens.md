---
'e2e': patch
---

The Electron example that `e2e init` writes checks the open windows with `context.screens()` instead of the deprecated `electron.windows()`, so a new project's first run prints no deprecation warning.
