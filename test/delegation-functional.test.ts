import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { launchSubagent, waitForSubagent, cancelSubagent } from "../src/run.js";
import { shellQuote } from "../src/tmux.js";

test("real tmux: an idle supervisor answers a worker and publishes only its synthesis", async () => {
  const root = await mkdtemp(join(tmpdir(), "tmux-delegation-"));
  const original = { ...process.env };
  let supervisor: string | undefined;
  try {
    for (const key of Object.keys(process.env)) if (/^PI_(TMUX|AGENT_HUB|SUBAGENT)/.test(key)) delete process.env[key];
    const executable = join(root, "fixture-pi");
    const fixture = fileURLToPath(new URL("./fixtures/delegation.js", import.meta.url));
    await writeFile(executable, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture)} "$@"\n`, { mode: 0o755 });
    process.env.PI_TMUX_SUBAGENTS_PI_BIN = executable;
    const job = await launchSubagent({ stateRoot: root, cwd: root, task: "Supervise", background: true,
      agent: { name: "supervisor", description: "Test", source: "user", filePath: "test.md", systemPrompt: "Test", systemPromptMode: "replace", inheritProjectContext: false, inheritSkills: false, tools: "none", maxDepth: 0 },
      allowNestedSubagents: true, nestedAgentAllowlist: ["scout"], maxNestedDepth: 2, notifySession: "root" });
    supervisor = job.id;
    const report = await waitForSubagent(root, job.id, undefined, { afterTurnIndex: 0, timeoutMs: 20000, intervalMs: 100 });
    assert.equal(report.latestTurn?.index, 1);
    assert.equal((await readFile(report.resultPath!, "utf8")).trim(), "Verified worker retained alias");
  } finally {
    if (supervisor) await cancelSubagent(root, supervisor);
    process.env = original;
    const errors = await readFile(join(root, "failures"), "utf8").catch(() => "");
    await rm(root, { recursive: true, force: true });
    assert.equal(errors, "");
  }
});
