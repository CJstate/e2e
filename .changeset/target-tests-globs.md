---
'@e2e-dev/core': patch
'e2e': patch
---

A target takes its own `tests` globs, which replace the config's `tests` for that target, and its own `grep` and `grepInvert` title patterns, as Playwright projects' `testMatch`, `testIgnore`, `grep`, and `grepInvert` do. A test has no result on a target that doesn't run it, and a `.only` on a test no selected target runs no longer focuses the run, nor fails a CI run with `ONLY_IN_CI`.

- `--last-failed` history drops a failure once its target no longer runs the test, or the config no longer has the target. Before, a removed target's failure stayed in `report-with-reruns.json`.
- A config error that quotes a glob or a directory, and the `--watch` banner, no longer print a secret the config declares. A config error no longer prints a provider key either, and an error about an invalid credential or secret declaration no longer prints a secret value or password the declarations hold, or the name of an unknown credential key; a username stays readable.
