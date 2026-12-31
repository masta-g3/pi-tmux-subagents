# pi-tmux-subagents

Let your Pi agent hand tasks to other Pi agents. Each subagent is a real Pi session in tmux, so several can work at once, and you can watch, answer or stop each one.

You define agents in Markdown files, or use the four that come with the package. It works alone, and [pi-agent-hub](https://github.com/masta-g3/pi-agent-hub) can show the subagents under the session that started them.

## Requirements

- Pi coding agent 0.80.5 or newer.
- `tmux` available on `PATH`.
- Node.js 22.19.0 or newer.

## Install

**Use subagents only in projects you trust.** Each one starts with Pi's `--approve` flag, which trusts the project's own Pi files for that run. All built-in agents can run shell commands, including `scout`, which is only told not to change files.

Install from npm:

```bash
pi install npm:pi-tmux-subagents
```

Reload or restart parent Pi sessions after installing or updating. Running children keep their loaded code; finish or stop them before relaunching to use an update.

## Quick start

Ask your agent in plain words. If you use neither OpenAI Codex nor Claude in Pi, say `delegate` instead of `scout`:

```text
Use a scout subagent to find where login errors are handled.
```

The subagent starts in its own tmux session, and you can keep working. A small list below the editor shows what it is doing. When it finishes, its answer goes back to your agent.

Press `Alt+S` or run `/subagents` to see all subagents, answer their questions, read results or stop them.

### Choose models

`scout`, `supervisor` and `worker` each list a few models and use the first one you have a login or API key for in Pi:

| Agent | OpenAI Codex | Claude |
| --- | --- | --- |
| `scout`, `supervisor` | `gpt-6.1-terra` | `claude-haiku-5-5` |
| `worker` | `gpt-6.3-astra` | `claude-opus-5-6` |

Claude models work through the `claude-code` provider, which comes from a separate Pi package, or Pi's own `anthropic` provider. If both are set up, `claude-code` is used. An Anthropic API key is billed for what you use.

With neither login, the launch stops and says so. To use another model:

- ask for `delegate`, which uses Pi's default model
- name a model in your request, such as "use a scout with model `provider/model`"
- make your own `scout.md` in `~/.pi/agent/agents/` with another model. It replaces the built-in one. See [Agent files](#agent-files)

## Agent files

The package ships with four built-in agents:

- `scout` — fast read-only codebase recon with medium thinking.
- `supervisor` — runs and monitors long-running jobs with medium thinking.
- `worker` — focused implementation agent with medium thinking.
- `delegate` — lightweight general helper that sets no model, so it uses Pi's default model.

[Choose models](#choose-models) lists their models.

Subagent final answers are captured automatically into the control-plane result files; agents only need `edit`/`write` tools when their task should modify or create project files.

User agents are discovered from:

```text
~/.pi/agent/agents/*.md
```

User/project agents with the same name override built-ins. Project agents are opt-in via `agentScope: "project"` or `"both"` and are discovered from the nearest:

```text
.pi/agents/*.md
```

Example:

```md
---
name: scout
description: Fast codebase recon
model: openai-codex/gpt-6.3-astra
thinking: low
tools: read, bash
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
---

You are a focused scouting agent. Report findings clearly and stop.
```

`model` takes one model or a comma-separated list, such as `openai-codex/gpt-6.1-terra, anthropic/claude-haiku-5-5`. The first one with a login or API key in Pi is used; a model that your Pi version does not list yet is tried last. Write each as `provider/model`. The choice is made at launch: a child does not change model later if it reaches a usage limit.

`thinking` accepts `off`, `minimal`, `low`, `medium`, `high`, or `xhigh`. The launcher passes the selected value explicitly with `--thinking`, including `off`. A recognized thinking suffix on `model`, such as `openai-codex/gpt-6.3-astra:high`, takes precedence over the separate `thinking` field; the suffix is removed from the model argument and passed as the thinking level. An unrecognized suffix remains part of the model name.

## Tool usage

Your agent calls this tool for you. This section is the full reference.

Interactive and RPC launches return immediately by default. Do other work or end your turn: a report wakes you when the child finishes, fails or asks for a decision. For an inline answer, pass `background: false`. Print mode still waits by default.

```ts
tmux_subagent({ action: "list" })
tmux_subagent({ action: "get", agent: "scout" })
tmux_subagent({ agent: "scout", task: "Inspect auth flow", label: "scout-auth" })
tmux_subagent({ agent: "scout", task: "Inspect auth flow", label: "scout-auth", background: true, notify: false }) // no notice; wait for it
tmux_subagent({ agent: "scout", task: "Inspect auth flow", model: "openai-codex/gpt-6.3-astra", thinking: "high" })
tmux_subagent({ agent: "code-critic", task: "Review these files", label: "code-critic-api" }) // auto-stops after clean completion by default
tmux_subagent({ agent: "scout", task: "Inspect auth and await follow-up", autoStopOnComplete: false }) // 15-minute idle expiry
tmux_subagent({ agent: "scout", task: "Keep open until stopped", autoStopOnComplete: false, idleTimeoutMs: 0 })
tmux_subagent({ agent: "worker", task: "Review with approved specialists", allowNestedSubagents: true, nestedAgentAllowlist: ["code-critic", "plan-critic"] })
tmux_subagent({ action: "send", childId: "abc123", message: "Now check edge cases." }) // wait defaults to false
tmux_subagent({ action: "resume", childId: "abc123", message: "Now check edge cases." }) // stopped resumable child; wait defaults to false
tmux_subagent({ action: "wait", childId: "abc123", timeoutMs: 600000 }) // one bounded wait, only when blocked
tmux_subagent({ action: "wait", timeoutMs: 600000 }) // wait for any active child to complete
tmux_subagent({ action: "status" }) // active/error jobs plus recent stopped jobs
tmux_subagent({ action: "status", includeStopped: true }) // first history page (20 jobs)
tmux_subagent({ action: "status", childId: "abc123" })
tmux_subagent({ action: "stop", childId: "abc123" }) // or action: "cancel"
```

Use `label` when launching several similar agents so dashboards and status output stay distinguishable. Prefer short labels prefixed with the agent type, such as `worker-auth`, `scout-api` or `code-critic-plan`. Labels are display names only; `agent` still selects the agent definition.

`model` and `thinking` override the agent definition for one launch. An explicit launch `thinking` also overrides a model suffix. Put durable changes in the Markdown agent definition or a same-name user/project override.

### When children close

Children close themselves, even if the parent exits or reloads. Completion waits until automatic retries, compaction and queued follow-ups finish and results are saved.

| Launch options | After successful completion | After a failed run |
| --- | --- | --- |
| Default | Close automatically | Close after 15 idle minutes |
| `autoStopOnComplete: false` | Stay open for follow-up; close after 15 continuously idle minutes | The same |
| `idleTimeoutMs: 0` | Close automatically, or with `autoStopOnComplete: false` stay open until explicitly stopped | Stay open until explicitly stopped |

Set a positive integer `idleTimeoutMs` at launch to change the idle window in milliseconds. It does not delay one-shot closure. New work cancels the deadline; the next completion or failure starts a fresh window. A child reload preserves the deadline of a completed child; a failed child that is reloaded stays open.

- A failed run, such as a usage limit or an overloaded server, leaves the child open for its idle window so you can look or retry. Then it closes, still reports the failure with its reason, and can be resumed.
- Running and input-waiting children stay open. So do children whose run was aborted or whose result could not be saved.
- A finished child stays open while any nested worker session is open. Automatic closure never stops those workers. Explicit `action: "stop"` stops the child and all its descendants.
- Jobs created before this lifetime policy do not acquire it, even after a child reload. Stop them explicitly.

Successful closure removes the child's Agent Hub row and heartbeat but keeps its result files. If teardown reports a file or permission error, Pi may exit while stale records remain. Resolve the error, then use `action: "stop"` with the child ID to retry cleanup.

### Follow-ups: send and resume

`send` and `resume` both continue a child in either state: a live child receives the message, and a stopped child with saved session metadata resumes its Pi conversation. Neither waits unless you pass `wait: true`; bound that with `timeoutMs`.

- **Idle child:** the message starts a new turn.
- **Running child:** the message is queued and starts when the current task finishes. With `deliverAs: "steer"` it arrives after the current tool calls instead, to redirect the work in progress. When queued follow-ups run inside one child run, the turn result keeps each finished answer, separated by `---`.
- **Starting child:** the message is rejected until the child is running.
- **Child asking a question** through Pi's `ask_question`: `send` answers it.
- **Stopped child:** it keeps its child ID, tmux session name, Pi session and numbered results, and the session that resumes it becomes its owner. It reuses the saved model, thinking level, agent configuration, system prompt, working directory and lifecycle settings; `resume` accepts no launch overrides. Jobs without saved session metadata cannot resume. Do not assume a warm provider cache.

`resume` requires a nonblank message. Multiline messages keep their newlines and are submitted once.

### Notices and waiting

Notices also cover follow-ups. They wait until the parent is idle. After Esc or a failed run, they wait for the next run. A reply that `wait` already returned is not announced again.

Use `background: true, notify: false` for silent work. Print sessions cannot receive notices. A supervisor can finish without collecting silent work.

Without a notice, do useful work in the parent first. If progress is impossible without a result, use one bounded `wait` rather than repeated short waits or status loops:

- With `childId`, `wait` returns the outstanding turn, or the current completed result if no turn is outstanding.
- Without `childId`, it returns the next unread report or question. Parallel waits pick distinct reports.
- A timeout leaves the child alive for a later status check, follow-up or stop. It does not restart, resume or relaunch the child.

Reading a child's status does not consume its reply, and a reload preserves outstanding turns.

Foreground launches, `wait`, and `send` or `resume` with `wait: true` return up to 8,000 characters of the child's reply. A longer reply keeps its start and end and names the full file. A failed turn returns the error reason instead of an earlier reply.

### Status

`action: "status"` with a `childId` checks one child. Without one it lists at most 20 jobs (`limit`: 1–50): running and starting first, then waiting, error and stopped. Only the 5 most recently stopped jobs are included unless you pass `includeStopped: true`, which pages through every job still in the registry (the 500 most recently updated stopped jobs are kept). Use the returned `offset` hint to continue. Pages follow the current registry order, not a frozen snapshot, and saved states outside the page may be stale. If a live child cannot be refreshed, the list shows its saved state and a warning.

- `Subagent background refresh stopped` means automatic parent polling has stopped. Resolve the reported error, then run `/subagents refresh`.
- `Subagent heartbeat failed; retrying` means a child could not publish its status. It keeps retrying and reports once per failure streak, so treat its displayed status as stale until the error is resolved.

### Results and usage

Each successful run saves its final assistant message as a numbered file under `jobs/<id>/turns/`, and `jobs/<id>/result.md` holds the latest one. The child needs no file write access for this. `action: "status"` with a `childId` gives the parent agent the absolute path and a ready-to-use `read` hint; a shortened inline reply also names the full file.

New jobs report lifetime usage for their Pi session, including resumed runs; older jobs report the latest run only. Values are labeled `lifetime` or `latest run`, and totals that combine both, or lack some jobs, say `mixed` or `partial`.

### Nested subagents

Nested launches are off by default. Set `allowNestedSubagents: true` plus `nestedAgentAllowlist` to let a supervisor launch the named agents. Its workers do not inherit that permission. `maxNestedDepth` defaults to 2.

The supervisor can end its turn while workers run. It reports back only after handling their automatic reports. An idle reusable worker does not hold up that report.

A worker with a notification channel and tool access can ask its immediate parent for a decision. This does not grant permission to launch agents or replace human approval.

```ts
// Worker asks, then ends its turn without reporting completion.
tmux_subagent({ action: "ask_parent", message: "Keep the alias?" })
// Supervisor answers using the worker ID from the notice.
tmux_subagent({ action: "send", childId: "abc123", message: "Yes, keep it." })
```

If the parent channel is unavailable, report the blocker in the final answer.

## Monitoring

Foreground runs and explicit status calls render a compact card:

```text
tmux subagent scout
 ✓ done · 2m39s · 1.1k out · $0.01 · lifetime
   ✓ result ready → 001-result.md
```

### Widget

While this session's children are active, errored, idle or asking a question, a widget appears below the editor. Children that closed cleanly stay for about 10 seconds.

```text
─ Subagents ─ 1 needs input · 1 running · 1 idle · $0.04 lifetime usage ─
✸ scout-auth   Choose auth migration path?                  2m
⟳ worker-ui    Updating widget tests                         8s
✓ scout-docs   result 001-result.md                           4m
```

It shows children launched by this Pi session, including from other branches of it, not every job on the machine. Inspecting another session's child does not add it; sending to it or resuming it does. A reload restores live children but not cleanly stopped ones.

Questions and errors come first; within each status group, jobs stay in launch order. The timer shows time in the current state. The widget shows up to three rows and links to `/subagents` when more are hidden. At narrow widths the name and activity take priority over age and usage. It hides while the manager is open.

### Manager

`/subagents`, `/subagents view`, `alt+s` and `ctrl+alt+s` open the manager. **This session** lists children this session launched, messaged or resumed; **Other sessions / unassigned** lists the rest. Header counts cover both. Check the heading before acting on a job from another session.

```text
Subagents · 1 running · 1 idle
────────────────────────────────────────────────────────────────────────────────────────

  Agent                 Status       Activity
This session
> worker-ui             Running      Updating widget tests
Other sessions / unassigned
  scout-docs            Idle         Result ready

↑↓ select · enter show details · s stop · esc close
```

| Key | Action |
| --- | --- |
| `↑` `↓` | Select a child |
| `Enter` | Answer a question, send a task to an idle child, show running or error details, or show a completed result. The footer names the action. |
| `d` | Show details when Enter offers an answer or task |
| `o` | Show the result path |
| `a` | Put an attach command in the editor; it does not open the child |
| `s` | Stop the child, after confirmation |
| `R` | Refresh now; the manager also refreshes every three seconds |
| `Esc` | Close |

Commands:

```text
/subagents
/subagents view
/subagents library                 read-only browser of agent definitions
/subagents reply <id> [message]
/subagents stop <id>
/subagents attach <id>
/subagents result <id>
/subagents refresh
```

`/subagents attach <id>` prepares `!tmux attach-session -t <session>` in the editor; it does not run an interactive attach inside the Pi TUI.

## State

State is stored in `PI_TMUX_SUBAGENTS_DIR`, or `<PI_CODING_AGENT_DIR>/pi-tmux-subagents` when unset.

## pi-agent-hub integration

The extension is standalone. When launched from a managed [pi-agent-hub](https://github.com/masta-g3/pi-agent-hub) parent with `PI_AGENT_HUB_DIR` and `PI_AGENT_HUB_SESSION_ID`, it mirrors child rows into the hub registry and writes dashboard-compatible heartbeats. Without those env vars, no hub state is created or required.

The hub heartbeat also carries what the child is working on, in Hub's producer-neutral fields:

- `workflow` and `lens` come from the latest `workflow-runtime` entry in the child's own Pi session, such as a `ticket-runner` running a Rules workflow skill. A positioned entry becomes `workflow` (`steps`, `activeIndex`, `updatedAt`, and optional `ticketId`, `currentStepComplete`, `activity`, `lens`, `activeMode`); an entry without `activeStep` becomes a top-level `lens`. Producer-private run state is never copied.
- `activity` lists the child's tool calls: the one in progress and up to six finished ones, each a tool name and one short argument, never output. Questions, handoffs and calls made by other tools are not logged. Tool events only update memory; the next heartbeat (every 2 s or on a lifecycle change) publishes them.
- `context` carries the question the child waits on, from `ask_question` or an `ask_user_question` questionnaire (rpiv 2.15 or later), as Hub's request format. It is there only while the question is open in a run; with several, the oldest shows. The child stays `running`, and `send` still answers only `ask_question`.
- `model` is the child's live model: provider, ID and thinking level.

These fields go only to Hub's heartbeat, with one exception: the internal job heartbeat always records the current tool and its short argument, so `wait` can show progress.

## Development

Install from a local checkout:

```bash
git clone https://github.com/masta-g3/pi-tmux-subagents.git
cd pi-tmux-subagents
npm install
npm test
pi install "$PWD"
```

Re-run `npm run build` after local changes, then run `/reload` or restart the parent Pi session. Reloading a child does not update the parent's widget or manager. If both `npm:pi-tmux-subagents` and a local-path install are enabled, the npm-installed copy self-disables so the local checkout can register `tmux_subagent` without a duplicate-tool conflict.

Check the package before a release with `npm publish --dry-run`.

## License

[MIT](LICENSE)
