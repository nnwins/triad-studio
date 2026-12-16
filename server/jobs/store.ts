import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { HOME } from "../providers/paths.js";
import { providerFor } from "../providers/registry.js";

const execFileAsync = promisify(execFile);

export const JOBS_DIR = path.join(HOME, ".triad-studio", "jobs");

export interface JobMeta {
  studioTurnId?: string;
  id: string;
  kind?: string;
  status?: string;
  phase?: string;
  summary?: string;
  cwd?: string;
  pid?: number;
  startedAt?: string;
  createdAt?: string;
  finishedAt?: string;
  exitCode?: number;
  provider?: string;
  role?: string;
  model?: string;
  /** Previous job whose result seeded this one, when it could not be resumed in place. */
  resumedFrom?: string;
  deniedActions?: Array<{ action: string; displayName: string }>;
  args?: unknown;
  studioResumeId?: string;
  studioReplies?: Array<{ id: string; markdown: string; ts: string }>;
}

export function jobDir(id: string): string {
  return path.join(JOBS_DIR, id);
}

export function jobLogPath(id: string, meta: Pick<JobMeta, "provider"> | null | undefined): string {
  return path.join(jobDir(id), providerFor(meta?.provider).logFile);
}

export function listJobs(): Array<{ dirName: string; metaPath: string; meta: JobMeta }> {
  if (!fs.existsSync(JOBS_DIR)) return [];
  const jobs: Array<{ dirName: string; metaPath: string; meta: JobMeta }> = [];
  for (const dir of fs.readdirSync(JOBS_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const metaPath = path.join(JOBS_DIR, dir.name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      jobs.push({ dirName: dir.name, metaPath, meta: JSON.parse(fs.readFileSync(metaPath, "utf8")) as JobMeta });
    } catch {
      // Skip unreadable job metadata
    }
  }
  return jobs;
}

export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function interruptProcessTree(pid: number): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    await execFileAsync("pkill", ["-TERM", "-P", String(pid)], { timeout: 3000 }).catch(() => {});
  } catch { /* ignore */ }
  try {
    process.kill(pid, "SIGTERM");
  } catch { /* already gone */ }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 120));
  }
  if (isPidAlive(pid)) {
    try {
      await execFileAsync("pkill", ["-KILL", "-P", String(pid)], { timeout: 2000 }).catch(() => {});
    } catch { /* ignore */ }
    try {
      process.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
  }
}

/**
 * Each cancel or resume bumps a job's generation; a resume whose close handler
 * fires after a newer cancel/resume must not overwrite the newer status.
 */
export const resumeGenerations = new Map<string, number>();

export async function cancelJob(id: string): Promise<{ ok: boolean; error?: string }> {
  const metaPath = path.join(jobDir(id), "meta.json");
  if (!fs.existsSync(metaPath)) return { ok: false, error: "任务不存在" };
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as JobMeta;
    resumeGenerations.set(id, (resumeGenerations.get(id) ?? 0) + 1);
    if ((meta.status === "running" || meta.status === "starting") && typeof meta.pid === "number" && isPidAlive(meta.pid)) {
      await interruptProcessTree(meta.pid);
    }
    const updated = { ...meta, status: "cancelled", phase: "cancelled by user", finishedAt: new Date().toISOString() };
    fs.writeFileSync(metaPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
