import fs from "node:fs";

import { normalizeProjectCwd, readConfig, startClaudeConsult } from "../collectors.js";
import { agySlug, runAgyPrint } from "../providers/agy.js";
import { runCodexOnce } from "../providers/codex.js";
import type { ProcessResult } from "../providers/process.js";

export interface AdvisorResult {
  ok: boolean;
  exitCode: number;
  consultId?: string;
  output: string;
  error: string;
  model?: string;
}

const REASONS: Record<string, string> = {
  aesthetic: "界面与视觉/动效审美定调",
  architecture: "关键架构与方案评审",
  stuck: "连续卡壳疑难根因诊断",
  explicit: "用户显式指定顾问评审",
  general: "高级技术与设计顾问咨询"
};

function advisorPrompt(reason: string, prompt: string): string {
  return [`你正在作为只读高级顾问（${REASONS[reason] ?? reason}）协助用户的多 Agent 工作流。`,
    "重要约束：不要调用任何终端命令、文件写入或外部工具，直接基于下面提供的上下文一次性输出精炼、结构化、可直接落地的定调建议或根因判断。",
    "", "## 咨询内容", prompt || "(未提供具体问题)"].join("\n");
}

/**
 * Consults the configured advisor, always read-only. Claude through agy keeps
 * going through claude-advisor.mjs (quota guard, report file, telemetry); the
 * classic preset keeps its original call unchanged.
 */
export async function consultAdvisor(input: {
  cwd?: string; turnId?: string; reason: string; summary: string; prompt: string; heavy?: boolean;
}): Promise<AdvisorResult> {
  const { roles } = readConfig();
  const role = roles!.advisor;
  if (roles!.preset === "classic") return startClaudeConsult(input);
  if (role.provider === "agy" && role.model.startsWith("claude-")) {
    return startClaudeConsult({ ...input, role: { model: role.model, effort: role.effort } });
  }
  const cwd = normalizeProjectCwd(input.cwd);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: false, exitCode: 1, output: "", error: `目录不存在：${cwd}` };
  }
  const prompt = advisorPrompt(input.reason || "general", input.prompt);
  const env = { ...process.env, TRIAD_STUDIO_TURN: input.turnId };
  const effort = input.heavy ? "high" : role.effort;
  let result: ProcessResult;
  let model: string;
  if (role.provider === "codex") {
    model = role.model;
    result = await runCodexOnce({ model, effort, prompt, cwd, env, timeoutMs: 180000 });
  } else {
    // No --dangerously-skip-permissions: headless agy auto-denies writes and commands.
    model = agySlug(role.model, effort);
    result = await runAgyPrint({ model, effort, mode: "plan", prompt }, { cwd, env, timeoutMs: 180000 });
  }
  if (result.spawnError !== undefined) return { ok: false, exitCode: 1, output: "", error: result.spawnError, model };
  const exitCode = result.code ?? 1;
  const output = result.stdout.trim();
  return { ok: exitCode === 0 && !!output, exitCode, output, error: result.stderr.trim(), model };
}
