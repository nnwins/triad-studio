export type ProviderId = "codex" | "agy";

export interface ProviderAdapter {
  id: ProviderId;
  /** Log file name inside ~/.triad-studio/jobs/<id>/ for jobs this provider runs. */
  logFile: string;
  supportsResume: boolean;
  extractSessionId(logPath: string): string | null;
}
