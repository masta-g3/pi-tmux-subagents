import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SYSTEM_PROMPT_APPEND_MAX_LENGTH } from "./names.js";
import { agentSystemPath, taskPath } from "./paths.js";
import type { AgentConfig, AgentTools, ThinkingLevel, TmuxSubagentJob } from "./types.js";

export const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

const CHILD_BOUNDARY = `You are a child subagent launched from a parent Pi session.
The parent owns orchestration, scope decisions, and follow-up work.
Complete only the assigned task using the tools available to you.
Do not spawn subagents unless explicitly allowed.
If blocked on a decision, use tmux_subagent action ask_parent when available and end your turn. Otherwise report the blocker. Never bypass human approvals.
Return your final answer normally; the launcher records it to the result path when one is provided.`;

export interface PromptFiles {
  agentSystemPath: string;
  taskPath: string;
}

export function resolveModelAndThinking(model: string | undefined, thinking: ThinkingLevel | undefined): {
  model: string | undefined;
  thinking: ThinkingLevel | undefined;
} {
  if (!model) return { model, thinking };
  const colonIndex = model.lastIndexOf(":");
  const suffix = colonIndex === -1 ? undefined : model.slice(colonIndex + 1);
  if (suffix && THINKING_LEVELS.has(suffix as ThinkingLevel)) {
    return { model: model.slice(0, colonIndex), thinking: suffix as ThinkingLevel };
  }
  return { model, thinking };
}

type ModelRegistry = ExtensionContext["modelRegistry"];
type RegistryModel = Parameters<ModelRegistry["hasConfiguredAuth"]>[0];

/** Picks the first model in a comma-separated list that Pi can use now. Returns undefined when none is. */
export function chooseModel(models: string, registry?: Pick<ModelRegistry, "find" | "hasConfiguredAuth">): string | undefined {
  const candidates = models.split(",").map((model) => model.trim()).filter(Boolean);
  if (!registry || candidates.length === 0) return candidates[0];
  const parsed = candidates.map((candidate) => {
    const name = resolveModelAndThinking(candidate, undefined).model!;
    const slash = name.indexOf("/");
    const provider = name.slice(0, Math.max(slash, 0));
    const known = slash === -1 ? undefined : registry.find(provider, name.slice(slash + 1));
    // Auth belongs to the provider, so it can be checked for a model that is not in the catalog.
    return { candidate, known, loggedIn: registry.hasConfiguredAuth(known ?? { provider } as RegistryModel) };
  });
  // Pi also accepts partial names, so a single model that is not in the catalog is left for Pi to resolve.
  if (parsed.length === 1 && !parsed[0]!.known) return candidates[0];
  // An older Pi may not list a newer model but still runs it when the provider has a login.
  return (parsed.find((model) => model.known && model.loggedIn) ?? parsed.find((model) => model.loggedIn))?.candidate;
}

function taskContract(job: TmuxSubagentJob, task: string): string {
  const nested = job.allowNestedSubagents
    ? `\nNested subagents:\n- You may launch nested subagents only when the parent prompt or active skill explicitly asks for a specialist subagent.\n- Allowed nested agents: ${(job.nestedAgentAllowlist?.length ? job.nestedAgentAllowlist.join(", ") : "none")}.\n- Nested subagents must not orchestrate tickets/workflows, stage, commit, merge, push, or modify files unless explicitly allowed.\n- Report nested agent used/skipped, job ID/result path, and feedback accepted/rejected.\n`
    : "";
  return `Task: ${task}

Context:
- Parent session id: ${job.parentId ?? "unknown"}
- Child session id: ${job.id}
- Agent: ${job.agentName}
- Dashboard label: ${job.displayName ?? job.agentName}
- Result path: ${job.resultPath}
${nested}
Output:
- Direct answer or implementation summary.
- Files changed, if any.
- Validation run, if any.
- Blockers or risks.

Return your final answer normally. It will be captured automatically for parent review at:
${job.resultPath}

This result file is subagent control-plane output, not a project file change and does not require write access.
`;
}

export async function writePromptFiles(root: string, job: TmuxSubagentJob, agent: AgentConfig, task: string, systemPromptAppend?: string): Promise<PromptFiles> {
  const systemPath = agentSystemPath(root, job.id);
  const taskFile = taskPath(root, job.id);
  const nestedInstruction = job.allowNestedSubagents
    ? `\nNested subagent launches are allowed only for explicitly requested specialist review/delegation, and only for: ${(job.nestedAgentAllowlist?.length ? job.nestedAgentAllowlist.join(", ") : "none")}. The parent remains the top-level orchestrator.\n`
    : "";
  const appendix = boundedSystemPromptAppend(systemPromptAppend);
  await mkdir(dirname(systemPath), { recursive: true });
  await writeFile(systemPath, `${CHILD_BOUNDARY}\n\n${agent.systemPrompt.trim()}${nestedInstruction}${appendix ? `\n\n${appendix}` : ""}\n`, "utf8");
  await writeFile(taskFile, taskContract(job, task), "utf8");
  return { agentSystemPath: systemPath, taskPath: taskFile };
}

export function boundedSystemPromptAppend(value: string | undefined): string | undefined {
  const appendix = value?.trim();
  return appendix && appendix.length <= SYSTEM_PROMPT_APPEND_MAX_LENGTH ? appendix : undefined;
}

function addToolArgs(args: string[], tools: AgentTools | undefined): void {
  if (!tools || tools === "all" || tools === "builtins") return;
  if (tools === "none") {
    args.push("--no-tools");
    return;
  }
  if (tools.length) args.push("--tools", tools.join(","));
}

function withDelegationTool(agent: AgentConfig, nested?: boolean, canAskParent?: boolean): AgentConfig {
  if (!nested && !canAskParent) return agent;
  if (nested && agent.tools === "none") return { ...agent, tools: ["tmux_subagent"] };
  if (!Array.isArray(agent.tools) || agent.tools.includes("tmux_subagent")) return agent;
  return { ...agent, tools: [...agent.tools, "tmux_subagent"] };
}

export function buildPiArgs(input: {
  agent: AgentConfig;
  taskPath: string;
  agentSystemPath: string;
  childBootstrapPath: string;
  allowNestedSubagents?: boolean;
  canAskParent?: boolean;
}): string[] {
  const agent = withDelegationTool(input.agent, input.allowNestedSubagents, input.canAskParent);
  const args: string[] = [];
  const { model, thinking } = resolveModelAndThinking(agent.model, agent.thinking);
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  addToolArgs(args, agent.tools);
  if (!agent.inheritProjectContext) args.push("--no-context-files");
  if (!agent.inheritSkills) args.push("--no-skills");
  args.push("--approve");
  args.push("--extension", input.childBootstrapPath);
  args.push(agent.systemPromptMode === "append" ? "--append-system-prompt" : "--system-prompt", input.agentSystemPath);
  args.push(`@${input.taskPath}`);
  return args;
}

export function taskPreview(task: string): string {
  const compact = task.replace(/\s+/g, " ").trim();
  return compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;
}
