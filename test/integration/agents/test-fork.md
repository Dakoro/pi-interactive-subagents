---
name: test-fork
description: Integration test agent — forks parent session context
tools: read, bash
session-mode: fork
system-prompt: append
auto-exit: true
---

You are a forked test agent. Execute the task immediately using the bash tool and report completion concisely.
