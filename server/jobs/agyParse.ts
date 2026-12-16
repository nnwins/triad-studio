import fs from "node:fs";
import path from "node:path";

import type { ParsedConversation, StreamBlock } from "../streamParser.js";
import type { JobMeta } from "./store.js";

type Meta = JobMeta & { model?: string; deniedActions?: Array<{ action?: string; displayName?: string }> };

interface AgyEvent {
  event?: string;
  ts?: string;
  prompt?: string;
  text?: string;
  step_update?: {
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    tool_info?: { name?: string; parameters?: Record<string, unknown>; error?: { message?: string } };
  };
}

const FILE_TOOLS = new Set(["write_file", "edit_file", "replace_file_content", "multi_replace_file_content", "write_to_file"]);
const pathParam = (p: Record<string, unknown>) =>
  [p.Path, p.TargetFile, p.AbsolutePath, p.FilePath, p.path].find((v): v is string => typeof v === "string") ?? "";

/** Reads an agy executor job: the stream-json log written by agy-dispatch.mjs. */
export function parseAgyJobConversation(dir: string, jobId: string): ParsedConversation {
  const metaPath = path.join(dir, "meta.json");
  const logPath = path.join(dir, "agy.log");
  const outputPath = path.join(dir, "output.txt");
  const empty = { commands: 0, filesChanged: 0, commentaryTurns: 0 };
  if (!fs.existsSync(metaPath)) {
    return { ok: false, title: jobId, agent: "gemini", model: "", status: "unknown", blocks: [], rawText: "未找到任务记录。", summaryCounts: empty };
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Meta;
  const model = meta.model || "";
  const agent = model.startsWith("claude-") ? "claude" as const : "gemini" as const;
  const logRaw = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const outputRaw = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").trim() : "";

  const blocks: StreamBlock[] = [];
  let seq = 0;
  let commands = 0;
  const files = new Map<string, { path: string; added: number; removed: number; hunks: string }>();
  const flushFiles = () => {
    if (!files.size) return;
    blocks.push({ id: `diff-${++seq}`, type: "diff_group", files: [...files.values()] });
    files.clear();
  };
  let changedFiles = 0;
  for (const line of logRaw.split("\n")) {
    let event: AgyEvent;
    try { event = JSON.parse(line) as AgyEvent; } catch { continue; }
    if (event.event === "triad_prompt" && event.prompt) {
      flushFiles();
      const body = event.prompt.trim();
      blocks.push({ id: `brief-${++seq}`, type: "brief", agent: "gemini", title: meta.summary?.trim() || "执行任务单", tags: [],
        body: body.length > 4000 ? body.slice(0, 4000) + "\n\n... (完整任务单已截断)" : body, ...(event.ts ? { ts: event.ts } : {}) });
      continue;
    }
    const step = event.event === "step_update" ? event.step_update : undefined;
    if (!step || step.step_type !== "tool" || (step.state !== "DONE" && step.state !== "ERROR")) continue;
    const name = step.tool_name || step.tool_info?.name || "tool";
    const params = step.tool_info?.parameters ?? {};
    const error = step.tool_info?.error?.message?.split("\n")[0] ?? "";
    if (name === "run_command") {
      flushFiles();
      commands++;
      blocks.push({ id: `cmd-${++seq}`, type: "command", command: String(params.CommandLine ?? params.command ?? ""),
        ...(typeof params.Cwd === "string" ? { cwd: params.Cwd } : {}), exitCode: step.state === "ERROR" ? 1 : 0, output: error.slice(0, 4000) });
    } else if (FILE_TOOLS.has(name) && step.state === "DONE" && pathParam(params)) {
      const file = pathParam(params);
      if (!files.has(file)) changedFiles++;
      files.set(file, { path: file, added: 0, removed: 0, hunks: "" });
    } else if (step.state === "ERROR") {
      flushFiles();
      blocks.push({ id: `tool-${++seq}`, type: "commentary", agent, title: `${name} 未完成`, text: error });
    }
  }
  flushFiles();

  for (const reply of meta.studioReplies ?? []) {
    blocks.push({ id: "final-" + reply.id, type: "final_markdown", agent, model, markdown: reply.markdown, ts: reply.ts });
  }
  if (outputRaw && (!meta.studioResumeId || meta.status === "completed")) {
    blocks.push({ id: `final-${meta.studioResumeId || jobId}`, type: "final_markdown", agent, model, markdown: outputRaw,
      live: meta.status === "running" });
  } else if (meta.status === "running" || meta.status === "starting") {
    blocks.push({ id: `live-${jobId}`, type: "commentary", agent, title: "执行中", text: "", live: true });
  }
  if (meta.deniedActions?.length && meta.status === "completed") {
    blocks.push({ id: `denied-${meta.studioResumeId || jobId}`, type: "guard_notice", agent, code: 1, title: "需要人工核对",
      message: "以下操作被自动拒绝，未执行：" + meta.deniedActions.map(a => a.displayName || a.action).join("、") + "。相关结果未经验证。" });
  }

  const logTime = fs.statSync(fs.existsSync(logPath) ? logPath : metaPath).mtime.toISOString();
  for (const block of blocks) {
    block.ts ??= block.type === "brief" ? meta.startedAt || logTime
      : block.type === "final_markdown" || block.type === "guard_notice" ? meta.finishedAt || logTime : logTime;
  }
  return {
    ok: true, title: meta.summary?.trim() || jobId, agent, model, status: meta.status || "completed",
    filePath: fs.existsSync(outputPath) ? outputPath : logPath, blocks, rawText: (outputRaw || logRaw).slice(-80000),
    summaryCounts: { commands, filesChanged: changedFiles, commentaryTurns: 0 }
  };
}
