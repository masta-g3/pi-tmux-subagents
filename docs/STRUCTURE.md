# pi-tmux-subagents Structure

`pi-tmux-subagents` is a minimal Pi extension that launches Markdown-defined subagents as real tmux-backed Pi sessions.

## Architecture

```mermaid
flowchart TD
  Parent[Parent Pi session] --> Tool[tmux_subagent tool]
  Tool --> Agents[Agent discovery]
  Tool --> State[jobs.json + jobs/id files]
  Tool --> Tmux[tmux new-session]
  Tmux --> Child[Child Pi process]
  Child --> Bootstrap[child-bootstrap extension]
  Bootstrap --> Heartbeat[jobs/id/heartbeat.json]
  Bootstrap --> Turns[jobs/id/turns/*]
  Bootstrap --> HubHeartbeat[optional pi-agent-hub heartbeat]
  State --> ViewModel[shared view model]
  Heartbeat --> ViewModel
  Turns --> ViewModel
  ViewModel --> Widget[below-editor widget]
  ViewModel --> AgentView["/subagents"]
  Agents --> Library["/subagents library"]
```

Standalone state is the source of truth under `PI_TMUX_SUBAGENTS_DIR`, or `<PI_CODING_AGENT_DIR>/pi-tmux-subagents` when unset. `pi-agent-hub` mirroring is optional and adapter-based; normal operation must not require hub state.

Registry mutations use `jobs.lock`. Each acquisition atomically publishes a nonempty directory with a unique PID-based owner filename. Contenders recover dead-process locks and legacy empty lock directories older than five seconds. Live owners and unknown lock contents are never removed. Recovery renames a dead owner's entry to the new owner's name, and release first checks for its own entry and then renames the lock away before deleting it, so neither deletes a replacement owner's lock. Do not let `unlink` or `rmdir` decide who won: on APFS several concurrent calls on one path can all report success. A live or unrecognized lock times out after 30 seconds so busy heartbeat writers can wait through registry contention. Recovery of legacy empty locks still uses the five-second grace period. Because every writer rewrites the whole registry under this lock, `saveJobs` keeps all non-stopped jobs and only the 500 most recently updated stopped jobs; pruning leaves `jobs/<id>` files and Pi sessions in place.

Hub's `registry.lock` uses the same code through `withRegistryLock()`, in the format of Hub's `withLockDir()`: a symlink to `registry.lock.<pid>.<uuid>.owner/`, whose one entry, a directory of that same owner name, is the holder. An ownerless `registry.lock` directory belongs to an older build that may be paused, so it is waited for (5 seconds) and never removed.

A parent process can supply up to 8,192 characters of opaque child guidance through `PI_TMUX_SUBAGENTS_SYSTEM_PROMPT_APPEND`. The launcher appends a bounded nonblank value after the normal child system instructions and forwards it in the child's explicit environment so nested launches enabled by the package's nesting policy receive the same guidance. This package does not parse the text or depend on Hub; without the variable, prompt generation and launch behavior are unchanged.

`chooseModel` in `src/prompt.ts` resolves an agent's `model` list against the parent session's model registry before anything is created, so a missing login fails the launch instead of the child. A single model that the registry does not know is passed to Pi, which also accepts partial names. The job records only the chosen model, and resume reuses it.

Agent frontmatter supports thinking levels `off`, `minimal`, `low`, `medium`, `high`, and `xhigh`. `buildPiArgs` emits the resolved value as an explicit `--thinking` argument, including `off`. A recognized `:<thinking>` suffix on the configured model takes precedence over the separate `thinking` field and is stripped from the `--model` value. Unknown suffixes remain part of the model string.

## Lifecycle

The child owns automatic closure. Parent polling and manager refresh observe status; they do not stop completed children or run cleanup sweeps. See [When children close](../README.md#when-children-close) for launch options.

- Successful completion requires `agent_settled` while Pi is idle and results have been saved. `agent_end` alone is not completion because retries, compaction or follow-ups may still run.
- A failed run keeps the child open for its idle window, then it closes and reports the failure (`failed` and `error` on the job). Aborted runs, result-write failures and pending input keep a child open. Running children and parents with open descendants must also stay alive.
- A persisted `idleTimeoutMs` identifies a new-policy job. Do not infer or backfill policy for older jobs. Reuse the existing heartbeat interval for expiry checks; no separate idle timer or cleanup service is needed.
- New work cancels the idle deadline. Start a fresh deadline only after a successful completion or a failed run. Preserve a completed child's deadline across reload; a failed child that is reloaded stays open.
- Reload emits a shutdown event without ending the tmux session. An observer-written `stopped` status is therefore not proof of automatic completion. Preserve the deadline independently of that status, and keep new-policy live sessions observable through reload. Use the persisted `autoStopped` marker for automatic completion, including when finalization races with an otherwise unchanged status read.
- Automatic teardown must drain heartbeat writes before finalizing the job and removing its Hub row and heartbeat. Do not publish an early shutdown heartbeat that lets the parent stop polling before the completion marker exists, or allow a queued write to recreate a removed Hub heartbeat.
- Native shutdown cannot be cancelled once started. File or permission failures may leave stale records requiring operator cleanup; do not add a competing parent cleanup path to hide that limit.
- Manual stop cascades through descendants and removes their mirrored Hub rows and heartbeats. Automatic closure finalizes only the child itself and waits for open descendants to close. Determine descendant liveness from actual tmux sessions, not saved status; a failed liveness query must block closure and be retried on the next heartbeat tick.

## Results and usage

- The child bootstrap saves each successfully settled run's final assistant message under `jobs/<id>/turns/` and updates `jobs/<id>/result.md` to the latest one for compatibility. This is control-plane output and does not require project file write access. Turns store a short `messagePreview` for dashboards.
- Pi runs queued follow-ups in the same run, so the turn result joins each assistant answer that a queued user message follows with the final answer.
- New jobs carry `accountingVersion: 1` and report lifetime usage from the exact persisted Pi session across executions. Jobs without that marker keep latest-run semantics; they are not migrated. Label individual usage as lifetime or latest run, and totals as lifetime, latest-run, mixed or partial, so a mixed set never reads as fully lifetime.
- Heartbeat and turn-registry JSON use same-filesystem atomic replacement so readers see complete records. Heartbeat writes run in order, preventing an older snapshot from replacing a newer state. Periodic ticks are single-flight and retry after write errors.

## Messages, resume and turns

- Follow-up messages are bracket-pasted with newlines preserved so multiline prompts submit as one turn. Pi's editor submits with Enter, which steers a busy child; `send` to a running child presses Alt+Enter by default instead, so Pi queues the message as a follow-up.
- `heartbeat.attention` drives `needs input`. Pi's `ask_question` sets it during the tool call. `ask_parent` sets it only when the child settles with a successful question marker, so the parent's reply starts a continuation. Human prompts and approvals stay separate.
- Keep Hub's `openQuestions` separate from `heartbeat.attention`. Hub also displays questionnaires, but an open option list must never receive a pasted `send` reply.
- `send` and `resume` continue stopped jobs with saved session metadata; both require a message. Status and wait never restart a child.
- Resume keeps the child ID, tmux session name, exact Pi session and result history, but transfers parent and Hub ownership to the caller. It reuses the recorded model and thinking level plus the saved agent, system prompt, cwd, nesting and lifecycle configuration, and accepts no launch overrides.
- Only jobs with recorded `sessionFile`, `sessionId`, resolved model and resolved thinking can resume. Do not scan Pi session storage to discover or backfill older jobs.
- `turnState` in `src/run.ts` decides whether an expected turn is pending, done or failed; `wait`, `wait: true` and notices all use it. The parent records each expected turn with the last turn index and, for a child that had already failed, that failure's `stateSince`, so neither an old reply nor an old failure answers a new message.
- Pi runs the tool calls of one message in parallel, so `wait` first lets launches, sends and resumes in progress record their turns. A timeout leaves the child alive and never restarts or relaunches it.

Interactive and RPC launches default to background with `notifySession` set to the parent's session ID. Resume transfers that channel to the caller or clears it for print. An idle parent batches reports every two seconds. `src/turn-history.ts` rebuilds outstanding work from the active branch on reload or tree changes. Only launches, sends and resumes create expectations: a timeout recorded after a successful parallel wait must not restore the consumed turn.

Publication and shutdown are separate. Before saving a supervisor's successful result, `child-bootstrap` checks for outstanding notice-enabled direct turns and notices awaiting continuation. It retains the active run and usage baseline across these pauses. Open but idle descendants can delay shutdown, not publication.

## Status reads

- See [Status](../README.md#status) for paging and selection. Only the displayed page is refreshed; ordering reflects saved registry state and can change between calls.
- Each poll uses one constant registry snapshot to select and observe its rows. Final reconciliation compares observations with current state and can perform additional registry reads or a lock-protected mutation read.
- Routine polls read heartbeat, turn, result-availability and tmux liveness control data only; they do not capture panes or read result bodies. Stopped history rows use saved registry state without tmux, turn-registry or result-file reads.
- An unreadable live child falls back to saved registry state with a warning instead of rejecting the complete status call.
- Tool cards omit operational commands, previews, full paths, cleanup notes and routine model names; those stay in structured details. List task previews are single-line and capped at 160 characters.
- Turn-completing calls return a bounded inline reply without the read hint; a truncated one names the full file. Per-child status keeps the result path and read hint, and indefinite or legacy idle children include a `stop` reminder, so parent agents never guess filesystem locations.

## Monitoring UI

The widget and the manager share one row projection, `src/view-model.ts`. See [Monitoring](../README.md#monitoring) for controls and layout.

- Row text precedence is error, explicit attention, latest turn, result, then task. Questions and errors receive semantic color; routine states stay neutral. The extension does not call a model or scrape panes to describe a child.
- The widget keeps launch order within each group; the manager keeps activity order. The mounted widget compares rendered lines before requesting a redraw and schedules ticks only for visible state ages at wide widths.
- Parent polling continues through finite idle windows. Clean auto-stopped completions remain visible for about 10 seconds; repeated observations must not renew that retention.
- The manager can inspect jobs across sessions; the widget belongs to one native Pi session. Global inspection must not adopt foreign jobs into the widget or its polling. Ownership follows successful launches, resumes and sends across the session's branches, not only the active branch. Changing branches does not stop its children.
- Reload must restore live children without replaying completed history. Within the manager's history limit, this session's completions take priority over foreign ones.
- The manager suppresses the widget while open. Parent polling and the manager share serialized status refreshes. Background refreshes handle their own promise rejections, stop polling and notify the user; Pi's event-handler error protection does not cover timer callbacks.
- Result bodies load only on expansion, not during ordinary polling or `R` refresh. The component holds only the active disclosure content, clears it and invalidates in-flight reads on selection, turn, execution, collapse or close, and ignores stale responses.

## Nested launches

Nested launches are opt-in per parent launch with `allowNestedSubagents`, `nestedAgentAllowlist` and `maxNestedDepth`. The launcher exports the allowlist and depth policy only to the supervisor. A supervised worker without nested permissions can receive a question-only `tmux_subagent` tool; that does not enable launches. Rows carry `parentId` so the manager can show lineage in selected-row details; full tree rendering is intentionally deferred.

## Agent Hub mirroring

- This package is Hub's paired companion: the only other package that writes Hub's `registry.json`. Change the list format, its write steps or its lock in both packages together.
- Every list change goes through `updateHubSessions()`, which matches Hub's `updateStore()`: it saves the exact previous text as `registry.json.prev`, syncs files and directory, and writes nothing when nothing changed.
- A list with an unknown version or shape is never written. The child then runs outside Hub, and a top-level parent with a UI warns once per process; child sessions never do. This must not fail a launch, resume, stop or child teardown. Text that is not JSON still throws.
- Resume within the same Hub updates the existing row, because Hub keeps its own fields there. Moving to another Hub, or out of Hub, removes the old row if that list's format is known.
- Mirror rows use the child ID and tmux session name, render under their parent, and keep the title short (`displayName`/`label` when provided, otherwise `agentName`). `taskPreview` belongs in metadata, details and filtering, not in the row title.
- An Esc-aborted run stays `error` in the producer heartbeat so parent waits return, but the Hub mirror reports `waiting`, like an interrupted Hub parent.
- See [pi-agent-hub integration](../README.md#pi-agent-hub-integration) for the heartbeat fields.

## Layout

- `agents/` — packaged built-in agents (`scout`, `supervisor`, `worker`, `delegate`) loaded at lowest priority.
- `src/index.ts` — Pi extension entry point, npm/local duplicate-install guard, `tmux_subagent` tool, slash-command actions, serialized status refresh, widget timers, and live-manager lifecycle.
- `src/agents.ts` — Markdown frontmatter discovery for built-in, user, and project agents.
- `src/view-model.ts` — canonical pure grouping, sorting, detail precedence, primary action, result, usage, and lineage projection shared by both monitoring surfaces.
- `src/subagents-widget.ts` — width-aware ambient process ledger with exception-first ordering and render-time age calculation.
- `src/subagents-view.ts` — adaptive live TUI manager with contextual actions and inline detail/result disclosure.
- `src/ui-tokens.ts` — shared monitoring layout limits and semantic Pi theme roles.
- `src/subagents-library-view.ts` — read-only custom TUI browser/fallback formatter for available Markdown agents.
- `src/format.ts` — compact plain-text tool status cards and explicit status-list output.
- `src/render.ts` — theme-aware TUI rendering for `tmux_subagent` call/result rows.
- `src/names.ts` — canonical package/runtime names.
- `src/paths.ts` — state, job, turn, result, and agent directory path helpers.
- `src/state.ts` — `jobs.json`, per-job metadata, and lock-protected mutation helpers.
- `src/prompt.ts` — child boundary prompt, task contract, Pi CLI argument builder.
- `src/run.ts` — tmux launch/status/cancel/foreground wait behavior, including attention-aware replies to explicit child prompts.
- `src/tmux.ts` — small tmux command wrapper, including safe paste/send helpers.
- `src/child-bootstrap.ts` — child-side heartbeat extension; writes per-turn result files plus the latest compatibility `result.md` from final assistant messages, captures message previews, and records/clears explicit question attention.
- `src/hub-workflow.ts` — maps the child's workflow position, step lens, tool calls and open question onto Hub's heartbeat fields.
- `src/pi-agent-hub-adapter.ts` — optional Hub mirroring: detection, the format check and all writes to Hub's session list.
- `test/` — Node test runner tests compiled through TypeScript.

## Development

```bash
npm install
npm test
```

Use temporary `PI_TMUX_SUBAGENTS_DIR` values for manual smoke tests to avoid touching live jobs.

For isolated builds, preserve the package layout: compile into `<temp>/dist` and copy or link `agents/` and `node_modules/` into `<temp>`. Bundled agent discovery depends on that layout; compiling directly into the temporary root can make launch tests report an unknown agent. Do not replace shared `dist` while a functional test is using it.
