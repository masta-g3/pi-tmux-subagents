# Changelog

## Unreleased

## 0.3.0 - 2026-12-30

- Requires Node.js 22.19 or newer and Pi 0.80.5 or newer. Use this version with `pi-agent-hub` 2.0.0. After updating, restart parent Pi sessions; running children keep the old version.
- In print sessions, background launches and follow-ups now say that no notice will come and to use `wait` before finishing.
- A child whose run failed closes after its idle window (15 minutes by default) instead of staying open until stopped. It still reports the failure, and `resume` continues it. `idleTimeoutMs: 0` keeps it open. Applies to children launched from now on.
- Interactive and RPC launches now return immediately and notify the parent by default. Pass `background: false` for the previous inline behavior. Print defaults are unchanged.
- Nested supervisors handle worker reports before publishing their own result. A supervised worker can use `ask_parent` for decisions; the supervisor answers with `send`.
- An agent's `model` can list several models, and the first one with a login is used. `scout`, `supervisor` and `worker` now work with a Codex or a Claude login. Without a usable model the launch fails at once and says why, instead of leaving a child that never starts.
- `thinking` overrides the reasoning level for one launch, including a model suffix.
- Parallel waits for any child no longer consume the same report, and a late timeout cannot restore it on reload.
- A child that saves its reply and closes while the parent reads its status is no longer reported as stopped without a reply.
- `wait` in the same message as `send` or `resume` returns the new turn, not the previous reply, and `wait` without a `childId` includes the child just messaged.
- A failed child reports its reason, once. An old failure no longer blocks later waits or answers a new message.
- `wait` shows live progress, including the child's current tool. Inline replies hold 8,000 characters and keep the start and end when longer.
- `send` to a running child no longer fails. It queues the message as a follow-up by default; pass `deliverAs: "steer"` to redirect the current work. A run that handles queued follow-ups saves every answer in its turn result.
- Agent Hub heartbeats carry the child's workflow position, step lens and tool calls, so Hub can show what a workflow subagent is doing.
- Agent Hub heartbeats also carry the question a child waits on, from `ask_question` or an `ask_user_question` questionnaire, so Hub can show it on the child's row. Applies to children launched or reloaded from now on.
- A crash while updating Agent Hub's registry no longer leaves a lock that blocks Hub, and releasing the lock can no longer delete another process's. Restart running Pi sessions after updating.
- When Agent Hub's session list has a format this package does not know, subagents run without appearing in Hub, with one warning in the top-level session, and the list is left untouched. Writes to a known list now keep the previous copy as `registry.json.prev` and are synced to disk, as Hub's own are.
- Resuming a child in the same Hub keeps its row, including fields Hub added such as its order.
- Stop reading `session-metadata/` files from the retired `pi-session-summary` extension.

## 0.2.0 - 2026-08-05

- Replace overlapping summary/details/peek modes with one ambient process widget and one live `/subagents` manager.
- Add persistent follow-up turns, explicit attention handling, nested delegation controls, launch-time model overrides, and optional parent guidance.
- Improve child cleanup, result retrieval, Agent Hub metadata integration, responsive monitoring, and contextual manager actions.
- Prefer enabled local development installs over the npm package to prevent duplicate `tmux_subagent` registration.
- Update packaged agent roles, model pins, and reasoning levels.

## 0.1.1 - 2026-05-26

- Improve `pi-agent-hub` mirroring so subagent rows use the current hub identifiers and stay grouped under their parent session.
- Add persistent subagent follow-up turns with per-turn result files and latest-result compatibility output.
- Stop nested child subagents before their parent and remove mirrored hub rows/heartbeats for stopped subagent trees.
- Improve npm package discoverability metadata.
