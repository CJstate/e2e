---
'@e2e-dev/desktop': patch
---

An Electron app or a Chromium browser is launched without `-ApplePersistenceIgnoreState YES`. VS Code read the argument as single-letter switches, took its `s` for `--status`, and quit at once, and a browser opened `YES` as a page.
