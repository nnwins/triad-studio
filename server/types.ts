import type { RoleName, RolesConfig } from "./roles/config.js";

export interface StudioConfig {
  permissions: {
    fullAccess: boolean;
    geminiTurbo: boolean;
    codexAutoApprove: boolean;
    claudeAutoApprove?: boolean;
    codexReadOnly?: boolean;
  };
  gemini: {
    model: string;
    effort: string;
  };
  claude: {
    model: string;
    effort: string;
    defaultModel: string;
    heavyModel: string;
    fallbackModel: string;
    warnThresholdPercent: number;
    blockThresholdPercent: number;
    maxTimeoutSeconds: number;
  };
  codex: {
    model: string;
    effort: string;
  };
  quotaCacheTtlSeconds: number;
  studioPort: number;
  observatoryUrl: string;
  /** Effective roles. Configs saved before roles existed resolve to the classic preset. */
  roles?: RolesConfig;
  /** Not stored: explains why stored roles were replaced or adjusted. */
  rolesWarning?: string;
}

export interface ModelOption {
  value: string;
  label: string;
  efforts: string[];
}

export interface ModelsCatalog {
  fetchedAt: string;
  codexCliVersion: string | null;
  latestCodexModel: string | null;
  gemini: ModelOption[];
  claude: ModelOption[];
  codex: ModelOption[];
}

export interface QuotaSnapshot {
  sampledAt: string;
  fromCache: boolean;
  gemini: {
    ok: boolean;
    fiveHourRemaining: number | null;
    fiveHourResetsAt: string | null;
    weeklyRemaining: number | null;
    weeklyResetsAt: string | null;
    error: string | null;
  };
  claude: {
    ok: boolean;
    fiveHourRemaining: number | null;
    fiveHourResetsAt: string | null;
    weeklyRemaining: number | null;
    weeklyResetsAt: string | null;
    effectiveRemaining: number | null;
    guardState: "open" | "warn" | "blocked" | "unknown";
    warnThresholdPercent: number;
    blockThresholdPercent: number;
    error: string | null;
  };
  codex: {
    ok: boolean;
    remainingPercent: number | null;
    usedPercent: number | null;
    windowMinutes: number | null;
    resetsAt: string | null;
    secondaryRemainingPercent: number | null;
    secondaryWindowMinutes: number | null;
    planType: string | null;
    creditsBalance: number | null;
    sampledAt: string | null;
    sourceFile: string | null;
    error: string | null;
  };
}

export interface ActiveRun {
  conversationId?: string;
  studioTurnId?: string;
  id: string;
  agent: "gemini" | "codex" | "claude";
  from: "gemini" | "codex" | "claude";
  to: "gemini" | "codex" | "claude";
  domain: string;
  model: string;
  summary: string;
  cwd: string;
  startedAt: string;
  source: "codex-job" | "tri-body-active" | "simulation";
  role?: RoleName;
}

export interface ProjectSummary {
  id: string;
  name: string;
  cwd: string;
  status: "needs_human" | "running" | "completed" | "idle";
  counts: {
    total: number;
    running: number;
    needsHuman: number;
    completed: number;
  };
  lastActivityAt: string | null;
  custom?: boolean;
}

export interface LedgerEntry {
  studioTurnId?: string;
  participants?: ActiveRun["agent"][];
  runningCodexIds?: string[];
  legacyReadStamp?: string;
  id: string;
  timestamp: string;
  from: "gemini" | "codex" | "claude";
  to: "gemini" | "codex" | "claude";
  channel: "gemini" | "codex" | "claude";
  /** Agent that actually handled the entry, when it differs by role setup. */
  agent?: "gemini" | "codex" | "claude";
  role?: RoleName;
  /** The executor finished but some actions were refused; the result needs a manual check. */
  needsReview?: boolean;
  domain: string;
  kind: string;
  model: string;
  status: "queued" | "running" | "completed" | "failed" | "blocked" | "cancelled";
  needsHuman: boolean;
  projectId: string;
  projectName: string;
  summary: string;
  cwd: string;
  durationMs: number | null;
  quotaRemaining: number | null;
  guardNote: string | null;
  detailSource: { type: "codex-job" | "consult" | "event"; id: string; path?: string } | null;
  simulated?: boolean;
}

export interface StudioSnapshot {
  generatedAt: string;
  config: StudioConfig;
  quota: QuotaSnapshot;
  projects: ProjectSummary[];
  activeRuns: ActiveRun[];
  ledger: LedgerEntry[];
  stats: {
    totalDispatches: number;
    codexRuns: number;
    claudeConsults: number;
    blockedConsults: number;
    activeCodex: number;
    activeClaude: number;
  };
  simulationActive: boolean;
}
