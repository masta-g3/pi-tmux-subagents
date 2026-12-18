import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { SUBAGENT_UI } from "./ui-tokens.js";
import { compactGroupCountSummary, groupCountSummary, sortSubagentRows, type SubagentViewRow } from "./view-model.js";

type Theme = {
  fg?: (token: ThemeColor, text: string) => string;
};

function fg(theme: Theme, token: ThemeColor, text: string): string {
  return theme.fg ? theme.fg(token, text) : text;
}

function formatCost(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `$${value.toFixed(2)}`;
}

function totalCost(rows: SubagentViewRow[]): string | undefined {
  const withCost = rows.filter((row) => row.cost !== undefined);
  if (!withCost.length) return undefined;
  const scopes = new Set(withCost.map((row) => row.usageScope));
  const scope = scopes.size === 1 ? withCost[0]?.usageScope : undefined;
  const label = scope === "lifetime" ? "lifetime usage" : scope === "latest-run" ? "latest-run usage" : "mixed usage";
  const partial = withCost.length < rows.length;
  return `${formatCost(withCost.reduce((sum, row) => sum + row.cost!, 0))} ${partial ? `partial ${label}` : label}`;
}

function stateStart(row: SubagentViewRow): number {
  if (row.group === "needsInput" && row.status.heartbeat?.attention) return row.status.heartbeat.attention.updatedAt;
  if (row.group === "done") return row.status.latestTurn?.completedAt ?? row.updatedAt;
  return row.status.heartbeat?.stateSince ?? row.status.job.createdAt;
}

function formatAge(updatedAt: number, now: number): string {
  const seconds = Math.floor(Math.max(0, now - updatedAt) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function pad(text: string, width: number): string {
  const value = truncateToWidth(text, Math.max(0, width));
  return `${value}${" ".repeat(Math.max(0, width - visibleWidth(value)))}`;
}

function exceptionToken(row: SubagentViewRow): ThemeColor | undefined {
  if (row.group === "needsInput") return SUBAGENT_UI.theme.attention;
  if (row.group === "error") return SUBAGENT_UI.theme.error;
  return undefined;
}

function renderRow(row: SubagentViewRow, width: number, theme: Theme, now: number): string {
  const glyph = row.group === "done" ? "·" : row.glyph;
  const token = exceptionToken(row);
  const styledGlyph = token ? fg(theme, token, glyph) : glyph;
  const nameWidth = Math.min(SUBAGENT_UI.nameMax, Math.max(SUBAGENT_UI.nameMin, Math.floor(width * 0.22)));
  const age = formatAge(stateStart(row), now);
  const wide = width >= SUBAGENT_UI.wideViewMin;
  const fixedWidth = 2 + nameWidth + 2 + (wide ? age.length + 2 : 0);
  const detailWidth = Math.max(0, width - fixedWidth);
  const name = pad(row.name, nameWidth);
  const detail = truncateToWidth(row.detail, detailWidth);
  const styledDetail = token ? fg(theme, token, detail) : detail;
  const body = `${styledGlyph} ${fg(theme, SUBAGENT_UI.theme.primary, name)}  ${styledDetail}`;
  if (!wide) return truncateToWidth(body, width);
  const plainBodyWidth = 2 + nameWidth + 2 + visibleWidth(detail);
  const gap = " ".repeat(Math.max(2, width - plainBodyWidth - age.length));
  return truncateToWidth(`${body}${gap}${fg(theme, SUBAGENT_UI.theme.tertiary, age)}`, width);
}

function nextWidgetAgeRefreshMs(rows: SubagentViewRow[], now: number): number | undefined {
  if (!rows.length) return undefined;
  const delays = rows.map((row) => {
    const age = Math.max(0, now - stateStart(row));
    const unit = age < 60_000 ? 1_000 : 60_000;
    return unit - (age % unit) || unit;
  });
  return Math.max(1, Math.min(...delays));
}

export class SubagentsWidgetComponent {
  private width = 0;
  private lines: string[] = [];
  private timer?: NodeJS.Timeout;
  private nextTick?: number;

  constructor(private rows: SubagentViewRow[], private theme: Theme, private now: () => number = Date.now, private requestRender?: () => void) {}

  invalidate() {}

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.nextTick = undefined;
  }

  updateRows(rows: SubagentViewRow[]) {
    this.rows = rows;
    if (!this.width) return;
    const previous = this.lines;
    const next = this.render(this.width);
    if (previous.length !== next.length || next.some((line, i) => line !== previous[i])) this.requestRender?.();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    this.width = safeWidth;
    const now = this.now();
    const ordered = sortSubagentRows(this.rows, "launch");
    const visible = ordered.slice(0, SUBAGENT_UI.widgetRowLimit);
    const delay = safeWidth >= SUBAGENT_UI.wideViewMin ? nextWidgetAgeRefreshMs(visible, now) : undefined;
    const nextTick = delay === undefined ? undefined : now + delay;
    if (this.requestRender && nextTick !== this.nextTick) {
      clearTimeout(this.timer);
      this.nextTick = nextTick;
      if (delay !== undefined) this.timer = setTimeout(this.requestRender, delay).unref();
    }
    const summary = safeWidth < SUBAGENT_UI.wideViewMin
      ? compactGroupCountSummary(ordered)
      : [groupCountSummary(ordered) || "no jobs", totalCost(ordered)].filter(Boolean).join(" · ");
    const title = "─ Subagents ";
    const info = truncateToWidth(summary, Math.max(0, safeWidth - visibleWidth(title) - 4));
    const right = info ? ` ${info} ─` : "";
    const rule = "─".repeat(Math.max(0, safeWidth - visibleWidth(title) - visibleWidth(right)));
    const lines = [fg(this.theme, SUBAGENT_UI.theme.secondary, `${title}${rule}${right}`)];
    lines.push(...visible.map((row) => renderRow(row, safeWidth, this.theme, now)));
    const hidden = ordered.length - visible.length;
    if (hidden > 0) lines.push(fg(this.theme, SUBAGENT_UI.theme.tertiary, `+${hidden} more · /subagents`));
    this.lines = lines.map((line) => truncateToWidth(line, safeWidth));
    return this.lines;
  }
}

export function createSubagentsWidget(rows: SubagentViewRow[], theme: Theme, now: () => number = Date.now, requestRender?: () => void): SubagentsWidgetComponent {
  return new SubagentsWidgetComponent(rows, theme, now, requestRender);
}
