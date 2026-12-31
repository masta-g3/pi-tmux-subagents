import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents, findAgent } from "./agents.js";
import { formatAgentStatus, formatUserStatusList } from "./format.js";
import { renderNotice, renderToolCall, renderToolResult } from "./render.js";
import { NOTICE_TYPE, turnHistory } from "./turn-history.js";
import { STATUS_KEY } from "./names.js";
import { onUnknownHubFormat } from "./pi-agent-hub-adapter.js";
import { chooseModel, resolveModelAndThinking, THINKING_LEVELS } from "./prompt.js";
import { stateRoot } from "./paths.js";
import { DEFAULT_IDLE_TIMEOUT_MS, type DeliverAs, type PendingTurn, SubagentTurnError, cancelSubagent, getSubagentStatus, getSubagentStatuses, readSubagentResult, resumeSubagent, launchSubagent, sendSubagentAttentionReply, sendSubagentMessage, turnState, waitForAnySubagent, waitForSubagent } from "./run.js";
import { loadJobs, resolveJob } from "./state.js";
import { createSubagentsLibraryView, formatAgentLibraryList } from "./subagents-library-view.js";
import { createSubagentsView, type SubagentsViewAction } from "./subagents-view.js";
import { createSubagentsWidget, type SubagentsWidgetComponent } from "./subagents-widget.js";
import { SUBAGENT_UI } from "./ui-tokens.js";
import { toSubagentViewRows, type SubagentViewRow } from "./view-model.js";
import type { AgentScope, ThinkingLevel, SubagentStatusResult, TmuxSubagentJob, TmuxSubagentsRegistry } from "./types.js";

type ToolParams = {
  action?: "list" | "get" | "status" | "cancel" | "stop" | "send" | "wait" | "resume" | "ask_parent";
  agent?: string;
  task?: string;
  label?: string;
  message?: string;
  deliverAs?: DeliverAs;
  wait?: boolean;
  timeoutMs?: number;
  background?: boolean;
  notify?: boolean;
  includeStopped?: boolean;
  limit?: number;
  offset?: number;
  childId?: string;
  id?: string;
  agentScope?: AgentScope;
  cwd?: string;
  autoStopOnComplete?: boolean;
  idleTimeoutMs?: number;
  allowNestedSubagents?: boolean;
  nestedAgentAllowlist?: string[];
  maxNestedDepth?: number;
  model?: string;
  thinking?: ThinkingLevel;
};

type PiContext = {
  cwd: string;
  mode?: string;
  isIdle?: () => boolean;
  modelRegistry?: ExtensionContext["modelRegistry"];
  sessionManager?: Pick<ExtensionContext["sessionManager"], "getEntries" | "getSessionId">;
  ui?: {
    theme?: { fg?: (token: any, text: string) => string; bg?: (token: any, text: string) => string; bold?: (text: string) => string };
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: ExtensionContext["ui"]["setWidget"];
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
    input?: (title: string, placeholder?: string, opts?: any) => Promise<string | undefined>;
    confirm?: (title: string, message: string, opts?: any) => Promise<boolean>;
    custom?: any;
    setEditorText?: (text: string) => void;
  };
};

const RECENT_STOPPED_STATUS_LIMIT = 5;
const PACKAGE_NAME = "pi-tmux-subagents";
// On globalThis because Pi reloads modules, and the user needs this warning once per process.
const HUB_FORMAT_WARNED = Symbol.for("pi-tmux-subagents.hub-format-warned");
const activeJobs = new Map<string, SubagentStatusResult>();
const sessionJobIds = new Set<string>();
// Turns this session still expects. A child just sent a message can look idle or failed until it starts working.
const pendingTurns = new Map<string, PendingTurn>();
// Launches, sends and resumes in progress. Pi runs the tool calls of one message in parallel, so wait lets these finish first.
const turnStarts = new Set<Promise<unknown>>();
const NOTICE_INTERVAL_MS = 2000;
let setStatus: ((text: string | undefined) => void) | undefined;
let setWidget: ((rows: SubagentViewRow[] | undefined) => void) | undefined;
let notify: NonNullable<PiContext["ui"]>["notify"];
let lastStatusText: string | undefined;
let pollTimer: NodeJS.Timeout | undefined;
let pollRoot: string | undefined;
let refreshQueue: Promise<unknown> = Promise.resolve();
let refreshGeneration = 0;
let activeViewDispose: (() => void) | undefined;

const COMPLETION_RETENTION_MS = 10_000;
const retainedCompletions = new Map<string, { status: SubagentStatusResult; expiresAt: number }>();
let completionRetentionTimer: NodeJS.Timeout | undefined;
let widgetSuppressionDepth = 0;

function visibleStatuses(now = Date.now()): SubagentStatusResult[] {
  pruneCompletionRetentions(now);
  const statuses = [...activeJobs.values()].filter((status) => {
    if (status.status === "starting" || status.status === "running" || status.status === "error") return true;
    return status.status === "waiting" && (status.job.autoStopOnComplete === false || status.job.idleTimeoutMs !== undefined);
  });
  const visibleIds = new Set(statuses.map((status) => status.job.id));
  for (const [id, retained] of retainedCompletions) {
    if (retained.expiresAt > now && !visibleIds.has(id)) statuses.push(retained.status);
  }
  return statuses;
}

function hasActiveStatuses(): boolean {
  return visibleStatuses().some(({ status, job }) =>
    status === "starting" || status === "running" ||
    (status === "waiting" && job.idleTimeoutMs !== undefined && (job.autoStopOnComplete !== false || job.idleTimeoutMs > 0)) ||
    (status === "error" && (job.idleTimeoutMs ?? 0) > 0),
  );
}

function pruneCompletionRetentions(now = Date.now()) {
  for (const [id, retained] of retainedCompletions) {
    if (retained.expiresAt <= now) retainedCompletions.delete(id);
  }
}

function clearCompletionRetentionTimer() {
  if (completionRetentionTimer) clearTimeout(completionRetentionTimer);
  completionRetentionTimer = undefined;
}

function scheduleCompletionRetentionClear(now = Date.now()) {
  clearCompletionRetentionTimer();
  let nextExpiry: number | undefined;
  for (const retained of retainedCompletions.values()) {
    if (retained.expiresAt <= now) continue;
    nextExpiry = Math.min(nextExpiry ?? retained.expiresAt, retained.expiresAt);
  }
  if (nextExpiry === undefined) return;
  completionRetentionTimer = setTimeout(() => {
    completionRetentionTimer = undefined;
    pruneCompletionRetentions();
    refreshParentStatus();
    scheduleCompletionRetentionClear();
  }, Math.max(1, nextExpiry - now));
  completionRetentionTimer.unref?.();
}

function rememberCompletion(status: SubagentStatusResult, now = Date.now()) {
  if (!status.autoStopped || activeJobs.get(status.job.id)?.autoStopped) return;
  retainedCompletions.set(status.job.id, { status, expiresAt: now + COMPLETION_RETENTION_MS });
  scheduleCompletionRetentionClear(now);
}

function applyParentUi() {
  const rows = toSubagentViewRows(visibleStatuses());

  if (lastStatusText !== undefined) {
    setStatus?.(undefined);
    lastStatusText = undefined;
  }
  setWidget?.(!widgetSuppressionDepth && rows.length ? rows : undefined);
}

function suppressAmbientWidget(): () => void {
  let released = false;
  widgetSuppressionDepth += 1;
  if (widgetSuppressionDepth === 1) refreshParentStatus();
  return () => {
    if (released) return;
    released = true;
    widgetSuppressionDepth = Math.max(0, widgetSuppressionDepth - 1);
    if (widgetSuppressionDepth === 0) refreshParentStatus();
  };
}

function trackStatus(status: SubagentStatusResult) {
  if (!sessionJobIds.has(status.job.id)) return;
  rememberCompletion(status);
  activeJobs.set(status.job.id, status);
  refreshParentStatus();
  if (pollRoot) startStatusPolling(pollRoot);
}

function trackJob(job: TmuxSubagentJob) {
  trackStatus({ job, status: job.status });
}

function startStatusPolling(root: string) {
  if (pollTimer || !hasActiveStatuses()) return;
  pollTimer = setInterval(() => {
    if (!hasActiveStatuses()) {
      stopStatusPolling();
      return;
    }
    void refreshSubagentSnapshot(root, "parent").catch(reportRefreshError);
  }, 3000);
  pollTimer.unref?.();
}

function reportRefreshError(error: unknown) {
  stopStatusPolling();
  notify?.(`Subagent background refresh stopped: ${error instanceof Error ? error.message : String(error)}`, "error");
}

function warnUnknownHubFormat(version?: number) {
  const state = globalThis as { [HUB_FORMAT_WARNED]?: true };
  if (!notify || state[HUB_FORMAT_WARNED] || currentDepth() > 0) return;
  state[HUB_FORMAT_WARNED] = true;
  notify(`Hub's session list has an unknown format${version === undefined ? "" : ` (version ${version})`}, so subagents run without appearing in Hub. Update pi-tmux-subagents.`, "warning");
}

function stopStatusPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}

function refreshParentStatus() {
  applyParentUi();
  if (!hasActiveStatuses()) stopStatusPolling();
}

function normalizeDisplayName(value: string | undefined): string | undefined {
  const label = value?.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_.-]/g, "").replace(/-+/g, "-").slice(0, 48);
  return label || undefined;
}

function jobDisplayName(job: { agentName: string; displayName?: string }): string {
  return job.displayName ?? job.agentName;
}

function compareRecentJobs(a: TmuxSubagentJob, b: TmuxSubagentJob): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
}

function formatJobSummary(job: TmuxSubagentJob): string {
  return `${job.id.slice(0, 12)} ${job.status} ${jobDisplayName(job).replace(/\s+/g, " ").slice(0, 80)}: ${job.taskPreview.replace(/\s+/g, " ").slice(0, 160)}`;
}

function selectStatusJobs(jobs: TmuxSubagentJob[], includeStopped: boolean, preferredIds?: ReadonlySet<string>): { jobs: TmuxSubagentJob[]; hiddenStopped: number } {
  const priority = { starting: 0, running: 0, waiting: 1, error: 2, stopped: 3 };
  const sorted = [...jobs].sort((a, b) => priority[a.status] - priority[b.status] || compareRecentJobs(a, b));
  if (includeStopped) return { jobs: sorted, hiddenStopped: 0 };

  const active = sorted.filter((job) => job.status !== "stopped");
  const stopped = sorted.filter((job) => job.status === "stopped");
  if (preferredIds) stopped.sort((a, b) => Number(preferredIds.has(b.id)) - Number(preferredIds.has(a.id)));
  const recentStopped = stopped.slice(0, RECENT_STOPPED_STATUS_LIMIT);
  return { jobs: [...active, ...recentStopped], hiddenStopped: stopped.length - recentStopped.length };
}

type PackageSettingsEntry = string | { source?: string; extensions?: unknown[] };

function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function isNpmPackageRoot(root: string): boolean {
  return root.split(sep).includes("npm") && root.split(sep).includes("node_modules") && root.endsWith(`${sep}${PACKAGE_NAME}`);
}

function packageNameAt(root: string): string | undefined {
  const packageJsonPath = join(root, "package.json");
  if (!existsSync(packageJsonPath)) return undefined;
  return (JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: string }).name;
}

function settingsPaths(cwd = process.cwd()): string[] {
  const userDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
  return [join(userDir, "settings.json"), join(cwd, ".pi", "settings.json")];
}

function packageSource(entry: PackageSettingsEntry): string | undefined {
  return typeof entry === "string" ? entry : entry.source;
}

function packageExtensionsEnabled(entry: PackageSettingsEntry): boolean {
  return typeof entry === "string" || !Array.isArray(entry.extensions) || entry.extensions.length > 0;
}

function isLocalSource(source: string): boolean {
  return isAbsolute(source) || source.startsWith("./") || source.startsWith("../");
}

function enabledLocalPackageRoot(entry: PackageSettingsEntry, settingsPath: string): string | undefined {
  const source = packageSource(entry);
  if (!source || !isLocalSource(source) || !packageExtensionsEnabled(entry)) return undefined;
  return isAbsolute(source) ? source : resolve(dirname(settingsPath), source);
}

export function shouldSkipNpmPackageForLocalDev(input: { currentRoot: string; settingsFiles: string[] }): boolean {
  if (!isNpmPackageRoot(input.currentRoot) || packageNameAt(input.currentRoot) !== PACKAGE_NAME) return false;
  for (const settingsPath of input.settingsFiles) {
    if (!existsSync(settingsPath)) continue;
    const entries = (JSON.parse(readFileSync(settingsPath, "utf8")) as { packages?: PackageSettingsEntry[] }).packages ?? [];
    for (const entry of entries) {
      const root = enabledLocalPackageRoot(entry, settingsPath);
      if (root && root !== input.currentRoot && packageNameAt(root) === PACKAGE_NAME) return true;
    }
  }
  return false;
}

function shouldSkipCurrentNpmPackageForLocalDev(): boolean {
  return shouldSkipNpmPackageForLocalDev({ currentRoot: packageRoot(), settingsFiles: settingsPaths() });
}

function formatJobsStatus(jobs: TmuxSubagentJob[], hiddenStopped: number): string {
  const lines = jobs.map(formatJobSummary);
  if (hiddenStopped > 0) lines.push(`${hiddenStopped} older stopped child${hiddenStopped === 1 ? "" : "ren"} hidden; pass includeStopped: true to page through history.`);
  return lines.join("\n") || "No tmux subagent jobs.";
}

type StatusWarning = { jobId: string; error: string };

function statusWarningText(warnings: StatusWarning[]): string | undefined {
  if (!warnings.length) return undefined;
  return `Warning: ${warnings.length} active child status${warnings.length === 1 ? "" : "es"} could not be refreshed; showing saved registry state.`;
}

async function readGlobalStatuses(root: string, jobs: TmuxSubagentJob[], registry: TmuxSubagentsRegistry): Promise<{ statuses: SubagentStatusResult[]; warnings: StatusWarning[] }> {
  const warnings: StatusWarning[] = [];
  const active = jobs.filter(job => job.status !== "stopped");
  const results = await getSubagentStatuses(root, active.map(job => job.id), undefined, {registry});
  const byId = new Map(active.map((job,index) => [job.id,results[index]!]));
  const statuses = jobs.map((job): SubagentStatusResult => {
    if (job.status === "stopped") return {job,status:"stopped",autoStopped:job.autoStopped};
    const result = byId.get(job.id)!;
    if (result.status === "fulfilled") return result.value;
    warnings.push({jobId:job.id,error:result.reason instanceof Error ? result.reason.message : String(result.reason)});
    return {job,status:job.status};
  });
  return {statuses,warnings};
}

const TmuxSubagentParams = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "get", "status", "cancel", "stop", "send", "wait", "resume", "ask_parent"], description: "Management action. ask_parent requests a decision from your immediate supervisor; end your turn afterwards. Omit to launch. get reads agent definitions. send and resume both continue a child: a live child receives the message, and a stopped child with saved session metadata resumes its conversation. wait, and send or resume with wait: true, return the child's reply inline. stop is an alias for cancel." },
    agent: { type: "string", description: "Agent definition name for launch/get, e.g. scout or code-critic. Not a launched child job id." },
    task: { type: "string", description: "Task for launch." },
    label: { type: "string", description: "Optional short dashboard label for launch; prefix with agent type, e.g. worker-auth or scout-api." },
    message: { type: "string", description: "Question for ask_parent or message for send/resume." },
    deliverAs: { type: "string", enum: ["followUp", "steer"], default: "followUp", description: "For send to a running child. followUp (default) queues the message until the current task finishes. steer delivers it after the current tool calls, before the next model call, to redirect the work in progress. Ignored when the child is idle." },
    wait: { type: "boolean", description: "For send/resume, wait for the next completed turn. Default false; use true only when blocked." },
    timeoutMs: { type: "number", description: "Optional timeout for wait or send/resume with wait=true. Choose a useful bounded wait rather than repeated short status/wait loops. Timeout leaves children alive; do not relaunch them." },
    background: { type: "boolean", description: "Return immediately (default for interactive and RPC sessions). Set false to wait inline." },
    notify: { type: "boolean", description: "Launch in the background (background is implied) and get one notice with the reply, failure reason or question. Covers later send and resume turns too. Default true for background launches where this session can be woken; false launches without a notice." },
    includeStopped: { type: "boolean", default: false, description: "For action=status without childId, include stopped historical jobs in paginated results. Default false includes only the 5 most recently stopped jobs." },
    limit: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Maximum jobs per status page (default 20, hard cap 50). Ignored with childId." },
    offset: { type: "integer", minimum: 0, default: 0, description: "Jobs to skip for the next status page. Ignored with childId. Pages reflect current registry order." },
    childId: { type: "string", description: "Launched child job ID or unique prefix for status/send/wait/stop. For action=wait, omit to return when any active child completes." },
    id: { type: "string", description: "Alias for childId." },
    agentScope: { type: "string", enum: ["user", "project", "both"], description: "Agent discovery scope. Default user." },
    cwd: { type: "string", description: "Working directory for the child. Defaults to parent cwd." },
    autoStopOnComplete: { type: "boolean", default: true, description: "Default true. Child closes itself after successful completion. Set false for reusable sessions, which expire after idleTimeoutMs. Running and input-waiting children and parents with open workers stay alive; a failed child closes after idleTimeoutMs." },
    idleTimeoutMs: { type: "integer", minimum: 0, default: DEFAULT_IDLE_TIMEOUT_MS, description: "Close a reusable child this many idle milliseconds after it completes, and any child this long after a failed run. Default 900000 (15 minutes); 0 explicitly keeps the child open indefinitely. Does not delay one-shot completion." },
    allowNestedSubagents: { type: "boolean", default: false, description: "Expose tmux_subagent inside the child for explicitly approved nested specialist agents. Default false." },
    nestedAgentAllowlist: { type: "array", items: { type: "string" }, description: "Agent names the child may launch when allowNestedSubagents is true." },
    maxNestedDepth: { type: "number", default: 2, description: "Maximum PI_SUBAGENT_DEPTH allowed for launched nested tmux_subagents. Default 2." },
    thinking: { type: "string", enum: [...THINKING_LEVELS], description: "Override thinking for this launch, including a model suffix." },
    model: { type: "string", description: "Override the agent's configured model for this launch only, e.g. openai-codex/gpt-5.6-sol. Omit to use the agent definition." }
  }
} as const;

function text(content: string, details?: unknown, isError?: boolean) {
  return { content: [{ type: "text" as const, text: content }], details, isError };
}

function statusResultPath(status: SubagentStatusResult): string | undefined {
  if (!status.resultPath && !status.latestTurn && !status.latestResult && !status.result) return undefined;
  return status.resultPath ?? status.latestTurn?.resultPath ?? status.job.resultPath;
}

function statusReadCall(status: SubagentStatusResult): string | undefined {
  const path = statusResultPath(status);
  return path ? `read({ path: ${JSON.stringify(path)}, limit: 2000 })` : undefined;
}

function formatChildGetHint(status: SubagentStatusResult): string {
  return [
    "`get` reads agent definitions, not launched child jobs.",
    `For this child, use: tmux_subagent({ action: "status", childId: "${status.job.id}" })`,
    statusReadCall(status),
  ].filter(Boolean).join("\n");
}

const INLINE_RESULT_MAX_CHARS = 8000;

const CHAT_REPLY_MAX_CHARS = 32_000;

function startTurn<T>(start: () => Promise<T>): Promise<T> {
  const started = start();
  turnStarts.add(started);
  const settle = () => { turnStarts.delete(started); };
  started.then(settle, settle);
  return started;
}

/** Long replies keep both ends: findings tend to come first and the final label last. */
function inlineReply(answer: string, path: string | undefined): string {
  if (answer.length <= INLINE_RESULT_MAX_CHARS) return answer;
  const half = INLINE_RESULT_MAX_CHARS / 2;
  return `${answer.slice(0, half)}\n\n[${answer.length - 2 * half} characters omitted; full reply: ${path}]\n\n${answer.slice(-half)}`;
}

async function turnReport(root: string, status: SubagentStatusResult, pending?: PendingTurn, prepared?: string) {
  if (turnState(status, pending) === "failed") {
    // Any saved result belongs to an earlier turn; do not point the parent at it.
    if (status.status === "stopped" && status.job.error && pending?.failedSince === undefined) {
      status = { ...status, job: { ...status.job, failed: true } };
    }
    const card = formatAgentStatus({ ...status, resultPath: undefined, latestTurn: undefined });
    return { content: status.status === "error" || status.job.failed ? card : `${card}\n   Subagent stopped before completing the requested turn.`, details: status };
  }
  const card = formatAgentStatus(status);
  const path = statusResultPath(status);
  const answer = (status.status === "waiting" || status.status === "stopped") && path
    ? (prepared ?? await readSubagentResult(root, status.job.id, status))?.trim() : undefined;
  if (!answer) return { content: card, details: status };
  // Snapshot only the completed turn for chat replay, independently of the model's limit.
  const replyText = answer.length > CHAT_REPLY_MAX_CHARS
    ? `${answer.slice(0, CHAT_REPLY_MAX_CHARS)}\n\n[truncated; full reply: ${path}]` : answer;
  const lines = card.split("\n").filter((line) => !/^   (read|next): /.test(line));
  return { content: `${lines.join("\n")}\n\n${inlineReply(answer, path)}`, details: { ...status, replyText } };
}

async function turnResult(root: string, { result, ...status }: SubagentStatusResult, claimed = false) {
  const pending = pendingTurns.get(status.job.id);
  const question = status.heartbeat?.attention;
  if (turnState(status, pending) === "pending" && question) {
    const askedAt = question.updatedAt;
    pendingTurns.set(status.job.id, { ...pending, askedAt });
    return text(`${jobDisplayName(status.job)} (${status.job.id}) asks: ${question.message}\nAnswer with action: \"send\".`,
      { ...status, pendingTurn: pending?.afterTurnIndex ?? status.latestTurn?.index ?? 0, askedAt });
  }
  const { content, details } = await turnReport(root, status, claimed ? undefined : pending, result);
  if (!claimed && pendingTurns.get(status.job.id) === pending) pendingTurns.delete(status.job.id);
  return text(content, details, status.status === "error" || Boolean(status.job.failed));
}

function hasSavedSession(job: TmuxSubagentJob): boolean {
  return Boolean(job.sessionFile && job.sessionId && job.resolvedModel && job.resolvedThinking);
}

function formatStoppedSendHint(status: SubagentStatusResult): string {
  const path = statusResultPath(status);
  return [
    `Cannot send to stopped subagent: ${status.job.id}`,
    path ? `Result is available at: ${path}` : undefined,
    statusReadCall(status),
    status.job.sessionFile && status.job.sessionId && status.job.resolvedModel && status.job.resolvedThinking
      ? "For a follow-up, use resume with childId and message. For expected iterative work, launch with autoStopOnComplete: false and stop when finished."
      : undefined,
  ].filter(Boolean).join("\n");
}

function formatTimeoutHint(error: unknown, childId?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!/Timed out/.test(message)) return message;
  const guidance = "Do useful work before checking again, or use a longer bounded wait if blocked. Do not resume or relaunch a live child.";
  return childId
    ? [`Timed out; child is still alive: ${childId}`, `Check later with: tmux_subagent({ action: "status", childId: "${childId}" })`, guidance].join("\n")
    : ["Timed out; child subagents are still alive.", "Check later with: tmux_subagent({ action: \"status\" })", guidance].join("\n");
}

export function resolveAutoStopOnComplete(value: boolean | undefined): boolean {
  return value ?? true;
}

function nestedAllowlist(): string[] {
  return (process.env.PI_TMUX_SUBAGENTS_NESTED_ALLOWLIST ?? "").split(",").map((agent) => agent.trim()).filter(Boolean);
}

function maxNestedDepth(): number {
  return Number.parseInt(process.env.PI_TMUX_SUBAGENTS_MAX_NESTED_DEPTH ?? "", 10) || 0;
}

function currentDepth(): number {
  return Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;
}

function nestedSessionPolicy(): { depth: number; childId?: string; allowlist: string[] } {
  return { depth: currentDepth(), childId: process.env.PI_TMUX_SUBAGENTS_JOB_ID, allowlist: nestedAllowlist() };
}

function nestedDisabledMessage(): string {
  return "Nested tmux_subagent launches are not enabled in this child session.";
}

function nestedCanAccessJob(job: { parentId?: string }, childId: string | undefined): boolean {
  return Boolean(childId && job.parentId === childId);
}

export interface ParsedSubagentsCommand {
  verb: string;
  id?: string;
  message?: string;
}

export function parseSubagentsCommand(args: string): ParsedSubagentsCommand {
  const trimmed = args.trim();
  if (!trimmed) return { verb: "toggle" };
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace === -1) return { verb: trimmed.toLowerCase() };
  const verb = trimmed.slice(0, firstSpace).toLowerCase();
  const rest = trimmed.slice(firstSpace).trimStart();
  if (verb !== "reply") {
    const [id] = rest.split(/\s+/, 1);
    return { verb, id };
  }
  const idMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  return { verb, id: idMatch?.[1], message: idMatch?.[2] };
}

type RefreshScope = "parent" | "manager";
type SubagentSnapshot = { statuses: SubagentStatusResult[]; rows: SubagentViewRow[] };

function refreshSubagentSnapshot(root: string, scope: RefreshScope): Promise<SubagentSnapshot> {
  const generation = refreshGeneration;
  const run = async (): Promise<SubagentSnapshot> => {
    const registry = await loadJobs(root);
    const jobs = scope === "manager"
      ? selectStatusJobs(registry.jobs, false, sessionJobIds).jobs
      : registry.jobs.filter(job => activeJobs.has(job.id));
    const ids = [...new Set(jobs.map((job) => job.id))];
    const refreshed = await getSubagentStatuses(root, ids, undefined, {registry});
    const statuses = refreshed.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    const rows = toSubagentViewRows(statuses);

    if (generation === refreshGeneration) {
      for (const status of statuses) {
        if (!sessionJobIds.has(status.job.id)) continue;
        rememberCompletion(status);
        activeJobs.set(status.job.id, status);
      }
      refreshParentStatus();
      pollRoot = root;
      if (hasActiveStatuses()) startStatusPolling(root);
    }
    return { statuses, rows };
  };

  const scheduled = refreshQueue.then(run, run);
  refreshQueue = scheduled.then(() => undefined, () => undefined);
  return scheduled;
}

async function handleSubagentsAction(action: SubagentsViewAction | undefined, root: string, ctx: PiContext): Promise<boolean> {
  if (!action || action.type === "close") return false;
  let status: SubagentStatusResult;
  try {
    status = await getSubagentStatus(root, action.id);
  } catch {
    ctx.ui?.notify?.(`Unknown subagent: ${action.id}`, "error");
    return true;
  }
  if (action.type === "attach") {
    const command = `!tmux attach-session -t ${status.job.tmuxSession}`;
    ctx.ui?.setEditorText?.(command);
    ctx.ui?.notify?.(`Attach command ready: ${command}`, "info");
    return false;
  }
  if (action.type === "result") {
    const path = status.latestTurn?.resultPath ?? status.job.resultPath;
    ctx.ui?.notify?.(`Result: ${path}`, "info");
    return true;
  }
  if (action.type === "stop") {
    if (!action.confirmed) {
      const ok = await (ctx.ui?.confirm?.("Stop subagent", `Stop ${status.job.displayName ?? status.job.agentName}?`, { defaultValue: false }) ?? Promise.resolve(true));
      if (!ok) return true;
    }
    await cancelSubagent(root, status.job.id);
    ctx.ui?.notify?.(`Stopped ${status.job.id}.`, "info");
    return true;
  }
  if (action.type === "reply") {
    const verb = status.heartbeat?.attention ? "Answer" : "Send task to";
    const message = await ctx.ui?.input?.(`${verb} ${status.job.displayName ?? status.job.agentName}`);
    if (!message) return true;
    await sendSubagentAttentionReply(root, status.job.id, message);
    ctx.ui?.notify?.(`Sent reply to ${status.job.id}.`, "info");
    return true;
  }
  return true;
}

async function openSubagentsView(root: string, ctx: PiContext) {
  if (!ctx.ui?.custom) {
    ctx.ui?.notify?.("/subagents view requires TUI mode.", "error");
    return;
  }
  let selectedId: string | undefined;
  const restoreAmbientWidget = suppressAmbientWidget();
  try {
    while (true) {
      const initial = await refreshSubagentSnapshot(root, "manager");
      let disposeView = () => {};
      let action: unknown;
      try {
        action = await ctx.ui.custom((tui: { requestRender?: () => void }, theme: any, _kb: unknown, done: (value: unknown) => void) => {
          let disposed = false;
          let refreshPromise: Promise<void> | undefined;
          let component: ReturnType<typeof createSubagentsView>;
          const refresh = () => {
            if (refreshPromise) return refreshPromise;
            refreshPromise = refreshSubagentSnapshot(root, "manager")
              .then((snapshot) => {
                if (!disposed) component.updateRows(snapshot.rows);
              })
              .finally(() => { refreshPromise = undefined; });
            return refreshPromise;
          };
          component = createSubagentsView(initial.rows, theme, {
            finish: done as (value: SubagentsViewAction | undefined) => void,
            requestRender: () => tui.requestRender?.(),
            refreshNow: refresh,
            readResult: (row) => readSubagentResult(root, row.id, row.status),
          }, { selectedId, sessionJobIds });
          const timer = setInterval(() => {
            void refresh().catch((error) => {
              clearInterval(timer);
              if (!disposed) ctx.ui?.notify?.(`Subagent live refresh stopped: ${error instanceof Error ? error.message : String(error)}`, "error");
            });
          }, SUBAGENT_UI.refreshMs);
          timer.unref?.();
          disposeView = () => {
            if (disposed) return;
            disposed = true;
            clearInterval(timer);
            if (activeViewDispose === disposeView) activeViewDispose = undefined;
          };
          activeViewDispose?.();
          activeViewDispose = disposeView;
          return component;
        });
      } finally {
        disposeView();
      }
      const viewAction = action as SubagentsViewAction | undefined;
      if (viewAction && "id" in viewAction) selectedId = viewAction.id;
      if (!await handleSubagentsAction(viewAction, root, ctx)) return;
    }
  } finally {
    restoreAmbientWidget();
  }
}

async function openSubagentsLibrary(cwd: string, ctx: PiContext) {
  const agents = discoverAgents(cwd, "both").agents;
  if (!ctx.ui?.custom) {
    ctx.ui?.notify?.(formatAgentLibraryList(agents), "info");
    return;
  }
  await ctx.ui.custom((_tui: any, theme: any, _kb: unknown, done: (value: unknown) => void) => createSubagentsLibraryView(agents, theme, done as (value: unknown) => void));
}

async function handleSubagentsSlashCommand(args: string, ctx: PiContext) {
  const root = stateRoot();
  const parsed = parseSubagentsCommand(args);
  if (parsed.verb === "toggle" || parsed.verb === "view") return openSubagentsView(root, ctx);
  if (parsed.verb === "library") return openSubagentsLibrary(ctx.cwd, ctx);
  if (parsed.verb === "refresh") {
    await refreshSubagentSnapshot(root, "manager");
    ctx.ui?.notify?.("Subagent statuses refreshed.", "info");
    return;
  }
  if (parsed.verb === "attach") {
    if (!parsed.id) return ctx.ui?.notify?.("Usage: /subagents attach <id>", "error");
    const status = await getSubagentStatus(root, parsed.id);
    const command = `!tmux attach-session -t ${status.job.tmuxSession}`;
    ctx.ui?.setEditorText?.(command);
    ctx.ui?.notify?.(`Attach command ready: ${command}`, "info");
    return;
  }
  if (parsed.verb === "result") {
    if (!parsed.id) return ctx.ui?.notify?.("Usage: /subagents result <id>", "error");
    const status = await getSubagentStatus(root, parsed.id);
    ctx.ui?.notify?.(`Result: ${status.latestTurn?.resultPath ?? status.job.resultPath}`, "info");
    return;
  }
  if (parsed.verb === "stop") {
    if (!parsed.id) return ctx.ui?.notify?.("Usage: /subagents stop <id>", "error");
    const status = await getSubagentStatus(root, parsed.id);
    const ok = await (ctx.ui?.confirm?.("Stop subagent", `Stop ${status.job.displayName ?? status.job.agentName}?`, { defaultValue: false }) ?? Promise.resolve(true));
    if (!ok) return;
    const job = await cancelSubagent(root, status.job.id);
    trackJob(job);
    ctx.ui?.notify?.(`Stopped ${job.id}.`, "info");
    return;
  }
  if (parsed.verb === "reply") {
    if (!parsed.id) return ctx.ui?.notify?.("Usage: /subagents reply <id> [message]", "error");
    let message = parsed.message;
    if (!message) message = await ctx.ui?.input?.(`Reply to ${parsed.id}`);
    if (!message) return ctx.ui?.notify?.("No reply sent.", "warning");
    const status = await sendSubagentAttentionReply(root, parsed.id, message);
    trackStatus(status);
    ctx.ui?.notify?.(`Sent reply to ${status.job.id}.`, "info");
    return;
  }

  ctx.ui?.notify?.(`Unknown subagents command: ${parsed.verb}. Use /subagents, /subagents library, reply, stop, attach, result, or refresh.`, "error");
}

export default function tmuxSubagentsExtension(pi: ExtensionAPI) {
  if (shouldSkipCurrentNpmPackageForLocalDev()) {
    pi.on("session_start", async (_event, ctx) => {
      (ctx as PiContext).ui?.notify?.("Skipped npm pi-tmux-subagents because a local dev install is enabled.", "warning");
    });
    return;
  }

  onUnknownHubFormat(warnUnknownHubFormat);

  let noticeTimer: NodeJS.Timeout | undefined;
  let noticesHeld = false;
  let runFailed = false;
  let askingParent = false;
  let needsContinuation = false;

  const noticeSession = (ctx: PiContext | undefined): string | undefined =>
    (ctx?.mode === "tui" || ctx?.mode === "rpc") ? ctx.sessionManager?.getSessionId() : undefined;

  async function deliverNotices(ctx: PiContext, session: string): Promise<void> {
    const ready = () => !noticesHeld && Boolean(ctx.isIdle?.());
    if (!ready()) return;
    if (needsContinuation) {
      pi.sendMessage({ customType: "tmux-subagent-continue", content: "Continue with the subagent report already delivered above.", display: false }, { triggerTurn: true });
      needsContinuation = false;
      return;
    }
    if (!pendingTurns.size) return;
    const root = stateRoot();
    const generation = refreshGeneration;
    const expected = new Map(pendingTurns);
    const registry = await loadJobs(root);
    const ids = registry.jobs.filter((job) => expected.has(job.id) && job.notifySession === session).map((job) => job.id);
    const statuses = (await getSubagentStatuses(root, ids, undefined, { registry })).map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const isOver = (status: SubagentStatusResult) => turnState(status, expected.get(status.job.id)) !== "pending";
    const news = statuses.filter((status) => isOver(status)
      || (status.heartbeat?.attention && status.heartbeat.attention.updatedAt !== expected.get(status.job.id)!.askedAt));
    const reports = await Promise.all(news.map((status) => turnReport(root, status, expected.get(status.job.id))));
    // Reading took time: a new run or message may have changed what this session expects.
    if (!news.length || generation !== refreshGeneration || !ready() || news.some(({ job }) => pendingTurns.get(job.id) !== expected.get(job.id))) return;

    if (news.some(({ job }) => job.notifySession !== session)) return;
    const sections = news.map((status, index) => {
      if (isOver(status)) return reports[index]!.content;
      const question = status.heartbeat!.attention!;
      return `${reports[index]!.content}\n   question: ${question.message}\n   answer with action: "send"`;
    });
    const running = statuses.filter((status) => !news.includes(status)).map(({ job }) => jobDisplayName(job));
    if (running.length) sections.push(`Still running: ${running.join(", ")}`);
    news.forEach(trackStatus);
    pi.sendMessage({
      customType: NOTICE_TYPE,
      content: `Automatic subagent notice, not a user message.\n\n${sections.join("\n\n")}`,
      display: true,
      details: { children: reports.map((report) => report.details) },
    }, { triggerTurn: true, deliverAs: "followUp" });
    for (const status of news) {
      if (isOver(status)) pendingTurns.delete(status.job.id);
      else pendingTurns.set(status.job.id, { ...expected.get(status.job.id), askedAt: status.heartbeat!.attention!.updatedAt });
    }
  }

  function startNotices(ctx: PiContext) {
    clearInterval(noticeTimer);
    const session = noticeSession(ctx);
    if (!session) return;
    let checking = false;
    let failing = false;
    noticeTimer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        await deliverNotices(ctx, session);
        failing = false;
      } catch (error) {
        if (!failing) notify?.(`Could not check subagents; retrying: ${error instanceof Error ? error.message : String(error)}`, "error");
        failing = true;
      } finally {
        checking = false;
      }
    }, NOTICE_INTERVAL_MS);
    noticeTimer.unref?.();
  }

  pi.registerMessageRenderer?.(NOTICE_TYPE, (message, { expanded }, theme) => renderNotice(message as { details?: { children: unknown[] } }, expanded, theme));

  function restoreBranch(ctx: ExtensionContext, resume: boolean) {
    refreshGeneration += 1;
    const entries = ctx.sessionManager?.getEntries() ?? [];
    const branch = ctx.sessionManager?.getBranch?.() ?? entries;
    const history = turnHistory(branch, noticeSession(ctx as PiContext));
    pendingTurns.clear();
    for (const [id, turn] of history.pending) pendingTurns.set(id, turn);
    needsContinuation = resume && history.needsContinuation;
    askingParent = history.askingParent;
    noticesHeld = history.interrupted || askingParent;
    return branch.length === entries.length ? history.owned : turnHistory(entries).owned;
  }

  pi.on("session_tree", (_event, ctx) => { restoreBranch(ctx, true); });
  pi.on("session_start", async (event, ctx) => {
    const ui = (ctx as PiContext).ui;
    notify = ui?.notify ? (message, level) => ui.notify?.(message, level) : undefined;
    setStatus = ui?.setStatus ? (text) => ui.setStatus?.(STATUS_KEY, text) : undefined;
    let widget: SubagentsWidgetComponent | undefined;
    let mounted: boolean | undefined;
    setWidget = ui?.setWidget ? (rows) => {
      if (mounted === !!rows) {
        if (rows) widget?.updateRows(rows);
        return;
      }
      mounted = !!rows;
      if (!rows) {
        widget?.dispose();
        widget = undefined;
        return ui.setWidget?.(STATUS_KEY, undefined);
      }
      ui.setWidget?.(STATUS_KEY, (tui, theme) => {
        widget = createSubagentsWidget(rows, theme, Date.now, () => tui.requestRender());
        return widget;
      }, { placement: "belowEditor" });
    } : undefined;
    lastStatusText = "";
    sessionJobIds.clear();
    for (const id of restoreBranch(ctx, event.reason === "reload")) sessionJobIds.add(id);
    if (sessionJobIds.size) {
      const root = stateRoot();
      const jobs = (await loadJobs(root)).jobs.filter((job) => sessionJobIds.has(job.id)
        && (job.status !== "stopped" || (job.idleTimeoutMs !== undefined && !job.autoStopped)));
      for (const job of jobs) activeJobs.set(job.id, { job, status: job.status });
      await refreshSubagentSnapshot(root, "parent");
    }
    refreshParentStatus();
    startNotices(ctx as PiContext);
  });
  // After Esc the user has control; a finished child must not restart the agent until its next run.
  pi.on("agent_start", () => {
    noticesHeld = true;
    runFailed = needsContinuation = askingParent = false;
  });
  pi.on("agent_end", ({ messages }) => {
    const last = messages.at(-1);
    runFailed = last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
  });
  pi.on("agent_settled", (event) => { noticesHeld = askingParent || runFailed || Boolean((event as { aborted?: boolean }).aborted); });
  pi.on("session_shutdown", async () => {
    refreshGeneration += 1;
    clearInterval(noticeTimer);
    noticesHeld = false;
    activeViewDispose?.();
    activeViewDispose = undefined;
    setStatus?.(undefined);
    setWidget?.(undefined);
    setStatus = undefined;
    setWidget = undefined;
    notify = undefined;
    widgetSuppressionDepth = 0;
    lastStatusText = undefined;
    clearCompletionRetentionTimer();
    retainedCompletions.clear();
    stopStatusPolling();
    activeJobs.clear();
    sessionJobIds.clear();
    pendingTurns.clear();
  });

  pi.registerCommand?.("subagents", {
    description: "Manage subagents; use /subagents library to browse agent definitions",
    handler: async (args, ctx) => handleSubagentsSlashCommand(args, ctx as unknown as PiContext),
  });

  const openManagerShortcut = {
    description: "Open the tmux subagent manager",
    handler: async (ctx: ExtensionContext) => openSubagentsView(stateRoot(), ctx as unknown as PiContext),
  };
  pi.registerShortcut?.("alt+s", openManagerShortcut);
  pi.registerShortcut?.("ctrl+alt+s", openManagerShortcut);

  const questionOnly = currentDepth() > 0 && !nestedAllowlist().length;
  pi.registerTool({
    name: "tmux_subagent",
    label: "tmux subagent",
    description: questionOnly ? "Ask your immediate supervisor for a decision, then end your turn. Not for human approvals."
      : "Launch and manage tmux-backed agents. Prefer background work. When promised a notice, do other work or end your turn: reports wake you automatically. Do not poll. Without notices use a bounded wait. For reuse set autoStopOnComplete: false, send follow-ups, then stop.",
    parameters: questionOnly ? { type: "object", properties: { action: { type: "string", enum: ["ask_parent"] }, message: { type: "string" } }, required: ["action", "message"] } as const : TmuxSubagentParams,
    renderCall: renderToolCall,
    renderResult: renderToolResult,
    async execute(_toolCallId: string, params: ToolParams, signal?: AbortSignal, onUpdate?: (result: any) => void, ctx?: PiContext) {
      const cwd = params.cwd ?? ctx?.cwd ?? process.cwd();
      const scope = params.agentScope ?? "user";
      const root = stateRoot();
      pollRoot = root;
      const nestedPolicy = nestedSessionPolicy();
      const inNestedSession = nestedPolicy.depth > 0;
      const requestedId = params.childId ?? params.id;
      const reply = text;

      if (params.action === "ask_parent") {
        const question = params.message?.trim();
        if (!question) return reply("Provide the question in message.", undefined, true);
        const self = nestedPolicy.childId && inNestedSession ? await resolveJob(root, nestedPolicy.childId) : undefined;
        if (!self?.notifySession || self.executionId !== process.env.PI_TMUX_SUBAGENTS_EXECUTION_ID || !noticeSession(ctx)) {
          return reply("No automatic parent channel here. Report the blocker in your final answer.", undefined, true);
        }
        askingParent = true;
        return reply("End this turn now. Your supervisor will receive the question and can reply with send.", { parentQuestion: question });
      }
      if (params.action === "list") {
        if (inNestedSession && !nestedPolicy.allowlist.length) return reply(nestedDisabledMessage(), undefined, true);
        const discovery = discoverAgents(cwd, scope);
        const agents = inNestedSession ? discovery.agents.filter((agent) => nestedPolicy.allowlist.includes(agent.name)) : discovery.agents;
        const lines = agents.length
          ? agents.map((agent) => `${agent.name} (${agent.source}): ${agent.description}`).join("\n")
          : "No agents found.";
        return reply(lines, { ...discovery, agents });
      }

      if (params.action === "get") {
        if (!params.agent) {
          if (requestedId) {
            const status = await getSubagentStatus(root, requestedId);
            if (inNestedSession && !nestedCanAccessJob(status.job, nestedPolicy.childId)) return reply(`Nested child sessions can only manage jobs they launched.`, undefined, true);
            return reply(formatChildGetHint(status), status, true);
          }
          return reply('Missing agent for get action. Use action: "get" with agent: "code-critic" to inspect an agent definition. To inspect a launched child/result, use action: "status" with childId.', undefined, true);
        }
        if (inNestedSession && !nestedPolicy.allowlist.includes(params.agent)) return reply(nestedPolicy.allowlist.length ? `Nested agent ${params.agent} is not allowed. Allowed agents: ${nestedPolicy.allowlist.join(", ")}.` : nestedDisabledMessage(), undefined, true);
        const agent = findAgent(cwd, params.agent, scope);
        if (!agent) return reply(`Unknown agent: ${params.agent}`, { available: discoverAgents(cwd, scope).agents.map((a) => a.name) }, true);
        return reply([
          `# ${agent.name}`,
          `Source: ${agent.source}`,
          `Description: ${agent.description}`,
          agent.model ? `Model: ${agent.model}` : undefined,
          agent.thinking ? `Thinking: ${agent.thinking}` : undefined,
          `Tools: ${Array.isArray(agent.tools) ? agent.tools.join(", ") : agent.tools ?? "all"}`,
          `File: ${agent.filePath}`,
          "",
          agent.systemPrompt,
        ].filter(Boolean).join("\n"), agent);
      }

      if (params.action === "status") {
        const id = params.childId ?? params.id;
        if (!id) {
          const jobs = await loadJobs(root);
          const visibleJobs = inNestedSession ? jobs.jobs.filter((job) => nestedCanAccessJob(job, nestedPolicy.childId)) : jobs.jobs;
          const selected = selectStatusJobs(visibleJobs, params.includeStopped ?? false);
          const limit = Number.isFinite(params.limit) ? Math.max(1, Math.min(50, Math.floor(params.limit!))) : 20;
          const offset = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset!)) : 0;
          const { statuses, warnings: statusWarnings } = await readGlobalStatuses(root, selected.jobs.slice(offset, offset + limit), jobs);
          const currentJobs = statuses.map(({ job }) => job);
          const total = selected.jobs.length;
          const nextOffset = offset + currentJobs.length < total ? offset + currentJobs.length : undefined;
          const pagination = [
            `Showing ${currentJobs.length} of ${total} eligible jobs; ${total - currentJobs.length} outside this page (saved registry order).`,
            nextOffset !== undefined ? `Next page: action: status, includeStopped: ${params.includeStopped ?? false}, offset: ${nextOffset}, limit: ${limit}` : undefined,
          ].filter(Boolean).join("\n");
          const content = [formatJobsStatus(currentJobs, selected.hiddenStopped), pagination, statusWarningText(statusWarnings)].filter(Boolean).join("\n");
          return reply(content, { ...jobs, jobs: currentJobs, statuses, hiddenStopped: selected.hiddenStopped, statusWarnings, total, nextOffset, pagination });
        }
        const status = await getSubagentStatus(root, id);
        if (inNestedSession && !nestedCanAccessJob(status.job, nestedPolicy.childId)) return reply(`Nested child sessions can only manage jobs they launched.`, undefined, true);
        trackStatus(status);
        return reply(formatAgentStatus(status), status);
      }

      const pendingDetails = (id: string) => {
        const pending = pendingTurns.get(id);
        return pending && { pendingTurn: pending.afterTurnIndex, failedSince: pending.failedSince, askedAt: pending.askedAt };
      };

      const failedWaitReply = async (error: unknown, id: string | undefined) => {
        if (error instanceof SubagentTurnError) {
          trackStatus(error.status);
          const pending = error.pending ?? pendingTurns.get(error.status.job.id);
          if (!error.pending) pendingTurns.delete(error.status.job.id);
          const report = await turnReport(root, error.status, pending);
          return reply(report.content, report.details, true);
        }
        const ids = [...pendingTurns.keys()].filter(key => key === id || (id && key.startsWith(id)));
        const job = ids.length === 1 ? activeJobs.get(ids[0]!)?.job : undefined;
        return reply(formatTimeoutHint(error, id), job && { job, ...pendingDetails(job.id) }, true);
      };

      const session = noticeSession(ctx);
      const nextStep = (job: TmuxSubagentJob) => !session
        ? "No notice will come: this session ends with your turn. Use wait for the result before you finish."
        : job.notifySession === session
          ? "You will be notified when it finishes, fails or asks a question." : "Use wait for its next turn.";
      const showProgress = onUpdate && ((status: SubagentStatusResult) => {
        trackStatus(status);
        onUpdate(text(formatAgentStatus(status), status));
      });

      const resumeDenied = (job: TmuxSubagentJob) => inNestedSession && (!nestedCanAccessJob(job, nestedPolicy.childId) || !nestedPolicy.allowlist.includes(job.agentName) || nestedPolicy.depth + 1 > maxNestedDepth());
      const resumeDeniedReply = () => reply("Nested children may resume only their own allowed jobs within the depth limit.", undefined, true);

      // send and resume each accept a child in either state: a stopped child with a saved session resumes, a live one receives the message.
      const messageChild = async (id: string, message: string) => {
        const started = await startTurn(async () => {
          // Reading live status can update the registry, so check ownership first.
          if (params.action === "resume" && resumeDenied(await resolveJob(root, id))) return { refused: resumeDeniedReply() };
          const before = await getSubagentStatus(root, id);
          if (inNestedSession && !nestedCanAccessJob(before.job, nestedPolicy.childId)) return { refused: reply(`Nested child sessions can only manage jobs they launched.`, undefined, true) };
          const pending: PendingTurn = { afterTurnIndex: before.latestTurn?.index ?? 0, askedAt: before.heartbeat?.attention?.updatedAt };
          const unread = pendingTurns.has(before.job.id) && turnState(before, pendingTurns.get(before.job.id)) === "done"
            ? ` Unread earlier reply: ${statusResultPath(before)}.` : "";
          const expectTurn = (status: SubagentStatusResult) => {
            sessionJobIds.add(status.job.id);
            pendingTurns.set(status.job.id, pending);
            trackStatus(status);
          };
          if (before.status === "stopped") {
            if (!hasSavedSession(before.job)) return { refused: reply(formatStoppedSendHint(before), before, true) };
            if (resumeDenied(before.job)) return { refused: resumeDeniedReply() };
            const job = await resumeSubagent(root, before.job.id, message, undefined, session);
            expectTurn({ job, status: job.status });
            return { job, pending, executionId: job.executionId, details: job, text: `Resumed ${jobDisplayName(job)} as ${job.id}.${unread}` };
          }
          if (before.status === "error") pending.failedSince = before.heartbeat?.stateSince;
          const deliverAs = params.deliverAs ?? "followUp";
          const status = before.heartbeat?.attention
            ? await sendSubagentAttentionReply(root, before.job.id, message)
            : await sendSubagentMessage(root, before.job.id, message, undefined, deliverAs);
          expectTurn(status);
          const name = jobDisplayName(before.job);
          return { job: before.job, pending, executionId: undefined, details: status, text: before.status !== "running" || before.heartbeat?.attention
            ? `Sent to ${name}.${unread}` : `${deliverAs === "steer" ? "Steered" : "Queued for"} ${name} while it works.` };
        });
        if (started.refused) return started.refused;
        const { job, pending, executionId } = started;
        // Without wait the latest result is the previous turn; do not point the parent at it.
        if (!params.wait) return reply(`${started.text} ${nextStep(job)}`, { ...started.details, ...pendingDetails(job.id) });
        const status = await waitForSubagent(root, job.id, undefined, { ...pending, executionId, signal, timeoutMs: params.timeoutMs, onUpdate: showProgress, cancelOnAbort: false });
        trackStatus(status);
        return turnResult(root, status);
      };

      if (params.action === "resume") {
        const id = params.childId ?? params.id;
        if (!id) return reply("Missing childId for resume.", undefined, true);
        if (!params.message?.trim()) return reply("Resume requires a nonblank message.", undefined, true);
        const launchOnly: (keyof ToolParams)[] = ["agent","task","label","cwd","model","thinking","agentScope","background","notify","autoStopOnComplete","idleTimeoutMs","allowNestedSubagents","nestedAgentAllowlist","maxNestedDepth"];
        if (launchOnly.some(key => params[key] !== undefined)) return reply("Resume does not accept launch-only overrides; it uses the saved child configuration.", undefined, true);
        try {
          return await messageChild(id, params.message);
        } catch (error) { return failedWaitReply(error, id); }
      }

      if (params.action === "send") {
        const id = params.childId ?? params.id;
        if (!id) return reply("Missing childId for send action.", undefined, true);
        if (!params.message) return reply("Missing message for send action.", undefined, true);
        try {
          return await messageChild(id, params.message);
        } catch (error) {
          return failedWaitReply(error, id);
        }
      }

      if (params.action === "wait") {
        const id = params.childId ?? params.id;
        await Promise.allSettled(turnStarts);
        try {
          let status;
          if (id) {
            const before = await getSubagentStatus(root, id);
            if (inNestedSession && !nestedCanAccessJob(before.job, nestedPolicy.childId)) return reply(`Nested child sessions can only manage jobs they launched.`, undefined, true);
            status = await waitForSubagent(root, before.job.id, undefined, { ...pendingTurns.get(before.job.id), signal, timeoutMs: params.timeoutMs, onUpdate: showProgress, cancelOnAbort: false });
          } else {
            status = await waitForAnySubagent(root, undefined, {
              signal,
              timeoutMs: params.timeoutMs,
              cancelOnAbort: false,
              onUpdate: onUpdate && ((statuses) => onUpdate(text(formatUserStatusList(statuses), { statuses }))),
              // Only this session's children; the shared registry also holds other sessions' and stale jobs.
              jobFilter: inNestedSession ? (job) => nestedCanAccessJob(job, nestedPolicy.childId) : (job) => sessionJobIds.has(job.id),
              pendingTurns,
            });
          }
          trackStatus(status);
          return await turnResult(root, status, !id);
        } catch (error) {
          return failedWaitReply(error, id);
        }
      }

      if (params.action === "cancel" || params.action === "stop") {
        const id = params.childId ?? params.id;
        if (!id) return reply(`Missing childId for ${params.action} action.`, undefined, true);
        if (inNestedSession) {
          const before = await getSubagentStatus(root, id);
          if (!nestedCanAccessJob(before.job, nestedPolicy.childId)) return reply(`Nested child sessions can only manage jobs they launched.`, undefined, true);
        }
        const job = await cancelSubagent(root, id);
        pendingTurns.delete(job.id);
        trackJob(job);
        return reply(`Stopped ${job.id} (${job.tmuxSession}).`, job);
      }

      if (!params.agent || !params.task) return reply("Missing agent or task. Provide both to launch, or set action to list/get/status/cancel/stop/send/wait.", undefined, true);
      const agent = findAgent(cwd, params.agent, scope);
      if (!agent) return reply(`Unknown agent: ${params.agent}`, { available: discoverAgents(cwd, scope).agents.map((a) => a.name) }, true);
      const nestedLaunch = inNestedSession;
      if (nestedLaunch) {
        if (!nestedPolicy.allowlist.length) return reply(nestedDisabledMessage(), undefined, true);
        if (!nestedPolicy.allowlist.includes(agent.name)) return reply(`Nested agent ${agent.name} is not allowed. Allowed agents: ${nestedPolicy.allowlist.join(", ")}.`, undefined, true);
        const launchedDepth = nestedPolicy.depth + 1;
        const depthLimit = maxNestedDepth();
        if (launchedDepth > depthLimit) return reply(`Nested agent ${agent.name} cannot launch at subagent depth ${launchedDepth}; maxNestedDepth is ${depthLimit}.`, undefined, true);
      } else if (nestedPolicy.depth > agent.maxDepth) {
        return reply(`Agent ${agent.name} cannot launch at subagent depth ${nestedPolicy.depth}; maxDepth is ${agent.maxDepth}.`, undefined, true);
      }

      if (params.notify && !session) return reply("notify is unavailable here because this session ends with its turn. Use background: true and wait instead.", undefined, true);

      const background = params.background ?? Boolean(session || params.notify);
      const notifies = Boolean(session && background && params.notify !== false);
      const autoStopOnComplete = resolveAutoStopOnComplete(params.autoStopOnComplete);
      const models = params.model?.trim() || agent.model;
      const model = models && chooseModel(models, ctx?.modelRegistry);
      if (models && !model) return reply(`Pi has no login or API key for the ${params.model?.trim() ? "requested model" : `${agent.name} agent`} (${models}). Nothing was launched. Ask the user to log in with /login, pass a model the user can use, or use an agent without a fixed model, such as delegate.`, undefined, true);
      const launchAgent = params.thinking
        ? { ...agent, model: resolveModelAndThinking(model, undefined).model, thinking: params.thinking }
        : { ...agent, model };
      const task = params.task;
      const job = await startTurn(async () => {
        const launched = await launchSubagent({
          stateRoot: root,
          cwd,
          agent: launchAgent,
          task,
          background,
          autoStopOnComplete,
          idleTimeoutMs: params.idleTimeoutMs,
          allowNestedSubagents: params.allowNestedSubagents && !nestedLaunch,
          nestedAgentAllowlist: params.nestedAgentAllowlist,
          maxNestedDepth: params.maxNestedDepth,
          displayName: normalizeDisplayName(params.label),
          notifySession: notifies ? session : undefined,
        });
        sessionJobIds.add(launched.id);
        pendingTurns.set(launched.id, { afterTurnIndex: 0 });
        trackJob(launched);
        return launched;
      });
      if (background) {
        return reply([
          `Launched ${jobDisplayName(job)}${job.displayName ? ` (${job.agentName})` : ""} as ${job.id}`,
          `state: ${job.status}`,
          ...(notifies || !session ? [nextStep(job)] : []),
        ].join("\n"), { ...job, pendingTurn: 0 });
      }

      const final = await waitForSubagent(root, job.id, undefined, { signal, onUpdate: showProgress });
      trackStatus(final);
      return turnResult(root, final);
    },
  });
}
