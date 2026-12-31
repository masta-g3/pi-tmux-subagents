import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SYSTEM_PROMPT_APPEND_MAX_LENGTH } from "../src/names.js";
import { buildPiArgs, chooseModel, writePromptFiles } from "../src/prompt.js";
import type { AgentConfig, TmuxSubagentJob } from "../src/types.js";

const agent: AgentConfig = {
  name: "scout",
  description: "Scout",
  source: "user",
  filePath: "/tmp/scout.md",
  systemPrompt: "You scout.",
  systemPromptMode: "replace",
  inheritProjectContext: true,
  inheritSkills: false,
  maxDepth: 0,
  tools: ["read", "bash"],
  model: "openai/gpt",
  thinking: "low",
};

function job(dir: string): TmuxSubagentJob {
  return {
    id: "child-1",
    agentName: "scout",
    taskPreview: "Inspect auth",
    cwd: dir,
    tmuxSession: "pi-tmux-subagents-child",
    status: "starting",
    resultPath: join(dir, "jobs", "child-1", "result.md"),
    createdAt: 1,
    updatedAt: 1,
  };
}

test("writePromptFiles writes child boundary and task contract under jobs/id", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-prompt-test-"));
  const paths = await writePromptFiles(root, job(root), agent, "Inspect auth carefully");

  assert.equal(paths.agentSystemPath, join(root, "jobs", "child-1", "agent-system.md"));
  assert.equal(paths.taskPath, join(root, "jobs", "child-1", "task.md"));
  const system = await readFile(paths.agentSystemPath, "utf8");
  assert.match(system, /You are a child subagent/);
  assert.match(system, /You scout\./);
  assert.doesNotMatch(system, /Write your final answer to the requested result path/i);
  assert.match(await readFile(paths.taskPath, "utf8"), /Inspect auth carefully/);
  const task = await readFile(paths.taskPath, "utf8");
  assert.match(task, /Return your final answer normally/);
  assert.match(task, /captured automatically/);
  assert.doesNotMatch(task, /write your final response/i);
});

test("writePromptFiles appends bounded opaque parent guidance in both prompt modes", async () => {
  for (const systemPromptMode of ["replace", "append"] as const) {
    const root = mkdtempSync(join(tmpdir(), `pi-tmux-prompt-append-${systemPromptMode}-`));
    const paths = await writePromptFiles(root, job(root), { ...agent, systemPromptMode }, "Inspect auth", "  ## Parent context\nUse the isolated worktree.  ");
    const system = await readFile(paths.agentSystemPath, "utf8");

    assert.match(system, /You scout\.\n\n## Parent context\nUse the isolated worktree\.\n$/);
  }
});

test("writePromptFiles omits blank and oversized parent guidance", async () => {
  for (const appendix of ["   ", "x".repeat(SYSTEM_PROMPT_APPEND_MAX_LENGTH + 1)]) {
    const root = mkdtempSync(join(tmpdir(), "pi-tmux-prompt-append-omit-"));
    const paths = await writePromptFiles(root, job(root), agent, "Inspect auth", appendix);
    assert.equal((await readFile(paths.agentSystemPath, "utf8")).endsWith("You scout.\n"), true);
  }
});

test("writePromptFiles includes nested subagent boundary when enabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-tmux-prompt-nested-test-"));
  const nestedJob = { ...job(root), allowNestedSubagents: true, nestedAgentAllowlist: ["code-critic", "plan-critic"] };
  const paths = await writePromptFiles(root, nestedJob, agent, "Review carefully");

  assert.match(await readFile(paths.agentSystemPath, "utf8"), /Nested subagent launches are allowed only/);
  assert.match(await readFile(paths.taskPath, "utf8"), /Allowed nested agents: code-critic, plan-critic/);
});

test("buildPiArgs maps agent config to Pi CLI args", () => {
  const args = buildPiArgs({
    agent,
    taskPath: "/tmp/task.md",
    agentSystemPath: "/tmp/system.md",
    childBootstrapPath: "/tmp/bootstrap.js",
  });

  assert.deepEqual(args, [
    "--model", "openai/gpt",
    "--thinking", "low",
    "--tools", "read,bash",
    "--no-skills",
    "--approve",
    "--extension", "/tmp/bootstrap.js",
    "--system-prompt", "/tmp/system.md",
    "@/tmp/task.md",
  ]);
});

test("buildPiArgs emits explicit thinking settings with model suffix precedence", () => {
  const cases: Array<{ model?: string; thinking?: AgentConfig["thinking"]; expected: string[] }> = [
    { model: "openai/gpt", thinking: "off", expected: ["--model", "openai/gpt", "--thinking", "off"] },
    { thinking: "off", expected: ["--thinking", "off"] },
    { model: "openai/gpt:high", thinking: "low", expected: ["--model", "openai/gpt", "--thinking", "high"] },
    { model: "openai/gpt", expected: ["--model", "openai/gpt"] },
    { model: "openrouter/vendor:model", thinking: "medium", expected: ["--model", "openrouter/vendor:model", "--thinking", "medium"] },
  ];

  for (const { model, thinking, expected } of cases) {
    const args = buildPiArgs({
      agent: { ...agent, model, thinking },
      taskPath: "/tmp/task.md",
      agentSystemPath: "/tmp/system.md",
      childBootstrapPath: "/tmp/bootstrap.js",
    });
    assert.deepEqual(args, [
      ...expected,
      "--tools", "read,bash",
      "--no-skills",
      "--approve",
      "--extension", "/tmp/bootstrap.js",
      "--system-prompt", "/tmp/system.md",
      "@/tmp/task.md",
    ]);
  }
});

test("buildPiArgs exposes tmux_subagent when nested launches are allowed", () => {
  const args = buildPiArgs({
    agent,
    taskPath: "/tmp/task.md",
    agentSystemPath: "/tmp/system.md",
    childBootstrapPath: "/tmp/bootstrap.js",
    allowNestedSubagents: true,
  });

  assert.ok(args.includes("read,bash,tmux_subagent"));
});

test("chooseModel takes the first listed model that has a login", () => {
  const registry = (...providers: string[]) => ({
    find: (provider: string, id: string) => (id.startsWith("known") ? { provider, id } : undefined),
    hasConfiguredAuth: (model: { provider: string }) => providers.includes(model.provider),
  }) as any;

  assert.equal(chooseModel("a/known, b/known", registry("a", "b")), "a/known");
  assert.equal(chooseModel("a/known, b/known:high", registry("b")), "b/known:high");
  assert.equal(chooseModel("a/retired, b/known", registry("a", "b")), "b/known");
  assert.equal(chooseModel("a/newer, b/known", registry("a")), "a/newer");
  assert.equal(chooseModel("a/known, b/known", registry()), undefined);
  assert.equal(chooseModel("a/known", registry()), undefined);
  assert.equal(chooseModel("sonnet", registry()), "sonnet");
  assert.equal(chooseModel("a/partial", registry()), "a/partial");
  assert.equal(chooseModel("a/known, b/known"), "a/known");
});
