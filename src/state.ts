import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { jobsPath } from "./paths.js";
import type { TmuxSubagentJob, TmuxSubagentsRegistry } from "./types.js";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 30_000;
const REGISTRY_LOCK_TIMEOUT_MS = 5_000;
const ABANDONED_EMPTY_LOCK_MS = 5_000;
export const STOPPED_JOB_LIMIT = 500;

export const emptyJobs = (): TmuxSubagentsRegistry => ({ version: 1, jobs: [] });

async function readJsonOr<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Takes over a lock whose owners are all dead by renaming one entry. APFS can report success to several concurrent
 * `unlink` or `rmdir` calls on one path, but only one `rename` of it succeeds.
 */
async function takeOverDeadLock(lockDir: string, owner: string): Promise<boolean> {
  try {
    // Sorted, so that everyone who saw the same dead owners competes for the same entry.
    const owners = (await readdir(lockDir)).sort();
    const pids = owners.map(name => Number(/^(\d+)\.[\da-f-]{36}\.owner$/.exec(name)?.[1]));
    if (!owners.length || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || processIsAlive(pid))) return false;
    await rename(join(lockDir, owners[0]!), join(lockDir, owner));
    return true;
  } catch (error) {
    // Released, or another process took it over first (APFS may answer EINVAL when the directory goes too).
    if (hasCode(error, "ENOENT", "EINVAL")) return false;
    throw error;
  }
}

/** Frees the lock in one rename, then deletes it. Without our entry, someone removed it and it may be another holder's. */
async function releaseLock(lockDir: string, candidate: string, owner: string): Promise<void> {
  const released = `${candidate}.released`;
  try {
    await lstat(join(lockDir, owner));
    await rename(lockDir, released);
    // After a takeover this is the dead holder's directory, not our candidate.
    await rm(await realpath(released), { recursive: true, force: true });
    await rm(released, { force: true });
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  await rm(candidate, { recursive: true, force: true });
}

interface LockFormat {
  timeoutMs: number;
  candidate: (owner: string) => string;
  prepare: (ownerPath: string) => Promise<unknown>;
  /** Makes the prepared candidate the lock, with its owner, in one step. False when the lock is taken. */
  publish: (candidate: string) => Promise<boolean>;
}

async function withLock<T>(lockDir: string, format: LockFormat, fn: () => Promise<T>): Promise<T> {
  const owner = `${process.pid}.${randomUUID()}.owner`;
  const candidate = format.candidate(owner);
  try {
    await mkdir(candidate);
    await format.prepare(join(candidate, owner));
    const started = Date.now();
    while (!(await format.publish(candidate)) && !(await takeOverDeadLock(lockDir, owner))) {
      if (Date.now() - started > format.timeoutMs) throw new Error(`Timed out waiting for state lock: ${lockDir}`);
      await sleep(LOCK_RETRY_MS);
    }
  } catch (error) {
    await rm(candidate, { recursive: true, force: true });
    throw error;
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockDir, candidate, owner);
  }
}

export async function withStateLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(root, { recursive: true });
  const lockDir = join(root, "jobs.lock");
  return withLock(lockDir, {
    timeoutMs: LOCK_TIMEOUT_MS,
    candidate: owner => join(root, `.jobs-lock-${owner}`),
    prepare: path => writeFile(path, "", { flag: "wx" }),
    publish: async candidate => {
      try {
        // Rename replaces an empty directory, so give the old ownerless format time first.
        if (!(await readdir(lockDir)).length && Date.now() - (await stat(lockDir)).mtimeMs < ABANDONED_EMPTY_LOCK_MS) return false;
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      try {
        await rename(candidate, lockDir);
        return true;
      } catch (error) {
        if (hasCode(error, "EEXIST", "ENOTEMPTY")) return false;
        throw error;
      }
    },
  }, fn);
}

/**
 * Pi Agent Hub's `registry.lock`, in the format of its `withLockDir()`: a symlink to a directory holding the owner.
 * A symlink, unlike a renamed directory, cannot replace the empty directory that older builds of this package hold.
 * The owner is a directory so that an older Hub's recovery cannot unlink it.
 */
export async function withRegistryLock<T>(hubDir: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = join(hubDir, "registry.lock");
  return withLock(lockDir, {
    timeoutMs: REGISTRY_LOCK_TIMEOUT_MS,
    candidate: owner => `${lockDir}.${owner}`,
    prepare: path => mkdir(path),
    publish: async candidate => {
      try {
        await symlink(basename(candidate), lockDir);
        return true;
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        throw error;
      }
    },
  }, fn);
}

export async function loadJobs(root: string): Promise<TmuxSubagentsRegistry> {
  const registry = await readJsonOr<TmuxSubagentsRegistry>(jobsPath(root), emptyJobs());
  if (registry.version !== 1 || !Array.isArray(registry.jobs)) throw new Error(`Unsupported jobs registry: ${jobsPath(root)}`);
  return registry;
}

// Every writer rewrites the whole registry under one lock, so stopped history
// must stay bounded. Job directories and Pi sessions are left in place.
function pruneStoppedJobs(registry: TmuxSubagentsRegistry): TmuxSubagentsRegistry {
  const kept = new Set(registry.jobs
    .filter(job => job.status === "stopped")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, STOPPED_JOB_LIMIT));
  const jobs = registry.jobs.filter(job => job.status !== "stopped" || kept.has(job));
  return jobs.length === registry.jobs.length ? registry : { ...registry, jobs };
}

export async function saveJobs(root: string, registry: TmuxSubagentsRegistry): Promise<void> {
  await writeJsonAtomic(jobsPath(root), pruneStoppedJobs(registry));
}

export async function updateJobs(
  root: string,
  mutate: (registry: TmuxSubagentsRegistry) => TmuxSubagentsRegistry | void,
): Promise<TmuxSubagentsRegistry> {
  return withStateLock(root, async () => {
    const registry = await loadJobs(root);
    const next = mutate(registry) ?? registry;
    await saveJobs(root, next);
    return next;
  });
}

export async function upsertJob(root: string, job: TmuxSubagentJob): Promise<TmuxSubagentJob> {
  await updateJobs(root, (registry) => {
    const index = registry.jobs.findIndex((item) => item.id === job.id);
    if (index === -1) return { ...registry, jobs: [...registry.jobs, job] };
    const jobs = registry.jobs.slice();
    jobs[index] = job;
    return { ...registry, jobs };
  });
  return job;
}

export async function resolveJob(root: string, idOrPrefix: string): Promise<TmuxSubagentJob> {
  const registry = await loadJobs(root);
  const matches = registry.jobs.filter((job) => job.id === idOrPrefix || job.id.startsWith(idOrPrefix));
  if (matches.length === 0) throw new Error(`Unknown job: ${idOrPrefix}`);
  if (matches.length > 1) throw new Error(`Ambiguous job prefix: ${idOrPrefix}`);
  return matches[0]!;
}

export async function updateJob(
  root: string,
  idOrPrefix: string,
  mutate: (job: TmuxSubagentJob) => TmuxSubagentJob,
): Promise<TmuxSubagentJob> {
  let updated: TmuxSubagentJob | undefined;
  await updateJobs(root, (registry) => {
    const matches = registry.jobs.map((job, index) => ({ job, index })).filter(({ job }) => job.id === idOrPrefix || job.id.startsWith(idOrPrefix));
    if (matches.length === 0) throw new Error(`Unknown job: ${idOrPrefix}`);
    if (matches.length > 1) throw new Error(`Ambiguous job prefix: ${idOrPrefix}`);
    const jobs = registry.jobs.slice();
    updated = mutate(matches[0]!.job);
    jobs[matches[0]!.index] = updated;
    return { ...registry, jobs };
  });
  return updated!;
}
