import { basename } from "node:path";
import type { SubagentStatusResult, TmuxSubagentStatus, TmuxSubagentUsage } from "./types.js";

const STATUS_PRESENTATION: Record<TmuxSubagentStatus, { glyph: string; label: string; title: string }> = {
  starting: { glyph: "⟳", label: "starting", title: "Starting" },
  running: { glyph: "⟳", label: "running", title: "Running" },
  waiting: { glyph: "✓", label: "done", title: "Done" },
  stopped: { glyph: "■", label: "stopped", title: "Stopped" },
  error: { glyph: "✗", label: "error", title: "Error" },
};

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function formatCost(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `$${value.toFixed(2)}`;
}

function statusUsage(status: SubagentStatusResult): TmuxSubagentUsage | undefined {
  return status.usage ?? status.heartbeat?.usage ?? status.latestTurn?.usage;
}

function statusUsageScope(status: SubagentStatusResult): "lifetime" | "latest-run" {
  return status.usageScope ?? "latest-run";
}

function usageScopeLabel(scope: "lifetime" | "latest-run"): string {
  return scope === "lifetime" ? "lifetime" : "latest run";
}

function formatCompactUsage(status: SubagentStatusResult): string | undefined {
  const usage = statusUsage(status);
  if (!usage) return undefined;
  return `${formatNumber(usage.input)}/${formatNumber(usage.output)} · ${formatCost(usage.cost.total)} · ${usageScopeLabel(statusUsageScope(status))}`;
}

function formatCardUsage(status: SubagentStatusResult): string | undefined {
  const usage = statusUsage(status);
  if (!usage) return undefined;
  const tokenText = usage.output > 0 ? `${formatNumber(usage.output)} out` : `${formatNumber(usage.input)} in`;
  return `${tokenText} · ${formatCost(usage.cost.total)} · ${usageScopeLabel(statusUsageScope(status))}`;
}

function formatTotalUsage(statuses: SubagentStatusResult[], totalCost: number): string {
  const withUsage = statuses.filter((status) => statusUsage(status));
  const scopes = new Set(withUsage.map(statusUsageScope));
  const partial = withUsage.length < statuses.length;
  const scope = scopes.size === 1 ? [...scopes][0] : undefined;
  const label = scope === "lifetime" ? "lifetime usage" : scope === "latest-run" ? "latest-run usage" : "mixed usage";
  return `${formatCost(totalCost)} ${partial ? `partial ${label}` : label}`;
}

function lastActivity(status: SubagentStatusResult): string | undefined {
  if (!status.heartbeat || status.status !== "running" && status.status !== "starting") return undefined;
  return `${formatDuration(Date.now() - status.heartbeat.updatedAt)} ago`;
}

function compactName(status: SubagentStatusResult): string {
  return status.job.displayName ?? status.job.agentName;
}

function displayName(status: SubagentStatusResult): string {
  const name = compactName(status);
  return status.job.displayName && status.job.displayName !== status.job.agentName ? `${name} (${status.job.agentName})` : name;
}

function presentationFor(status: SubagentStatusResult): { glyph: string; label: string; title: string } {
  if (status.job.failed) return STATUS_PRESENTATION.error;
  if (status.autoStopped) return STATUS_PRESENTATION.waiting;
  if (status.heartbeat?.attention && status.status !== "stopped" && status.status !== "error") return { glyph: "✸", label: "needs input", title: "Needs input" };
  return status.status === "waiting" && status.job.autoStopOnComplete === false
    ? { glyph: "✓", label: "idle", title: "Ready" }
    : STATUS_PRESENTATION[status.status];
}

function snippet(text: string | undefined, maxLines = 8): string[] {
  const trimmed = text?.trim();
  if (!trimmed) return [];
  const allLines = trimmed.split(/\r?\n/);
  const lines = allLines.slice(0, maxLines);
  if (allLines.length > maxLines) lines.push("…");
  return lines;
}

function usefulPanePreview(text: string | undefined): string | undefined {
  const lines = text?.split(/\r?\n/) ?? [];
  const useful = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^pi v\d+\.\d+\.\d+/.test(trimmed)) return false;
    if (/escape interrupt .*\/ commands/.test(trimmed)) return false;
    if (/^Press ctrl\+o to show full startup help/.test(trimmed)) return false;
    if (/^Pi can explain its own features/.test(trimmed)) return false;
    if (/^Ask it how to use or extend Pi\.$/.test(trimmed)) return false;
    return true;
  });
  return useful.join("\n");
}

function statusElapsed(status: SubagentStatusResult): string {
  return formatDuration((status.heartbeat?.updatedAt ?? status.job.updatedAt) - status.job.createdAt);
}

function resultFilePath(status: SubagentStatusResult): string {
  return status.resultPath ?? status.latestTurn?.resultPath ?? status.job.resultPath;
}

function resultBasename(status: SubagentStatusResult): string {
  return basename(resultFilePath(status));
}

function hasResult(status: SubagentStatusResult): boolean {
  return Boolean(status.resultPath || status.latestTurn || status.latestResult || status.result);
}

export function formatSubagentFooterStatus(statuses: SubagentStatusResult[]): string | undefined {
  if (!statuses.length) return undefined;
  const counts = new Map<string, number>();
  let totalCost = 0;
  let hasCost = false;
  for (const status of statuses) {
    const label = presentationFor(status).label;
    counts.set(label, (counts.get(label) ?? 0) + 1);
    const usage = statusUsage(status);
    if (usage) {
      totalCost += usage.cost.total;
      hasCost = true;
    }
  }
  const order = ["needs input", "error", "starting", "running", "idle", "done", "stopped"];
  const labels = [...order.filter((label) => counts.has(label)), ...[...counts.keys()].filter((label) => !order.includes(label))];
  const summary = labels.map((label) => `${counts.get(label)} ${label}`).join(" · ");
  return [`subagents: ${summary}`, hasCost ? formatTotalUsage(statuses, totalCost) : undefined].filter(Boolean).join(" · ");
}

function formatSubagentWidgetRows(statuses: SubagentStatusResult[]): string[] {
  const rows = statuses.map((status) => {
    const presentation = presentationFor(status);
    return {
      glyph: presentation.glyph,
      name: compactName(status),
      state: presentation.label,
      elapsed: statusElapsed(status),
      activity: lastActivity(status) ?? "—",
      usage: formatCompactUsage(status)?.replace(" · ", "  ") ?? "—",
    };
  });
  const nameWidth = Math.max(...rows.map((row) => row.name.length));
  const stateWidth = Math.max(...rows.map((row) => row.state.length));
  const elapsedWidth = Math.max(...rows.map((row) => row.elapsed.length));
  const activityWidth = Math.max(...rows.map((row) => row.activity.length));
  return rows.map((row) => `${row.glyph} ${row.name.padEnd(nameWidth)}  ${row.state.padEnd(stateWidth)}  ${row.elapsed.padEnd(elapsedWidth)}  ${row.activity.padEnd(activityWidth)}  ${row.usage}`);
}

export function formatSubagentWidget(statuses: SubagentStatusResult[]): string[] | undefined {
  if (!statuses.length) return undefined;
  return ["tmux subagents", ...formatSubagentWidgetRows(statuses)];
}

export function formatUserStatusList(statuses: SubagentStatusResult[], hiddenStopped = 0): string {
  const lines = [
    "tmux subagents",
    [formatSubagentFooterStatus(statuses)?.replace(/^subagents: /, "") ?? "0 jobs", hiddenStopped ? `${hiddenStopped} stopped hidden` : undefined].filter(Boolean).join(" · "),
  ];

  const widget = formatSubagentWidget(statuses)?.slice(1) ?? [];
  lines.push(...widget.map((line) => ` ${line}`));
  return lines.join("\n");
}

export function formatUserStatus(status: SubagentStatusResult): string {
  const presentation = presentationFor(status);
  const activity = lastActivity(status);
  const usage = formatCardUsage(status);
  const parts = [presentation.label, statusElapsed(status), activity ? `activity ${activity}` : undefined, usage].filter(Boolean);
  const lines = [
    `tmux subagent ${displayName(status)}`,
    ` ${presentation.glyph} ${parts.join(" · ")}`,
  ];

  if (status.status === "error" || status.job.failed) {
    if (status.job.error) lines.push(`   error: ${status.job.error}`);
  } else if ((status.status === "waiting" || status.status === "stopped") && hasResult(status)) {
    lines.push(`   ✓ result ready → ${resultBasename(status)}`);
  }
  const action = status.status === "running" ? status.heartbeat?.activity?.current : undefined;
  if (action) lines.push(`   now: ${[action.tool, action.detail].filter(Boolean).join(" ")}`);
  return lines.join("\n");
}

export function formatAgentStatus(status: SubagentStatusResult): string {
  const lines = formatUserStatus(status).split("\n");
  lines.push(`   childId: ${status.job.id}`);
  // A failed turn saves no result, so any result file here belongs to an earlier turn.
  if ((status.status === "waiting" || status.status === "stopped") && !status.job.failed && hasResult(status)) {
    const path = resultFilePath(status);
    lines.push(`   read: ${path}`);
    lines.push(`   next: read({ path: ${JSON.stringify(path)}, limit: 2000 })`);
  }
  if (status.status === "stopped" && status.job.sessionFile && status.job.sessionId && status.job.resolvedModel && status.job.resolvedThinking) {
    lines.push(`   follow-up: use action: "resume" and a new message`);
  }
  if (status.status === "waiting" && status.job.autoStopOnComplete === false && !status.job.idleTimeoutMs) {
    lines.push("   cleanup: persistent child is idle; stop when done");
    lines.push(`   stop: tmux_subagent({ action: "stop", childId: "${status.job.id}" })`);
  }
  return lines.join("\n");
}

export function formatStatus(status: SubagentStatusResult): string {
  const presentation = presentationFor(status);
  const elapsed = formatDuration((status.heartbeat?.updatedAt ?? status.job.updatedAt) - status.job.createdAt);
  const result = snippet(status.result);
  const task = result.length ? [] : snippet(status.job.taskPreview, 4);
  const preview = result.length ? [] : snippet(usefulPanePreview(status.preview));
  const error = result.length || task.length || preview.length ? [] : snippet(status.job.error);
  const name = status.job.displayName ?? status.job.agentName;
  const lines = [
    `tmux subagent ${name}`,
    ` ${presentation.glyph} ${name} · ${presentation.label} · ${elapsed}`,
    `   ⎿  ${presentation.title}`,
  ];

  if (result.length) lines.push(...result.map((line) => `      ${line}`));
  else {
    if (task.length) lines.push("      Task:", ...task.map((line) => `      ${line}`));
    if (preview.length) lines.push("      Pane preview:", ...preview.map((line) => `      ${line}`));
    if (error.length) lines.push(...error.map((line) => `      ${line}`));
  }

  lines.push(
    `   tmux: ${status.job.tmuxSession}`,
    ...(status.job.model ? [`   model: ${status.job.model}`] : []),
    `   attach: tmux attach-session -t ${status.job.tmuxSession}`,
    `   output: ${resultFilePath(status)}`,
  );
  if (status.autoStopped) {
    lines.push(status.job.failed ? "   closed after it failed" : "   auto-stopped after completion");
  } else {
    lines.push(`   stop: tmux_subagent({ action: "stop", childId: "${status.job.id}" })`);
  }
  return lines.join("\n");
}
