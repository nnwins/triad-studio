import { groupThreads } from "./threads.js";
import { listChats, readChat, updateChat } from "./chats.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { ActiveRun, LedgerEntry, ModelsCatalog, ProjectSummary, QuotaSnapshot, StudioConfig, StudioSnapshot } from "./types.js";
import { buildDemoConversation, mergeInterventions, parseClaudeConsultConversation, type AttachmentRef, type InterventionRecord, type ParsedConversation } from "./streamParser.js";
import { FALLBACK_CLAUDE_MODELS, FALLBACK_GEMINI_MODELS, listAgyModels, runAdvisorConsult, runAgyPrint } from "./providers/agy.js";
import { codexVersion, dispatchCodexJob, extractCodexSessionId, listCodexModels, spawnCodexResume } from "./providers/codex.js";
import { CLAUDE_ADVISOR_SCRIPT, CODEX_DISPATCH_SCRIPT, HOME, RUNTIME_DIR } from "./providers/paths.js";
import { cancelJob, isPidAlive, interruptProcessTree, jobDir, jobLogPath, JOBS_DIR, listJobs, resumeGenerations, type JobMeta } from "./jobs/store.js";
import { parseJobConversation } from "./jobs/parse.js";
import { agentOfModel, classicRoles, classicToLegacy, codexLeadRoles, resolveRoles, slotAgents, type RolesConfig, type SlotAgents } from "./roles/config.js";
import { plan, type PlannerDecision } from "./roles/planner.js";

const execFileAsync = promisify(execFile);

export const TRI_BODY_DIR = path.join(HOME, ".triad-studio");
export const CONFIG_PATH = path.join(TRI_BODY_DIR, "config.json");
export const EVENTS_PATH = path.join(TRI_BODY_DIR, "events.jsonl");
export const ACTIVE_PATH = path.join(TRI_BODY_DIR, "active.json");
export const PROJECTS_PATH = path.join(TRI_BODY_DIR, "projects.json");
export const TITLES_PATH = path.join(TRI_BODY_DIR, "titles.json");
export const CONSULTS_DIR = path.join(TRI_BODY_DIR, "consults");
export const INTERVENTIONS_DIR = path.join(TRI_BODY_DIR, "interventions");
export const ATTACHMENTS_DIR = path.join(TRI_BODY_DIR, "attachments");
export const CODEX_JOBS_DIR = JOBS_DIR;
const QUOTA_SCRIPT = path.join(RUNTIME_DIR, "scripts", "quota-check.mjs");
const POLICY_PATH = path.join(RUNTIME_DIR, "rules", "AGENTS.md");

const DEFAULT_CONFIG: StudioConfig = {
  permissions: {
    fullAccess: false,
    geminiTurbo: false,
    codexAutoApprove: false
  },
  gemini: {
    model: "gemini-4-neon",
    effort: "high"
  },
  claude: {
    model: "claude-opus-5-5",
    effort: "medium",
    defaultModel: "claude-opus-5-5-medium",
    heavyModel: "claude-opus-5-5-high",
    fallbackModel: "claude-sonnet-5-5-medium",
    warnThresholdPercent: 35,
    blockThresholdPercent: 15,
    maxTimeoutSeconds: 180
  },
  codex: {
    model: "gpt-6.3-astra",
    effort: "xhigh"
  },
  quotaCacheTtlSeconds: 90,
  studioPort: 4325,
  observatoryUrl: "http://127.0.0.1:4320"
};

function withRoles(config: StudioConfig, rawRoles: unknown): StudioConfig {
  const { roles, warning } = resolveRoles(rawRoles, config);
  const { rolesWarning: _ignored, ...rest } = config;
  return { ...rest, roles, ...(warning ? { rolesWarning: warning } : {}) };
}

function readRawRoles(): unknown {
  try {
    return (JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as { roles?: unknown }).roles;
  } catch {
    return undefined;
  }
}

export function readConfig(): StudioConfig {
  fs.mkdirSync(TRI_BODY_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(CONFIG_PATH)) {
    // New installations start with codex-lead. Existing configs without roles stay classic.
    const roles = codexLeadRoles(DEFAULT_CONFIG);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...DEFAULT_CONFIG, roles }, null, 2) + "\n", "utf8");
    return withRoles(structuredClone(DEFAULT_CONFIG), roles);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const merged: StudioConfig = {
      ...DEFAULT_CONFIG,
      ...raw,
      permissions: {
        ...DEFAULT_CONFIG.permissions,
        ...(raw.permissions ?? {})
      },
      gemini: {
        ...DEFAULT_CONFIG.gemini,
        ...(raw.gemini ?? {})
      },
      claude: {
        ...DEFAULT_CONFIG.claude,
        ...(raw.claude ?? {})
      },
      codex: {
        ...DEFAULT_CONFIG.codex,
        ...(raw.codex ?? {})
      }
    };
    return withRoles(merged, raw.roles);
  } catch {
    return withRoles(structuredClone(DEFAULT_CONFIG), undefined);
  }
}

type RolesInput = Partial<Omit<RolesConfig, "planner" | "advisor" | "executor">> & {
  planner?: Partial<RolesConfig["planner"]>;
  advisor?: Partial<RolesConfig["advisor"]>;
  executor?: Partial<RolesConfig["executor"]>;
};

export class ConfigError extends Error {}

export function saveConfig(input: Partial<Omit<StudioConfig, "roles">> & { roles?: RolesInput }): StudioConfig {
  const current = readConfig();
  const requestedRoles = input.roles;
  const preset = requestedRoles?.preset ?? current.roles!.preset;
  // Classic roles are edited through the per-agent fields, so apply them there first.
  let legacyInput = input;
  if (requestedRoles && preset === "classic") {
    const base = classicRoles(current);
    const merged = {
      ...base,
      planner: { ...base.planner, ...requestedRoles.planner, fallback: { ...base.planner.fallback, ...requestedRoles.planner?.fallback } },
      advisor: { ...base.advisor, ...requestedRoles.advisor },
      executor: { ...base.executor, ...requestedRoles.executor }
    } as RolesConfig;
    const legacy = classicToLegacy(merged);
    legacyInput = {
      ...input,
      gemini: { ...legacy.gemini, ...input.gemini },
      claude: { ...current.claude, ...legacy.claude, ...input.claude },
      codex: { ...legacy.codex, ...input.codex },
      permissions: { ...current.permissions, ...legacy.permissions, ...input.permissions }
    };
  }
  const next = saveLegacyFields(current, legacyInput);

  let storedRoles: unknown;
  if (!requestedRoles) {
    // Keep stored roles that could not be used, so the user can still fix them.
    storedRoles = current.rolesWarning ? readRawRoles() : current.roles!.preset === "classic"
      ? classicRoles(next, current.roles!.planner.fallback.enabled) : current.roles;
  } else if (preset === "classic") {
    storedRoles = classicRoles(next, requestedRoles.planner?.fallback?.enabled ?? current.roles!.planner.fallback.enabled);
  } else {
    const base = preset === current.roles!.preset && !current.rolesWarning ? current.roles! : codexLeadRoles(next);
    const candidate = {
      preset,
      planner: { ...base.planner, ...requestedRoles.planner, fallback: { ...base.planner.fallback, ...requestedRoles.planner?.fallback } },
      advisor: { ...base.advisor, ...requestedRoles.advisor },
      executor: { ...base.executor, ...requestedRoles.executor }
    };
    const { roles, warning } = resolveRoles(candidate, next);
    if (warning) throw new ConfigError(warning);
    storedRoles = roles;
  }

  const stored = { ...next, roles: storedRoles };
  fs.mkdirSync(TRI_BODY_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, CONFIG_PATH);
  return withRoles(next, storedRoles);
}

function saveLegacyFields(current: StudioConfig, input: Partial<Omit<StudioConfig, "roles">>): StudioConfig {
  // Older installations used one override for all three agents.
  const previous = current.permissions;
  const requested = input.permissions;
  const flag = (next: unknown, fallback: boolean) => typeof next === "boolean" ? next : fallback;
  const geminiTurbo = flag(requested?.geminiTurbo, previous.fullAccess || previous.geminiTurbo);
  const claudeAutoApprove = flag(requested?.claudeAutoApprove, previous.claudeAutoApprove ?? previous.fullAccess);
  const codexReadOnly = flag(requested?.codexReadOnly, previous.codexReadOnly === true);
  const codexAutoApprove = !codexReadOnly && flag(requested?.codexAutoApprove, previous.fullAccess || previous.codexAutoApprove);

  const geminiModel = input.gemini?.model?.trim() || current.gemini.model;
  const geminiEffort = input.gemini?.effort?.trim() || current.gemini.effort;
  const claudeModel = input.claude?.model?.trim() || current.claude.model;
  const claudeEffort = input.claude?.effort?.trim() || current.claude.effort;
  const codexModel = input.codex?.model?.trim() || current.codex.model;
  const codexEffort = input.codex?.effort?.trim() || current.codex.effort;

  const { roles: _roles, rolesWarning: _warning, ...base } = current;
  const next: StudioConfig = {
    ...base,
    permissions: {
      fullAccess: geminiTurbo && claudeAutoApprove && codexAutoApprove,
      geminiTurbo, claudeAutoApprove, codexAutoApprove, codexReadOnly
    },
    gemini: {
      model: geminiModel,
      effort: geminiEffort
    },
    claude: {
      ...current.claude,
      model: claudeModel,
      effort: claudeEffort,
      defaultModel: `${claudeModel}-${claudeEffort}`,
      heavyModel: `${claudeModel}-high`
    },
    codex: {
      model: codexModel,
      effort: codexEffort
    },
    studioPort: current.studioPort,
    observatoryUrl: typeof input.observatoryUrl === "string" && input.observatoryUrl.trim()
      ? input.observatoryUrl.trim()
      : current.observatoryUrl
  };

  return next;
}

let cachedModelsCatalog: ModelsCatalog | null = null;
let cachedModelsAt = 0;

export async function collectModelsCatalog(force = false): Promise<ModelsCatalog> {
  const now = Date.now();
  if (!force && cachedModelsCatalog && now - cachedModelsAt < 5 * 60 * 1000) {
    // Always pick up fresh Codex config.toml / models_cache.json changes instantaneously.
    const codexFresh = listCodexModels(readConfig().codex.model);
    return {
      ...cachedModelsCatalog,
      codex: codexFresh.models,
      latestCodexModel: codexFresh.latest
    };
  }

  const codexCliVersion = await codexVersion();
  const codexFresh = listCodexModels(readConfig().codex.model);
  const agyLive = await listAgyModels();

  const catalog: ModelsCatalog = {
    fetchedAt: new Date().toISOString(),
    codexCliVersion,
    latestCodexModel: codexFresh.latest,
    gemini: agyLive?.gemini ?? cachedModelsCatalog?.gemini ?? FALLBACK_GEMINI_MODELS,
    claude: agyLive?.claude ?? cachedModelsCatalog?.claude ?? FALLBACK_CLAUDE_MODELS,
    codex: codexFresh.models
  };
  cachedModelsCatalog = catalog;
  cachedModelsAt = Date.now();
  return catalog;
}

let inFlightQuota: Promise<QuotaSnapshot> | null = null;
let lastQuota: QuotaSnapshot | null = null;

function fallbackQuota(config: StudioConfig, error: string): QuotaSnapshot {
  return {
    sampledAt: new Date().toISOString(),
    fromCache: false,
    gemini: { ok: false, fiveHourRemaining: null, fiveHourResetsAt: null, weeklyRemaining: null, weeklyResetsAt: null, error },
    claude: {
      ok: false,
      fiveHourRemaining: null,
      fiveHourResetsAt: null,
      weeklyRemaining: null,
      weeklyResetsAt: null,
      effectiveRemaining: null,
      guardState: "unknown",
      warnThresholdPercent: config.claude.warnThresholdPercent,
      blockThresholdPercent: config.claude.blockThresholdPercent,
      error
    },
    codex: {
      ok: false,
      remainingPercent: null,
      usedPercent: null,
      windowMinutes: null,
      resetsAt: null,
      secondaryRemainingPercent: null,
      secondaryWindowMinutes: null,
      planType: null,
      creditsBalance: null,
      sampledAt: null,
      sourceFile: null,
      error
    }
  };
}

export async function collectQuota(force = false): Promise<QuotaSnapshot> {
  if (inFlightQuota && !force) return inFlightQuota;

  const task = (async () => {
    const config = readConfig();
    if (!fs.existsSync(QUOTA_SCRIPT)) {
      return fallbackQuota(config, "quota-check.mjs not found");
    }
    try {
      const args = [QUOTA_SCRIPT, "--json"];
      if (force) args.push("--force");
      const { stdout } = await execFileAsync(process.execPath, args, { timeout: 30000 });
      const parsed = JSON.parse(stdout) as QuotaSnapshot;
      lastQuota = parsed;
      return parsed;
    } catch (err) {
      if (lastQuota) return { ...lastQuota, fromCache: true };
      return fallbackQuota(config, err instanceof Error ? err.message : String(err));
    } finally {
      inFlightQuota = null;
    }
  })();

  inFlightQuota = task;
  return task;
}

export function normalizeProjectCwd(rawCwd: string | undefined): string {
  const trimmed = (rawCwd || "").trim();
  if (!trimmed) return path.join(HOME, "Documents", "triad-studio");
  if (trimmed === "~") return HOME;
  if (trimmed.startsWith("~/")) return path.join(HOME, trimmed.slice(2));
  return path.resolve(trimmed);
}

function projectIdFromCwd(cwd: string): string {
  return Buffer.from(cwd, "utf8").toString("base64url");
}

function projectNameFromCwd(cwd: string): string {
  const base = path.basename(cwd);
  return base || cwd;
}

interface StoredProject {
  cwd: string;
  name?: string;
}

export function readCustomProjects(): StoredProject[] {
  if (!fs.existsSync(PROJECTS_PATH)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(PROJECTS_PATH, "utf8"));
    return Array.isArray(raw) ? raw.filter((p) => typeof p?.cwd === "string") : [];
  } catch {
    return [];
  }
}

export function addCustomProject(cwdInput: string, nameInput?: string): { ok: boolean; project?: StoredProject; error?: string } {
  const normalized = normalizeProjectCwd(cwdInput);
  if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) {
    return { ok: false, error: `目录不存在：${normalized}` };
  }
  const existing = readCustomProjects();
  const name = nameInput?.trim() || projectNameFromCwd(normalized);
  const next = existing.filter((p) => normalizeProjectCwd(p.cwd) !== normalized);
  next.unshift({ cwd: normalized, name });
  fs.mkdirSync(TRI_BODY_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${PROJECTS_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, PROJECTS_PATH);
  return { ok: true, project: { cwd: normalized, name } };
}

export function removeCustomProject(projectId: string): boolean {
  const existing = readCustomProjects();
  const next = existing.filter((p) => projectIdFromCwd(normalizeProjectCwd(p.cwd)) !== projectId);
  if (next.length === existing.length) return false;
  fs.writeFileSync(PROJECTS_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
  return true;
}

function enrichEntryProject(entry: Omit<LedgerEntry, "needsHuman" | "projectId" | "projectName">): LedgerEntry {
  const normCwd = normalizeProjectCwd(entry.cwd);
  return {
    ...entry,
    cwd: normCwd,
    projectId: projectIdFromCwd(normCwd),
    projectName: projectNameFromCwd(normCwd),
    needsHuman: entry.status === "blocked" || entry.status === "failed"
  };
}
function readCodexJobs(slots: SlotAgents): { active: ActiveRun[]; entries: LedgerEntry[] } {
  const active: ActiveRun[] = [];
  const entries: LedgerEntry[] = [];
  for (const { dirName, metaPath, meta } of listJobs()) {
    try {
      const id = meta.id || dirName;
      const startedAt = meta.startedAt || meta.createdAt || new Date(fs.statSync(metaPath).mtimeMs).toISOString();
      const finishedAt = meta.finishedAt;
      let status: LedgerEntry["status"] = "completed";

      if (meta.status === "running" || meta.status === "starting") {
        status = isPidAlive(meta.pid) || (meta.status === "starting" && Date.now() - Date.parse(startedAt) < 10000)
          ? "running" : "failed";
      } else if (meta.status === "failed") {
        status = "failed";
      } else if (meta.status === "cancelled") {
        status = "cancelled";
      } else {
        status = "completed";
      }

      const durationMs =
        finishedAt && startedAt
          ? Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime())
          : null;

      const summary = meta.summary?.trim() || `${meta.kind ?? "task"} (${path.basename(meta.cwd || "") || "workspace"})`;
      // Jobs keep the executor channel; the agent shown is whoever actually ran it.
      const agent = meta.provider === "agy" ? agentOfModel(meta.model, "gemini") : "codex";
      const needsReview = meta.phase === "needs review" || (Array.isArray(meta.deniedActions) && meta.deniedActions.length > 0);

      if (status === "running") {
        active.push({
          id, studioTurnId: meta.studioTurnId,
          agent,
          from: slots.gemini,
          to: agent,
          domain: "coding",
          model: meta.model || "codex-pro",
          summary,
          cwd: meta.cwd || "",
          startedAt,
          source: "codex-job",
          role: "executor"
        });
      }

      entries.push(
        enrichEntryProject({
          id, studioTurnId: meta.studioTurnId,
          timestamp: startedAt,
          from: slots.gemini,
          to: agent,
          channel: "codex",
          agent, role: "executor",
          ...(needsReview ? { needsReview } : {}),
          domain: meta.kind === "review" || meta.kind === "adversarial-review" ? "review" : "coding",
          kind: meta.kind || "task",
          model: meta.model || "codex-pro",
          status,
          summary,
          cwd: meta.cwd || "",
          durationMs,
          quotaRemaining: null,
          guardNote: null,
          detailSource: { type: "codex-job", id }
        })
      );
    } catch {
      // Skip unreadable job metadata
    }
  }
  return { active, entries };
}

function readTriBodyActive(): ActiveRun[] {
  if (!fs.existsSync(ACTIVE_PATH)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => !item.pid || isPidAlive(item.pid))
      .map((item) => ({
        id: String(item.id), studioTurnId: item.studioTurnId,
        agent: item.agent === "claude" ? "claude" : item.agent === "gemini" ? "gemini" : "codex",
        from: item.from || "gemini",
        to: item.to || item.agent || "codex",
        domain: item.domain || "general",
        model: item.model || "",
        summary: item.summary || "运行中任务",
        cwd: item.cwd || "",
        startedAt: item.startedAt || new Date().toISOString(),
        source: "tri-body-active" as const
      }));
  } catch {
    return [];
  }
}

interface RawTriEvent {
  studioTurnId?: string;
  id: string;
  refId?: string;
  jobId?: string;
  timestamp: string;
  type: string;
  from?: "gemini" | "codex" | "claude";
  to?: "gemini" | "codex" | "claude";
  domain?: string;
  kind?: string;
  model?: string;
  status?: LedgerEntry["status"];
  summary?: string;
  cwd?: string;
  durationMs?: number;
  quotaRemaining?: number | null;
  guardNote?: string;
  detail?: string;
  reportPath?: string;
}

function readTriBodyEvents(): LedgerEntry[] {
  if (!fs.existsSync(EVENTS_PATH)) return [];
  const lines = fs.readFileSync(EVENTS_PATH, "utf8").split("\n").filter(Boolean);
  const byKey = new Map<string, LedgerEntry>();

  for (const line of lines) {
    try {
      const ev = JSON.parse(line) as RawTriEvent;
      if (ev.type === "quota_snapshot") continue;
      const key = ev.jobId || ev.refId || ev.id;
      const existing = byKey.get(key);
      const to = ev.to ?? existing?.to ?? "codex";

      const next = enrichEntryProject({
        id: key, studioTurnId: ev.studioTurnId ?? existing?.studioTurnId,
        timestamp: ev.timestamp || existing?.timestamp || new Date().toISOString(),
        from: ev.from || "gemini",
        to,
        channel: to,
        domain: ev.domain || existing?.domain || (to === "claude" ? "aesthetic" : "coding"),
        kind: ev.kind || (to === "claude" ? "consult" : "task"),
        model: ev.model || existing?.model || (to === "gemini" ? "Gemini" : to === "claude" ? "claude-opus-5-5-medium" : "codex-pro"),
        status: ev.status || existing?.status || "completed",
        summary: ev.summary || existing?.summary || key,
        cwd: ev.cwd || existing?.cwd || "",
        durationMs: typeof ev.durationMs === "number" ? ev.durationMs : existing?.durationMs ?? null,
        quotaRemaining: typeof ev.quotaRemaining === "number" ? ev.quotaRemaining : existing?.quotaRemaining ?? null,
        guardNote: ev.guardNote || ev.detail || existing?.guardNote || null,
        detailSource: ev.reportPath
          ? { type: "consult", id: key, path: ev.reportPath }
          : ev.jobId
            ? { type: "codex-job", id: ev.jobId }
            : { type: "event", id: key }
      });

      byKey.set(key, next);
    } catch {
      // Ignore malformed line
    }
  }
  return Array.from(byKey.values());
}

let autoTitleListener: (() => void) | null = null;
const attemptedTitleIds = new Set<string>();
const queuedTitleIds = new Set<string>();
const titleQueue: Array<{ id: string; sourceText: string }> = [];
let titleWorkerRunning = false;

export function setAutoTitleListener(listener: () => void): void {
  autoTitleListener = listener;
}

export function readSavedTitles(): Record<string, string> {
  if (!fs.existsSync(TITLES_PATH)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(TITLES_PATH, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function saveTaskTitle(id: string, title: string): void {
  const clean = title.trim();
  if (!clean) return;
  fs.mkdirSync(TRI_BODY_DIR, { recursive: true, mode: 0o700 });
  const current = readSavedTitles();
  current[id] = clean;
  const tmp = `${TITLES_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, TITLES_PATH);
}

function visualTitleLength(text: string): number {
  let len = 0;
  for (const ch of text) {
    len += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1 : 0.5;
  }
  return len;
}

function needsShortTitle(summary: string): boolean {
  const s = summary.trim();
  if (!s) return true;
  if (visualTitleLength(s) > 13) return true;
  if (/[…\n]|\.\.\.$|^\s*(你是|请你|帮我|#|\d+\.)/u.test(s)) return true;
  return false;
}

function extractTitleSourceText(id: string, fallbackSummary: string, type: "codex-job" | "consult" | "event"): string {
  try {
    if (type === "codex-job") {
      const metaPath = path.join(CODEX_JOBS_DIR, id, "meta.json");
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { args?: string[]; summary?: string };
        if (Array.isArray(meta.args)) {
          // Find the longest prompt-like argument (skipping short flags and paths).
          const candidate = [...meta.args]
            .reverse()
            .find((a) => typeof a === "string" && a.length > 20 && !a.startsWith("-") && !path.isAbsolute(a));
          if (candidate) return `${fallbackSummary}\n\n${candidate.slice(0, 1200)}`;
        }
      }
    } else if (type === "consult") {
      const reportPath = path.join(CONSULTS_DIR, `${id}.md`);
      if (fs.existsSync(reportPath)) {
        const raw = fs.readFileSync(reportPath, "utf8");
        const promptPart = raw.split("## 咨询内容")[1]?.split("## Advisor Output")[0] || raw.slice(0, 1200);
        return `${fallbackSummary}\n\n${promptPart.trim().slice(0, 1200)}`;
      }
    }
  } catch { /* fallback to summary */ }
  return fallbackSummary;
}

function sanitizeGeneratedTitle(raw: string): string | null {
  const firstLine = raw
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("```"));
  if (!firstLine) return null;
  const cleaned = firstLine
    .replace(/^[-*#>\s\d.、:：]+/, "")
    .replace(/^[「『“"'`【\[(《]+/, "")
    .replace(/[」』”"'`】\])》]+$/, "")
    .replace(/[。！？.!?,，;；…]+$/, "")
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 32) return null;
  return cleaned;
}

async function generateShortTitleWithAI(sourceText: string): Promise<string | null> {
  const prompt = [
    "请为下面这条开发/设计任务提炼一个极简中文标题。",
    "硬性要求：",
    "1. 严格控制在 6~12 个汉字以内（英文单词按半字计，总长度不超过 13 字宽），确保在窄侧栏里一行完整显示不被省略号截断；",
    "2. 用简洁动宾短语直击核心目标（例如「统一全局字号与图标」「修复亮色边界与圆角」「接入模型自动刷新」）；",
    "3. 不要调用任何工具，不要带项目名、前缀、引号、书名号、序号、句号或任何解释；",
    "4. 只输出这一行标题本身。",
    "",
    sourceText.slice(0, 1200)
  ].join("\n");

  const result = await runAgyPrint({ model: "gemini-4-carbon-low", effort: "low", mode: "plan", prompt }, { cwd: HOME, timeoutMs: 25000 });
  if (result.spawnError !== undefined || (result.code ?? 1) !== 0) return null;
  return sanitizeGeneratedTitle(result.stdout);
}

async function processTitleQueue(): Promise<void> {
  if (titleWorkerRunning) return;
  titleWorkerRunning = true;
  try {
    while (titleQueue.length > 0) {
      const next = titleQueue.shift()!;
      queuedTitleIds.delete(next.id);
      if (readSavedTitles()[next.id]) continue;
      attemptedTitleIds.add(next.id);
      const shortTitle = await generateShortTitleWithAI(next.sourceText);
      if (shortTitle) {
        saveTaskTitle(next.id, shortTitle);
        autoTitleListener?.();
      }
    }
  } finally {
    titleWorkerRunning = false;
  }
}

export function scheduleAutoTitle(id: string, sourceText: string, force = false): void {
  if (!safeId(id) || id.startsWith("demo-")) return;
  if (!force) {
    const saved = readSavedTitles();
    if (saved[id] || attemptedTitleIds.has(id) || queuedTitleIds.has(id)) return;
  }
  queuedTitleIds.add(id);
  titleQueue.push({ id, sourceText });
  void processTitleQueue();
}

function threadIndex(options: { simActiveRuns?: ActiveRun[]; simLedger?: LedgerEntry[] } = {}) {
  const slots = slotAgents(readConfig().roles);
  const codexData = readCodexJobs(slots);
  const triActive = readTriBodyActive();
  const triEvents = readTriBodyEvents();

  // Merge ledger deduplicated by id (preferring richer codex-job status + tri-body domain/summary)
  const merged = new Map<string, LedgerEntry>();
  for (const job of codexData.entries) {
    merged.set(job.id, job);
  }
  for (const ev of triEvents) {
    const prev = merged.get(ev.id);
    if (prev) {
      merged.set(ev.id, {
        ...prev,
        studioTurnId: prev.studioTurnId ?? ev.studioTurnId,
        domain: ev.domain || prev.domain,
        summary: ev.summary || prev.summary
      });
    } else {
      merged.set(ev.id, ev);
    }
  }
  for (const chat of listChats()) {
    const { id, cwd, timestamp, summary, model, status } = chat;
    merged.set(id, enrichEntryProject({
      id, timestamp, summary, cwd, status, model, kind: "chat", domain: "general",
      from: "gemini", to: "gemini", channel: "gemini", agent: agentOfModel(model, slots.gemini), role: "planner",
      detailSource: { type: "event", id },
      durationMs: status === "running" ? null : Math.max(0, Date.parse(chat.updated) - Date.parse(timestamp)),
      quotaRemaining: null, guardNote: null
    }));
  }
  for (const sim of options.simLedger ?? []) {
    merged.set(sim.id, enrichEntryProject(sim));
  }

  const records = new Map<string, InterventionRecord[]>();
  for (const id of merged.keys()) {
    const turns = readInterventions(id);
    if (turns.length) records.set(id, turns);
  }
  for (const ev of triEvents) {
    if (ev.status === "running" && ev.channel === "claude" && ev.studioTurnId && !triActive.some(a => a.id === ev.id)) {
      const turn = [...records.values()].flat().find(t => t.id === ev.studioTurnId);
      if (turn?.status && turn.status !== "running") ev.status = turn.status;
    }
  }
  const runs = [...codexData.active, ...triActive, ...(options.simActiveRuns ?? [])];
  const grouped = groupThreads(merged, runs, records, (id, reply) => {
    if (!safeId(id)) return false;
    try {
      const report = parseClaudeConsultConversation(path.join(CONSULTS_DIR, id + ".md"), id);
      return report.blocks.some(b => b.type === "final_markdown" && b.markdown === reply.trim());
    } catch { return false; }
  }, slots);
  return { ...grouped, merged };
}

export async function collectSnapshot(options: {
  forceQuota?: boolean;
  simActiveRuns?: ActiveRun[];
  simLedger?: LedgerEntry[];
} = {}): Promise<StudioSnapshot> {
  const config = readConfig();
  const quota = await collectQuota(Boolean(options.forceQuota));
  const { threads, active, merged } = threadIndex(options);
  const savedTitles = readSavedTitles();

  const ledger = Array.from(threads.values(), thread => thread.entry)
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 120)
    .map((entry, idx) => {
      const saved = savedTitles[entry.id];
      if (saved) {
        return { ...entry, summary: saved };
      }
      if (!entry.simulated && idx < 30 && needsShortTitle(entry.summary)) {
        const srcType = entry.detailSource?.type ?? (entry.channel === "claude" ? "consult" : "codex-job");
        scheduleAutoTitle(entry.id, extractTitleSourceText(entry.id, entry.summary, srcType));
      }
      return entry;
    });

  // Build Project groups from custom projects + all discovered task cwds
  const projectMap = new Map<string, ProjectSummary>();
  for (const custom of readCustomProjects()) {
    const norm = normalizeProjectCwd(custom.cwd);
    const id = projectIdFromCwd(norm);
    projectMap.set(id, {
      id,
      name: custom.name || projectNameFromCwd(norm),
      cwd: norm,
      status: "idle",
      counts: { total: 0, running: 0, needsHuman: 0, completed: 0 },
      lastActivityAt: null,
      custom: true
    });
  }

  for (const entry of ledger) {
    let proj = projectMap.get(entry.projectId);
    if (!proj) {
      proj = {
        id: entry.projectId,
        name: entry.projectName,
        cwd: entry.cwd,
        status: "idle",
        counts: { total: 0, running: 0, needsHuman: 0, completed: 0 },
        lastActivityAt: null
      };
      projectMap.set(entry.projectId, proj);
    }
    entry.projectName = proj.name;
    proj.counts.total += 1;
    if (entry.status === "running") proj.counts.running += 1;
    if (entry.needsHuman) proj.counts.needsHuman += 1;
    if (entry.status === "completed") proj.counts.completed += 1;
    if (!proj.lastActivityAt || new Date(entry.timestamp).getTime() > new Date(proj.lastActivityAt).getTime()) {
      proj.lastActivityAt = entry.timestamp;
    }
  }

  const projects = Array.from(projectMap.values())
    .map((p) => ({
      ...p,
      status:
        p.counts.needsHuman > 0
          ? ("needs_human" as const)
          : p.counts.running > 0
            ? ("running" as const)
            : p.counts.completed > 0
              ? ("completed" as const)
              : ("idle" as const)
    }))
    .sort((a, b) => {
      const rank = (s: ProjectSummary["status"]) =>
        s === "running" ? 0 : s === "needs_human" ? 1 : s === "completed" ? 2 : 3;
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      const ta = a.lastActivityAt ? new Date(a.lastActivityAt).getTime() : 0;
      const tb = b.lastActivityAt ? new Date(b.lastActivityAt).getTime() : 0;
      return tb - ta;
    });

  const activeRuns = Array.from(active.values()).map((run) => {
    if (run.conversationId !== run.id) {
      const parent = run.conversationId && savedTitles[run.conversationId];
      return { ...run, summary: parent || run.summary.replaceAll(HOME + "/", "~/") };
    }
    const saved = savedTitles[run.id];
    if (saved) return { ...run, summary: saved };
    if (run.source !== "simulation" && needsShortTitle(run.summary)) {
      const srcType = run.source === "codex-job" ? "codex-job" : run.agent === "claude" ? "consult" : "event";
      scheduleAutoTitle(run.id, extractTitleSourceText(run.id, run.summary, srcType));
    }
    return run;
  });

  const executions = Array.from(merged.values());
  const stats = {
    totalDispatches: executions.filter((e) => !e.simulated).length,
    codexRuns: executions.filter((e) => !e.simulated && e.channel === "codex").length,
    claudeConsults: executions.filter((e) => !e.simulated && e.channel === "claude" && e.status !== "blocked").length,
    blockedConsults: executions.filter((e) => !e.simulated && e.status === "blocked").length,
    activeCodex: activeRuns.filter((a) => a.to === "codex").length,
    activeClaude: activeRuns.filter((a) => a.to === "claude").length
  };

  return {
    generatedAt: new Date().toISOString(),
    config,
    quota,
    projects,
    activeRuns,
    ledger,
    stats,
    simulationActive: (options.simActiveRuns?.length ?? 0) > 0
  };
}

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function saveAttachment(input: {
  name: string;
  mimeType?: string;
  dataBase64: string;
  durationSeconds?: number;
}): { ok: true; attachment: AttachmentRef } | { ok: false; error: string } {
  const cleanName = path.basename(String(input.name || "attachment")).replace(/[^\w.\-\u4e00-\u9fff ]+/g, "_").trim() || "attachment";
  const b64 = String(input.dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
  if (!b64) return { ok: false, error: "附件内容为空" };
  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0) return { ok: false, error: "附件内容为空" };
  if (buf.length > MAX_ATTACHMENT_BYTES) return { ok: false, error: "单个附件不能超过 20MB" };

  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const suffix = path.extname(cleanName).slice(0, 16);
  const ext = /^\.[a-z0-9_-]+$/i.test(suffix) ? suffix : "";
  const storedName = `${id}${ext}`;
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const filePath = path.join(ATTACHMENTS_DIR, storedName);
  fs.writeFileSync(filePath, buf, { mode: 0o600 });

  const mime = (input.mimeType || "application/octet-stream").trim().toLowerCase();
  const kind: AttachmentRef["kind"] = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : "file";
  const attachment: AttachmentRef = {
    id,
    name: cleanName,
    mimeType: mime,
    size: buf.length,
    kind,
    path: filePath,
    url: `/api/attachments/${encodeURIComponent(storedName)}`,
    ...(typeof input.durationSeconds === "number" && Number.isFinite(input.durationSeconds)
      ? { durationSeconds: Math.max(0, Math.round(input.durationSeconds)) }
      : {})
  };
  return { ok: true, attachment };
}

export function resolveAttachmentFile(storedName: string): string | null {
  const clean = path.basename(storedName);
  if (!clean || clean !== storedName || !/^[A-Za-z0-9._-]+$/.test(clean) || clean.includes("..")) return null;
  const full = path.join(ATTACHMENTS_DIR, clean);
  if (!full.startsWith(ATTACHMENTS_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return full;
}

export function safeId(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(raw) || raw.includes("..")) return null;
  return raw;
}

export function readInterventions(taskId: string): InterventionRecord[] {
  if (!safeId(taskId)) return [];
  const file = path.join(INTERVENTIONS_DIR, `${taskId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  const records = new Map<string, InterventionRecord>();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    try {
      const record = JSON.parse(line) as InterventionRecord;
      if (safeId(record.id) && ["gemini", "note", "codex", "claude"].includes(record.target) && typeof record.text === "string" && Number.isFinite(Date.parse(record.ts))) {
        records.set(record.id, record);
      }
    } catch { /* An interrupted final append must not hide previous messages. */ }
  }
  return [...records.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

export function saveIntervention(taskId: string, record: InterventionRecord, initial?: { cwd: string; model: string }): void {
  if (!safeId(taskId) || !safeId(record.id)) throw new Error("无效记录标识");
  fs.mkdirSync(INTERVENTIONS_DIR, { recursive: true });
  // Append full revisions; reading reduces them by ID, retaining a single user turn.
  const fd = fs.openSync(path.join(INTERVENTIONS_DIR, `${taskId}.jsonl`), "a+", 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size) fs.readSync(fd, last, 0, 1, size - 1);
    const separator = size && last[0] !== 10 ? "\n" : "";
    fs.writeSync(fd, separator + JSON.stringify(record) + "\n");
  } finally { fs.closeSync(fd); }
  if (!record.dispatchTs || readInterventions(taskId).at(-1)?.id === record.id) updateChat(taskId, record, initial);
}

// The router runs in the studio process. A crashed server cannot finish a
// pending turn. Resolve its log and summary together so the next turn can run.
export function recoverInterruptedChats() {
  if (!fs.existsSync(INTERVENTIONS_DIR)) return;
  for (const name of fs.readdirSync(INTERVENTIONS_DIR)) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -6);
    const chat = readChat(id);
    for (const turn of readInterventions(id)) {
      if (turn.status !== "running" || isPidAlive(turn.ownerPid ?? chat?.pid)) continue;
      saveIntervention(id, { ...turn, queued: false, status: "failed",
        error: "工作台重启，回复已中断", resultTs: new Date().toISOString() });
    }
  }
}

export function conversationTarget(id: string) {
  const { root, threads } = threadIndex();
  return threads.get(root(id));
}

export function readConversation(type: string, id: string, remember = false): ParsedConversation {
  const { threads, root, links } = threadIndex();
  const thread = threads.get(root(id));
  if (!thread) return readSingleConversation(type, id, remember);
  const { entry, members } = thread;
  const result = readSingleConversation(entry.detailSource?.type ?? type, entry.id, remember);
  result.status = entry.status;
  const multiple = members.filter(m => m.channel === "codex").length > 1;
  if (multiple && entry.channel === "codex") {
    result.blocks = result.blocks.map(b => b.type === "user_message" || ("agent" in b && b.agent !== "codex" && b.role !== "executor") ?
      b : { ...b, worker: entry.summary });
  }
  for (const child of members) {
    if (child.id === entry.id) continue;
    const turn = links.get(child.id)?.record;
    const part = readSingleConversation(child.detailSource?.type ?? "event", child.id, remember);
    // A consultation is already rendered from its parent's saved reply. Keep
    // user turns subsequently sent from that legacy child, without the prompt.
    const copied = child.channel === "claude" && turn &&
      (turn.linkedConsultId ? turn.linkedConsultId === child.id : part.blocks.some(b =>
        b.type === "final_markdown" && b.markdown === turn.replyMarkdown?.trim()));
    const start = turn?.dispatchTs || turn?.resultTs || turn?.ts || child.timestamp;
    for (const block of part.blocks) {
      if (block.type === "brief") continue;
      if (copied && /^(final|comment|guard)-\d+$/.test(block.id)) continue;
      if (child.channel === "claude" && turn?.status === "running" && block.id === child.id + "-pending") continue;
      if ("live" in block && block.live && child.status !== "running") continue;
      const ts = !block.ts || Date.parse(block.ts) < Date.parse(start) ? start : block.ts;
      const worker = multiple && child.channel === "codex" && block.type !== "user_message" ? child.summary : undefined;
      result.blocks.push({ ...block, id: child.id + "/" + block.id, ts, worker });
    }
    if (child.channel === "codex" && (child.status === "failed" || child.status === "cancelled")) {
      result.blocks.push({ id: child.id + "/status", type: "guard_notice", agent: child.agent ?? "codex", role: "executor", code: 1,
        title: child.status === "failed" ? "任务失败" : "已取消", message: child.summary,
        ts: new Date(Math.max(Date.parse(start), Date.parse(child.timestamp) + (child.durationMs ?? 0))).toISOString() });
    }
    result.summaryCounts.commands += part.summaryCounts.commands;
    result.summaryCounts.filesChanged += part.summaryCounts.filesChanged;
    result.summaryCounts.commentaryTurns += part.summaryCounts.commentaryTurns;
  }
  result.blocks.sort((a, b) => Date.parse(a.ts || "") - Date.parse(b.ts || ""));
  return result;
}

function readSingleConversation(type: string, id: string, remember: boolean): ParsedConversation {
  if (!safeId(id)) throw new Error("无效记录标识");
  let parsed: ParsedConversation;
  const chat = type === "event" ? readChat(id) : null;
  const slots = slotAgents(readConfig().roles);
  if (chat) return mergeInterventions({
    ok: true, title: readSavedTitles()[id] || chat.summary, status: chat.status,
    agent: agentOfModel(chat.model, slots.gemini), model: chat.model, blocks: [], rawText: "",
    summaryCounts: { commands: 0, filesChanged: 0, commentaryTurns: 0 }
  }, readInterventions(id), slots);
  if (id.startsWith("demo-")) parsed = buildDemoConversation(id);
  else if (type === "codex-job") parsed = parseJobConversation(id);
  else parsed = parseClaudeConsultConversation(path.join(CONSULTS_DIR, `${id}.md`), id);

  // Blocked consultations have telemetry but no report file.
  if (!parsed.ok) {
    const event = readTriBodyEvents().find((item) => item.id === id);
    if (event) parsed = {
      ...parsed, ok: true, title: event.summary, status: event.status, agent: event.channel, model: event.model,
      blocks: event.status === "blocked" || event.status === "failed"
        ? [{ id: `${id}-notice`, type: "guard_notice", code: event.status === "blocked" ? 42 : 1, title: event.status === "blocked" ? "额度不足" : "任务失败", message: event.guardNote || event.summary, ts: event.timestamp }]
        : [{ id: `${id}-pending`, type: "commentary", agent: event.channel, title: "等待回复", text: "", live: event.status === "running", ts: event.timestamp }]
    };
  }
  const savedTitle = readSavedTitles()[id];
  if (parsed.ok && savedTitle) {
    parsed.title = savedTitle;
  }
  const records = readInterventions(id);
  if (parsed.ok && (remember || records.length)) {
    // Text logs have no per-block clock. Freeze first-observed times before an
    // intervention so later log appends cannot move earlier turns past the user.
    fs.mkdirSync(INTERVENTIONS_DIR, { recursive: true });
    const timelinePath = path.join(INTERVENTIONS_DIR, `${id}.timeline.json`);
    let timeline: Record<string, string> = {};
    try {
      const saved = JSON.parse(fs.readFileSync(timelinePath, "utf8"));
      if (saved && typeof saved === "object" && !Array.isArray(saved)) timeline = saved;
    } catch { /* First observation. */ }
    let changed = false;
    parsed.blocks = parsed.blocks.map((block) => {
      if ("live" in block && block.live) return { ...block, ts: new Date().toISOString() };
      if (!timeline[block.id]) {
        timeline[block.id] = block.ts || new Date().toISOString();
        changed = true;
      }
      return { ...block, ts: timeline[block.id] };
    });
    if (changed) {
      const tmp = `${timelinePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(timeline), { mode: 0o600 });
      fs.renameSync(tmp, timelinePath);
    }
  }
  if (type === "codex-job") {
    const executor = parsed.agent;
    parsed.blocks = parsed.blocks.map(b => "agent" in b && b.agent === executor && !b.role ? { ...b, role: "executor" as const } : b);
  }
  if (type === "codex-job" && records.length) {
    // Resumed CLI logs echo internal instructions. Keep only the initial brief.
    const first = parsed.blocks.find(b => b.type === "brief");
    parsed.blocks = parsed.blocks.filter(b => b.type !== "brief" || b === first);
  }
  return mergeInterventions(parsed, records, slots);
}

export async function cancelCodexTask(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!safeId(id)) return { ok: false, error: "无效任务标识" };
  return cancelJob(id);
}

export async function resumeCodexTaskInPlace(input: {
  turnId?: string;
  jobId: string;
  prompt: string;
  cwd?: string;
  onFinished?: () => void;
  /** Executor role overrides for the Codex shim outside the classic preset. */
  env?: Record<string, string>;
}): Promise<{ ok: boolean; jobId: string | null; interrupted: boolean; resumedSessionId: string | null; error?: string }> {
  const cleanId = safeId(input.jobId);
  if (!cleanId) return { ok: false, jobId: null, interrupted: false, resumedSessionId: null, error: "无效任务标识" };

  const dir = jobDir(cleanId);
  const metaPath = path.join(dir, "meta.json");
  const outputPath = path.join(dir, "output.txt");
  if (!fs.existsSync(metaPath)) {
    return { ok: false, jobId: null, interrupted: false, resumedSessionId: null, error: "未找到对应 Codex 任务" };
  }

  let meta: JobMeta & Record<string, unknown>;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as JobMeta & Record<string, unknown>;
  } catch {
    return { ok: false, jobId: null, interrupted: false, resumedSessionId: null, error: "读取任务元数据失败" };
  }
  const logPath = jobLogPath(cleanId, meta);

  const generation = (resumeGenerations.get(cleanId) ?? 0) + 1;
  resumeGenerations.set(cleanId, generation);
  let sessionId = extractCodexSessionId(logPath);
  for (let i = 0; !sessionId && i < 40 && ["starting", "running"].includes(meta.status || ""); i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    sessionId = extractCodexSessionId(logPath);
  }
  if (!sessionId) return { ok: false, jobId: null, interrupted: false, resumedSessionId: null,
    error: "无法确认原 Codex 会话，请稍后重试" };
  const cwd = normalizeProjectCwd(meta.cwd || input.cwd);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: false, jobId: null, interrupted: false, resumedSessionId: null, error: "目录不存在：" + cwd };
  }
  const interrupted = (meta.status === "running" || meta.status === "starting") &&
    typeof meta.pid === "number" && isPidAlive(meta.pid);
  if (interrupted) await interruptProcessTree(meta.pid!);
  if (resumeGenerations.get(cleanId) !== generation) {
    return { ok: false, jobId: null, interrupted, resumedSessionId: null, error: "已取消" };
  }
  // CLI overwrites output.txt on resume. Keep earlier final answers and their
  // original timestamps independently of the mutable job metadata.
  if (meta.status === "completed" && fs.existsSync(outputPath)) {
    const markdown = fs.readFileSync(outputPath, "utf8").trim();
    const id = meta.studioResumeId || cleanId;
    const history = Array.isArray(meta.studioReplies) ? meta.studioReplies : [];
    if (markdown && !history.some(item => item.id === id)) {
      meta.studioReplies = [...history, { id, markdown, ts: meta.finishedAt || fs.statSync(outputPath).mtime.toISOString() }];
    }
  }
  fs.appendFileSync(logPath, `\n--------\n[Triad Studio] 继续原会话 (${sessionId})\n--------\n`, "utf8");

  const wasReadOnly = Array.isArray(meta.args) && meta.args.some((arg, i, args) =>
    (arg === "-s" || arg === "--sandbox") && args[i + 1] === "read-only"
  );
  const child = spawnCodexResume({ cwd, logPath, outputPath, sessionId, prompt: input.prompt, readOnly: wasReadOnly, turnId: input.turnId, env: input.env });

  const nextMeta = {
    ...meta,
    studioResumeId: input.turnId || String(Date.now()),
    status: "running",
    phase: interrupted ? "interrupted & resuming" : "resuming session",
    pid: child.pid,
    finishedAt: undefined,
    exitCode: undefined
  };
  fs.writeFileSync(metaPath, JSON.stringify(nextMeta, null, 2) + "\n", "utf8");

  child.on("close", (code) => {
    // Ignore stale close callbacks if a newer interruption already took over this job.
    if (resumeGenerations.get(cleanId) !== generation) return;
    try {
      const latestMeta = fs.existsSync(metaPath)
        ? (JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>)
        : nextMeta;
      const doneMeta = {
        ...latestMeta,
        status: code === 0 ? "completed" : "failed",
        phase: code === 0 ? "done" : `codex exited ${code ?? 1}`,
        exitCode: code ?? 1,
        finishedAt: new Date().toISOString()
      };
      fs.writeFileSync(metaPath, JSON.stringify(doneMeta, null, 2) + "\n", "utf8");
    } catch { /* best-effort status persistence */ }
    input.onFinished?.();
  });

  child.on("error", (err) => {
    if (resumeGenerations.get(cleanId) !== generation) return;
    try {
      fs.appendFileSync(logPath, `\n[Triad Studio] resume error: ${err.message}\n`, "utf8");
      const failMeta = {
        ...nextMeta,
        status: "failed",
        phase: "resume spawn error",
        exitCode: 1,
        finishedAt: new Date().toISOString()
      };
      fs.writeFileSync(metaPath, JSON.stringify(failMeta, null, 2) + "\n", "utf8");
    } catch { /* ignore */ }
    input.onFinished?.();
  });

  return { ok: true, jobId: cleanId, interrupted, resumedSessionId: sessionId };
}

export function readEntryDetail(type: string, id: string): {
  ok: boolean;
  title: string;
  meta: Record<string, unknown>;
  body: string;
  filePath?: string;
} {
  const cleanId = safeId(id);
  if (!cleanId) {
    return { ok: false, title: "Invalid ID", meta: {}, body: "无效的记录标识。" };
  }

  if (type === "codex-job") {
    const dir = jobDir(cleanId);
    const metaPath = path.join(dir, "meta.json");
    const outputPath = path.join(dir, "output.txt");
    if (!fs.existsSync(metaPath)) {
      return { ok: false, title: cleanId, meta: {}, body: "未找到对应 Codex 任务记录。" };
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const logPath = jobLogPath(cleanId, meta);
    let body = "";
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
      body = fs.readFileSync(outputPath, "utf8").slice(0, 120000);
    } else if (fs.existsSync(logPath)) {
      const log = fs.readFileSync(logPath, "utf8");
      body = log.length > 80000 ? "... [tail]\n" + log.slice(-80000) : log;
    } else {
      body = "(暂无输出内容)";
    }
    return {
      ok: true,
      title: meta.summary || cleanId,
      meta,
      body,
      filePath: fs.existsSync(outputPath) ? outputPath : logPath
    };
  }

  if (type === "consult") {
    const reportPath = path.join(CONSULTS_DIR, `${cleanId}.md`);
    if (!fs.existsSync(reportPath)) {
      return { ok: false, title: cleanId, meta: {}, body: "未找到对应 Claude 顾问报告。" };
    }
    const body = fs.readFileSync(reportPath, "utf8").slice(0, 120000);
    return {
      ok: true,
      title: `Claude 顾问报告 · ${cleanId}`,
      meta: { consultId: cleanId },
      body,
      filePath: reportPath
    };
  }

  return { ok: false, title: cleanId, meta: {}, body: "该事件无独立正文归档。" };
}

export function readPolicyDocument(): { path: string; content: string } {
  if (!fs.existsSync(POLICY_PATH)) {
    return { path: POLICY_PATH, content: "# Tri-Body Policy\n\n未找到全局 AGENTS.md 文件。" };
  }
  return {
    path: POLICY_PATH,
    content: fs.readFileSync(POLICY_PATH, "utf8")
  };
}

export async function dispatchCodexTask(input: {
  turnId?: string;
  cwd?: string;
  domain?: string;
  summary: string;
  prompt: string;
  write?: boolean;
  /** Executor role overrides; when set, the role's permission replaces codexReadOnly. */
  env?: Record<string, string>;
}): Promise<{ ok: boolean; jobId: string | null; output: string; error?: string }> {
  if (!fs.existsSync(CODEX_DISPATCH_SCRIPT)) {
    return { ok: false, jobId: null, output: "", error: "codex-dispatch.mjs not found" };
  }
  const targetCwd = normalizeProjectCwd(input.cwd);
  if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
    return { ok: false, jobId: null, output: "", error: `目录不存在：${targetCwd}` };
  }
  // Record the effective mode in the job metadata so a later resume cannot broaden it.
  const write = Boolean(input.write) && (input.env ? true : !readConfig().permissions.codexReadOnly);
  const result = await dispatchCodexJob({ cwd: targetCwd, domain: input.domain || "coding", summary: input.summary.slice(0, 120),
    prompt: input.prompt, write, turnId: input.turnId, env: input.env });
  if (result.jobId && !input.turnId) {
    scheduleAutoTitle(result.jobId, `${input.summary}\n\n${input.prompt}`, true);
  }
  return result;
}

export async function startClaudeConsult(input: {
  turnId?: string;
  cwd?: string;
  reason: string;
  summary: string;
  prompt: string;
  heavy?: boolean;
  /** Advisor role model outside the classic preset; forces read-only. */
  role?: { model: string; effort: string };
}): Promise<{
  ok: boolean;
  exitCode: number;
  consultId?: string;
  output: string;
  error: string;
  model?: string;
}> {
  if (!fs.existsSync(CLAUDE_ADVISOR_SCRIPT)) {
    return { ok: false, exitCode: 1, output: "", error: "claude-advisor.mjs not found" };
  }
  const targetCwd = normalizeProjectCwd(input.cwd);
  if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
    return { ok: false, exitCode: 1, output: "", error: `目录不存在：${targetCwd}` };
  }

  const started = Date.now();
  const result = await runAdvisorConsult({ cwd: targetCwd, reason: input.reason || "aesthetic", summary: input.summary.slice(0, 120),
    prompt: input.prompt, heavy: input.heavy, turnId: input.turnId, role: input.role });
  if (result.spawnError !== undefined) {
    return { ok: false, exitCode: 1, output: "", error: result.spawnError };
  }
  const exitCode = result.code ?? 1;
  let stdout = result.stdout;
  let model: string | undefined;
  let consultId: string | undefined;
  // Prefer the turn ID over matching stdout, which can also contain
  // launcher diagnostics. Older plugins only provide the report text.
  const tagged = input.turnId ? readTriBodyEvents().filter(event =>
    event.studioTurnId === input.turnId && event.channel === "claude" && safeId(event.id)) : [];
  if (tagged.length === 1) {
    consultId = tagged[0].id;
    model = tagged[0].model;
  }
  try {
    const files = consultId ? [consultId + ".md"] : fs.readdirSync(CONSULTS_DIR);
    for (const file of files) {
      const reportPath = path.join(CONSULTS_DIR, file);
      if (!file.endsWith(".md") || fs.statSync(reportPath).mtimeMs < started) continue;
      const report = fs.readFileSync(reportPath, "utf8");
      if (!consultId && !(stdout.trim() && report.includes(input.prompt) && report.includes(stdout.trim()))) continue;
      consultId = file.slice(0, -3);
      const parsed = parseClaudeConsultConversation(reportPath, consultId);
      model = parsed.model;
      const answer = parsed.blocks.find(b => b.type === "final_markdown");
      if (answer?.type === "final_markdown" && stdout.includes(answer.markdown)) stdout = answer.markdown;
      break;
    }
  } catch { /* A missing report must not discard the returned answer. */ }
  return {
    ok: exitCode === 0,
    exitCode,
    output: stdout.trim(),
    consultId,
    error: result.stderr.trim(),
    model
  };
}

/** Kept for callers that predate roles; the decision now comes from the configured planner. */
export type GeminiRouteDecision = PlannerDecision;

export async function orchestrateViaGemini(input: {
  turnId?: string;
  cwd?: string;
  summary: string;
  context: string;
  userText: string;
  hasAttachments?: boolean;
  isCodexJob?: boolean;
  isRunning?: boolean;
  delivery?: string;
}): Promise<PlannerDecision> {
  const targetCwd = normalizeProjectCwd(input.cwd);
  const cwd = fs.existsSync(targetCwd) && fs.statSync(targetCwd).isDirectory() ? targetCwd : HOME;
  const config = readConfig();
  return plan(input, cwd, config.roles!, config);
}
