---
'e2e': patch
---

`toHaveScreenshot` counts a comparison only when it finishes in the time a screen read gets: the assertion timeout, plus the time of the slowest screen read of the call. A match that came later, because the comparison waited behind other screenshots, used to pass; it now fails the call, saying the last comparison ran past the timeout.
