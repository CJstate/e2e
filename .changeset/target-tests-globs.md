---
'@e2e-dev/core': patch
'e2e': patch
---

A target takes its own `tests` globs, which replace the config's `tests` for that target, and its own `grep` and `grepInvert` title patterns, so one config can run different tests on different targets the way Playwright projects' `testMatch`, `testIgnore`, `grep`, and `grepInvert` do. `e2e list` and `e2e run` give a test no result on a target that doesn't run it, a `.only` on a test no selected target runs no longer focuses `e2e run --target`, and a run notes a selected target that pairs with no test. `--last-failed` history now drops a failure once its target no longer runs the test, or the config no longer has the target; before, a removed target's failure stayed in `report-with-reruns.json`. A config error that quotes a glob, a directory, or the output directory no longer prints a value the config declares as a secret, a credential given as a plain string is named by its type rather than printed, and the `--watch` banner redacts a secret in the saved file's path.
