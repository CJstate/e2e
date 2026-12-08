---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

A locator built from `browser`'s and one from `screen` or another screen you hold now reads that screen. `browser.locator('span', { within: screen.getByTestId('box') })`, `filter({ has })`, and `or()` used to read the scope on the first tab and the child on the active one, so an action could reach a control on another tab. Parts from two different screens throw `INVALID_LOCATOR`. For engine authors, `context.expressionOf(api, locator)` is replaced by `context.locatorWithin(api, within, build)`, which mints the locator on the screen `within` reads. [context](https://e2e.com/docs/reference/context)
