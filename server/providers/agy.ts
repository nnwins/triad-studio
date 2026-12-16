import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { ModelOption } from "../types.js";
import { AGY_DISPATCH_SCRIPT, CLAUDE_ADVISOR_SCRIPT, HOME } from "./paths.js";
import { runProcess, type ProcessResult } from "./process.js";
import type { ProviderAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];

export const FALLBACK_GEMINI_MODELS: ModelOption[] = [
  { value: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { value: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh", "max"] }
];

export const FALLBACK_CLAUDE_MODELS: ModelOption[] = [
  { value: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] }
];

export function resolveAgyBin(): string {
  return process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)
    ? process.env.AGY_BIN
    : fs.existsSync(path.join(HOME, ".local", "bin", "agy"))
      ? path.join(HOME, ".local", "bin", "agy")
      : "agy";
}

export interface AgyPrintRequest {
  model: string;
  effort?: string;
  mode: "plan" | "accept-edits" | "auto";
  skipPermissions?: boolean;
  disableSlashCommands?: boolean;
  prompt: string;
}

export function agyPrintArgs(req: AgyPrintRequest): string[] {
  const args = ["--model", req.model];
  if (req.effort) args.push("--effort", req.effort);
  args.push("--mode", req.mode);
  if (req.skipPermissions) args.push("--dangerously-skip-permissions");
  if (req.disableSlashCommands) args.push("--disable-slash-commands");
  args.push("-p", req.prompt);
  return args;
}

/** agy model slugs carry the effort; carbon tops out at high and Gemini maps max to xhigh. */
export function agySlug(model: string, effort: string): string {
  const slugEffort = model === "gemini-4-carbon" && (effort === "xhigh" || effort === "max")
    ? "high"
    : effort === "max" && model.startsWith("gemini-") ? "xhigh" : effort;
  return `${model}-${slugEffort}`;
}

export function runAgyPrint(req: AgyPrintRequest, options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ProcessResult> {
  return runProcess(resolveAgyBin(), agyPrintArgs(req), options);
}

/** Claude consultations keep going through claude-advisor.mjs for its quota guard and report format. */
export function runAdvisorConsult(input: {
  cwd: string;
  reason: string;
  summary: string;
  prompt: string;
  heavy?: boolean;
  turnId?: string;
  /** Advisor role outside the classic preset: its model and effort, always read-only. */
  role?: { model: string; effort: string };
}): Promise<ProcessResult> {
  const args = [CLAUDE_ADVISOR_SCRIPT, "--reason", input.reason, "--summary", input.summary, "--cwd", input.cwd, "--prompt", input.prompt];
  if (input.role) args.push("--model", input.heavy ? `${input.role.model}-high` : agySlug(input.role.model, input.role.effort));
  else if (input.heavy) args.push("--heavy");
  // Studio uses the selected model regardless of the local quota estimate.
  args.push("--force");
  const roleEnv = input.role ? { TRIAD_ADVISOR_EFFORT: input.heavy ? "high" : input.role.effort, TRIAD_ADVISOR_READ_ONLY: "1" } : {};
  return runProcess(process.execPath, args, {
    cwd: input.cwd,
    env: { ...process.env, TRIAD_STUDIO_TURN: input.turnId, TRIAD_STUDIO_CONSULT: "1", ...roleEnv }
  });
}

export interface AgyJobSpec {
  summary: string;
  /** Model slug including the effort, see agySlug. */
  model: string;
  effort: string;
  mode: "plan" | "accept-edits";
  autoApprove: boolean;
  prompt: string;
  turnId?: string;
  resumedFrom?: string;
  resume?: { jobId: string; conversationId: string; resumeId: string; phase: string };
}

/** Starts (or continues) an agy executor job through the detached agy-dispatch.mjs worker. */
export async function dispatchAgyJob(cwd: string, spec: AgyJobSpec): Promise<{ ok: boolean; jobId: string | null; output: string; error?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [AGY_DISPATCH_SCRIPT, "--spec", JSON.stringify(spec)], {
      cwd, env: { ...process.env, TRIAD_STUDIO_TURN: spec.turnId }, timeout: 30000
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const match = combined.match(/Job ID:\s*([A-Za-z0-9_.-]+)/);
    return { ok: Boolean(match), jobId: match ? match[1] : null, output: combined, ...(!match ? { error: "执行者未返回任务标识" } : {}) };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, jobId: null, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim(), error: e.message || String(err) };
  }
}

/** The conversation ID from the first init event of an agy stream-json log. */
export function extractAgySessionId(logPath: string): string | null {
  if (!fs.existsSync(logPath)) return null;
  for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
    if (!line.includes('"init"')) continue;
    try {
      const event = JSON.parse(line) as { event?: unknown; conversation_id?: unknown; init?: { conversation_id?: unknown } };
      if (event.event !== "init") continue;
      const value = event.conversation_id ?? event.init?.conversation_id;
      if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value)) return value;
    } catch { /* partial line */ }
  }
  return null;
}

export async function listAgyModels(): Promise<{ gemini: ModelOption[]; claude: ModelOption[] } | null> {
  try {
    const { stdout } = await execFileAsync(resolveAgyBin(), ["models"], { timeout: 15000 });
    const clean = stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "\n");
    const geminiMap = new Map<string, { label: string; efforts: Set<string> }>();
    const claudeMap = new Map<string, { label: string; efforts: Set<string> }>();

    for (const rawLine of clean.split("\n")) {
      const line = rawLine.trim();
      const match = line.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/);
      if (!match) continue;
      const slug = match[1];
      const display = match[2].trim();
      const effortMatch = slug.match(/^(.+)-(low|medium|high|xhigh|max)$/);
      if (!effortMatch) continue;
      const base = effortMatch[1];
      const effort = effortMatch[2];
      const cleanLabel = display.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim();

      const targetMap = base.startsWith("gemini-") ? geminiMap : base.startsWith("claude-") ? claudeMap : null;
      if (!targetMap) continue;
      const existing = targetMap.get(base) ?? { label: cleanLabel || base, efforts: new Set<string>() };
      existing.efforts.add(effort);
      targetMap.set(base, existing);
    }

    const toOptions = (map: Map<string, { label: string; efforts: Set<string> }>, includeMax: boolean): ModelOption[] =>
      [...map.entries()].map(([value, info]) => {
        if (includeMax && info.efforts.has("xhigh")) info.efforts.add("max");
        const efforts = [...info.efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
        return { value, label: info.label, efforts };
      });

    const gemini = toOptions(geminiMap, true);
    const claude = toOptions(claudeMap, false);
    if (gemini.length === 0 && claude.length === 0) return null;
    return {
      gemini: gemini.length ? gemini : FALLBACK_GEMINI_MODELS,
      claude: claude.length ? claude : FALLBACK_CLAUDE_MODELS
    };
  } catch {
    return null;
  }
}

export const agyAdapter: ProviderAdapter = {
  id: "agy",
  logFile: "agy.log",
  // `--conversation <id>` continues a print-mode conversation with its context.
  supportsResume: true,
  extractSessionId: extractAgySessionId
};
