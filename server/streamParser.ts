import fs from "node:fs";
import path from "node:path";
import { AGENT_NAMES, CLASSIC_SLOTS, SLOT_ROLES, agentOfModel, type RoleName, type SlotAgents } from "./roles/config.js";

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "audio" | "file";
  path: string;
  url: string;
  durationSeconds?: number;
}

export interface InterventionRecord {
  id: string;
  ts: string;
  target: "gemini" | "note" | "codex" | "claude";
  text: string;
  attachments?: AttachmentRef[];
  /** Route the planner chose, as returned to the client. */
  route?: "direct" | "codex" | "claude" | "review_then_code";
  /** Role slot that handled the turn; agent lookups and job links key on it. */
  routedTo?: "direct" | "codex" | "claude";
  geminiReply?: string;
  /** Model that wrote geminiReply. Older records omit it. */
  plannerModel?: string;
  geminiTs?: string;
  consultTs?: string;
  dispatchTs?: string;
  acceptance?: { ts: string; text: string; model: string };
  linkedJobId?: string;
  linkedConsultId?: string;
  queued?: boolean;
  ownerPid?: number;
  replyMarkdown?: string;
  model?: string;
  status?: "running" | "completed" | "blocked" | "failed";
  resultTs?: string;
  error?: string;
}

export type StreamBlock = { ts?: string; worker?: string; role?: RoleName } & (
  | {
      id: string;
      type: "brief";
      agent: "gemini" | "claude" | "codex";
      title: string;
      tags: Array<{ label: string; value: string }>;
      body: string;
    }
  | {
      id: string;
      type: "commentary";
      agent: "gemini" | "claude" | "codex";
      title: string;
      text: string;
      live?: boolean;
    }
  | {
      id: string;
      type: "command";
      command: string;
      cwd?: string;
      exitCode: number;
      durationText?: string;
      output: string;
    }
  | {
      id: string;
      type: "diff_group";
      files: Array<{
        path: string;
        added: number;
        removed: number;
        hunks: string;
      }>;
    }
  | {
      id: string;
      type: "guard_notice";
      agent?: "gemini" | "claude" | "codex";
      code: number;
      title: string;
      message: string;
      interventionId?: string;
    }
  | {
      id: string;
      type: "final_markdown";
      agent: "gemini" | "claude" | "codex";
      model: string;
      markdown: string;
      live?: boolean;
    }
  | { id: string; type: "user_message"; text: string; target: InterventionRecord["target"]; attachments?: AttachmentRef[]; ts: string }
);

export function mergeInterventions(conversation: ParsedConversation, records: InterventionRecord[], slots: SlotAgents = CLASSIC_SLOTS): ParsedConversation {
  const blocks = [...conversation.blocks];
  for (const record of records) {
    blocks.push({ type: "user_message", id: record.id, text: record.text, target: record.target, ...(record.attachments?.length ? { attachments: record.attachments } : {}), ts: record.ts });
    const ts = record.resultTs || record.ts;
    if (record.target === "gemini") {
      if (record.geminiReply) {
        const model = record.plannerModel || "gemini-4-neon-high";
        blocks.push({ type: "final_markdown", id: `${record.id}-gemini`, agent: agentOfModel(model, slots.gemini), role: "planner", model, markdown: record.geminiReply, ts: record.geminiTs || ts });
      }
      if (record.replyMarkdown) {
        blocks.push({ type: "final_markdown", id: `${record.id}-reply`, agent: agentOfModel(record.model, "claude"), role: "advisor", model: record.model || "claude-opus-5-5-medium", markdown: record.replyMarkdown, ts: record.consultTs || ts });
      }
    } else if (record.target === "claude" && record.replyMarkdown) {
      blocks.push({ type: "final_markdown", id: `${record.id}-reply`, agent: agentOfModel(record.model, "claude"), role: "advisor", model: record.model || "", markdown: record.replyMarkdown, ts: record.consultTs || ts });
    }
    if (record.acceptance) {
      const { text, model, ts } = record.acceptance;
      const agent = agentOfModel(model, slots.gemini);
      if (text) blocks.push({ type: "final_markdown", id: record.id + "-acceptance", agent, role: "planner", model, markdown: text, ts });
      else blocks.push({ type: "guard_notice", id: record.id + "-review-error", agent, role: "planner", code: 1,
        title: "自动核对未完成", message: "请查看上面的执行报告。", ts });
    }
    if (record.status === "blocked" || record.status === "failed") {
      const slot = record.routedTo && record.routedTo !== "direct" ? record.routedTo : record.target === "note" ? null : record.target;
      blocks.push({ type: "guard_notice", id: `${record.id}-notice`, agent: slot ? slots[slot] : conversation.agent, ...(slot ? { role: SLOT_ROLES[slot] } : {}),
        code: record.status === "blocked" ? 42 : 1,
        title: record.status === "blocked" ? "额度不足" : "发送失败", message: record.error || "请求未完成", interventionId: record.id, ts });
    } else if (record.status === "running" && record.target !== "note") {
      const slot = record.routedTo && record.routedTo !== "direct" ? record.routedTo : record.target;
      const agent = slots[slot];
      const title = record.queued ? "排队" : record.dispatchTs && slot === "gemini" ? `${AGENT_NAMES[agent]} 正在核对结果…`
        : slot === "gemini" ? `${AGENT_NAMES[agent]} 正在调度…` : "等待回复";
      blocks.push({ type: "commentary", id: `${record.id}-pending`, agent, role: SLOT_ROLES[slot], title, text: "", live: true, ts });
    }
  }  // Stable sort preserves source order when a log batch has a shared timestamp.
  blocks.sort((a, b) => (Date.parse(a.ts || "") || 0) - (Date.parse(b.ts || "") || 0));
  return { ...conversation, blocks };
}

export interface ParsedConversation {
  ok: boolean;
  title: string;
  agent: "gemini" | "claude" | "codex";
  model: string;
  status: string;
  filePath?: string;
  blocks: StreamBlock[];
  rawText: string;
  summaryCounts: {
    commands: number;
    filesChanged: number;
    commentaryTurns: number;
  };
}

function extractBriefTags(prompt: string): { tags: Array<{ label: string; value: string }>; body: string } {
  const tags: Array<{ label: string; value: string }> = [];
  const goalMatch = prompt.match(/(?:#\s*目标|goal\s*[:：])\s*\n?([^\n]+)/i);
  const verifyMatch = prompt.match(/(?:#\s*验收命令|VERIFICATION\s*[:：]?|verify\s*[:：])\s*\n+([^\n]+)/i);
  const ownedMatch = prompt.match(/(?:OWNED PATHS[^\n]*|#\s*目标文件|#\s*允许修改范围)\s*\n+([^\n]+)/i);
  const clean = (s: string) => s.replace(/^[-*:\s：]+/, "").trim().slice(0, 90);
  if (goalMatch?.[1] && clean(goalMatch[1])) tags.push({ label: "目标", value: clean(goalMatch[1]) });
  if (ownedMatch?.[1] && clean(ownedMatch[1])) tags.push({ label: "边界", value: clean(ownedMatch[1]) });
  if (verifyMatch?.[1] && clean(verifyMatch[1])) tags.push({ label: "验收", value: clean(verifyMatch[1]) });
  return { tags, body: prompt.trim() };
}

function parseDiffChunk(diffText: string): { path: string; added: number; removed: number; hunks: string } {
  const lines = diffText.split("\n");
  const header = lines[0] || "";
  const m = header.match(/diff --git a\/(.+?)\s+b\/(.+)/);
  const filePath = m ? m[2] : header.replace(/^diff --git\s+/, "").trim() || "unknown";
  let added = 0;
  let removed = 0;
  const kept: string[] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    if (kept.length < 160) kept.push(line);
  }
  if (lines.length > 161) {
    kept.push(`... (共 ${lines.length} 行，已节选前 160 行)`);
  }
  return { path: filePath, added, removed, hunks: kept.join("\n") };
}

export function parseCodexJobConversation(jobDir: string, jobId: string): ParsedConversation {
  const metaPath = path.join(jobDir, "meta.json");
  const logPath = path.join(jobDir, "codex.log");
  const outputPath = path.join(jobDir, "output.txt");

  if (!fs.existsSync(metaPath)) {
    return {
      ok: false,
      title: jobId,
      agent: "codex",
      model: "codex-pro",
      status: "unknown",
      blocks: [],
      rawText: "未找到任务记录。",
      summaryCounts: { commands: 0, filesChanged: 0, commentaryTurns: 0 }
    };
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
    summary?: string;
    status?: string;
    kind?: string;
    cwd?: string;
    exitCode?: number;
    startedAt?: string;
    createdAt?: string;
    finishedAt?: string;
    studioResumeId?: string;
    studioReplies?: Array<{ id: string; markdown: string; ts: string }>;
  };

  const logRaw = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const outputRaw = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").trim() : "";

  const modelMatch = logRaw.match(/^model:\s*(.+)$/m);
  const model = modelMatch ? modelMatch[1].trim() : "codex-pro";

  const blocks: StreamBlock[] = [];
  let seq = 0;
  let commandCount = 0;
  let commentaryCount = 0;
  const pendingDiffs: Array<{ path: string; added: number; removed: number; hunks: string }> = [];

  const flushDiffs = () => {
    if (pendingDiffs.length === 0) return;
    // Deduplicate same path keeping latest hunk summary
    const byPath = new Map<string, { path: string; added: number; removed: number; hunks: string }>();
    for (const d of pendingDiffs) {
      const prev = byPath.get(d.path);
      if (prev) {
        byPath.set(d.path, {
          path: d.path,
          added: prev.added + d.added,
          removed: prev.removed + d.removed,
          hunks: d.hunks
        });
      } else {
        byPath.set(d.path, d);
      }
    }
    blocks.push({
      id: `diff-${++seq}`,
      type: "diff_group",
      files: Array.from(byPath.values())
    });
    pendingDiffs.length = 0;
  };

  const lines = logRaw.split("\n");
  let i = 0;
  // Skip Codex banner header until `user` or `codex` or `exec`
  while (i < lines.length && !["user", "codex", "exec", "thinking"].includes(lines[i].trim())) {
    i++;
  }

  while (i < lines.length) {
    const marker = lines[i].trim();

    if (marker === "user") {
      i++;
      const buf: string[] = [];
      while (i < lines.length && !["codex", "exec", "thinking", "tokens used"].includes(lines[i].trim())) {
        buf.push(lines[i]);
        i++;
      }
      const promptText = buf.join("\n").trim();
      if (promptText) {
        const { tags, body } = extractBriefTags(promptText);
        blocks.push({
          id: `brief-${++seq}`,
          type: "brief",
          agent: "gemini",
          title: meta.summary?.trim() || "Codex 任务单",
          tags,
          body: body.length > 4000 ? body.slice(0, 4000) + "\n\n... (完整任务单已截断)" : body
        });
      }
      continue;
    }

    if (marker === "thinking" || marker === "codex") {
      flushDiffs();
      i++;
      const buf: string[] = [];
      while (
        i < lines.length &&
        !["user", "codex", "exec", "thinking", "tokens used"].includes(lines[i].trim()) &&
        !lines[i].startsWith("diff --git ")
      ) {
        buf.push(lines[i]);
        i++;
      }
      const text = buf.join("\n").trim();
      if (text && text !== outputRaw && !meta.studioReplies?.some(reply => reply.markdown === text)) {
        commentaryCount++;
        const firstLine = text.split("\n").find((l) => l.trim())?.trim() || "处理中";
        blocks.push({
          id: `comment-${++seq}`,
          type: "commentary",
          agent: "codex",
          title: marker === "thinking" ? `思考 · ${firstLine.slice(0, 42)}` : firstLine.slice(0, 56),
          text: text.length > 2400 ? text.slice(0, 2400) + "\n..." : text
        });
      }
      continue;
    }

    if (marker === "exec") {
      flushDiffs();
      i++;
      let cmdLine = (lines[i] || "").trim();
      i++;
      let exitCode = 0;
      let durationText: string | undefined;
      const inlineStatus = cmdLine.match(/\s+(succeeded|exited (-?\d+)) in ([^:]+):?$/i);
      if (inlineStatus) {
        exitCode = Number(inlineStatus[2] || 0);
        durationText = inlineStatus[3].trim();
        cmdLine = cmdLine.slice(0, inlineStatus.index).trim();
      } else if (i < lines.length) {
        const statusLine = lines[i].trim();
        const okM = statusLine.match(/^succeeded in ([^:]+):?/i);
        const failM = statusLine.match(/^exited (-?\d+) in ([^:]+):?/i);
        if (okM) {
          exitCode = 0;
          durationText = okM[1].trim();
          i++;
        } else if (failM) {
          exitCode = Number(failM[1]);
          durationText = failM[2].trim();
          i++;
        }
      }
      const outBuf: string[] = [];
      while (
        i < lines.length &&
        !["user", "codex", "exec", "thinking", "tokens used"].includes(lines[i].trim()) &&
        !lines[i].startsWith("diff --git ")
      ) {
        if (outBuf.length < 60) outBuf.push(lines[i]);
        i++;
      }
      // Clean `/bin/zsh -lc '...' in /path`
      let cleanCmd = cmdLine;
      let cwd: string | undefined;
      const zshM = cmdLine.match(/^\/bin\/(?:zsh|bash)\s+-lc\s+(['"])([\s\S]*)\1(?:\s+in\s+(.+))?$/);
      if (zshM) {
        cleanCmd = zshM[2];
        cwd = zshM[3];
      }
      if (cleanCmd) {
        commandCount++;
        blocks.push({
          id: `cmd-${++seq}`,
          type: "command",
          command: cleanCmd,
          cwd,
          exitCode,
          durationText,
          output: outBuf.join("\n").trim().slice(0, 4000)
        });
      }
      continue;
    }

    if (lines[i].startsWith("diff --git ")) {
      const diffBuf = [lines[i]];
      i++;
      while (
        i < lines.length &&
        !lines[i].startsWith("diff --git ") &&
        !["user", "codex", "exec", "thinking", "tokens used"].includes(lines[i].trim())
      ) {
        diffBuf.push(lines[i]);
        i++;
      }
      pendingDiffs.push(parseDiffChunk(diffBuf.join("\n")));
      continue;
    }

    i++;
  }

  flushDiffs();

  for (const reply of meta.studioReplies ?? []) {
    blocks.push({ id: "final-" + reply.id, type: "final_markdown", agent: "codex", model,
      markdown: reply.markdown, ts: reply.ts });
  }
  if (outputRaw && (!meta.studioResumeId || meta.status === "completed")) {
    blocks.push({
      id: `final-${meta.studioResumeId || jobId}`,
      type: "final_markdown",
      agent: "codex",
      model,
      markdown: outputRaw,
      live: meta.status === "running"
    });
  } else if (meta.status === "running") {
    blocks.push({
      id: `live-${jobId}`,
      type: "commentary",
      agent: "codex",
      title: "执行中",
      text: "",
      live: true
    });
  }

  const totalFiles = blocks
    .filter((b): b is Extract<StreamBlock, { type: "diff_group" }> => b.type === "diff_group")
    .reduce((acc, g) => acc + g.files.length, 0);

  const logTime = fs.statSync(fs.existsSync(logPath) ? logPath : metaPath).mtime.toISOString();
  for (const block of blocks) {
    block.ts ??= block.type === "brief" ? meta.startedAt || meta.createdAt || logTime
      : block.type === "final_markdown" ? meta.finishedAt || logTime : logTime;
  }

  return {
    ok: true,
    title: meta.summary?.trim() || jobId,
    agent: "codex",
    model,
    status: meta.status || "completed",
    filePath: fs.existsSync(outputPath) ? outputPath : logPath,
    blocks,
    rawText: (outputRaw || logRaw).slice(-80000),
    summaryCounts: {
      commands: commandCount,
      filesChanged: totalFiles,
      commentaryTurns: commentaryCount
    }
  };
}

export function parseClaudeConsultConversation(reportPath: string, consultId: string): ParsedConversation {
  if (!fs.existsSync(reportPath)) {
    return {
      ok: false,
      title: consultId,
      agent: "claude",
      model: "claude-opus-5-5-medium",
      status: "unknown",
      blocks: [],
      rawText: "未找到顾问报告。",
      summaryCounts: { commands: 0, filesChanged: 0, commentaryTurns: 0 }
    };
  }

  const raw = fs.readFileSync(reportPath, "utf8");
  const modelM = raw.match(/-\s*\*\*Model\*\*:\s*(.+)/);
  const reasonM = raw.match(/-\s*\*\*Reason\*\*:\s*(.+)/);
  const durationM = raw.match(/-\s*\*\*Duration\*\*:\s*(.+)/);
  const guardM = raw.match(/-\s*\*\*Guard Decision\*\*:\s*(.+)/);
  const exitM = raw.match(/-\s*\*\*Exit Code\*\*:\s*(\d+)/);

  const model = modelM?.[1]?.trim() || "claude-opus-5-5-medium";
  const reason = reasonM?.[1]?.trim() || "aesthetic";
  const duration = durationM?.[1]?.trim();
  const guard = guardM?.[1]?.trim();
  const exitCode = exitM ? Number(exitM[1]) : 0;
  const ts = raw.match(/-\s*\*\*Timestamp\*\*:\s*(.+)/)?.[1]?.trim() || fs.statSync(reportPath).mtime.toISOString();

  const blocks: StreamBlock[] = [];
  let seq = 0;

  // Extract question inside ## Prompt -> ## 咨询内容 (before ## 附带上下文文件 or ## Advisor Output)
  const promptIdx = raw.indexOf("\n## Prompt");
  const outputIdx = raw.indexOf("\n## Advisor Output");
  const stderrIdx = raw.indexOf("\n## Stderr");

  if (promptIdx !== -1) {
    const promptSection = raw.slice(promptIdx, outputIdx !== -1 ? outputIdx : raw.length);
    const qMatch = promptSection.match(/## 咨询内容\n([\s\S]*?)(?:\n## 附带上下文文件|$)/);
    const questionText = (qMatch?.[1] ?? promptSection).trim();
    const ctxMatches = [...promptSection.matchAll(/## 附带上下文文件:\s*(.+)/g)].map((m) => m[1].trim());

    const tags: Array<{ label: string; value: string }> = [{ label: "场景", value: reason }];
    if (ctxMatches.length > 0) tags.push({ label: "附带上下文", value: ctxMatches.map((p) => path.basename(p)).join(", ") });
    if (duration) tags.push({ label: "耗时", value: duration });

    blocks.push({
      id: `brief-${++seq}`,
      type: "brief",
      agent: "gemini",
      title: "只读请示问题",
      tags,
      body: questionText.slice(0, 3200)
    });
  }

  if (guard) {
    blocks.push({
      id: `comment-${++seq}`,
      type: "commentary",
      agent: "claude",
      title: `额度守门 · ${model}`,
      text: guard
    });
  }

  if (outputIdx !== -1) {
    const end = stderrIdx !== -1 && stderrIdx > outputIdx ? stderrIdx : raw.length;
    const answer = raw.slice(outputIdx + "\n## Advisor Output".length, end).trim();
    if (answer && answer !== "(empty stdout)") {
      blocks.push({
        id: `final-${++seq}`,
        type: "final_markdown",
        agent: "claude",
        model,
        markdown: answer
      });
    } else if (stderrIdx !== -1) {
      const errText = raw.slice(stderrIdx + "\n## Stderr".length).trim();
      blocks.push({
        id: `guard-${++seq}`,
        type: "guard_notice",
        code: exitCode || 1,
        title: "本次请示未返回正文",
        message: errText.replace(/```/g, "").trim()
      });
    }
  }

  return {
    ok: true,
    title: `Claude 顾问 · ${reason}`,
    agent: "claude",
    model,
    status: exitCode === 0 ? "completed" : "failed",
    filePath: reportPath,
    blocks: blocks.map((block) => ({ ...block, ts })),
    rawText: raw.slice(0, 120000),
    summaryCounts: {
      commands: 0,
      filesChanged: 0,
      commentaryTurns: guard ? 1 : 0
    }
  };
}

export function buildDemoConversation(id: string): ParsedConversation {
  if (id === "demo-consult-blocked") {
    return {
      ok: true,
      title: "触发退出码 42 守门拦截",
      agent: "claude",
      model: "claude-opus-5-5-medium",
      status: "blocked",
      blocks: [
        {
          id: "demo-b-1",
          type: "brief",
          agent: "gemini",
          title: "动效开场分镜与节奏定调",
          tags: [
            { label: "目标", value: "确定 15 秒片头转场曲线与排版节奏" },
            { label: "模式", value: "plan · 只读" }
          ],
          body: "请帮我评估三段式片头的字体字阶、缓动曲线与留白比例，避免视觉过载。"
        },
        {
          id: "demo-b-2",
          type: "guard_notice",
          code: 42,
          title: "额度守门已拦截（退出码 42）",
          message: "Claude 当前剩余 12%，低于 15% 拦截线。可等待重置，或在确认后带 --force 继续。"
        }
      ],
      rawText: "[演练] exit code 42 · Claude 剩余 12% < 15%",
      summaryCounts: { commands: 0, filesChanged: 0, commentaryTurns: 0 }
    };
  }

  if (id === "demo-consult-aesthetic") {
    return {
      ok: true,
      title: "动效开场分镜与排版节奏定调",
      agent: "claude",
      model: "claude-opus-5-5-medium",
      status: "completed",
      blocks: [
        {
          id: "demo-c-1",
          type: "brief",
          agent: "gemini",
          title: "动效开场分镜与排版节奏定调",
          tags: [
            { label: "场景", value: "审美定调" },
            { label: "模式", value: "plan · 只读" }
          ],
          body: "为 Studio 宣传短视频定调前 8 秒开场节奏、缓动曲线与版式留白。"
        },
        {
          id: "demo-c-2",
          type: "commentary",
          agent: "claude",
          title: "额度守门 · claude-opus-5-5-medium",
          text: "额度充足，按只读顾问模式放行。"
        },
        {
          id: "demo-c-3",
          type: "final_markdown",
          agent: "claude",
          model: "claude-opus-5-5-medium",
          markdown:
            "### 定调建议\n\n1. **节奏划分**：0–2.5s 仅呈现纯白画布与中心主标题，2.5–6s 引入三模型连线动画，6–8s 定格在工作台全景。\n2. **缓动曲线**：统一使用 `cubic-bezier(0.2, 0.8, 0.2, 1)`，避免弹性回弹带来的轻浮感。\n3. **色阶克制**：正文保持 `#1D1D22`，仅在活跃连线与进度条使用三品牌微彩。"
        }
      ],
      rawText: "[演练] Claude 审美定调回复",
      summaryCounts: { commands: 0, filesChanged: 0, commentaryTurns: 1 }
    };
  }

  return {
    ok: true,
    title: "按定调规范生成 Remotion 动效组件与单测",
    agent: "codex",
    model: "gpt-6-astra",
    status: "completed",
    blocks: [
      {
        id: "demo-x-1",
        type: "brief",
        agent: "gemini",
        title: "按定调规范生成 Remotion 动效组件与单测",
        tags: [
          { label: "目标", value: "实现 8 秒开场转场组件与关键帧回归测试" },
          { label: "边界", value: "src/motion/**（不改动业务逻辑）" },
          { label: "验收", value: "npx tsc --noEmit && npm test" }
        ],
        body: "依据 Claude 的定调建议，编写可配置的 Remotion 开场镜头组件，统一缓动曲线并补充单元测试。"
      },
      {
        id: "demo-x-2",
        type: "commentary",
        agent: "codex",
        title: "思考 · 检查现有动效 Token 与时间轴配置",
        text: "已读取现有设计令牌与 Remotion 帧率配置（30fps），准备新建 OpeningScene.tsx 并补充曲线单元测试。"
      },
      {
        id: "demo-x-3",
        type: "command",
        command: "npx tsc --noEmit && npm test",
        cwd: "~/Documents/triad-studio",
        exitCode: 0,
        durationText: "1.4s",
        output: "✓ OpeningScene easing curve matches cubic-bezier(0.2, 0.8, 0.2, 1)\n✓ 4/4 tests passed (0 errors)"
      },
      {
        id: "demo-x-4",
        type: "diff_group",
        files: [
          {
            path: "src/motion/OpeningScene.tsx",
            added: 42,
            removed: 0,
            hunks: "@@ -0,0 +1,12 @@\n+export const STUDIO_EASE = [0.2, 0.8, 0.2, 1] as const;\n+export function OpeningScene({ frame }: { frame: number }) {\n+  const opacity = Math.min(1, frame / 18);\n+  return <div style={{ opacity }}>Studio</div>;\n+}"
          }
        ]
      },
      {
        id: "demo-x-5",
        type: "final_markdown",
        agent: "codex",
        model: "gpt-6-astra",
        markdown:
          "已完成 `OpeningScene.tsx` 与回归测试：\n\n- 严格遵循 `cubic-bezier(0.2, 0.8, 0.2, 1)` 缓动规范；\n- `npx tsc --noEmit && npm test` 全部通过（4/4）。"
      }
    ],
    rawText: "[演练] Codex 执行完成日志",
    summaryCounts: { commands: 1, filesChanged: 1, commentaryTurns: 1 }
  };
}
