import fs from "node:fs";
import path from "node:path";
import { listChats } from "./chats.js";
import { CODEX_JOBS_DIR, orchestrateViaGemini, readConfig, readInterventions, safeId, saveIntervention } from "./collectors.js";
import type { InterventionRecord } from "./streamParser.js";

// Only the latest reviewed turn may report back. A follow-up, stop or resume
// invalidates the old result. Never hold the dispatch queue while a job runs.
export function watchDelivery(taskId: string, jobId: string, turn: InterventionRecord, changed: () => void) {
  if (!safeId(jobId)) return;
  const dir = path.join(CODEX_JOBS_DIR, jobId);
  const current = () => readInterventions(taskId).at(-1)?.id === turn.id;
  const deadline = Date.now() + 24 * 3600_000;
  function check() {
    if (Date.now() >= deadline || !current()) return;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    } catch {
      if (fs.existsSync(dir)) setTimeout(check, 1500).unref();
      return;
    }
    if ((meta.studioResumeId || meta.studioTurnId) !== turn.id) return;
    if (meta.status === "starting" || meta.status === "running") {
      setTimeout(check, 1500).unref();
      return;
    }
    if (meta.status !== "completed") return;
    let delivery;
    try { delivery = fs.readFileSync(path.join(dir, "output.txt"), "utf8").trim(); }
    catch { return; }
    if (!delivery) return;
    // The acceptance must know which steps the executor was not allowed to run.
    const denied = Array.isArray(meta.deniedActions) ? meta.deniedActions as Array<{ action?: string; displayName?: string }> : [];
    if (denied.length) delivery += "\n\n[工作台记录] 执行者被拒绝的操作（未执行，相关结果未经验证）：" +
      denied.map(a => a.displayName || a.action).join("、");
    void review(meta.cwd, delivery).catch(error => console.error("Delivery review:", error));
  }
  async function review(cwd: string, delivery: string) {
    const dispatchTs = turn.dispatchTs || turn.resultTs;
    saveIntervention(taskId, { ...turn, dispatchTs, ownerPid: process.pid, status: "running", routedTo: "direct" });
    changed();
    const result = await orchestrateViaGemini({ cwd, summary: "", context: "", userText: turn.text,
      turnId: turn.id, delivery: delivery.slice(-12000) }).catch(() => null);
    const text = result?.ok && result.route === "direct" ? result.reply.trim() : "";
    const ts = new Date().toISOString();
    const latest = current();
    saveIntervention(taskId, { ...turn, dispatchTs, resultTs: ts, status: "completed",
      acceptance: latest ? { ts, text, model: result?.model ?? readConfig().roles!.planner.model } : undefined });
    changed();
  }
  check();
}

export function recoverDeliveries(changed: () => void) {
  for (const chat of listChats()) {
    const turn = readInterventions(chat.id).at(-1);
    if (turn?.status === "completed" && turn.consultTs && turn.linkedJobId && !turn.acceptance) {
      watchDelivery(chat.id, turn.linkedJobId, turn, changed);
    }
  }
}
