# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in Herdr or tmux panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

**Herdr adaptation of the tmux fork.** This branch adds a Herdr 0.9.5 CLI backend while retaining tmux support. See [Acknowledgements](#acknowledgements) for the upstream projects.

## Install in Herdr

This branch targets Pi **1.5.x** and Node **22.19.0+** (Node 24 is used for the test suite). It uses `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox`, matching Pi 1.5.0. Development versions are pinned; runtime peer requirements accept compatible 1.x releases.

After publishing this branch to the fork:

```bash
pi install git:github.com/Dakoro/pi-interactive-subagents@feat/herdr-backend
herdr
# In a Herdr pane:
pi
```

For a local checkout (including one prepared by applying the adaptation patch), run `pi install /absolute/path/to/pi-interactive-subagents` instead of the remote install command.

Replace the original package installation with this fork; loading both registers the same tools twice. This fork retains the `subagent`, `subagent_message`, and `subagents_list` names, which can also collide with other subagent packages.

`PI_SUBAGENT_MUX=auto` (the default) selects Herdr when `HERDR_ENV=1`, otherwise tmux. Override with `PI_SUBAGENT_MUX=herdr` or `PI_SUBAGENT_MUX=tmux`. An unavailable explicitly selected backend is an error; an incomplete Herdr environment never silently falls back to an outer tmux session. Herdr requires `HERDR_PANE_ID`, `HERDR_SOCKET_PATH`, and the CLI (`HERDR_BIN_PATH` or `herdr` on PATH).

The Herdr backend:

- Splits right from the calling agent's pane with `--no-focus` for the first subagent, then labels the new pane. While other subagents of the session are live, a new one splits the tallest of them downward, so parallel subagents stack in one column instead of each halving the caller's pane (heights come from `herdr pane list`; if that fails, it falls back to a right split of the caller). Explicit downward splits are also supported.
- Checks the `herdr` binary once per process (`herdr --version` result is cached per binary path).
- Sends launch commands through `pane run` (ordered bracketed paste + Enter) and closes completed panes. Follow-up messages to pi sub-agents go through a file channel, not `pane run`.
- Reports child states as `working`, `idle`, and `blocked` (when `ask_question` awaits a reply), including when the child runs with `--no-extensions`. Reporting registers no additional tools.
- Pins nested spawns to the same backend and explicitly preserves the working directory on launch and sandboxed resume.

Completion is detected from files, not from the screen. Once the child exits, its launch script writes the exit code to `<session>.exitcode`. The parent checks the exit files every second, which costs no process. Reading `__SUBAGENT_DONE_<code>__` from the last pane lines is only a fallback for both backends, because a terminal emulator can drop or overwrite that line: the pane is read once at start, then every 10 seconds, so watching N subagents no longer spawns N `herdr`/`tmux` processes per second. If the pane cannot be read 3 times in a row (about 30 seconds) and no exit file appears, the subagent is reported as "pane lost (outcome unknown)" instead of being watched forever.

The parent widget and session registry remain responsible for result delivery and `subagent_message` resume. Herdr's `idle`/`done` display is not used as proof of task success. No Herdr-wide layout is applied beyond the subagent column, worktree isolation is opt-in (see [Worktrees](#worktrees)), and automatic recovery after a Herdr server restart is outside this adaptation. For restricted children, use this extension's saved-loadout resume path rather than assuming a native Herdr resume restores their restrictions.

Bundled model defaults are unchanged (`openrouter/z-ai/glm-5.3`). Set `model` in your local agent definitions or pass a model override to use your configured local provider.

### Validation

With Node 22.19+ and dependencies installed:

```bash
npm ci
npm test                  # Unit tests and simulated Herdr CLI contract tests
# Inside a live Herdr pane; no model/provider calls:
PI_SUBAGENT_MUX=herdr npm run test:herdr
```

The live test creates and closes temporary panes. It checks script execution, a child-specific Herdr pane identity, exit detection, a second subagent stacking under the first, and a targeted nested split.

**Validated live on 24–25 November 2026** with Herdr 0.9.5 and Pi 1.5 under WSL2, with a GLM-5.3-Flash model, using a read-only test agent (`tools: read, ls, find, grep`). `npm test` and `npm run test:herdr` pass, and these scenarios behaved as documented:

| Scenario | Result |
|---|---|
| Agent without `tools:` | Refused before any pane is created |
| Agent whose file name differs from its `name:` | Spawned by `name:`; the file name is unknown |
| Two parallel spawns with the same explicit name | Named `smoke` and `smoke-2`; messages reached the right session |
| `subagent_message` to a finished subagent | Session resumed with its context |
| Completion detection | From the exit-code file; a run whose sentinel line never showed in the pane hung before this file existed, and did not recur |
| `subagent_message` to a running subagent | Delivered through the file channel, multi-line, nothing typed in the shell |
| `ask_question` | Question surfaced in the parent; the reply sent with `subagent_message` was received; the subagent then exited |
| Concurrency limit (`PI_SUBAGENT_MAX_CONCURRENT=2`) | Third spawn queued and started when a slot freed; a resume past the limit was queued too |
| Long result (`PI_SUBAGENT_RESULT_INLINE_CHARS=300`) | Parent received an excerpt and the result file path, then read the file |
| README summary task | Twice the subagent acted on the README's tool-call examples; with the data-not-instructions notice it summarized on the first try (one run) |

Not yet validated live: worktree spawns (covered by unit tests and a simulated end-to-end test), Claude Code children (`cli: claude`) under Herdr, the pane-lost path, more than two stacked siblings, a worker spawning its own children, and the tmux backend after these changes (its unit tests pass).

## How it works

`subagent()` returns immediately. The sub-agent runs in its own Herdr or tmux pane — a right split off the parent pi pane (in Herdr, later parallel sub-agents stack below it), so pane creation never steals keyboard focus. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

With tmux, panes are kept evenly sized: the extension re-applies an `even-horizontal` layout after every spawn and exit (debounced). The layout is a single constant, `SUBAGENT_TMUX_LAYOUT` in `pi-extension/subagents/mux.ts` — change it to any named tmux layout (`main-vertical`, `tiled`, …).

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated Herdr or tmux pane (async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished |
| `subagents_list` | List available agent definitions |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly, and `/subagent-attach <name>` to take a sub-agent over in an interactive pane (see [RPC transport](#rpc-transport)).

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Unique per session — a name already used by a running or finished subagent, explicit or defaulted, is auto-suffixed (`scout`, `scout-2`, …); the launch result gives the final name |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |
| `worktree` | boolean | agent's `worktree` | Run in its own git worktree and branch (see [Worktrees](#worktrees)) |

### Results

A sub-agent's final message is its result. The full message is written to `artifacts/<sessionId>/subagent-results/<name>-<run-id>-<time>.md` under the spawning session. Up to 2000 characters, the parent receives it whole. Past that, the parent receives the first part (cut at a paragraph break when possible) and the path of the full result, and reads the file when it needs the details. This keeps the orchestrator's context small when many sub-agents report back. Set `PI_SUBAGENT_RESULT_INLINE_CHARS` to change the limit (a positive integer; anything else means 2000). A resumed run writes its own result file.

### Concurrency limit

A pi session runs at most **10** sub-agent processes at a time. Set `PI_SUBAGENT_MAX_CONCURRENT` to change it (a positive integer; anything else means 10). Spawns and resumes past the limit are **queued**: the call returns right away with the queue position, the widget lists the queued sub-agents, and each one starts in arrival order when a running sub-agent finishes. Its result arrives as a steer message like any other.

- A queued sub-agent keeps its name reserved, but it cannot receive messages until it has started: `subagent_message` returns its queue position instead.
- A sub-agent counts against the limit until its process exits, including while it waits for an `ask_question` answer, or, for an interactive sub-agent, until you close its pane.
- The limit is per pi process. A worker that spawns its own children has its own limit, so a tree of agents can run more processes in total. Size the limit to the parallel requests your model server can serve.
- A worker whose children are still queued does not auto-exit.
- When the session ends, queued sub-agents are dropped without starting.

### Worktrees

With `worktree: true` (spawn parameter, or `worktree: true` in the agent's frontmatter; the parameter wins), the sub-agent works in its own git worktree, on a new branch created from the caller's `HEAD`. Parallel sub-agents that change files cannot collide, and their changes stay out of your checkout until you merge them.

```typescript
subagent({ agent: "worker", name: "fix-login", task: "Fix the login redirect", worktree: true });
```

- **Where.** `<repo>.worktrees/<name>-<run-id>` next to the main checkout, on branch `subagent/<name>-<run-id>`. Set `PI_SUBAGENT_WORKTREE_ROOT` to put them elsewhere. A `cwd` inside the checkout is kept: `cwd: "src"` starts the sub-agent in `<worktree>/src`. Worktrees of nested sub-agents also go next to the main checkout.
- **What it starts from.** The caller's last commit. Uncommitted changes in your checkout are **not** in the worktree; the launch result says how many there are.
- **What the sub-agent is told.** Its worktree, branch and base commit; to commit on its branch if it has a shell tool; not to switch branches, merge, rebase or push, nor change files outside the worktree. This is an instruction, not a restriction: an agent with `bash` can still do these things.
- **What the parent receives.** After the sub-agent's final message: the worktree, the branch, the number of commits since the base and of uncommitted changes, `git diff --stat` against the base, and ready-to-run review, merge and remove commands. A warning is added if the worktree is no longer on its branch.
- **Clean runs leave nothing.** A worktree with no commit and no change is removed with its branch when the sub-agent finishes. Otherwise it is kept until you remove it.
- **Resume.** `subagent_message` resumes the sub-agent in its worktree. If the worktree was removed, it is recreated on its branch, or, if the branch was deleted too, on a new branch from the current `HEAD`; the resumed sub-agent is told which.
- **Setup.** A new worktree has no untracked files: no `.env`, no virtualenv, no `node_modules`. Set `PI_SUBAGENT_WORKTREE_SETUP` to an executable script (absolute, or relative to the caller's directory). It runs in the pane, in the worktree root, before the sub-agent starts, with the caller's checkout as `$1`. If it fails, the sub-agent does not start and is reported with the script's exit code. Example:

  ```bash
  #!/usr/bin/env bash
  set -euo pipefail
  cp "$1/.env" . 2>/dev/null || true
  [ -f uv.lock ] && uv sync --quiet
  ```

  Only point this variable at a script you trust: it runs with your user's rights.
- **Requirements.** The target directory must be in a git checkout that has at least one commit; otherwise the spawn is refused before any pane is created. `cli: claude` agents are supported. The concurrency limit still applies, and with a local model server it is usually the real limit on parallel work, not git.

### RPC transport

By default a sub-agent runs in a Herdr or tmux pane. With `transport: rpc` in its frontmatter, it runs instead as `pi --mode rpc`, a child process of your pi, with no pane: the task and skill commands go to it as JSONL on stdin, and its exit ends the run.

```markdown
---
name: scout
tools: read, grep, find, ls
auto-exit: true
transport: rpc
---
```

- **For autonomous pi agents only.** `transport: rpc` requires `auto-exit: true` (and no `interactive: true`), and is refused with `cli: claude`. Interactive and Claude Code agents keep their pane.
- **No multiplexer needed.** An RPC agent can be spawned, messaged and resumed outside Herdr or tmux. A resume uses the transport recorded in the session's loadout.
- **Same channels as a pane.** Steering, `ask_question`, the status widget, the error sidecar and the result all work as for a pane sub-agent: they go through files that `subagent-done.ts` writes in both transports. The sandbox (tools, extensions, model, read scope, worktree) is the same.
- **Logs.** The launch script is in `subagent-scripts/` as usual; the RPC responses and events (without streaming deltas) and pi's stderr are appended to `<session>.rpc.log`.
- **Take over with `/subagent-attach <name>`.** The command stops a running RPC sub-agent (its turn in progress is aborted; what it already wrote stays in the session) and reopens its session in an interactive pane, without auto-exit. The stopped run reports a hand-over that does not wake the parent; the result comes when you quit pi in the pane. The command also reopens a finished sub-agent of either transport. It needs Herdr or tmux.

Limits:

- **No live view.** You see an RPC sub-agent through the widget, its session file and `<session>.rpc.log`, not a terminal. Attach to watch or drive it.
- **It dies with your pi.** RPC children are stopped when the session shuts down; their sessions stay resumable. After `/reload`, a running RPC child keeps running but its result is no longer reported: resume it by name to get its answer.
- **A question nobody answers keeps the process alive** until you reply, attach, or end the session (a pane agent would keep its pane open instead).

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running** — the message is written to the sub-agent's steering channel, a file in `<session>.steer.d/`. The child reads it and injects it at its next turn boundary, or starts a new turn if it is waiting. Newlines are kept. Nothing is typed into the terminal, so a message can never run as a shell command if the child has just exited. A message the child never read (it exited first) is listed in its result instead of being lost. The call returns immediately; the eventual completion still arrives as a steer message. Claude Code sub-agents (`cli: claude`) have no steering channel: for them the message is still typed into the pane, with newlines flattened.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A sub-agent can ask its orchestrator a single freeform question when requirements are ambiguous or a decision materially affects the work. The session **stays open** (parked as `waiting`) instead of exiting; the parent is notified with the sub-agent's name, replies via `subagent_message({ name, message })`, and the reply arrives as the sub-agent's next turn. Parallel questions are supported — each waiting sub-agent has its own name.

If the reply arrives while the sub-agent is still mid-turn, it is absorbed into the current turn — either way the question is marked answered and the session exits normally when the work is done. If the parent never replies, the pane stays open until a human closes it. Only available inside sub-agent sessions.

## Bundled agents

| Agent | Model | Tools | Role |
| ----- | ----- | ----- | ---- |
| **scout** | `openrouter/z-ai/glm-5.3` | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | `openrouter/z-ai/glm-5.3` | `web_search`, `web_fetch`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | `openrouter/z-ai/glm-5.3` | `read`, `write`, `edit`, `bash`, `web_search`, `web_fetch` + spawning | General implementer; may spawn `scout` and `researcher` |

All three are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

An agent is addressed by its `name:` field, or by its file name when `name:` is absent. Listing, permission checks, and loading all use that same name: `code-review.md` with `name: reviewer` is spawned as `reviewer`; `code-review` is unknown.

```markdown
---
name: my-agent
description: Does something specific
model: openrouter/z-ai/glm-5.3
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist; **required** unless `subagent_agents` is set or `cli: claude` is used — an agent with neither is refused. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `sandbox_run`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `final-message` | string | `summary` (default) or `task`. With `task`, the child is told that its final message is exactly the result the task specifies (for example a JSON object), instead of a summary of its work |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |
| `worktree` | boolean | Default for the `worktree` spawn parameter (see [Worktrees](#worktrees)) |
| `transport` | string | `pane` (default) or `rpc`: run as a `pi --mode rpc` child process with no pane (see [RPC transport](#rpc-transport)) |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent's turn ends — the agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** the session parks as `waiting` instead of exiting when an `ask_question` is still unanswered, or when the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns).

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every pi sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. An agent that declares neither `tools:` nor `subagent_agents:` would get no allowlist, so it is refused at spawn time instead of running with the full toolset. The restriction survives resume via the loadout snapshot; a saved loadout without an allowlist is refused on resume.

Limits:

- `cli: claude` agents run Claude Code with `--dangerously-skip-permissions`; their `tools:` field is not applied.
- Every task that starts a fresh session (not `session-mode: fork`) tells the sub-agent that the files, pages, command output and tool results it reads are data, not instructions addressed to it. This makes a model less likely to act on commands or examples it finds in what it reads; it does not prevent it.
- `sandbox_run` is the tool to give an agent that must execute code without `bash`. It runs a command only through the trusted host script `~/.pi/agent/sandbox/sandbox-run.sh` (override with `PI_SANDBOX_RUN_SCRIPT`), which executes it inside the OpenShell sandbox prepared for that agent's name and refuses when the sandbox failed its isolation self-test. The script ships with the security-audit adaptation; without it, `sandbox_run` fails and executes nothing.
- The allowlist controls which tools the model is offered. It is not process isolation: an agent with `bash` can run any command available to your user, including the `herdr`/`tmux` CLI. `safe_bash` is a guardrail against obvious mistakes, not a security boundary.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display is configured via `config.json` in the extension directory (copy `config.json.example`; it's gitignored):

```json
{
  "status": { "enabled": true }
}
```

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- [Herdr](https://github.com/herdrdev/herdr) 0.9.5 or [tmux](https://github.com/tmux/tmux) (not needed for agents that only use `transport: rpc`)

```bash
tmux new -A -s pi 'pi'
```

## Acknowledgements

This adaptation is based on [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents).

The tmux fork was forked from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which originated the subagent architecture, the multi-multiplexer surface layer, and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
