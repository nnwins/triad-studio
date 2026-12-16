import fs from "node:fs";
import path from "node:path";

import { dispatchCodexTask, normalizeProjectCwd, readConfig, resumeCodexTaskInPlace, scheduleAutoTitle } from "../collectors.js";
import { agySlug, dispatchAgyJob, extractAgySessionId } from "../providers/agy.js";
import { providerFor } from "../providers/registry.js";
import { cancelJob, interruptProcessTree, isPidAlive, jobDir, jobLogPath, resumeGenerations, type JobMeta } from "../jobs/store.js";
import type { RoleConfig } from "./config.js";

export interface ExecutorResult {
  ok: boolean;
  jobId: string | null;
  error?: string;
  interrupted?: boolean;
  resumedSessionId?: string | null;
  /** Set when the follow-up could not continue the old job and started a new one. */
  resumedFrom?: string;
}

// Headless agy auto-denies terminal commands unless approvals are skipped, so
// tell the executor up front instead of letting it stop at its first command.
const AGY_NO_COMMANDS = "# 执行环境限制\n你在无人值守模式下运行：可以读取和修改当前项目内的文件，但终端命令会被自动拒绝。不要尝试执行命令。完成修改后，在结尾列出未能验证的内容，以及建议用户运行的验证命令。";
const AGY_READ_ONLY = "# 执行环境限制\n本任务只读：不修改文件，不执行命令，只根据读到的内容给出结论。";

function agyMode(role: RoleConfig, write: boolean) {
  const mode = write && role.permission !== "read-only" ? "accept-edits" as const : "plan" as const;
  return { mode, autoApprove: mode === "accept-edits" && role.autoApprove };
}

function agyPrompt(prompt: string, mode: "plan" | "accept-edits", autoApprove: boolean) {
  if (autoApprove) return prompt;
  return `${prompt}\n\n${mode === "plan" ? AGY_READ_ONLY : AGY_NO_COMMANDS}`;
}

function codexRoleEnv(role: RoleConfig, write: boolean, resumedFrom?: string): Record<string, string> {
  return { TRIAD_CODEX_MODEL: role.model, TRIAD_CODEX_EFFORT: role.effort,
    TRIAD_CODEX_AUTO_APPROVE: write && role.autoApprove ? "1" : "0", ...(resumedFrom ? { TRIAD_RESUMED_FROM: resumedFrom } : {}) };
}

/** Starts a new executor job with the configured executor role. */
export async function dispatchExecutor(input: {
  cwd?: string; turnId?: string; summary: string; prompt: string; write: boolean; resumedFrom?: string;
}): Promise<ExecutorResult> {
  const { roles } = readConfig();
  const role = roles!.executor;
  if (role.provider === "codex") {
    // The classic preset keeps the exact original Codex dispatch.
    if (roles!.preset === "classic" && !input.resumedFrom) return dispatchCodexTask(input);
    const write = input.write && role.permission !== "read-only";
    return dispatchCodexTask({ ...input, write, env: codexRoleEnv(role, write, input.resumedFrom) });
  }
  const cwd = normalizeProjectCwd(input.cwd);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, jobId: null, error: `目录不存在：${cwd}` };
  const { mode, autoApprove } = agyMode(role, input.write);
  const result = await dispatchAgyJob(cwd, { summary: input.summary.slice(0, 120), model: agySlug(role.model, role.effort),
    effort: role.effort, mode, autoApprove, prompt: agyPrompt(input.prompt, mode, autoApprove), turnId: input.turnId,
    ...(input.resumedFrom ? { resumedFrom: input.resumedFrom } : {}) });
  if (result.jobId && !input.turnId) scheduleAutoTitle(result.jobId, `${input.summary}\n\n${input.prompt}`, true);
  return result;
}

/** Codex jobs record `--sandbox read-only`, agy jobs `--mode plan`. */
function wasReadOnly(meta: JobMeta): boolean {
  return Array.isArray(meta.args) && meta.args.some(arg => arg === "read-only" || arg === "plan");
}

function readMeta(id: string): JobMeta & Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(jobDir(id), "meta.json"), "utf8"));
}

function writeMeta(id: string, meta: object) {
  const file = path.join(jobDir(id), "meta.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Sends a follow-up to an existing executor job. The job's own provider
 * resumes its session when it can; otherwise (another executor is configured
 * now, or no session was recorded) a new job starts with the previous result
 * as context and records `resumedFrom`.
 */
export async function resumeExecutor(input: {
  jobId: string; cwd?: string; turnId?: string; prompt: string; summary: string; onFinished?: () => void;
}): Promise<ExecutorResult> {
  let meta: JobMeta & Record<string, unknown>;
  try {
    meta = readMeta(input.jobId);
  } catch {
    // Missing jobs keep the original Codex error message.
    return resumeCodexTaskInPlace(input);
  }
  const { roles } = readConfig();
  const role = roles!.executor;
  const provider = providerFor(meta.provider).id;
  if (provider === role.provider && provider === "codex") {
    const env = roles!.preset === "classic" ? undefined : codexRoleEnv(role, !wasReadOnly(meta));
    return resumeCodexTaskInPlace({ ...input, env });
  }
  if (provider === role.provider && provider === "agy") {
    const sessionId = extractAgySessionId(jobLogPath(input.jobId, meta));
    if (sessionId) return resumeAgy(input, meta, role, sessionId);
  }
  return restartWithContext(input, meta);
}

async function resumeAgy(input: { jobId: string; cwd?: string; turnId?: string; prompt: string },
  meta: JobMeta & Record<string, unknown>, role: RoleConfig, sessionId: string): Promise<ExecutorResult> {
  const id = input.jobId;
  const generation = (resumeGenerations.get(id) ?? 0) + 1;
  resumeGenerations.set(id, generation);
  const cwd = normalizeProjectCwd(meta.cwd || input.cwd);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, jobId: null, error: "目录不存在：" + cwd };
  const interrupted = (meta.status === "running" || meta.status === "starting") && isPidAlive(meta.pid);
  const outputPath = path.join(jobDir(id), "output.txt");
  if (meta.status === "completed" && fs.existsSync(outputPath)) {
    const markdown = fs.readFileSync(outputPath, "utf8").trim();
    const replyId = meta.studioResumeId || id;
    const history = Array.isArray(meta.studioReplies) ? meta.studioReplies : [];
    if (markdown && !history.some(item => item.id === replyId)) {
      meta.studioReplies = [...history, { id: replyId, markdown, ts: meta.finishedAt || fs.statSync(outputPath).mtime.toISOString() }];
    }
  }
  // "starting" tells the old worker its turn is over, so it does not overwrite this status when it exits.
  const phase = interrupted ? "interrupted & resuming" : "resuming session";
  writeMeta(id, { ...meta, status: "starting", phase });
  if (interrupted) await interruptProcessTree(meta.pid!);
  if (resumeGenerations.get(id) !== generation) return { ok: false, jobId: null, interrupted, resumedSessionId: null, error: "已取消" };
  fs.appendFileSync(jobLogPath(id, meta), JSON.stringify({ event: "triad_resume", ts: new Date().toISOString(), conversationId: sessionId }) + "\n");
  // A resumed job keeps the permission it was started with.
  const startedMode = wasReadOnly(meta) ? "plan" as const : "accept-edits" as const;
  const autoApprove = startedMode === "accept-edits" && role.autoApprove;
  const result = await dispatchAgyJob(cwd, { summary: String(meta.summary ?? ""), model: agySlug(role.model, role.effort),
    effort: role.effort, mode: startedMode, autoApprove, prompt: agyPrompt(input.prompt, startedMode, autoApprove), turnId: input.turnId,
    resume: { jobId: id, conversationId: sessionId, resumeId: input.turnId || String(Date.now()), phase } });
  if (!result.ok) {
    writeMeta(id, { ...readMeta(id), status: "failed", phase: "resume spawn error", finishedAt: new Date().toISOString() });
    return { ok: false, jobId: null, interrupted, resumedSessionId: null, error: result.error };
  }
  return { ok: true, jobId: id, interrupted, resumedSessionId: sessionId };
}

async function restartWithContext(input: { jobId: string; cwd?: string; turnId?: string; prompt: string; summary: string },
  meta: JobMeta & Record<string, unknown>): Promise<ExecutorResult> {
  const id = input.jobId;
  const interrupted = (meta.status === "running" || meta.status === "starting") && isPidAlive(meta.pid);
  if (interrupted) await cancelJob(id);
  const outputPath = path.join(jobDir(id), "output.txt");
  const previous = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").trim() : "";
  const provider = providerFor(meta.provider).id;
  const prompt = [input.prompt, `# 上一个执行任务（${provider}，${meta.summary ?? id}）的结果，仅供参考`,
    previous.slice(-12000) || "（没有记录到结果）"].join("\n\n");
  const result = await dispatchExecutor({ cwd: meta.cwd || input.cwd, turnId: input.turnId,
    summary: String(meta.summary || input.summary), prompt, write: !wasReadOnly(meta),
    resumedFrom: id });
  return { ...result, interrupted, resumedSessionId: null, ...(result.ok ? { resumedFrom: id } : {}) };
}
