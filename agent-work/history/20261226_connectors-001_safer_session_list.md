# Safer session list

**Feature:** connectors-001 → Safer session list
**Branch:** connectors-001 → connectors-integration

## Outcome

When Hub's session list has a format this package does not know, the package leaves it alone, still runs the subagent, and warns once. Every write it does make is as safe as Hub's own.

## Acceptance criteria (all met)

- An unknown list and its `.prev` stay byte-identical through launch, resume, status change, stop and child teardown.
- The subagent still launches, resumes, reports status and closes normally.
- One warning per parent process, not one per subagent.
- A write first saves the exact previous text as `registry.json.prev`, and syncs file and directory, as Hub does.
- A change that alters nothing writes nothing.

## What changed

- `src/pi-agent-hub-adapter.ts`: `updateHubSessions()` replaces three hand-written writers. It checks the format before and after taking the lock.
- `src/run.ts`: a same-Hub resume updates the row in place, which keeps Hub's own fields. It used to delete the row and add it again.
- `src/index.ts`: the warning. Its once-only flag is on `globalThis`, because Pi reloads modules.

## Decisions

- Only checking the version was rejected: the unsafe write was half of the approved change.
- Known list: `version` is 1, `sessions` is an array, and each row has a string `id`. `group`, `status`, `error` (strings) and `createdAt` (number) may be missing or null.
- The warning names a version only when it is a number other than 1. Child sessions never warn.
- A failure to get the lock is ignored when the list is no longer in a known format. A timeout on a known list and every failed write still report.
- A same-Hub resume clears the row's old `error`.
- A list that disappears after detection skips the write; before, the launch failed. Text that is not JSON still throws.

## Verification

- `npm test`: 223 passed (198 before).
- Hub's own `src/core/registry.ts`, compiled into a temporary folder, read a list written here. Concurrent writes from both packages lost no rows.

## Discovered work

- Launch and resume write the Hub row just before the tmux session exists, as they did before this ticket. A Hub refresh in that gap can prune the row, so a running child stays out of Hub. The connectors epic owner files this as its own ticket after the merge.
