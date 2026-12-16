import type { ActiveRun, LedgerEntry } from "./types.js";
import type { InterventionRecord } from "./streamParser.js";
import { CLASSIC_SLOTS, SLOT_ROLES, type SlotAgents } from "./roles/config.js";

type Turn = { owner: string; record: InterventionRecord };
type Status = LedgerEntry["status"];

export interface Thread {
  entry: LedgerEntry;
  members: LedgerEntry[];
  turns: InterventionRecord[];
  codexId?: string;
}

const time = (ts: string) => Date.parse(ts) || 0;
const attention = (status: Status) => status === "failed" || status === "blocked";

// A run belongs to the turn which started it. A legacy run may itself have
// replies and children. Resolve the whole chain before pagination or filtering.
export function groupThreads(
  entries: Map<string, LedgerEntry>, runs: ActiveRun[],
  records: Map<string, InterventionRecord[]>, matchesReport: (id: string, reply: string) => boolean,
  slots: SlotAgents = CLASSIC_SLOTS
) {
  const owners = new Map<string, Turn>();
  const links = new Map<string, Turn>();
  const consults = [...entries.values()].filter(e => e.channel === "claude" && e.detailSource?.type === "consult");
  for (const [owner, list] of records) {
    const parent = entries.get(owner);
    if (!parent) continue;
    for (const record of list) {
      const turn = { owner, record };
      owners.set(record.id, turn);
      if (record.linkedJobId && !links.has(record.linkedJobId)) links.set(record.linkedJobId, turn);
      if (record.linkedConsultId) links.set(record.linkedConsultId, turn);
      // Old Claude replies lack a report ID. Require the identical answer and
      // one unique report for this project within the original request window.
      else if (record.replyMarkdown && record.resultTs) {
        const candidates = consults.filter(e => e.id !== owner && e.cwd === parent.cwd &&
          time(e.timestamp) >= time(record.ts) && time(e.timestamp) <= time(record.resultTs!) &&
          matchesReport(e.id, record.replyMarkdown!));
        if (candidates.length === 1) links.set(candidates[0].id, turn);
      }
    }
  }
  for (const item of [...entries.values(), ...runs]) {
    const turn = item.studioTurnId && owners.get(item.studioTurnId);
    if (turn) links.set(item.id, turn);
  }
  function root(id: string) {
    const seen = new Set<string>();
    let current = id;
    while (links.has(current)) {
      if (seen.has(current)) return id;
      seen.add(current);
      current = links.get(current)!.owner;
    }
    return current;
  }

  const threads = new Map<string, Thread>();
  for (const member of entries.values()) {
    const id = root(member.id);
    const thread: Thread = threads.get(id) ?? { entry: { ...entries.get(id)! }, members: [], turns: [] };
    thread.members.push(member);
    thread.turns.push(...records.get(member.id) ?? []);
    threads.set(id, thread);
  }
  const active = new Map(runs.map(run => [run.id, { ...run, conversationId: root(run.id) }]));
  for (const { entry, turns } of threads.values()) {
    for (const turn of turns) {
      if (turn.status !== "running" || turn.queued || turn.target === "note") continue;
      if (runs.some(r => r.studioTurnId === turn.id)) continue;
      const slot = turn.routedTo && turn.routedTo !== "direct" ? turn.routedTo : turn.target;
      const agent = slots[slot];
      const id = "turn-" + turn.id;
      active.set(id, { id, conversationId: entry.id, agent, from: slots.gemini, to: agent, role: SLOT_ROLES[slot],
        domain: entry.domain, model: slot === entry.channel ? entry.model : "", cwd: entry.cwd,
        startedAt: turn.ts, source: "tri-body-active", summary: entry.summary });
    }
  }
  for (const thread of threads.values()) {
    const { entry, members, turns } = thread;
    turns.sort((a, b) => time(a.ts) - time(b.ts));
    const latest = turns.at(-1);
    const running = [...active.values()].filter(run => run.conversationId === entry.id);
    const codex = members.filter(m => m.detailSource?.type === "codex-job")
      .sort((a, b) => time(b.timestamp) - time(a.timestamp));
    const liveJobs = codex.filter(job => job.status === "running");
    const lastTarget = turns.slice().reverse().find(t => t.linkedJobId && codex.some(m => m.id === t.linkedJobId))?.linkedJobId;
    thread.codexId = liveJobs[0]?.id ?? lastTarget ?? codex[0]?.id;
    entry.runningCodexIds = liveJobs.map(job => job.id);
    const participants = new Set(members.map(m => m.agent ?? slots[m.channel]));
    for (const run of running) participants.add(run.agent);
    for (const turn of turns) {
      if (turn.target !== "note") participants.add(slots[turn.target]);
      if (turn.replyMarkdown) participants.add(slots.claude);
      if (turn.routedTo && turn.routedTo !== "direct") participants.add(slots[turn.routedTo]);
    }
    entry.participants = [...participants];
    if (!latest) continue;

    // A background worker may finish after a later question was answered.
    // Keep failures visible until the next turn after the failure.
    const results = members.filter(m => (m.channel === "codex" && m.durationMs !== null &&
      time(m.timestamp) + m.durationMs >= time(latest.ts)) || links.get(m.id)?.record.id === latest.id ||
      m.id === latest.linkedJobId || (m.id === entry.id && m.channel === "codex" &&
        !latest.linkedJobId && (latest.target === "codex" || latest.routedTo === "codex")));
    const failed = results.find(m => attention(m.status));
    if (results.some(m => m.needsReview)) entry.needsReview = true;
    const busy = running.length || turns.some(t => t.status === "running") || members.some(m => m.status === "running");
    entry.status = busy ? "running" : latest.status && attention(latest.status) ? latest.status :
      failed?.status ?? (results.some(m => m.status === "cancelled") ? "cancelled" : latest.status ?? "completed");
    entry.needsHuman = attention(entry.status);
    if (turns.every(turn => !turn.ownerPid)) {
      const original = entries.get(entry.id)!;
      entry.legacyReadStamp = [original.timestamp, original.status, original.durationMs ?? ""].join("/");
    }
    entry.timestamp = latest.ts;
    entry.durationMs = busy ? null : Math.max(0, time(latest.resultTs || latest.ts) - time(latest.ts),
      ...results.map(m => time(m.timestamp) + (m.durationMs ?? 0) - time(latest.ts)));
  }
  return { threads, active, root, links };
}
