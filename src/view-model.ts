import { basename } from "node:path";
import type { SessionSummaryMetadata } from "./session-summary.js";
import { isFreshSessionSummary } from "./session-summary.js";
import type { SubagentStatusResult, TmuxSubagentUsage } from "./types.js";

export type SubagentPresentationGroup = "needsInput" | "running" | "idle" | "done" | "error";
export type SubagentDetailKind = "question" | "error" | "progress" | "task" | "result";
export type SubagentPrimaryAction = "reply" | "result" | "details";

export interface SubagentViewRow {
  id: string;
  name: string;
  group: SubagentPresentationGroup;
  glyph: string;
  stateLabel: string;
  activity: string;
  detailKind: SubagentDetailKind;
  detail: string;
  primaryAction: SubagentPrimaryAction;
  updatedAt: number;
  age: string;
  usage?: string;
  usageScope?: "lifetime" | "latest-run";
  cost?: number;
  resultFile?: string;
  canReply: boolean;
  canStop: boolean;
  canAttach: boolean;
  parentId?: string;
  status: SubagentStatusResult;
}

export interface SubagentViewModelOptions {
  summaries?: Map<string, SessionSummaryMetadata>;
  now?: number;
}

export const GROUP_LABELS: Record<SubagentPresentationGroup, string> = {
  needsInput: "Needs input",
  running: "Running",
  idle: "Idle",
  done: "Done",
  error: "Error",
};

const GROUP_ORDER: SubagentPresentationGroup[] = ["needsInput", "error", "running", "idle", "done"];

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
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

function compactUsage(status: SubagentStatusResult): string | undefined {
  const usage = statusUsage(status);
  if (!usage) return undefined;
  return `${formatNumber(usage.output || usage.input)} ${usage.output ? "out" : "in"} · ${formatCost(usage.cost.total)} · ${usageScopeLabel(statusUsageScope(status))}`;
}

function hasResult(status: SubagentStatusResult): boolean {
  return Boolean(status.resultPath || status.latestTurn || status.latestResult || status.result);
}

function resultFile(status: SubagentStatusResult): string | undefined {
  if (!hasResult(status)) return undefined;
  return basename(status.resultPath ?? status.latestTurn?.resultPath ?? status.job.resultPath);
}

function groupFor(status: SubagentStatusResult): SubagentPresentationGroup {
  if (status.status === "error" || status.job.failed) return "error";
  if (status.heartbeat?.attention && status.status !== "stopped") return "needsInput";
  if (status.status === "starting" || status.status === "running") return "running";
  if (status.status === "waiting" && status.job.autoStopOnComplete === false) return "idle";
  return "done";
}

function stateFor(group: SubagentPresentationGroup): { glyph: string; label: string } {
  if (group === "needsInput") return { glyph: "✸", label: "needs input" };
  if (group === "running") return { glyph: "⟳", label: "running" };
  if (group === "idle") return { glyph: "✓", label: "idle" };
  if (group === "error") return { glyph: "✗", label: "error" };
  return { glyph: "·", label: "done" };
}

function cleanActivity(text: string | undefined, max = 120): string | undefined {
  const withoutPaths = text?.replace(/(?:~|\/[^\s:;,.)\]}]+(?:\/[^\s:;,.)\]}]+)*)/g, (match) => basename(match));
  const compact = withoutPaths?.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function stagePrefix(metadata: SessionSummaryMetadata | undefined, now: number): string | undefined {
  if (!metadata || !isFreshSessionSummary(metadata, now) || !metadata.stage || metadata.stage === "unknown") return undefined;
  return metadata.stage;
}

function detailFor(status: SubagentStatusResult, summaries: Map<string, SessionSummaryMetadata>, now: number): { kind: SubagentDetailKind; text: string } {
  if (status.status === "error" || status.job.failed) {
    const error = cleanActivity(status.job.error);
    if (error) return { kind: "error", text: error };
  }
  const attention = status.status !== "stopped" ? cleanActivity(status.heartbeat?.attention?.message) : undefined;
  if (attention) return { kind: "question", text: attention };
  const metadata = summaries.get(status.job.id);
  if (metadata && isFreshSessionSummary(metadata, now)) {
    const semantic = cleanActivity(metadata.status ?? metadata.goal ?? metadata.nextStep);
    const stage = status.status === "running" || status.status === "starting" ? stagePrefix(metadata, now) : undefined;
    if (stage && semantic) return { kind: "progress", text: `${stage} · ${semantic}` };
    if (semantic) return { kind: "progress", text: semantic };
    if (stage) return { kind: "progress", text: stage };
  }
  const turn = cleanActivity(status.latestTurn?.messagePreview);
  if (turn) return { kind: "progress", text: turn };
  const result = resultFile(status);
  if ((status.status === "waiting" || status.status === "stopped" || status.status === "error") && result) return { kind: "result", text: `result ${result}` };
  return { kind: "task", text: cleanActivity(status.job.taskPreview) ?? "—" };
}

function primaryAction(group: SubagentPresentationGroup, status: SubagentStatusResult): SubagentPrimaryAction {
  if (group === "needsInput" || group === "idle") return "reply";
  if (group === "done" && hasResult(status)) return "result";
  return "details";
}

function rowUpdatedAt(status: SubagentStatusResult): number {
  return status.heartbeat?.updatedAt ?? status.latestTurn?.completedAt ?? status.job.updatedAt;
}

export function toSubagentViewRows(statuses: SubagentStatusResult[], options: SubagentViewModelOptions = {}): SubagentViewRow[] {
  const now = options.now ?? Date.now();
  const summaries = options.summaries ?? new Map<string, SessionSummaryMetadata>();
  return statuses.map((status) => {
    const group = groupFor(status);
    const state = stateFor(group);
    const detail = detailFor(status, summaries, now);
    const updatedAt = rowUpdatedAt(status);
    return {
      id: status.job.id,
      name: status.job.displayName ?? status.job.agentName,
      group,
      glyph: state.glyph,
      stateLabel: state.label,
      activity: detail.text,
      detailKind: detail.kind,
      detail: detail.text,
      primaryAction: primaryAction(group, status),
      updatedAt,
      age: formatDuration(now - updatedAt),
      usage: compactUsage(status),
      usageScope: statusUsage(status) ? statusUsageScope(status) : undefined,
      cost: statusUsage(status)?.cost.total,
      resultFile: resultFile(status),
      canReply: group === "idle" || group === "needsInput",
      canStop: status.status !== "stopped" && !status.autoStopped,
      canAttach: status.status !== "stopped" && !status.autoStopped,
      parentId: status.job.parentId,
      status,
    };
  });
}

export function sortSubagentRows(rows: SubagentViewRow[], order: "activity" | "launch" = "activity"): SubagentViewRow[] {
  return [...rows].sort((left, right) => {
    const group = GROUP_ORDER.indexOf(left.group) - GROUP_ORDER.indexOf(right.group);
    if (group) return group;
    const delta = order === "launch"
      ? left.status.job.createdAt - right.status.job.createdAt
      : rowUpdatedAt(right.status) - rowUpdatedAt(left.status);
    return delta || left.id.localeCompare(right.id);
  });
}

export function groupSubagentRows(rows: SubagentViewRow[]): Map<SubagentPresentationGroup, SubagentViewRow[]> {
  const grouped = new Map<SubagentPresentationGroup, SubagentViewRow[]>();
  for (const row of sortSubagentRows(rows)) {
    const list = grouped.get(row.group) ?? [];
    list.push(row);
    grouped.set(row.group, list);
  }
  return grouped;
}

export function compactGroupCountSummary(rows: SubagentViewRow[]): string {
  const grouped = groupSubagentRows(rows);
  const needsInput = grouped.get("needsInput")?.length ?? 0;
  const errors = grouped.get("error")?.length ?? 0;
  const parts = [`${rows.length} job${rows.length === 1 ? "" : "s"}`];
  if (needsInput) parts.push(`${needsInput} input`);
  if (errors) parts.push(`${errors} error`);
  if (!needsInput && !errors) {
    const running = grouped.get("running")?.length ?? 0;
    const idle = grouped.get("idle")?.length ?? 0;
    if (running) parts.push(`${running} running`);
    if (idle) parts.push(`${idle} idle`);
  }
  return parts.join(" · ");
}

export function groupCountSummary(rows: SubagentViewRow[]): string {
  const grouped = groupSubagentRows(rows);
  return GROUP_ORDER.map((group) => {
    const count = grouped.get(group)?.length ?? 0;
    if (!count) return undefined;
    const label = group === "needsInput" ? "needs input" : group === "running" ? "running" : group === "idle" ? "idle" : group === "error" ? "error" : "done";
    return `${count} ${label}`;
  }).filter(Boolean).join(" · ");
}
