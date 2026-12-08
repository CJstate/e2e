---
'@e2e-dev/core': patch
---

`context.create()` refuses a name of the form `video-part<n>`, in any case, with `INVALID_ARGUMENT`. The web and Electron engines name the later parts of the test's own video that way, so on those engines, with `--video on`, a context named `video-part2` overwrote the second part of the test's video, and the report listed that file twice.
