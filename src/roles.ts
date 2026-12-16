import type { Message } from "./i18n";
import type { Agent } from "./ui";
import type { RoleConfig, RoleName, RolesConfig, StudioConfig } from "./types";

// Mirrors server/roles/config.ts so the settings form can preview presets before saving.

export const ROLE_NAMES: readonly RoleName[] = ["planner", "advisor", "executor"];
export const ROLE_LABELS: Record<RoleName, Message> = { planner: "规划者", advisor: "顾问", executor: "执行者" };

export function agentOfModel(model: string | undefined, fallback: Agent): Agent {
  if (!model) return fallback;
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gemini-")) return "gemini";
  if (/^(gpt-|codex|o\d)/.test(model)) return "codex";
  return fallback;
}

export function roleAgent(role: Pick<RoleConfig, "provider" | "model">): Agent {
  return role.provider === "codex" ? "codex" : agentOfModel(role.model, "gemini");
}

type Legacy = Pick<StudioConfig, "permissions" | "gemini" | "claude" | "codex">;

export function codexLeadRoles(legacy: Legacy, fallback = false): RolesConfig {
  return {
    preset: "codex-lead",
    planner: { provider: "codex", model: legacy.codex.model, effort: legacy.codex.effort,
      permission: "read-only", autoApprove: false, fallback: { enabled: fallback } },
    advisor: { provider: "agy", model: legacy.claude.model, effort: legacy.claude.effort, permission: "read-only", autoApprove: false },
    executor: { provider: "agy", model: legacy.gemini.model, effort: legacy.gemini.effort, permission: "accept-edits", autoApprove: false }
  };
}

export function classicRoles(legacy: Legacy, fallback = false): RolesConfig {
  const p = legacy.permissions;
  return {
    preset: "classic",
    planner: { provider: "agy", model: legacy.gemini.model, effort: legacy.gemini.effort,
      permission: "read-only", autoApprove: false, fallback: { enabled: fallback } },
    advisor: { provider: "agy", model: legacy.claude.model, effort: legacy.claude.effort,
      permission: "read-only", autoApprove: Boolean(p.claudeAutoApprove ?? p.fullAccess) },
    executor: { provider: "codex", model: legacy.codex.model, effort: legacy.codex.effort,
      permission: p.codexReadOnly ? "read-only" : "accept-edits",
      autoApprove: !p.codexReadOnly && Boolean(p.fullAccess || p.codexAutoApprove) }
  };
}

/** Agent behind each classic slot (gemini = planner, claude = advisor, codex = executor). Configs without roles are classic. */
export function slotAgents(config: StudioConfig | undefined): Record<Agent, Agent> {
  const roles = config?.roles;
  if (!roles) return { gemini: "gemini", claude: "claude", codex: "codex" };
  return { gemini: roleAgent(roles.planner), claude: roleAgent(roles.advisor), codex: roleAgent(roles.executor) };
}
