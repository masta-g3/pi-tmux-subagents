# delegation-001 — Automatic delegation

Interactive and RPC launches now return immediately and notify the parent. Use `background: false` for inline results or `background: true, notify: false` for silent work. Print defaults are unchanged. Launch-only `thinking` takes precedence over a model suffix without changing agent definitions.

Supervisors defer successful publication until they handle automatic reports from direct workers. Idle reusable workers do not delay publication. Workers can ask their immediate parent via `ask_parent` and continue after `send`, without gaining launch privileges or bypassing human approvals.

The active session branch and saved turns track pending reports across reloads. Parallel waits claim distinct reports, and late timeouts do not restore consumed results. No new service or dependency was needed.

## Verification

- `npm test`: 214 passed, none skipped (198 baseline), including real tmux integration tests.
- An isolated Pi CLI run with real tmux and a scripted local endpoint exercised “Keep alias?” → “Yes”. Only the supervisor’s synthesis, “Verified worker retained alias”, was published as turn 1.
- Plan, code and documentation reviewed. No follow-up tickets identified.
