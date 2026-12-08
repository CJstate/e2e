---
'e2e': patch
---

`e2e mcp` writes no `screen.` or `app.` test line for an action on a popup after its opener closed. The session now asks the engine which screen is the first one instead of reading the tab number, so the popup, which is then tab 1 or has no number, no longer gets a line that fails with `ACTION_FAILED` in a test.
