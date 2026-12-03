---
'e2e': patch
---

`toHaveScreenshot` counts a comparison only when it finishes within the assertion timeout. A match that came later, because the comparison waited behind other screenshots, used to pass; it now fails the call, saying the last comparison ran past the timeout.
