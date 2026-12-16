import { t, systemText } from "../i18n";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ActiveRun, AttachmentRef, LedgerEntry, StudioConfig } from "../types";
import { slotAgents } from "../roles";
import { AGENT_BRAND, ConversationLoading, EmptyState, ConversationStream, Icon, type Agent, type StreamBlock } from "../ui";
import { TaskHeader } from "./TaskHeader";
import { MultimodalComposer } from "./MultimodalComposer";

interface ParsedStreamResponse {
  ok: boolean;
  title: string;
  agent: Agent;
  model: string;
  status: string;
  blocks: StreamBlock[];
}

type Target = "gemini" | "claude";
interface InterventionRequest {
  taskId: string;
  taskType: string;
  cwd: string;
  target: Target;
  text: string;
  taskSummary: string;
  attachments: AttachmentRef[];
  interventionId?: string;
  workerId?: string;
  respondAsync: true;
}
interface ConversationPaneProps {
  entry: LedgerEntry | null;
  activeRun?: ActiveRun;
  refreshKey?: string;
  onChanged?: () => void;
  runs: ActiveRun[];
  selectedWorker?: string;
  onSelectWorker: (id: string) => void;
  onNewChat: () => void;
  onOpenConsult: () => void;
  config?: StudioConfig;
}

export const ConversationPane: React.FC<ConversationPaneProps> = ({ entry, activeRun, refreshKey, onChanged, runs, selectedWorker, onSelectWorker, onNewChat, onOpenConsult, config }) => {
  const slots = slotAgents(config);
  const [data, setData] = useState<ParsedStreamResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [pinnedBottom, setPinnedBottom] = useState(true);
  const pane = useRef<HTMLElement>(null);
  const [pendingMessage, setPendingMessage] = useState<Extract<StreamBlock, { type: "user_message" }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const busyRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<InterventionRequest | null>(null);
  const refreshStream = useRef<(() => Promise<void>) | null>(null);
  const taskType = entry?.detailSource?.type ?? (entry ? (entry.channel === "claude" ? "consult" : entry.channel === "gemini" ? "event" : "codex-job")
    : activeRun?.source === "codex-job" ? "codex-job" : "event");
  const taskId = entry?.detailSource?.id ?? entry?.id ?? activeRun?.id;
  const task = entry ?? activeRun;
  const activeOnly = !entry && !!activeRun;
  const running = entry?.status === "running" || activeOnly;
  const workers = entry?.runningCodexIds ?? (running && taskType === "codex-job" && taskId ? [taskId] : []);
  const workerId = selectedWorker && workers.includes(selectedWorker) ? selectedWorker : workers[0];
  const canStop = running && !!workerId && !entry?.simulated && (!activeOnly || !!data);

  useEffect(() => {
    if (!taskId) return;
    let disposed = false;
    let inFlight = false;
    const controller = new AbortController();
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch(`/api/stream/${encodeURIComponent(taskType)}/${encodeURIComponent(taskId)}`, { signal: controller.signal });
        const next = await response.json() as ParsedStreamResponse;
        if (activeOnly && response.status === 404) {
          if (!disposed) setLoadError("");
          return;
        }
        if (!response.ok || !next.ok) throw new Error(t("没有找到这条任务的交互记录"));
        if (!disposed) { setData(next); setLoadError(""); }
      } catch (cause) {
        if (!disposed) setLoadError(cause instanceof Error ? cause.message : t("加载记录失败"));
      } finally { inFlight = false; }
    };
    refreshStream.current = load;
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => { disposed = true; refreshStream.current = null; controller.abort(); window.clearInterval(timer); };
  }, [taskId, taskType, revision, activeOnly]);

  useEffect(() => { void refreshStream.current?.(); }, [refreshKey]);

  // Fade only the edges with more content beyond them. Keep the first and
  // last lines fully readable at rest, including short, non-scrolling replies.
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    let followLatest = true;
    const syncEdges = () => {
      if (!viewport.clientHeight) return;
      const top = viewport.scrollTop;
      const bottom = viewport.scrollHeight - viewport.clientHeight - top;
      const fade = Math.min(44, viewport.clientHeight * 0.12);
      const depth = (distance: number) => distance <= 1 ? "0px" : `${Math.round(Math.min(distance, fade))}px`;
      viewport.style.setProperty("--fade-top", depth(top));
      viewport.style.setProperty("--fade-bottom", depth(bottom));
      followLatest = bottom <= 2;
      setPinnedBottom(followLatest);
    };

    const observer = new ResizeObserver((changes) => {
      // Resizing the sidebar or composer can reflow the entire conversation.
      if (followLatest && changes.some(change => change.target === viewport)) {
        viewport.scrollTop = viewport.scrollHeight;
      }
      syncEdges();
    });
    observer.observe(viewport);
    observer.observe(content);
    viewport.addEventListener("scroll", syncEdges, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", syncEdges);
    };
  }, [taskId]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (pinnedBottom && viewport) viewport.scrollTop = viewport.scrollHeight;
  }, [data, pendingMessage, pinnedBottom]);

  const cancelTask = useCallback(async () => {
    if (!canStop || stopping || !workerId) return;
    setStopping(true); setError("");
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(workerId)}/cancel`, { method: "POST" });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(systemText(result.error || "") || t("停止任务失败"));
      setRevision((value) => value + 1);
      onChanged?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("停止任务失败")); }
    finally { setStopping(false); }
  }, [canStop, stopping, workerId, onChanged]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey && event.code === "Period" && canStop && !document.querySelector("dialog[open]")) { event.preventDefault(); void cancelTask(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancelTask, canStop]);

  const send = async (message: string, attachments: AttachmentRef[]) => {
    if (!task || !taskId || busyRef.current) return false;
    const text = message || t("已附带 {n} 个附件", { n: attachments.length });
    const previous = retryRef.current;
    const same = previous?.text === text && previous.attachments.length === attachments.length &&
      attachments.every((file, i) => file.id === previous.attachments[i].id);
    const request: InterventionRequest = same ? previous : {
      taskId, taskType, respondAsync: true, workerId: workers.length > 1 ? workerId : undefined, cwd: task.cwd, taskSummary: task.summary, target: "gemini", text, attachments
    };
    busyRef.current = true;
    setBusy(true);
    setError("");
    setPinnedBottom(true);
    setPendingMessage({ id: `optimistic-${Date.now()}`, type: "user_message", target: "gemini", text, attachments, ts: new Date().toISOString() });
    try {
      const response = await fetch("/api/intervene", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request)
      });
      const result = await response.json();
      const savedRequest = { ...request, interventionId: result.interventionId || request.interventionId };
      setRevision((value) => value + 1);
      await refreshStream.current?.();
      onChanged?.();
      if (!response.ok || !result.ok) {
        retryRef.current = savedRequest;
        throw new Error(systemText(result.error || "") || t("发送消息失败"));
      }
      retryRef.current = null;
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("发送消息失败"));
      return false;
    } finally {
      setPendingMessage(null);
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (!task) return <section className="sp-right-pane" aria-label={t("对话")}>
    <EmptyState kind="task" title={t("开始一项新任务")} hint={t("添加本地项目，集中查看任务和进度。")}>
      <button type="button" className="sp-btn-ink" onClick={onNewChat}><Icon name="plus" size="sm" />{t("新对话")}</button>
      <button type="button" className="sp-btn-ghost" onClick={onOpenConsult}>{t("请示 Claude")}</button>
    </EmptyState>
  </section>;

  const agent: Agent = "channel" in task ? task.agent ?? task.channel : task.agent;
  const renderedBlocks: StreamBlock[] = data ? (() => {
    if (!pendingMessage) return data.blocks;
    const alreadySynced = data.blocks.some(
      (b) => b.type === "user_message" && b.text === pendingMessage.text && b.attachments?.[0]?.id === pendingMessage.attachments?.[0]?.id && Date.parse(b.ts || "") >= Date.parse(pendingMessage.ts) - 5000
    );
    if (alreadySynced) return data.blocks;
    return [
      ...data.blocks,
      pendingMessage,
      { id: `${pendingMessage.id}-routing`, type: "commentary", agent: slots.gemini, role: "planner", title: t("{name} 正在调度", { name: AGENT_BRAND[slots.gemini].name }), text: "", live: true, ts: pendingMessage.ts }
    ];
  })() : [];

  const retry = () => { setLoadError(""); setRevision(v => v + 1); };
  const awaitingOutput = running || busy;
  return <section ref={pane} className="sp-right-pane" aria-label={t("对话")}>
    <TaskHeader task={task} />
    <div ref={scrollRef} className="sp-stream-scroll" role="region" aria-label={t("对话内容")} tabIndex={0}>
      <div ref={contentRef} className="sp-stream-inner">
        {loadError && data && <div className="sp-inline-error" role="alert">{loadError} <button type="button" className="cs-text-button" onClick={retry}>{t("重试")}</button></div>}
        {!data && loadError ? <EmptyState kind="error" title={t("无法加载对话")} hint={loadError}>
          <button type="button" className="sp-btn-ghost" onClick={retry}><Icon name="refresh" size="sm" />{t("重试")}</button>
        </EmptyState> : !data || (!renderedBlocks.length && awaitingOutput) ? <ConversationLoading waiting={activeOnly || !!data} />
          : !renderedBlocks.length ? <EmptyState kind="message" title={t("暂无对话记录")} hint={t("可以在下方输入消息，继续这项任务。")} />
          : <ConversationStream blocks={renderedBlocks} agent={agent} model={data.model || task.model} running={Boolean(running || busy || renderedBlocks.some((block) => "live" in block && block.live))} />}
      </div>
    </div>
    <div className="sp-composer-dock">
      {!pinnedBottom && <button type="button" className="sp-back-latest" aria-label={t("回到最新")} data-tip={t("回到最新")} onClick={() => setPinnedBottom(true)}><Icon name="chevronDown" size="md" /></button>}
      {error && <p className="sp-inline-error" role="alert">{error}</p>}
      {workers.length > 1 && <div className="sp-worker-picker" role="group" aria-label={t("选择要调整的任务")}>
        <span>{t("修改或停止")}</span>
        {workers.map((id, i) => {
          const label = runs.find(run => run.id === id)?.summary || id;
          return <button type="button" key={id} className="sp-filter-pill" aria-pressed={id === workerId}
            data-tip={label} onClick={() => onSelectWorker(id)}>{AGENT_BRAND[runs.find(run => run.id === id)?.agent ?? slots.codex].name} {i + 1} · {label}</button>;
        })}
      </div>}
      <MultimodalComposer pane={pane} disabled={activeOnly && !data} busy={busy} canStop={canStop}
        stopping={stopping} onStop={cancelTask} onSend={send} planner={slots.gemini} />
    </div>
  </section>;
};
