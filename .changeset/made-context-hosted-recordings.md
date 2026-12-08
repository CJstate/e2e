---
'@e2e-dev/core': patch
'e2e': patch
---

A recording that `app.startRecording()` makes in a context from `context.create()` or a session from `launch()` keeps its hosted video links in the test's report. Before, only the local files reached the report, and the links that `app.stopRecording()` returned were missing from the artifacts and from the step.
