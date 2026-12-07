---
"e2e": patch
"@e2e-dev/core": patch
---

Cached `agent.act` steps now run read-only project tools again on replay instead of skipping them. Replay continues only when each tool returns the same result it recorded. When a tool returns new data, throws, or returns output that can't be cached, replay hands off to the agent there, and `--strict-cache` fails with `REPLAY_MISSING` naming the tool. [Cached runs](https://e2e.com/docs/tools#cached-runs)

Also in this change:

- When replay hands off, the built-in agent receives the redacted output of each read-only tool replay already ran (including new output when a result changed) as JSON labeled as data, not instructions, within a shared 16 KB limit with any output that doesn't fit replaced by a note.
- Cache entries update themselves when a read-only tool's output changes and the step passes in `read-write` mode.
- A step that passes still records as usual when a project tool threw. A step that fails after a project tool threw keeps the stored entry (unless a secret learned during the run turns up in it or in what a tool returned), so a short tool outage doesn't delete a working entry.
- A value learned to be a secret later in an attempt now evicts a kept entry even when the run didn't confirm it, and deletes any stored entry when the new recording can't be written for that reason.
- Recording now stops at the first gap, so nothing after a gap is stored, reports show fewer recorded actions, and an existing entry with actions after a gap is rewritten on its next `read-write` run.
- When replay can't confirm whether the first recorded action took effect, it now hands off to the agent with a warning instead of counting as a miss.
- Custom executors' `runTool` calls and any tool an executor runs in its own tool loop (read-only or not, including one named like `read` or `locate`) now end the recording as a gap at the first call, and executors can't mark a tool as safe. In 0.26 those steps replayed whole.
- Numbers in a tool result that match a configured secret value, such as `{ code: 482910 }` when `"482910"` is a secret, are redacted before the model sees them (after any `toModelOutput` converter runs, so the converter still receives numbers), including results the ACP executor sends to its coding agent. Earlier releases redacted only strings and keys.
