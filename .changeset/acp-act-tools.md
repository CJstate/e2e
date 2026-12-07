---
"@e2e-dev/acp": patch
---

`agent.act(..., { tools })` works with `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()`. A step that passes a tool the agent's session does not list starts a fresh session.

The tools an ACP agent lists mask registered secrets in the `description`, `title` and `$comment` texts of their input schemas, as the built-in agent does. A tool whose input schema is not an object fails before its session starts.
