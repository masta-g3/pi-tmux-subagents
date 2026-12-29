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
  start(entries?: unknown[], branch?: unknown[]): Promise<void>;
  emit(event: string, data?: unknown): Promise<void>;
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
  let entries: unknown[] = [], branch: unknown[] = [];
  let tool: any;
  const ctx = { cwd: root, mode, isIdle: () => idle.value, sessionManager: { getEntries: () => entries, getBranch: () => branch, getSessionId: () => "session-1" }, ui: {} };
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
      async start(next = [], current = next) { entries = next; branch = current; await handlers.get("session_start")?.({ reason: "reload" }, ctx); },
      async emit(event, data = {}) { await handlers.get(event)?.(data, ctx); },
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

test("a parallel timeout recorded after a successful wait cannot resurrect the turn", async () => withSession(async ({ start, call, job, child }) => {
  child("done").finish(1);
  const target = job("done");
  const entries = [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "tmux_subagent", id: "launch", arguments: { agent: "worker", task: "Run" } }] } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: "launch", details: { ...target, pendingTurn: 0 } } },
    { type: "message", message: { role: "assistant", content: ["success", "timeout"].map(id => ({ type: "toolCall", name: "tmux_subagent", id, arguments: { action: "wait", childId: "done" } })) } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: "success", details: { job: target, latestTurn: { index: 1 } } } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: "timeout", isError: true, details: { job: target, pendingTurn: 0 } } },
  ];
  await start(entries);
  assert.match(textOf(await call({ action: "wait", timeoutMs: 500 })), /No running/);
}));

test("an unreadable result remains available for the next wait", async () => withSession(async ({ call, child, job }) => {
  const worker = child("retry-read");
  await call({ action: "send", childId: "retry-read", message: "Run" });
  worker.finish(1);
  const file = join(job("retry-read").resultPath, "..", "turns", "001-result.md");
  await rm(file);
  mkdirSync(file);
  assert.equal((await call({ action: "wait", timeoutMs: 1000 })).isError, true);
  await rm(file, { recursive: true });
  writeFileSync(file, "Recovered");
  assert.match(textOf(await call({ action: "wait", timeoutMs: 1000 })), /Recovered/);
}));

test("parallel waits claim distinct failures and replies", async () => withSession(async ({ call, child }) => {
  const workers = ["first", "second", "third"].map(id => child(id));
  for (const id of ["first", "second", "third"]) await call({ action: "send", childId: id, message: "Run" });
  workers[0]!.heartbeat("error", { message: "rate limit" });
  workers[1]!.finish(1);
  workers[2]!.finish(1);
  const results = await Promise.all(workers.map(() => call({ action: "wait", timeoutMs: 2000 })));
  assert.deepEqual(results.map(r => r.details.job.id).sort(), ["first", "second", "third"]);
  assert.match(results.map(textOf).join(" "), /rate limit/);
}));

test("a stopped child with a known current failure explains it", async () => withSession(async ({ call, child }) => {
  const worker = child("closed", { idleTimeoutMs: undefined });
  await call({ action: "send", childId: "closed", message: "Run" });
  worker.heartbeat("error", { message: "rate limit" });
  await call({ action: "status", childId: "closed" });
  worker.heartbeat("shutdown");
  assert.match(textOf(await call({ action: "wait", timeoutMs: 1500 })), /rate limit/);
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
  assert.doesNotMatch(textOf(silent), /ends with your turn/);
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

test("only a supervised worker can ask its parent", async () => withSession(async ({ child, call }) => {
  child("parent", { notifySession: "owner" });
  const asked = await call({ action: "ask_parent", message: "Keep alias?" });
  assert.equal(asked.details.parentQuestion, "Keep alias?");
  assert.equal((await call({ action: "ask_parent", message: " " })).isError, true);
}, { nested: true }));

test("unsupervised questions fail without prompting a human", async () => withSession(async ({ call, child }) => {
  child("parent");
  const result = await call({ action: "ask_parent", message: "Keep alias?" });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /blocker/);
}, { nested: true }));

test("a manual wait returns a decision request once; send waits for a fresh answer", async () => withSession(async ({ call, child, start, notices }) => {
  await start();
  const { details: { id } } = await call({ agent: "scout", task: "Look" });
  const worker = child(id);
  worker.heartbeat("running", { attention: { kind: "question", message: "Keep alias?", updatedAt: 101 } });
  const question = await call({ action: "wait", timeoutMs: 500 });
  assert.match(textOf(question), /Keep alias/);
  assert.equal(question.details.pendingTurn, 0);
  const answer = call({ action: "send", childId: id, message: "Yes", wait: true, timeoutMs: 5000 });
  later(350, () => worker.finish(1, "Kept alias"));
  assert.match(textOf(await answer), /Kept alias/);
  assert.equal(notices.length, 0);
}));

test("a supervisor awaiting its parent stays paused on reload and follows tree changes", async () => withSession(async ({ child, job, start, emit, notices }) => {
  child("worker", { notifySession: "session-1", parentId: "parent" }).finish(1);
  const branch = [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "launch", name: "tmux_subagent", arguments: { agent: "scout", task: "Look" } }] } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: "launch", details: { ...job("worker"), pendingTurn: 0 } } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "ask", name: "tmux_subagent", arguments: { action: "ask_parent" } }] } },
    { type: "message", message: { role: "toolResult", toolName: "tmux_subagent", toolCallId: "ask", details: { parentQuestion: "Which?" } } },
  ];
  await start([...branch], branch);
  await new Promise(resolve => setTimeout(resolve, 2250));
  assert.equal(notices.length, 0);
  branch.splice(2);
  await emit("session_tree");
  await until(() => notices.length === 1);
  assert.match(notices[0].content, /Reply 1 from worker/);
}, { nested: true }));

test("nested reload continues a delivered notice without resending it or using another branch", async () => withSession(async ({ start, notices }) => {
  const branch = [{ type: "custom_message", customType: "tmux-subagent-notice", details: { children: [{ job: { id: "a", notifySession: "session-1" }, status: "waiting", latestTurn: { index: 1 } }] } }];
  await start([...branch, { type: "message", message: { role: "assistant", stopReason: "stop", content: [] } }], branch);
  await until(() => notices.length === 1);
  assert.equal(notices[0].options.triggerTurn, true);
  assert.notEqual(notices[0].customType, "tmux-subagent-notice");
}, { nested: true }));

for (const reason of ["error", "aborted"]) test(`parent ${reason} holds notices until next start`, async () => withSession(async ({ start, emit, call, child, notices }) => {
  await start();
  const launched = await call({ agent: "scout", task: "Test" });
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: reason }] });
  await emit("agent_settled", { aborted: reason === "aborted" });
  child(launched.details.id).finish(1);
  await new Promise(resolve => setTimeout(resolve, 2250));
  assert.equal(notices.length, 0);
  await emit("agent_start");
  await emit("agent_end", { messages: [] });
  await emit("agent_settled");
  await until(() => notices.length === 1);
}));

for (const options of [{ mode: "tui" }, { mode: "rpc" }, { nested: true }]) {
  test(`automatic delegation: ${JSON.stringify(options)}`, async () => withSession(async ({ call, child, job, start, notices }) => {
    await start();
    const launched = await call({ agent: "scout", task: "Look" });
    assert.match(textOf(launched), /You will be notified/);
    assert.equal(job(launched.details.id).notifySession, "session-1");
    child(launched.details.id).finish(1, "Checked");
    await until(() => notices.length === 1);
    assert.match(notices[0].content, /Checked/);
  }, options));
}

for (const options of [{ mode: "print" }]) {
  test(`notify is refused where ending the turn ends the work: ${JSON.stringify(options)}`, async () => withSession(async ({ call }) => {
    const result = await call({ agent: "scout", task: "Look", notify: true });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /background: true and wait/);
    const launched = await call({ agent: "scout", task: "Look", background: true });
    assert.notEqual(launched.isError, true, "a plain background launch still works");
    assert.doesNotMatch(textOf(launched), /You will be notified/);
    assert.match(textOf(launched), /ends with your turn[\s\S]*Use wait/);
  }, options));
}
