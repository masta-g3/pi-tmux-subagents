import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import extension from "../src/index.js";
import { detectAgentHubMirror, mirrorJobToAgentHub, removeMirroredJobs, updateMirroredJobStatus } from "../src/pi-agent-hub-adapter.js";
import { cancelSubagent, finalizeStoppedSubagents, getSubagentStatus, launchSubagent, resumeSubagent } from "../src/run.js";
import { loadJobs, updateJob, withRegistryLock } from "../src/state.js";
import type { AgentConfig, TmuxSubagentJob } from "../src/types.js";
import type { TmuxExecutor } from "../src/tmux.js";

const agent: AgentConfig = { name: "scout", description: "Scout", source: "user", filePath: "/tmp/scout.md", systemPrompt: "You scout.", systemPromptMode: "replace", inheritProjectContext: true, inheritSkills: false, maxDepth: 0, tools: "none" };
const PARENT = { id: "parent-1", title: "Parent", cwd: "/work", group: "work", tmuxSession: "parent", status: "running", createdAt: 1, updatedAt: 1 };
const KNOWN = JSON.stringify({ version: 1, sessions: [PARENT], extra: { keep: true } });
const VERSION_2 = `{ "version": 2, "sessions": [${JSON.stringify(PARENT)}] }`;
const UNKNOWN = [
  VERSION_2,
  `{"sessions":[${JSON.stringify(PARENT)}]}`,
  `{"version":1,"sessions":{"parent-1":{}}}`,
  "null",
  "[]",
  `{"version":1,"sessions":[null]}`,
  `{"version":1,"sessions":[${JSON.stringify(PARENT)},{"id":5}]}`,
  `{"version":1,"sessions":[{"id":"parent-1","group":{"name":"work"}}]}`,
];
const WARNED = Symbol.for("pi-tmux-subagents.hub-format-warned");

interface Hub {
  root: string;
  hubDir: string;
  registry: string;
  calls: string[][];
  tmux: TmuxExecutor;
  live: { value: boolean };
  launch(): Promise<TmuxSubagentJob>;
  heartbeat(job: TmuxSubagentJob, state: string): Promise<void>;
  resume(job: TmuxSubagentJob): Promise<TmuxSubagentJob>;
  row(id: string): any;
  hubHeartbeat(id: string): string;
}

async function withHub(text: string, fn: (hub: Hub) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-hub-registry-test-"));
  const hubDir = join(root, "hub");
  const registry = join(hubDir, "registry.json");
  const original = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^PI_(TMUX|AGENT_HUB|SUBAGENT)/.test(key)) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_TMUX_SUBAGENTS_DIR = root;
  process.env.PI_AGENT_HUB_DIR = hubDir;
  process.env.PI_AGENT_HUB_SESSION_ID = "parent-1";
  delete (globalThis as any)[WARNED];
  mkdirSync(join(hubDir, "heartbeats"), { recursive: true });
  writeFileSync(registry, text);
  const calls: string[][] = [];
  const live = { value: false };
  const tmux: TmuxExecutor = async (args) => {
    calls.push(args);
    if (args[0] === "has-session" && !live.value) throw Object.assign(new Error("missing"), { stderr: "can't find session" });
    if (args[0] === "new-session") live.value = true;
    if (args[0] === "kill-session") live.value = false;
    return { stdout: "", stderr: "" };
  };
  try {
    await fn({
      root, hubDir, registry, calls, tmux, live,
      launch: () => launchSubagent({ stateRoot: root, cwd: root, agent, task: "Inspect", background: true, tmux }),
      async heartbeat(job, state) {
        const { executionId } = (await loadJobs(root)).jobs.find((item) => item.id === job.id)!;
        await writeFile(join(root, "jobs", job.id, "heartbeat.json"), JSON.stringify({ jobId: job.id, executionId, cwd: root, state, stateSince: 2, updatedAt: 3, seenRunning: true, message: state === "error" ? "Provider failed" : undefined }));
      },
      async resume(job) {
        const sessionFile = join(root, "session.jsonl");
        await writeFile(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "session-1", cwd: root })}\n`);
        await updateJob(root, job.id, (item) => ({ ...item, sessionFile, sessionId: "session-1", resolvedModel: "openai/test", resolvedThinking: "off" }));
        live.value = false;
        return resumeSubagent(root, job.id, "Next", tmux);
      },
      row: (id) => JSON.parse(readFileSync(registry, "utf8")).sessions.find((row: any) => row.id === id),
      hubHeartbeat: (id) => join(hubDir, "heartbeats", `${id}.json`),
    });
  } finally {
    process.env = original;
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs `fn` and checks that neither the list nor its backup changed. */
async function untouched(hub: Hub, text: string, fn: () => Promise<void>): Promise<void> {
  writeFileSync(hub.registry, text);
  writeFileSync(`${hub.registry}.prev`, "older copy");
  await fn();
  assert.equal(readFileSync(hub.registry, "utf8"), text);
  assert.equal(readFileSync(`${hub.registry}.prev`, "utf8"), "older copy");
}

for (const text of UNKNOWN) {
  test(`an unknown Hub list stays untouched while a subagent runs outside Hub: ${text.slice(0, 60)}`, async () => withHub(text, async (hub) => {
    await untouched(hub, text, async () => {
      const job = await hub.launch();
      assert.match(job.tmuxSession, /^pi-tmux-subagents-/);
      assert.equal(job.hubDir, undefined);
      assert.match(hub.calls.at(-1)!.at(-1)!, /PI_AGENT_HUB_DIR=''/);
      for (const state of ["running", "error", "waiting"]) {
        await hub.heartbeat(job, state);
        assert.equal((await getSubagentStatus(hub.root, job.id, hub.tmux)).status, state);
      }
      assert.equal((await cancelSubagent(hub.root, job.id, hub.tmux)).status, "stopped");
      const resumed = await hub.resume(job);
      assert.equal(resumed.hubDir, undefined);
      const [closed] = await finalizeStoppedSubagents(hub.root, [resumed], true);
      assert.equal(closed?.autoStopped, true);
    });
  }));
}

test("a list whose format changes after launch stays untouched, and the child still reports, stops and resumes", async () => withHub(KNOWN, async (hub) => {
  const job = await hub.launch();
  assert.match(job.tmuxSession, /^pi-agent-hub-/);
  const changed = JSON.stringify({ ...JSON.parse(readFileSync(hub.registry, "utf8")), version: 2 });
  writeFileSync(hub.hubHeartbeat(job.id), "{}");
  await untouched(hub, changed, async () => {
    await hub.heartbeat(job, "running");
    assert.equal((await getSubagentStatus(hub.root, job.id, hub.tmux)).status, "running");
    await cancelSubagent(hub.root, job.id, hub.tmux);
    assert.equal(existsSync(hub.hubHeartbeat(job.id)), false, "its own heartbeat is still removed");
    writeFileSync(hub.hubHeartbeat(job.id), "{}");
    assert.equal((await hub.resume(job)).hubDir, undefined);
    assert.equal(existsSync(hub.hubHeartbeat(job.id)), false);
  });
}));

test("a format change while a write waits for the lock skips the write", async () => withHub(KNOWN, async (hub) => {
  const mirror = detectAgentHubMirror()!;
  const job = { id: "child-1", agentName: "scout", cwd: hub.root, tmuxSession: "child", status: "starting" } as TmuxSubagentJob;
  await untouched(hub, KNOWN, async () => {
    let write: Promise<void> | undefined;
    await withRegistryLock(hub.hubDir, async () => {
      write = mirrorJobToAgentHub(job, mirror);
      // Its own lock candidate shows that it passed the first check and is now waiting.
      const waiting = async () => (await readdir(hub.hubDir)).filter((name) => name.endsWith(".owner")).length === 2;
      for (let attempt = 0; attempt < 200 && !await waiting(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(await waiting());
      writeFileSync(hub.registry, VERSION_2);
    });
    await write;
    assert.equal(readFileSync(hub.registry, "utf8"), VERSION_2);
    writeFileSync(hub.registry, KNOWN);
  });
}));

test("a lock timeout does not break cleanup when the list became unknown while waiting", async () => withHub(KNOWN, async (hub) => {
  await mkdir(join(hub.hubDir, "registry.lock"));
  writeFileSync(hub.hubHeartbeat("child-1"), "{}");
  const jobs = [{ id: "child-1" } as TmuxSubagentJob];
  await assert.rejects(updateMirroredJobStatus(jobs[0]!, "running"), /Timed out/, "a known list still reports the timeout");
  const removal = removeMirroredJobs(jobs);
  setTimeout(() => writeFileSync(hub.registry, VERSION_2), 1_000);
  await removal;
  assert.equal(readFileSync(hub.registry, "utf8"), VERSION_2);
  assert.equal(existsSync(hub.hubHeartbeat("child-1")), false);
}));

test("a failed write is reported even when the format changes right after it", async (t: TestContext) => withHub(KNOWN, async (hub) => {
  const mirror = detectAgentHubMirror()!;
  const handle = await open(hub.registry, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  t.mock.method(prototype, "sync", async () => {
    writeFileSync(hub.registry, VERSION_2);
    throw new Error("EIO");
  });
  await assert.rejects(mirrorJobToAgentHub({ id: "child-1" } as TmuxSubagentJob, mirror), /EIO/);
}));

test("an unknown list never waits for a busy lock", async () => withHub(VERSION_2, async (hub) => {
  await mkdir(join(hub.hubDir, "registry.lock"));
  const started = Date.now();
  await untouched(hub, VERSION_2, async () => {
    const job = await hub.launch();
    await hub.heartbeat(job, "running");
    await getSubagentStatus(hub.root, job.id, hub.tmux);
    await cancelSubagent(hub.root, job.id, hub.tmux);
  });
  assert.ok(Date.now() - started < 3_000);
}));

test("each write backs up the exact previous text and syncs the files and directory", async (t: TestContext) => withHub(KNOWN, async (hub) => {
  const odd = `\n${KNOWN.replace('"version":1', '"version" : 1')}   \n`;
  writeFileSync(hub.registry, odd);
  const handle = await open(hub.registry, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const synced: string[] = [];
  const sync = prototype.sync;
  t.mock.method(prototype, "sync", async function (this: any) {
    synced.push((await this.stat()).isDirectory() ? "directory" : "file");
    return sync.call(this);
  });
  const job = await hub.launch();
  assert.deepEqual(synced, ["file", "directory", "file", "directory"]);
  assert.equal(readFileSync(`${hub.registry}.prev`, "utf8"), odd);
  assert.equal(hub.row(job.id).parentId, "parent-1");
  assert.deepEqual(JSON.parse(readFileSync(hub.registry, "utf8")).extra, { keep: true });
  const before = readFileSync(hub.registry, "utf8");
  await hub.heartbeat(job, "running");
  await getSubagentStatus(hub.root, job.id, hub.tmux);
  assert.equal(readFileSync(`${hub.registry}.prev`, "utf8"), before);
  assert.equal(hub.row(job.id).status, "running");
  assert.deepEqual((await readdir(hub.hubDir)).sort(), ["heartbeats", "registry.json", "registry.json.prev"]);
}));

test("a change that alters nothing leaves the list and its backup alone", async () => withHub(KNOWN, async (hub) => {
  const child = { id: "child-1", status: "error", error: "Provider failed", updatedAt: 5 };
  const text = JSON.stringify({ version: 1, sessions: [PARENT, child] });
  await untouched(hub, text, async () => {
    const job = { id: "child-1" } as TmuxSubagentJob;
    await updateMirroredJobStatus(job, "error", "Provider failed");
    await updateMirroredJobStatus({ id: "absent" } as TmuxSubagentJob, "running");
    await removeMirroredJobs([{ id: "absent" } as TmuxSubagentJob]);
  });
  await updateMirroredJobStatus({ id: "child-1" } as TmuxSubagentJob, "running");
  assert.equal(hub.row("child-1").error, undefined);
  assert.equal(readFileSync(`${hub.registry}.prev`, "utf8"), text);
}));

test("resuming in the same Hub keeps the row's Hub-owned fields and writes once", async () => withHub(KNOWN, async (hub) => {
  const job = await hub.launch();
  await updateJob(hub.root, job.id, (item) => ({ ...item, status: "stopped", autoStopped: true }));
  const list = JSON.parse(readFileSync(hub.registry, "utf8"));
  Object.assign(list.sessions[1], { order: 7, bucket: "later", status: "error", error: "Old failure" });
  const text = JSON.stringify(list);
  writeFileSync(hub.registry, text);
  writeFileSync(hub.hubHeartbeat(job.id), "{}");
  const resumed = await hub.resume(job);
  assert.equal(resumed.hubDir, hub.hubDir);
  const row = hub.row(job.id);
  assert.deepEqual([row.order, row.bucket, row.status, row.error, row.createdAt], [7, "later", "starting", undefined, job.createdAt]);
  assert.equal(readFileSync(`${hub.registry}.prev`, "utf8"), text, "a second write would have replaced this backup");
  assert.equal(existsSync(hub.hubHeartbeat(job.id)), false);
}));

test("a list that is not valid JSON still fails the launch", async () => withHub("{", async (hub) => {
  await assert.rejects(hub.launch(), SyntaxError);
}));

/** The extension in a parent session with a tmux that always succeeds. */
async function withParent(hub: Hub, fn: (parent: { call(args: Record<string, unknown>): Promise<any>; reload(): Promise<void> }) => Promise<void>, notices: string[]) {
  const bin = join(hub.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "tmux"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  let handlers = new Map<string, Function>();
  let tool: any;
  const ctx = { cwd: hub.root, mode: "print", ui: { notify: (message: string, level: string) => notices.push(`${level}: ${message}`) } };
  const load = async (register = extension) => {
    handlers = new Map();
    register({ on(name: string, handler: Function) { handlers.set(name, handler); }, registerTool(def: any) { tool = def; } } as any);
    await handlers.get("session_start")!({}, ctx);
  };
  await load();
  try {
    await fn({
      call: (args) => tool.execute("call", args, undefined, undefined, ctx),
      async reload() {
        await handlers.get("session_shutdown")!();
        // Pi reloads the module, so its own variables start again.
        const fresh = new URL("../src/index.js?reload", import.meta.url).href;
        await load((await import(fresh)).default);
      },
    });
  } finally {
    await handlers.get("session_shutdown")!();
  }
}

const WARNING = "warning: Hub's session list has an unknown format (version 2), so subagents run without appearing in Hub. Update pi-tmux-subagents.";
const LAUNCH = { agent: "scout", task: "Inspect", background: true };

test("a parent process warns once about an unknown list, across launches and reloads", async () => withHub(VERSION_2, async (hub) => {
  const notices: string[] = [];
  await withParent(hub, async (parent) => {
    assert.match((await parent.call(LAUNCH)).content[0].text, /^Launched scout/);
    assert.deepEqual(notices, [WARNING]);
    await parent.call(LAUNCH);
    await parent.reload();
    await parent.call(LAUNCH);
  }, notices);
  assert.deepEqual(notices, [WARNING]);
}));

for (const action of ["status", "stop"]) {
  test(`a format change first seen by ${action} warns`, async () => withHub(KNOWN, async (hub) => {
    const notices: string[] = [];
    await withParent(hub, async (parent) => {
      const { details: job } = await parent.call(LAUNCH);
      assert.deepEqual(notices, []);
      writeFileSync(hub.registry, VERSION_2);
      await hub.heartbeat(job, "running");
      const result = await parent.call({ action, childId: job.id });
      assert.ok(!result.isError);
    }, notices);
    assert.deepEqual(notices, [WARNING]);
  }));
}

test("an unknown shape without a version is reported without one", async () => withHub("null", async (hub) => {
  const notices: string[] = [];
  await withParent(hub, async (parent) => { await parent.call(LAUNCH); }, notices);
  assert.deepEqual(notices, [WARNING.replace(" (version 2)", "")]);
}));

test("a child session never warns about an unknown list", async () => withHub(VERSION_2, async (hub) => {
  Object.assign(process.env, { PI_SUBAGENT_DEPTH: "1", PI_TMUX_SUBAGENTS_JOB_ID: "parent", PI_TMUX_SUBAGENTS_NESTED_ALLOWLIST: "scout", PI_TMUX_SUBAGENTS_MAX_NESTED_DEPTH: "2" });
  const notices: string[] = [];
  await withParent(hub, async (parent) => {
    assert.match((await parent.call(LAUNCH)).content[0].text, /^Launched scout/);
  }, notices);
  assert.deepEqual(notices, []);
}));
