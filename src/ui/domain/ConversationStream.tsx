import type { AttachmentRef, RoleName } from "../../types";
import { ROLE_LABELS } from "../../roles";
import { Attachment } from "./Attachment";
import { t, systemText, locale } from "../../i18n";
import React, { useEffect, useId, useState } from "react";
import { AGENT_BRAND, AgentLogo } from "../brand/AgentLogo";
import type { Agent } from "./AgentGlyph";
import { LoadingLabel } from "../primitives/Feedback";
import { Icon } from "../primitives/Icons";
import { AppendedText } from "./AppendedText";
import { RichMarkdown } from "./RichMarkdown";
import "./conversation.css";

export interface InterventionRecord {
  id: string;
  ts: string;
  target: "gemini" | "note" | "codex" | "claude";
  text: string;
  routedTo?: "direct" | "codex" | "claude";
  geminiReply?: string;
  linkedJobId?: string;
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
  | { id: string; type: "user_message"; text: string; attachments?: AttachmentRef[]; target: InterventionRecord["target"]; ts: string }
);

// Abbreviate home paths in displayed output. Keep source data and user messages intact.
const displayLog = (value: string) => value
  .replace(/\/Users\/[\w.-]+(?=\/)/g, "~")
  .replace(/^([bcdlps-][rwxstST-]{9}[@+]?\s+\d+\s+)\S+(?=\s+\S+\s+\d)/gm, "$1~");

// agy reports only the path of a written file, so a file with no counts and no hunks has unknown line counts, not zero.
const hasLineCounts = (file: { added: number; removed: number; hunks: string }) => file.added > 0 || file.removed > 0 || file.hunks !== "";

function Disclosure({ label, children, failed = false }: { label: string; children: React.ReactNode; failed?: boolean }) {
  const [open, setOpen] = useState(failed);
  const id = useId();
  useEffect(() => { if (failed) setOpen(true); }, [failed]);
  return <div className={`cs-disclosure ${failed ? "is-failed" : ""}`}>
    <button type="button" className="cs-disclosure-row" aria-expanded={open} aria-controls={id} onClick={e => { e.currentTarget.focus({ preventScroll: true }); setOpen(!open); }} data-tip={label}>
      <Icon name="chevronDown" size="sm" /><span className="cs-disclosure-label">{label}</span>
    </button>
    <div id={id} className="sp-collapse" data-open={open} inert={!open}><div><div className="cs-disclosure-content">{children}</div></div></div>
  </div>;
}

function Brief({ block }: { block: Extract<StreamBlock, { type: "brief" }> }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (block.body.length <= 600) return <RichMarkdown markdown={block.body} />;
  return <div className="cs-brief">
    <div className="sp-collapse" data-open={!expanded} inert={expanded}><div>
      <p className="cs-brief-preview">{block.body.split("\n").find(line => line.trim())}</p>
    </div></div>
    <button type="button" className="cs-text-button" aria-expanded={expanded} aria-controls={id} onClick={e => { e.currentTarget.focus({ preventScroll: true }); setExpanded(!expanded); }}>
      {expanded ? t("收起简报") : t("展开简报")}
    </button>
    <div id={id} className="sp-collapse" data-open={expanded} inert={!expanded}><div><RichMarkdown markdown={block.body} /></div></div>
  </div>;
}

function BlockContent({ block, fresh }: {
  block: StreamBlock;
  fresh: boolean;
}) {
  switch (block.type) {
    case "brief": return <Brief block={block} />;
    case "commentary": return block.live && !block.text ? <LoadingLabel>{systemText(block.title)}</LoadingLabel> : <Disclosure label={`${t("思考")} · ${systemText(displayLog(block.title).replace(/^思考\s*·\s*/, ""))}`}><pre className="cs-output">{block.text ? <AppendedText text={displayLog(block.text)} fresh={fresh} /> : t("等待输出")}</pre></Disclosure>;
    case "command": return <Disclosure failed={block.exitCode !== 0} label={`${t("已运行")} ${displayLog(block.command)}${block.durationText ? ` · ${block.durationText}` : ""}${block.exitCode !== 0 ? ` · ${t("退出")} ${block.exitCode}` : ""}`}><pre className="cs-output">{displayLog(block.output) || t("无终端输出")}</pre></Disclosure>;
    case "diff_group": {
      const counted = block.files.every(hasLineCounts);
      return <Disclosure label={`${t("修改 {n} 个文件", { n: block.files.length })}${counted ? ` +${block.files.reduce((n, f) => n + f.added, 0)} −${block.files.reduce((n, f) => n + f.removed, 0)}` : ""}`}>
        {block.files.map((file, index) => <div className="cs-diff-file" key={`${file.path}-${index}`}>
          <div className="cs-diff-file-name">{displayLog(file.path)} <span>{hasLineCounts(file) ? `+${file.added} −${file.removed}` : t("已修改")}</span></div>
          {file.hunks ? <pre className="cs-output cs-diff-output">{displayLog(file.hunks).split("\n").map((line, i) => <span key={i} className={line.startsWith("+") ? "cs-diff-line is-added" : line.startsWith("-") ? "cs-diff-line is-removed" : "cs-diff-line"}>{line}{"\n"}</span>)}</pre> : null}
        </div>)}
      </Disclosure>;
    }
    case "guard_notice": return <div className="cs-guard" role="status">
      <strong>{systemText(block.title)}</strong><p>{systemText(displayLog(block.message))}</p>
    </div>;
    case "final_markdown": return <RichMarkdown markdown={displayLog(block.markdown)} live={block.live} fresh={fresh} />;
    case "user_message": return <div className="cs-user-bubble" aria-label={`用户 · ${block.target === "note" ? t("批注") : AGENT_BRAND[block.target].name}`}>
      {block.attachments?.length ? <div className="sp-sent-files">
        {block.attachments.map(file => <Attachment key={file.id} file={file} />)}
      </div> : null}
      {block.text}
    </div>;
  }
}

export interface ConversationStreamProps {
  blocks: readonly StreamBlock[];
  agent?: Agent;
  model?: string;
  running?: boolean;
}

export function ConversationStream({ blocks, agent = "codex", model, running }: ConversationStreamProps) {
  const [initialIds] = useState(() => new Set(blocks.map(block => block.id)));
  const [historyEnd] = useState(() => {
    const last = blocks.at(-1);
    return last?.type === "final_markdown" && !last.live ? last.id : undefined;
  });
  let previous: string | null = null;
  let previousRole: RoleName | undefined;
  const live = running ?? blocks.some((block) => "live" in block && block.live);
  return <div className="cs-stream">
    {blocks.map((block) => {
      const speaker = block.type === "user_message" ? "user" : block.type === "guard_notice" ? block.agent || (block.code === 42 ? "claude" : agent) : "agent" in block ? block.agent : "codex";
      const author = speaker + "/" + (block.worker || "");
      // One agent may hold several roles; a role change starts a new turn.
      const newTurn = previous !== author || (!!block.role && !!previousRole && block.role !== previousRole);
      previous = author;
      if (newTurn) previousRole = block.role;
      else previousRole ??= block.role;
      const subtitle = (block.worker && displayLog(block.worker)) || (block.type === "final_markdown" ? block.model : speaker === agent ? model : undefined);
      return <div key={block.id} data-reveal={block.id === historyEnd || undefined} data-incoming={!initialIds.has(block.id) || undefined} className={`cs-block ${newTurn ? "cs-new-turn" : "cs-continuation"} ${speaker === "user" ? "cs-user-turn" : ""}`}>
        {newTurn && speaker !== "user" && <div className="cs-speaker-row">
          <span className="cs-speaker-mark"><AgentLogo agent={speaker} size="lg" /></span>
          <span className="cs-speaker-name">{AGENT_BRAND[speaker].name}</span>
          {block.role && <span className="cs-role-tag">{t(ROLE_LABELS[block.role])}</span>}
          {subtitle && <span className="cs-speaker-sub" data-tip={subtitle}>{subtitle}</span>}
          {block.ts && <time className="cs-speaker-sub" dateTime={block.ts}>{new Date(block.ts).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" })}</time>}
        </div>}
        <div className={speaker === "user" ? "" : "cs-message-body"}><BlockContent block={block} fresh={!initialIds.has(block.id)} /></div>
      </div>;
    })}
    {live && !blocks.some(b => b.type === "commentary" && b.live && !b.text) && <div className="cs-live"><LoadingLabel>{t("正在输出")}</LoadingLabel></div>}
  </div>;
}
