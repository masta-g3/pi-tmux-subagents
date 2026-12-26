import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadJobs, resolveJob, saveJobs, STOPPED_JOB_LIMIT, upsertJob, updateJob, withRegistryLock, withStateLock } from "../src/state.js";
import type { TmuxSubagentJob } from "../src/types.js";

function makeJob(id: string, root: string): TmuxSubagentJob {
  return {
    id,
    agentName: "scout",
    taskPreview: "Task",
    cwd: root,
    tmuxSession: `pi-tmux-subagents-${id}`,
    status: "starting",
    resultPath: join(root, "jobs", id, "result.md"),
    createdAt: 1,
    updatedAt: 1,
  };
}

test("upsertJob and updateJob persist jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-test-"));
  await upsertJob(root, makeJob("abcdef", root));
  await updateJob(root, "abcdef", (job) => ({ ...job, status: "running", updatedAt: 2 }));

  const jobs = await loadJobs(root);
  assert.equal(jobs.version, 1);
  assert.equal(jobs.jobs[0]?.status, "running");
});

test("state lock recovers an abandoned empty directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "jobs.lock");
  await mkdir(lock);
  await utimes(lock, new Date(0), new Date(0));
  await withStateLock(root, async () => {
    assert.equal((await readdir(lock)).length, 1);
  });
  await assert.rejects(() => readdir(lock), { code: "ENOENT" });
});

test("state lock recovers a crashed process owner", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { withStateLock } from ${JSON.stringify(new URL("../src/state.js", import.meta.url).href)};
    await withStateLock(${JSON.stringify(root)}, async () => process.exit(0));
  `], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  const ownerFiles = await readdir(join(root, "jobs.lock"));
  assert.equal(ownerFiles.length, 1);
  await Promise.all(Array.from({ length: 8 }, () => withStateLock(root, async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
  })));
  await assert.rejects(() => readdir(join(root, "jobs.lock")), { code: "ENOENT" });
});

test("state lock preserves a live owner even when its directory is old", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let release!: () => void;
  let entered!: () => void;
  const holding = withStateLock(root, async () => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
  });
  // Wait for publication before trying another writer.
  const ready = new Promise<void>(resolve => { entered = resolve; });
  await ready;
  const lock = join(root, "jobs.lock");
  await utimes(lock, new Date(0), new Date(0));
  const owners = await readdir(lock);
  let secondEntered = false;
  const waiting = withStateLock(root, async () => { secondEntered = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(secondEntered, false);
    assert.deepEqual(await readdir(lock), owners);
  } finally {
    release();
    await Promise.all([holding, waiting]);
  }
  assert.equal(secondEntered, true);
});

test("state lock serializes competing writers recovering an abandoned lock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "jobs.lock"));
  await utimes(join(root, "jobs.lock"), new Date(0), new Date(0));
  await Promise.all(Array.from({ length: 20 }, (_, i) => upsertJob(root, makeJob(`job-${i}`, root))));
  assert.equal((await loadJobs(root)).jobs.length, 20);
});

test("state lock serializes writers in separate processes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "jobs.lock"));
  await utimes(join(root, "jobs.lock"), new Date(0), new Date(0));
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { withStateLock, loadJobs, saveJobs } from ${JSON.stringify(new URL("../src/state.js", import.meta.url).href)};
      await withStateLock(${JSON.stringify(root)}, async () => {
        const registry = await loadJobs(${JSON.stringify(root)});
        await new Promise(resolve => setTimeout(resolve, 10));
        registry.jobs.push(${JSON.stringify(makeJob(`process-${i}`, root))});
        await saveJobs(${JSON.stringify(root)}, registry);
      });
    `], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
  }));
  assert.equal((await loadJobs(root)).jobs.length, 8);
  assert.deepEqual(await readdir(root), ["jobs.json"]);
});

test("state lock waits through a busy owner before timing out", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const holding = withStateLock(root, async () => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
  });
  await ready;
  let secondEntered = false;
  const waiting = withStateLock(root, async () => { secondEntered = true; }).then(() => null, error => error);
  try {
    await new Promise(resolve => setTimeout(resolve, 5_500));
    assert.equal(secondEntered, false);
  } finally {
    release();
    await holding;
  }
  assert.equal(await waiting, null);
  assert.equal(secondEntered, true);
});

test("state lock refuses unknown lock contents and cleans up its candidate", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "jobs.lock");
  await mkdir(lock);
  await writeFile(join(lock, "unknown-owner"), "keep");
  await utimes(lock, new Date(0), new Date(0));
  await assert.rejects(() => withStateLock(root, async () => assert.fail("must not acquire")), /Timed out waiting for state lock/);
  assert.deepEqual(await readdir(lock), ["unknown-owner"]);
  assert.deepEqual(await readdir(root), ["jobs.lock"]);
});

test("state lock releases after a failed mutation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(() => withStateLock(root, async () => { throw new Error("mutation failed"); }), /mutation failed/);
  await withStateLock(root, async () => {});
});

/** Runs `body` in a child that SIGKILLs itself just before (odd k) or after (even k) its k-th file-system call. */
async function killedAtStep(k: number, moduleUrl: string, body: string): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  const script = `
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    let step = 0;
    const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); };
    for (const name of ["mkdir", "symlink", "readdir", "stat", "lstat", "realpath", "rename", "rm", "rmdir", "unlink", "writeFile"]) {
      const real = fsp[name];
      fsp[name] = async (...args) => {
        if (++step === ${k}) return die();
        const result = await real(...args);
        if (++step === ${k}) return die();
        return result;
      };
    }
    syncBuiltinESMExports();
    const lock = await import(${JSON.stringify(moduleUrl)});
    ${body}
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" });
  const [code, signal] = await new Promise<[number | null, string | null]>((resolve) => child.on("exit", (...args) => resolve(args)));
  if (signal !== "SIGKILL") assert.equal(code, 0);
  return signal === "SIGKILL";
}

for (const name of ["withStateLock", "withRegistryLock"] as const) {
  test(`${name}: a process killed at any step never blocks the next writer`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-tmux-lock-kill-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const take = name === "withStateLock" ? withStateLock : withRegistryLock;
    const moduleUrl = new URL("../src/state.js", import.meta.url).href;
    let k = 1;
    // Each kill also leaves the next child a dead lock to take over, or none.
    while (await killedAtStep(k, moduleUrl, `await lock.${name}(${JSON.stringify(root)}, async () => {});`)) {
      if (k % 2) await take(root, async () => {});
      k += 1;
    }
    assert.ok(k > 10, `only ${k} steps`);
    await take(root, async () => {});
  });
}

test("registry lock waits for an older build's ownerless directory and never replaces it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-registry-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "registry.lock");
  await mkdir(lock);
  await utimes(lock, new Date(0), new Date(0));
  let entered = false;
  const waiting = withRegistryLock(root, async () => { entered = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(entered, false);
  await rm(lock, { recursive: true });
  await waiting;
  assert.equal(entered, true);
  assert.deepEqual(await readdir(root), []);
});

test("registry lock release leaves another holder's lock alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-registry-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "registry.lock");
  await withRegistryLock(root, async () => {
    await rm(lock);
    await mkdir(lock);
  });
  assert.equal((await stat(lock)).isDirectory(), true);
  assert.deepEqual(await readdir(root), ["registry.lock"]);
});

test("resolveJob accepts exact ids and unique prefixes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-test-"));
  await upsertJob(root, makeJob("abcdef", root));
  assert.equal((await resolveJob(root, "abc")).id, "abcdef");
  await upsertJob(root, makeJob("abc999", root));
  await assert.rejects(() => resolveJob(root, "abc"), /Ambiguous job/);
});

test("saveJobs keeps live jobs and only the most recent stopped history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-state-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const stopped = Array.from({ length: STOPPED_JOB_LIMIT + 5 }, (_, index) => ({ ...makeJob(`s${index}`, root), status: "stopped" as const, updatedAt: now - index }));
  const old = { ...makeJob("old", root), status: "error" as const, updatedAt: now - 30 * day };
  const running = { ...makeJob("running", root), status: "running" as const, updatedAt: 1 };
  await saveJobs(root, { version: 1, jobs: [running, old, ...stopped.slice().reverse()] });

  const ids = (await loadJobs(root)).jobs.map(job => job.id);
  assert.ok(ids.includes("running"));
  assert.ok(ids.includes("old"));
  assert.equal(ids.length, STOPPED_JOB_LIMIT + 2);
  assert.ok(ids.includes("s0") && !ids.includes(`s${STOPPED_JOB_LIMIT}`));
  assert.equal(ids[0], "running");
});
