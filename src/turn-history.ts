import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { turnState, type PendingTurn } from "./run.js";
import type { SubagentStatusResult, TmuxSubagentJob } from "./types.js";

export const NOTICE_TYPE = "tmux-subagent-notice";

/** Replay only the selected branch for delivery. A sibling branch may have waited for the same child. */
export function turnHistory(entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>, session?: string) {
  const calls = new Map<string, Record<string, unknown>>();
  const owned = new Set<string>();
  const pending = new Map<string, PendingTurn>();
  let askingParent = false;
  let needsContinuation = false;
  let interrupted = false;
  for (const entry of entries) {
    if (entry.type === "custom_message" && entry.customType === NOTICE_TYPE) {
      for (const status of (entry.details as { children: SubagentStatusResult[] }).children) {
        if (session && status.job.notifySession === session) needsContinuation = true;
        const turn = pending.get(status.job.id);
        if (turn && turnState(status, turn) === "pending") turn.askedAt = status.heartbeat?.attention?.updatedAt;
        else pending.delete(status.job.id);
      }
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") askingParent = false;
    if (message.role === "assistant") {
      interrupted = message.stopReason === "error" || message.stopReason === "aborted";
      if (!interrupted) needsContinuation = false;
      for (const part of message.content) {
        if (part.type === "toolCall" && part.name === "tmux_subagent") calls.set(part.id, part.arguments);
      }
    } else if (message.role === "toolResult" && message.toolName === "tmux_subagent") {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      if (call.action === "ask_parent") {
        if ((message.details as { parentQuestion?: string } | undefined)?.parentQuestion) askingParent = true;
        continue;
      }
      const details = message.details as ((TmuxSubagentJob | SubagentStatusResult) & { pendingTurn?: number; failedSince?: number; askedAt?: number }) | undefined;
      const job = details && ("job" in details ? details.job : details);
      const waited = call.action === "wait" || Boolean(call.wait) || (!call.action && !call.background && !call.notify);
      if (!job?.id || (message.isError && details?.pendingTurn === undefined && !waited)) continue;
      if ((!call.action && call.agent && call.task) || call.action === "resume" || call.action === "send") owned.add(job.id);
      // Parallel results are recorded in call order. A wait can observe but never create work.
      if (call.action === "wait" && details?.pendingTurn !== undefined) {
        const turn = pending.get(job.id);
        if (turn && !message.isError && turn.afterTurnIndex === details.pendingTurn) turn.askedAt = details.askedAt;
        continue;
      }
      if (details?.pendingTurn !== undefined) pending.set(job.id, { afterTurnIndex: details.pendingTurn, failedSince: details.failedSince, askedAt: details.askedAt });
      else if (waited || call.action === "stop" || call.action === "cancel") pending.delete(job.id);
    }
  }
  return { pending, owned, needsContinuation, interrupted, askingParent };
}
