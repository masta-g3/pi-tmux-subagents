// Script only the model and Pi event loop. Both extensions, child launches and replies use real tmux.
import bootstrap from "../../src/child-bootstrap.js";
import extension from "../../src/index.js";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const root = process.env.PI_TMUX_SUBAGENTS_DIR!;
const id = process.env.PI_TMUX_SUBAGENTS_JOB_ID!;
process.env.PI_TMUX_SUBAGENTS_PI_BIN = join(root, "fixture-pi");
process.env.PI_CODING_AGENT_DIR = root;
const entries: unknown[] = [];
const handlers = new Map<string, Function[]>();
let tool: Function, idle = true, closing = false;
const ctx = {
  cwd: root, mode: "tui", model: { provider: "fixture", id: "fixture" }, ui: { notify: console.error },
  isIdle: () => idle, shutdown: () => { closing = true; },
  sessionManager: { getSessionId: () => id + "-session", getSessionFile: () => join(root, id + ".jsonl"), getEntries: () => entries, getBranch: () => entries },
};
const pi = {
  events: { on: () => () => {} },
  getThinkingLevel: () => "off",
  on(name: string, fn: Function) { handlers.set(name, [...handlers.get(name) ?? [], fn]); },
  registerTool(def: { execute: Function }) { tool = def.execute; },
  sendMessage(message: { content: string }, options: { triggerTurn: boolean }) {
    entries.push({ type: "custom_message", ...message });
    if (options.triggerTurn) void run(message.content);
  },
} as unknown as ExtensionAPI;
async function emit(name: string, event = {}) {
  for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
}
async function call(input: Record<string, unknown>) {
  const toolCallId = String(entries.length);
  const toolName = "tmux_subagent";
  entries.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: toolName, arguments: input, id: toolCallId }] } });
  const result = await tool(toolCallId, input, undefined, undefined, ctx);
  if (result.isError) throw new Error(result.content[0].text);
  entries.push({ type: "message", message: { role: "toolResult", toolName, toolCallId, ...result } });
  await emit("tool_result", { toolName, toolCallId, input, ...result });
  return result.details;
}
let worker: string;
async function run(input: string) {
  idle = false;
  await emit("agent_start");
  let text = "Interim response";
  if (process.env.PI_SUBAGENT_DEPTH === "1") {
    if (!worker) worker = (await call({ agent: "scout", task: "Check alias" })).id;
    else if (input.includes("Keep alias?")) await call({ action: "send", childId: worker, message: "Yes" });
    else if (input.includes("Alias retained")) text = "Verified worker retained alias";
    else throw new Error(input);
  } else if (input === "Yes") text = "Alias retained";
  else await call({ action: "ask_parent", message: "Keep alias?" });
  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
  entries.push({ type: "message", message });
  await emit("agent_end", { messages: [message] });
  idle = true;
  await emit("agent_settled");
  if (closing) { await emit("session_shutdown"); process.exit(0); }
}
process.on("uncaughtException", async error => {
  await appendFile(join(root, "failures"), String(error.stack));
  process.exit(1);
});
extension(pi);
bootstrap(pi);
await emit("session_start", { reason: "startup" });
process.stdout.write("\x1b[?2004h");
process.stdin.setRawMode(true);
let buffer = "";
process.stdin.on("data", data => {
  buffer += data.toString();
  if (!buffer.endsWith("\r")) return;
  const message = buffer.slice(0, -1).replace(/\x1b\[20[01]~/g, "");
  buffer = "";
  void run(message);
});
await run("Start");
