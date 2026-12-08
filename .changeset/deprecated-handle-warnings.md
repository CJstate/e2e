---
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

The deprecated tab and window handles now print a one-line warning the first time each is called in a worker, naming its replacement: `browser.tabs()`, `browser.waitForPopup()`, and `browser.newTab()` on web and bidi, `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, and `electron.window()`, and `desktop.windows()`, `desktop.waitForWindow()`, and `desktop.window()`. For example: ``e2e: [warning] browser.tabs() is deprecated. Use `context.screens()`. Removed no earlier than June 7, 2027.`` The calls work as before.
