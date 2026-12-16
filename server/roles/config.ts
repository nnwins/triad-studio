import type { StudioConfig } from "../types.js";

export type RoleProvider = "codex" | "agy";
export type RolePermission = "read-only" | "accept-edits";
export type RolePreset = "codex-lead" | "classic" | "custom";
export type RoleName = "planner" | "advisor" | "executor";

export interface RoleConfig {
  provider: RoleProvider;
  model: string;
  effort: string;
  permission: RolePermission;
  /** Skip the CLI's own approval prompts. Only meaningful for the executor. */
  autoApprove: boolean;
}

export interface PlannerRoleConfig extends RoleConfig {
  /** Retry a failed planner call once with the other provider. */
  fallback: { enabled: boolean };
}

export interface RolesConfig {
  preset: RolePreset;
  planner: PlannerRoleConfig;
  advisor: RoleConfig;
  executor: RoleConfig;
}

type LegacyFields = Pick<StudioConfig, "permissions" | "gemini" | "claude" | "codex">;

export const ROLE_PROVIDERS: readonly RoleProvider[] = ["codex", "agy"];
const PRESETS: readonly RolePreset[] = ["codex-lead", "classic", "custom"];

// Codex-lead: Codex plans, Claude (via agy) advises, Gemini (via agy) executes.
// Model choices follow the per-agent fields so one settings change updates both views.
export function codexLeadRoles(legacy: LegacyFields): RolesConfig {
  return {
    preset: "codex-lead",
    planner: { provider: "codex", model: legacy.codex.model, effort: legacy.codex.effort,
      permission: "read-only", autoApprove: false, fallback: { enabled: false } },
    advisor: { provider: "agy", model: legacy.claude.model, effort: legacy.claude.effort,
      permission: "read-only", autoApprove: false },
    executor: { provider: "agy", model: legacy.gemini.model, effort: legacy.gemini.effort,
      permission: "accept-edits", autoApprove: false }
  };
}

// Classic: Gemini plans, Claude advises, Codex executes. Always derived from the
// per-agent fields, which stay the source of truth for this preset.
export function classicRoles(legacy: LegacyFields, plannerFallback = false): RolesConfig {
  const p = legacy.permissions;
  return {
    preset: "classic",
    planner: { provider: "agy", model: legacy.gemini.model, effort: legacy.gemini.effort,
      permission: "read-only", autoApprove: false, fallback: { enabled: plannerFallback } },
    advisor: { provider: "agy", model: legacy.claude.model, effort: legacy.claude.effort,
      permission: "read-only", autoApprove: Boolean(p.claudeAutoApprove ?? p.fullAccess) },
    executor: { provider: "codex", model: legacy.codex.model, effort: legacy.codex.effort,
      permission: p.codexReadOnly ? "read-only" : "accept-edits",
      autoApprove: !p.codexReadOnly && Boolean(p.fullAccess || p.codexAutoApprove) }
  };
}

/** True when roles run the classic agents, so the original prompts and names apply. */
export function isClassicShape(roles: RolesConfig): boolean {
  return roles.planner.provider === "agy" && roles.planner.model.startsWith("gemini-") &&
    roles.advisor.provider === "agy" && roles.advisor.model.startsWith("claude-") &&
    roles.executor.provider === "codex";
}

/** Display name of the agent behind a role, used in prompts and acceptance records. */
export function agentName(role: Pick<RoleConfig, "provider" | "model">): string {
  if (role.provider === "codex") return "Codex";
  if (role.model.startsWith("claude-")) return "Claude";
  if (role.model.startsWith("gemini-")) return "Gemini";
  return role.model;
}

function modelFitsProvider(provider: RoleProvider, model: string): boolean {
  // agy only serves Gemini and Claude models; codex serves neither.
  const agyModel = model.startsWith("gemini-") || model.startsWith("claude-");
  return provider === "agy" ? agyModel : !agyModel;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readRole(name: RoleName, raw: unknown, problems: string[]): RoleConfig | null {
  if (!isObject(raw)) {
    problems.push(`${name} 缺失`);
    return null;
  }
  const provider = raw.provider;
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const effort = typeof raw.effort === "string" ? raw.effort.trim() : "";
  if (typeof provider !== "string" || !(ROLE_PROVIDERS as readonly string[]).includes(provider)) {
    problems.push(`${name}.provider 无效`);
    return null;
  }
  if (!model || !effort) {
    problems.push(`${name} 缺少模型或推理强度`);
    return null;
  }
  if (!modelFitsProvider(provider as RoleProvider, model)) {
    problems.push(`${name} 的模型 ${model} 不能通过 ${provider} 调用`);
    return null;
  }
  let permission: RolePermission = raw.permission === "read-only" ? "read-only" : "accept-edits";
  let autoApprove = raw.autoApprove === true;
  if (name !== "executor" && (raw.permission ?? "read-only") !== "read-only") {
    problems.push(`${name} 只能只读，已改为只读`);
  }
  if (name === "planner") {
    // The planner only reads context and returns a decision; it never gets write or approval-skipping access.
    permission = "read-only";
    autoApprove = false;
  } else if (name === "advisor") {
    permission = "read-only";
  }
  return { provider: provider as RoleProvider, model, effort, permission, autoApprove };
}

export interface ResolvedRoles {
  roles: RolesConfig;
  /** Set when stored roles could not be used as written; shown to the user. */
  warning?: string;
}

/**
 * Resolves the roles to run with. Configs without `roles` keep the classic
 * behavior in memory and are not rewritten. Unusable roles fall back to the
 * codex-lead preset with a warning instead of failing.
 */
export function resolveRoles(raw: unknown, legacy: LegacyFields): ResolvedRoles {
  if (raw === undefined) return { roles: classicRoles(legacy) };
  if (!isObject(raw)) {
    return { roles: codexLeadRoles(legacy), warning: "角色配置格式无效，已改用 codex-lead 预设。" };
  }
  const preset = raw.preset;
  if (typeof preset !== "string" || !(PRESETS as readonly string[]).includes(preset)) {
    return { roles: codexLeadRoles(legacy), warning: `未知的角色预设「${String(preset)}」，已改用 codex-lead 预设。` };
  }
  const fallbackEnabled = isObject(raw.planner) && isObject(raw.planner.fallback) && raw.planner.fallback.enabled === true;
  if (preset === "classic") return { roles: classicRoles(legacy, fallbackEnabled) };

  const problems: string[] = [];
  const planner = readRole("planner", raw.planner, problems);
  const advisor = readRole("advisor", raw.advisor, problems);
  const executor = readRole("executor", raw.executor, problems);
  if (!planner || !advisor || !executor) {
    return { roles: codexLeadRoles(legacy), warning: `角色配置无效（${problems.join("；")}），已改用 codex-lead 预设。` };
  }
  const roles: RolesConfig = {
    preset: preset as RolePreset,
    planner: { ...planner, fallback: { enabled: fallbackEnabled } },
    advisor,
    executor
  };
  return problems.length ? { roles, warning: problems.join("；") + "。" } : { roles };
}

/**
 * Maps classic roles back onto the per-agent fields, so tools that still read
 * those fields (claude-advisor.mjs, codex-exec-shim.mjs) see the same choices.
 */
export function classicToLegacy(roles: RolesConfig): {
  gemini: { model: string; effort: string };
  claude: { model: string; effort: string };
  codex: { model: string; effort: string };
  permissions: { claudeAutoApprove: boolean; codexAutoApprove: boolean; codexReadOnly: boolean };
} {
  const readOnly = roles.executor.permission === "read-only";
  return {
    gemini: { model: roles.planner.model, effort: roles.planner.effort },
    claude: { model: roles.advisor.model, effort: roles.advisor.effort },
    codex: { model: roles.executor.model, effort: roles.executor.effort },
    permissions: { claudeAutoApprove: roles.advisor.autoApprove, codexAutoApprove: !readOnly && roles.executor.autoApprove,
      codexReadOnly: readOnly }
  };
}

export type AgentId = "gemini" | "claude" | "codex";
export const AGENT_NAMES: Record<AgentId, string> = { gemini: "Gemini", claude: "Claude", codex: "Codex" };

/** The agent whose brand a model belongs to; unknown models fall back. */
export function agentOfModel(model: string | undefined, fallback: AgentId): AgentId {
  if (!model) return fallback;
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gemini-")) return "gemini";
  if (/^(gpt-|codex|o\d)/.test(model)) return "codex";
  return fallback;
}

/** The agent that actually runs a role. */
export function roleAgent(role: Pick<RoleConfig, "provider" | "model">): AgentId {
  return role.provider === "codex" ? "codex" : agentOfModel(role.model, "gemini");
}

/**
 * Records, routes and channels still use the classic slot names: gemini is
 * the planner, claude the advisor and codex the executor. Maps each slot to
 * the agent the roles assign to it.
 */
export type SlotAgents = Record<AgentId, AgentId>;
export const CLASSIC_SLOTS: SlotAgents = { gemini: "gemini", claude: "claude", codex: "codex" };
export function slotAgents(roles: RolesConfig | undefined): SlotAgents {
  if (!roles) return CLASSIC_SLOTS;
  return { gemini: roleAgent(roles.planner), claude: roleAgent(roles.advisor), codex: roleAgent(roles.executor) };
}
export const SLOT_ROLES: Record<AgentId, RoleName> = { gemini: "planner", claude: "advisor", codex: "executor" };
