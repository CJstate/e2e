---
"e2e": patch
"@e2e-dev/core": patch
---

Cached `agent.act` steps now run read-only project tools again on replay instead of skipping them. Replay continues only when each tool returns the same result it recorded. When a tool returns new data or throws, replay hands off to the agent there, and `--strict-cache` fails with `REPLAY_MISSING` naming the tool. [Cached runs](https://e2e.com/docs/tools#cached-runs)
