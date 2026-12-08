---
'@e2e-dev/core': patch
---

`context.create()` refuses a name of the form `video-part<n>`, in any case, with `INVALID_ARGUMENT`. The test's own video names its later parts that way, so with `--video on` a context named `video-part2` overwrote the second part of the test's video, and the report listed that file twice.
