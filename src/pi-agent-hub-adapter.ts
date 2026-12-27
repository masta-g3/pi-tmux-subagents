import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withRegistryLock } from "./state.js";
import type { TmuxSubagentJob } from "./types.js";

export interface AgentHubMirrorContext {
  hubDir: string;
  parentId: string;
  parentGroup: string;
}

interface ManagedSessionLike {
  id: string;
  title: string;
  cwd: string;
  group: string;
  tmuxSession: string;
  status: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  kind?: "main" | "subagent";
  parentId?: string;
  agentName?: string;
  agentType?: string;
  taskPreview?: string;
  resultPath?: string;
}

interface RegistryLike {
  version: 1;
  sessions: ManagedSessionLike[];
}

let reportUnknownFormat: ((version?: number) => void) | undefined;

/** Sets who hears that Hub's list has a format this package does not know. Unset, as in child teardown, nobody does. */
export function onUnknownHubFormat(report: typeof reportUnknownFormat): void {
  reportUnknownFormat = report;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKnownRow(row: unknown): boolean {
  return isObject(row) && typeof row.id === "string"
    && [row.group, row.status, row.error].every((field) => field == null || typeof field === "string")
    && (row.createdAt == null || typeof row.createdAt === "number");
}

/** The list, or undefined after reporting an unknown format. Text that is not JSON throws. */
function parseRegistry(text: string): RegistryLike | undefined {
  const value: unknown = JSON.parse(text);
  if (isObject(value) && value.version === 1 && Array.isArray(value.sessions) && value.sessions.every(isKnownRow)) {
    return value as unknown as RegistryLike;
  }
  const version = isObject(value) ? value.version : undefined;
  reportUnknownFormat?.(typeof version === "number" && version !== 1 ? version : undefined);
  return undefined;
}

export function detectAgentHubMirror(): AgentHubMirrorContext | null {
  const hubDir = process.env.PI_AGENT_HUB_DIR;
  const parentId = process.env.PI_AGENT_HUB_SESSION_ID;
  if (!hubDir || !parentId) return null;

  const registryPath = join(hubDir, "registry.json");
  if (!existsSync(registryPath)) return null;

  const parent = parseRegistry(readFileSync(registryPath, "utf8"))?.sessions.find((session) => session.id === parentId);
  if (!parent) return null;

  return { hubDir, parentId, parentGroup: parent.group ?? "default" };
}

export function mirroredTmuxSessionName(childId: string): string {
  return `pi-agent-hub-${childId.slice(0, 12)}`;
}

export async function mirrorJobToAgentHub(job: TmuxSubagentJob, mirror: AgentHubMirrorContext): Promise<void> {
  await updateHubSessions(mirror.hubDir, (sessions) => {
    if (!sessions.some((session) => session.id === mirror.parentId)) return sessions;
    const row = createMirroredRow(job, mirror);
    if (!sessions.some((session) => session.id === job.id)) return [...sessions, row];
    return sessions.map((session) => session.id === job.id ? { ...session, ...row, createdAt: session.createdAt } : session);
  });
}

export async function updateMirroredJobStatus(job: TmuxSubagentJob, status: string, error?: string): Promise<void> {
  const hubDir = process.env.PI_AGENT_HUB_DIR;
  if (!hubDir) return;
  await updateHubSessions(hubDir, (sessions) => sessions.map((session) =>
    session.id !== job.id || (session.status === status && session.error === error) ? session : { ...session, status, error, updatedAt: Date.now() }));
}

export async function removeMirroredJobs(jobs: TmuxSubagentJob[], hubDir = process.env.PI_AGENT_HUB_DIR): Promise<void> {
  if (!hubDir || jobs.length === 0) return;
  const ids = new Set(jobs.map((job) => job.id));
  await updateHubSessions(hubDir, (sessions) => sessions.filter((session) => !ids.has(session.id)));
  await Promise.all([...ids].map((id) => removeHubHeartbeat(hubDir, id)));
}

export async function removeHubHeartbeat(hubDir: string, id: string): Promise<void> {
  await rm(join(hubDir, "heartbeats", `${id}.json`), { force: true });
}

function createMirroredRow(job: TmuxSubagentJob, mirror: AgentHubMirrorContext): ManagedSessionLike {
  const now = Date.now();
  const name = job.displayName ?? job.agentName;
  return {
    id: job.id,
    title: name,
    cwd: job.cwd,
    group: mirror.parentGroup,
    tmuxSession: job.tmuxSession,
    status: job.status,
    error: job.error,
    createdAt: job.createdAt || now,
    updatedAt: now,
    kind: "subagent",
    parentId: mirror.parentId,
    agentName: name,
    agentType: job.agentName,
    taskPreview: job.taskPreview,
    resultPath: job.resultPath,
  };
}

/**
 * The only writer of Hub's list, matching Hub's own `updateStore()`: keep the exact previous text as `.prev`, sync, and
 * write nothing when nothing changed. A missing list or an unknown format is left alone.
 */
async function updateHubSessions(hubDir: string, mutate: (sessions: ManagedSessionLike[]) => ManagedSessionLike[]): Promise<void> {
  const path = join(hubDir, "registry.json");
  const read = async () => {
    const text = await readOptional(path);
    const registry = text === undefined ? undefined : parseRegistry(text);
    return registry && { text: text!, registry };
  };
  // Checked before the lock too, so that a list this package will not write never costs a lock timeout.
  if (!await read()) return;
  let locked = false;
  await withRegistryLock(hubDir, async () => {
    locked = true;
    const current = await read();
    if (!current) return;
    const next = { ...current.registry, sessions: mutate(current.registry.sessions) };
    if (JSON.stringify(next) === JSON.stringify(current.registry)) return;
    await writeTextDurably(`${path}.prev`, current.text);
    await writeTextDurably(path, `${JSON.stringify(next, null, 2)}\n`);
  }).catch(async (error: unknown) => {
    // The format can also change during a wait for the lock that times out.
    if (locked || await read()) throw error;
  });
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Without both syncs a power loss can persist the rename before the data and leave an empty file. */
async function writeTextDurably(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const file = await open(tmp, "w");
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
