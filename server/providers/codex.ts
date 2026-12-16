import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { ModelOption } from "../types.js";
import { CODEX_DISPATCH_SCRIPT, CODEX_SHIM_SCRIPT, HOME } from "./paths.js";
import { runProcess, type ProcessResult } from "./process.js";
import type { ProviderAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

export const FALLBACK_CODEX_MODELS: ModelOption[] = [
  { value: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { value: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { value: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { value: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] }
];

function formatSlugLabel(slug: string): string {
  return slug
    .split("-")
    .map((part) => {
      if (part.toLowerCase() === "gpt") return "GPT";
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("-")
    .replace(/^GPT-(\d+(?:\.\d+)?)-/, "GPT-$1 ");
}

function readCodexConfigDefaultModel(): string | null {
  const tomlPath = path.join(HOME, ".codex", "config.toml");
  if (!fs.existsSync(tomlPath)) return null;
  try {
    const content = fs.readFileSync(tomlPath, "utf8");
    const header = content.split(/^\s*\[/m)[0] || content;
    const match = header.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

export function listCodexModels(currentConfigModel: string): { models: ModelOption[]; latest: string | null } {
  const configured = readCodexConfigDefaultModel();
  const bySlug = new Map<string, ModelOption>();

  if (configured) {
    bySlug.set(configured, {
      value: configured,
      label: formatSlugLabel(configured),
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"]
    });
  }

  const cachePath = path.join(HOME, ".codex", "models_cache.json");
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          visibility?: string;
          supported_reasoning_levels?: Array<{ effort?: string } | string>;
        }>;
      };
      for (const item of parsed.models ?? []) {
        const slug = item.slug?.trim();
        if (!slug) continue;
        if (item.visibility === "hide" && slug !== configured) continue;
        const efforts = (item.supported_reasoning_levels ?? [])
          .map((e) => (typeof e === "string" ? e : e?.effort || ""))
          .filter(Boolean);
        const uniqueEfforts = efforts.length ? [...new Set(efforts)] : ["low", "medium", "high", "xhigh", "max"];
        bySlug.set(slug, {
          value: slug,
          label: item.display_name?.trim() || formatSlugLabel(slug),
          efforts: uniqueEfforts
        });
      }
    } catch { /* fallback below */ }
  }

  if (currentConfigModel && !bySlug.has(currentConfigModel)) {
    bySlug.set(currentConfigModel, {
      value: currentConfigModel,
      label: formatSlugLabel(currentConfigModel),
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"]
    });
  }

  const list = bySlug.size > 0 ? [...bySlug.values()] : FALLBACK_CODEX_MODELS;
  const versionScore = (slug: string) => {
    const m = slug.match(/gpt-(\d+)(?:\.(\d+))?/i);
    if (!m) return 0;
    return Number(m[1]) * 100 + Number(m[2] ?? 0);
  };
  list.sort((a, b) => {
    if (a.value === configured && b.value !== configured) return -1;
    if (b.value === configured && a.value !== configured) return 1;
    const diff = versionScore(b.value) - versionScore(a.value);
    if (diff !== 0) return diff;
    return a.value.localeCompare(b.value);
  });

  return { models: list, latest: configured || list[0]?.value || null };
}

export async function codexVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CODEX_SHIM_SCRIPT, "--version"], { timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function dispatchCodexJob(input: {
  cwd: string;
  domain: string;
  summary: string;
  prompt: string;
  write: boolean;
  turnId?: string;
  /** Extra variables for codex-dispatch.mjs and the shim, e.g. executor role overrides. */
  env?: Record<string, string>;
}): Promise<{ ok: boolean; jobId: string | null; output: string; error?: string }> {
  const args = [
    CODEX_DISPATCH_SCRIPT,
    "--domain",
    input.domain,
    "--summary",
    input.summary,
    "task",
    ...(input.write ? ["--write"] : []),
    "--background",
    input.prompt
  ];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: input.cwd,
      env: { ...process.env, TRIAD_STUDIO_TURN: input.turnId, TRIAD_STUDIO_CODEX: input.write ? "task" : "read-only", ...input.env },
      timeout: 30000
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const match = combined.match(/Job ID:\s*([A-Za-z0-9_.-]+)/);
    return { ok: Boolean(match), jobId: match ? match[1] : null, output: combined, ...(!match ? { error: "Codex 未返回任务标识" } : {}) };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      jobId: null,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim(),
      error: e.message || String(err)
    };
  }
}

/** Continues a Codex session in the background, appending its output to the job log. */
export function spawnCodexResume(input: {
  cwd: string;
  logPath: string;
  outputPath: string;
  sessionId: string;
  prompt: string;
  readOnly: boolean;
  turnId?: string;
  env?: Record<string, string>;
}): ChildProcess {
  const args = [CODEX_SHIM_SCRIPT, "exec", "resume", "--skip-git-repo-check", "-o", input.outputPath, input.sessionId, input.prompt];
  const outFd = fs.openSync(input.logPath, "a");
  const child = spawn(process.execPath, args, {
    cwd: input.cwd,
    stdio: ["ignore", outFd, outFd],
    env: { ...process.env, TRIAD_STUDIO_TURN: input.turnId, TRIAD_STUDIO_CODEX: input.readOnly ? "read-only" : "task", ...input.env }
  });
  fs.closeSync(outFd);
  return child;
}

export function resolveCodexBin(): string {
  return process.env.CODEX_BIN || "codex";
}

/**
 * One read-only, ephemeral Codex turn. When `schema` is given the final
 * message must match it.
 * Calls the CLI directly rather than through codex-exec-shim.mjs, so the
 * executor's permission switches and model choice never apply here.
 * Resolves with the final message as stdout.
 */
export async function runCodexOnce(input: {
  model: string;
  effort: string;
  prompt: string;
  schema?: object;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<ProcessResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triad-codex-"));
  try {
    const schemaPath = path.join(dir, "schema.json");
    const outputPath = path.join(dir, "output.txt");
    if (input.schema) fs.writeFileSync(schemaPath, JSON.stringify(input.schema), "utf8");
    const args = ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
      "-m", input.model, "-c", `model_reasoning_effort="${input.effort}"`,
      ...(input.schema ? ["--output-schema", schemaPath] : []), "-o", outputPath, "-"];
    const result = await runProcess(resolveCodexBin(), args, { cwd: input.cwd, env: input.env, timeoutMs: input.timeoutMs, input: input.prompt });
    if (result.spawnError !== undefined || result.code !== 0) return result;
    const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
    return { ...result, stdout: output };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function extractCodexSessionId(logPath: string): string | null {
  if (!fs.existsSync(logPath)) return null;
  const content = fs.readFileSync(logPath, "utf8");
  // Only trust the original CLI banner, never pasted log excerpts or a
  // project-wide "last session" which may belong to a parallel conversation.
  return content.split(/^user\r?$/m, 1)[0].match(/^session id:[ \t]*([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\s*$/im)?.[1] ?? null;
}

export const codexAdapter: ProviderAdapter = {
  id: "codex",
  logFile: "codex.log",
  supportsResume: true,
  extractSessionId: extractCodexSessionId
};
