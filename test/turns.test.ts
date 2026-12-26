import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import extension from "../src/index.js";
import type { TmuxSubagentHeartbeat } from "../src/types.js";

type Child = {
  heartbeat(state: string, extra?: Partial<TmuxSubagentHeartbeat>): void;
  finish(turn: number, reply?: string): void;
};

/** A session whose children are files on disk and whose tmux always succeeds. */
async function withSession(fn: (session: {
  call(args: Record<string, unknown>, onUpdate?: (result: any) => void): Promise<any>;
  child(id: string, options?: Record<string, unknown>): Child;
  start(entries?: unknown[]): Promise<void>;
  job(id: string): any;
  notices: any[];
  idle: { value: boolean };
}) => Promise<void>, { mode = "tui", nested = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-turns-test-"));
  const state = join(root, "state");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "tmux"), 0o755);
  const jobsPath = join(state, "jobs.json");
  writeFileSync(jobsPath, JSON.stringify({ version: 1, jobs: [] }));

  const original = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^PI_(TMUX|AGENT_HUB|SUBAGENT)/.test(key)) delete process.env[key];
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_TMUX_SUBAGENTS_DIR = state;
  if (nested) Object.assign(process.env, { PI_SUBAGENT_DEPTH: "1", PI_TMUX_SUBAGENTS_JOB_ID: "parent", PI_TMUX_SUBAGENTS_NESTED_ALLOWLIST: "scout", PI_TMUX_SUBAGENTS_MAX_NESTED_DEPTH: "2" });

  const handlers = new Map<string, Function>();
  const notices: any[] = [];
  const idle = { value: true };
  let entries: unknown[] = [];
  let tool: any;
  const ctx = { cwd: root, mode, isIdle: () => idle.value, sessionManager: { getEntries: () => entries, getSessionId: () => "session-1" }, ui: {} };
  extension({
    on(name: string, handler: Function) { handlers.set(name, handler); },
    registerTool(def: any) { tool = def; },
    sendMessage(message: any, options: any) { notices.push({ ...message, options }); },
  } as any);

  const child = (id: string, options: Record<string, unknown> = {}): Child => {
    const dir = join(state, "jobs", id);
    mkdirSync(join(dir, "turns"), { recursive: true });
    const registry = JSON.parse(readFileSync(jobsPath, "utf8"));
    if (!registry.jobs.some((job: any) => job.id === id)) {
      registry.jobs.push({ id, agentName: "worker", taskPreview: "Work", cwd: root, tmuxSession: `tmux-${id}`, status: "running", resultPath: join(dir, "result.md"), createdAt: 1, updatedAt: 2, autoStopOnComplete: false, idleTimeoutMs: 900_000, ...options });
      writeFileSync(jobsPath, JSON.stringify(registry));
    }
    const { executionId } = registry.jobs.find((job: any) => job.id === id);
    const turns: unknown[] = [];
    let stateSince = 10;
    const heartbeat: Child["heartbeat"] = (status, extra = {}) => writeFileSync(join(dir, "heartbeat.json"),
      JSON.stringify({ jobId: id, executionId, cwd: root, state: status, stateSince: ++stateSince, updatedAt: Date.now(), seenRunning: true, ...extra }));
    return {
      heartbeat,
      finish(index, reply = `Reply ${index} from ${id}`) {
        const resultPath = join(dir, "turns", `00${index}-result.md`);
        writeFileSync(resultPath, reply);
        turns.push({ index, executionId, status: "waiting", startedAt: 1, completedAt: 2, resultPath });
        writeFileSync(join(dir, "turns", "turns.json"), JSON.stringify({ version: 1, turns }));
        heartbeat("waiting");
      },
    };
  };
  try {
    await fn({
      call: (args, onUpdate) => tool.execute("call", args, undefined, onUpdate, ctx),
      child,
      async start(next = []) { entries = next; await handlers.get("session_start")?.({}, ctx); },
      job: (id) => JSON.parse(readFileSync(jobsPath, "utf8")).jobs.find((job: any) => job.id === id),
      notices,
      idle,
    });
  } finally {
    await handlers.get("session_shutdown")?.();
    process.env = original;
    await rm(root, { recursive: true, force: true });
  }
}

const textOf = (result: any): string => result.content[0].text;
const later = (ms: number, fn: () => void) => setTimeout(fn, ms);
async function until(done: () => boolean, ms = 6000) {
  const end = Date.now() + ms;
  while (!done()) {
    assert.ok(Date.now() < end, "condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("wait in the same message as send returns the new turn", async () => withSession(async ({ call, child }) => {
  const worker = child("worker-a");
  worker.finish(1);
  const [, result] = await Promise.all([
    call({ action: "send", childId: "worker-a", message: "Next" }),
    call({ action: "wait", childId: "worker-a", timeoutMs: 5000 }),
    later(300, () => worker.finish(2)),
  ]);
  assert.match(textOf(result), /Reply 2 from worker-a/);
}));

test("wait for any in the same message as send watches the child just messaged", async () => withSession(async ({ call, child }) => {
  const [busy, sent] = [child("busy"), child("sent")];
  busy.finish(1);
  await call({ action: "send", childId: "busy", message: "Long work" });
  busy.heartbeat("running");
  sent.finish(1);
  const [, result] = await Promise.all([
    call({ action: "send", childId: "sent", message: "Next" }),
    call({ action: "wait", timeoutMs: 4000 }),
    later(300, () => sent.finish(2)),
  ]);
  assert.match(textOf(result), /Reply 2 from sent/);
}));

test("a child that stops early does not repeat its previous reply", async () => withSession(async ({ call, child, start, notices }) => {
  // No idle policy: a shutdown heartbeat reads as stopped.
  const worker = child("gone", { idleTimeoutMs: undefined, notifySession: "session-1" });
  worker.finish(1);
  await start();
  await call({ action: "send", childId: "gone", message: "Next" });
  worker.heartbeat("shutdown");
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /stopped before completing the requested turn/);
  assert.doesNotMatch(notices[0].content, /Reply 1|001-result/);
}));

test("a failure names its reason once and does not block later waits", async () => withSession(async ({ call, child }) => {
  const [failed, healthy] = [child("failed"), child("healthy")];
  for (const [id, item] of [["failed", failed], ["healthy", healthy]] as const) {
    item.finish(1);
    await call({ action: "send", childId: id, message: "Next" });
    item.heartbeat("running");
  }
  failed.heartbeat("error", { message: "The usage limit has been reached" });
  const failure = await call({ action: "wait", timeoutMs: 3000 });
  assert.equal(failure.isError, true);
  assert.match(textOf(failure), /usage limit has been reached/);
  assert.match(textOf(failure), /childId: failed/);
  assert.doesNotMatch(textOf(failure), /Reply 1/, "an old reply must not look like the answer");
  healthy.finish(2);
  assert.match(textOf(await call({ action: "wait", timeoutMs: 3000 })), /Reply 2 from healthy/);
}));

test("a message to a failed child is not answered with the old failure", async () => withSession(async ({ call, child }) => {
  const worker = child("retry");
  worker.heartbeat("error", { message: "Overloaded" });
  later(300, () => worker.finish(1, "Recovered"));
  assert.match(textOf(await call({ action: "send", childId: "retry", message: "Try again", wait: true, timeoutMs: 5000 })), /Recovered/);
  await call({ action: "send", childId: "retry", message: "Again" });
  worker.heartbeat("error", { message: "Second failure" });
  assert.match(textOf(await call({ action: "wait", childId: "retry", timeoutMs: 3000 })), /Second failure/);
}));

test("a follow-up points at a reply the parent has not seen", async () => withSession(async ({ call, child }) => {
  const worker = child("worker-a");
  worker.finish(1);
  assert.doesNotMatch(textOf(await call({ action: "send", childId: "worker-a", message: "Next" })), /Unread/);
  worker.finish(2);
  assert.match(textOf(await call({ action: "send", childId: "worker-a", message: "More" })), /Unread earlier reply: .*002-result\.md/);
}));

test("a delivered failure stays delivered after a reload", async () => withSession(async ({ call, child, start, job }) => {
  child("failed").heartbeat("error", { message: "Broken" });
  const entry = (id: string, args: unknown, details: unknown, isError = false) => [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "tmux_subagent", arguments: args }] } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: id, isError, details } },
  ];
  await start([
    ...entry("send", { action: "send", childId: "failed" }, { job: job("failed"), pendingTurn: 0 }),
    ...entry("wait", { action: "wait" }, { job: job("failed"), status: "error" }, true),
  ]);
  assert.match(textOf(await call({ action: "wait", timeoutMs: 1000 })), /No running tmux subagent jobs/);
}));

test("wait reports progress with the current tool", async () => withSession(async ({ call, child }) => {
  const worker = child("worker-a");
  worker.finish(1);
  await call({ action: "send", childId: "worker-a", message: "Next" });
  worker.heartbeat("running", { activity: { current: { tool: "bash", detail: "npm test", at: 1 } } });
  for (const childId of ["worker-a", undefined]) {
    const updates: string[] = [];
    await call({ action: "wait", childId, timeoutMs: 100 }, (update) => updates.push(textOf(update)));
    assert.match(updates[0] ?? "", /running/);
    if (childId) assert.match(updates[0]!, /now: bash npm test/);
  }
}));

test("long replies keep their start and end", async () => withSession(async ({ call, child }) => {
  child("long").finish(1, `START ${"x".repeat(20_000)} READY FOR REVIEW`);
  const reply = textOf(await call({ action: "wait", childId: "long", timeoutMs: 1000 }));
  assert.match(reply, /START/);
  assert.match(reply, /READY FOR REVIEW$/);
  assert.match(reply, /characters omitted; full reply: .*001-result\.md/);
  assert.ok(reply.length < 9000);
}));

test("a background launch notifies unless told not to", async () => withSession(async ({ call, child, start, notices, job }) => {
  await start();
  const byDefault = await call({ agent: "scout", task: "Look", label: "default", background: true });
  const silent = await call({ agent: "scout", task: "Look", label: "silent", background: true, notify: false });
  assert.match(textOf(byDefault), /You will be notified/);
  assert.doesNotMatch(textOf(silent), /You will be notified/);
  assert.deepEqual([job(byDefault.details.id).notifySession, job(silent.details.id).notifySession], ["session-1", undefined]);
  child(silent.details.id).finish(1, "Silent reply");
  child(byDefault.details.id).heartbeat("error", { message: "Your credit balance is too low" });
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /credit balance is too low/);
  assert.doesNotMatch(notices[0].content, /Silent reply/);
}));

test("notify wakes an idle parent once with the report", async () => withSession(async ({ call, child, start, notices, idle, job }) => {
  await start();
  const launched = await call({ agent: "scout", task: "Look", label: "scout-a", notify: true });
  assert.match(textOf(launched), /You will be notified/);
  const { id } = launched.details;
  assert.equal(job(id).notifySession, "session-1");
  idle.value = false;
  child(id).finish(1, "All clear");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(notices.length, 0, "a busy parent is not interrupted");
  idle.value = true;
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /not a user message[\s\S]*All clear/);
  assert.equal(notices[0].options.triggerTurn, true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(notices.length, 1);
}));

test("notify reports failures and questions, and skips what wait already returned", async () => withSession(async ({ call, child, start, notices, idle }) => {
  await start();
  const launch = async (label: string) => (await call({ agent: "scout", task: "Look", label, notify: true })).details.id as string;
  const [failed, asking, waited] = [await launch("fails"), await launch("asks"), await launch("waited")];
  idle.value = false;
  child(waited).finish(1, "Waited reply");
  await call({ action: "wait", childId: waited, timeoutMs: 1000 });
  child(failed).heartbeat("error", { message: "Overloaded" });
  child(asking).heartbeat("running", { attention: { kind: "question", message: "Which database?", updatedAt: 5 } });
  idle.value = true;
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /Overloaded/);
  assert.match(notices[0].content, /question: Which database\?/);
  assert.match(notices[0].content, new RegExp(asking));
  assert.doesNotMatch(notices[0].content, /Waited reply/);
}));

test("a reload delivers a pending notice but not a delivered or forked one", async () => withSession(async ({ child, start, job, notices }) => {
  const entries = (id: string) => [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `launch-${id}`, name: "tmux_subagent", arguments: { agent: "scout", task: "Look", notify: true } }] } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: `launch-${id}`, details: { ...job(id), pendingTurn: 0 } } },
  ];
  for (const [id, notifySession] of [["pending", "session-1"], ["delivered", "session-1"], ["forked", "other-session"]]) child(id!, { notifySession }).finish(1);
  await start([...entries("pending"), ...entries("delivered"), ...entries("forked"),
    { type: "custom_message", customType: "tmux-subagent-notice", details: { children: [{ status: "waiting", job: { id: "delivered" }, latestTurn: { index: 1 } }] } }]);
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /Reply 1 from pending/);
  assert.doesNotMatch(notices[0].content, /from (delivered|forked)/);
}));

for (const options of [{ mode: "print" }, { nested: true }]) {
  test(`notify is refused where ending the turn ends the work: ${JSON.stringify(options)}`, async () => withSession(async ({ call }) => {
    const result = await call({ agent: "scout", task: "Look", notify: true });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /background: true and wait/);
    const launched = await call({ agent: "scout", task: "Look", background: true });
    assert.notEqual(launched.isError, true, "a plain background launch still works");
    assert.doesNotMatch(textOf(launched), /You will be notified/);
  }, options));
}
