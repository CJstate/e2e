---
'@e2e-dev/core': patch
'e2e': patch
---

An agent action's result now lists what the engine logged as the `system` source during the action, under the screen: the newest five lines, redacted. With `web({ dialogs })` set, an explorer or an `agent.act` step reads the messages of the native dialogs the option answered, such as an app's error `alert`, which no screen shows; past five in one action, it reads the newest five and a count of the rest. Custom executors get the same lines as `systemLog` on the observation.
