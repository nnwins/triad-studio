import { systemText, t, useLocale } from "./i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { NewChatPane, type ChatDraft } from "./components/NewChatPane";
import { ConversationPane } from "./components/ConversationPane";
import { OperationsSheet } from "./components/OperationsSheet";
import { Wordmark } from "./ui/brand/Wordmark";
import { useScrollActivity } from "./ui/primitives/useScrollActivity";
import { InlineQuotaStrip } from "./components/InlineQuotaStrip";
import { SettingsPanel } from "./components/SettingsPanel";
import { useTaskUnread } from "./components/useTaskUnread";
import { TaskListPane } from "./components/TaskListPane";
import type { StudioConfig, StudioSnapshot } from "./types";
import {
  AgentLogo, Tooltip,
  CommandPalette,
  Icon,
  DotWave, EmptyState, WorkspaceLoading,
  StatusPill,
  type Wallpaper,
  type Agent,
  type CommandItem
} from "./ui";

function storedPreference(key: string, fallback: string) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

export default function App() {
  useScrollActivity();
  const language = useLocale();
  useLayoutEffect(() => { document.documentElement.lang = language; }, [language]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const [mobilePane, setMobilePane] = useState<"list" | "conversation">("list");
  const [snapshot, setSnapshot] = useState<StudioSnapshot | null>(null);
  const { unread, markRead } = useTaskUnread(snapshot?.ledger);
  const [connected, setConnected] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [agentFilter, setAgentFilter] = useState<"all" | Agent>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedWorker, setSelectedWorker] = useState<string>();
  const [draft, setDraft] = useState<ChatDraft | null>(null);
  const [collapsed, setCollapsed] = useState(() => storedPreference("studio-sidebar-collapsed", "false") === "true");
  const railToggle = useRef<HTMLButtonElement>(null);
  const toggleLabel = t(collapsed ? "展开侧栏" : "收起侧栏");
  useEffect(() => {
    try { localStorage.setItem("studio-sidebar-collapsed", String(collapsed)); } catch { /* session only */ }
  }, [collapsed]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== "b"
        || document.querySelector("dialog[open]") || !railToggle.current?.offsetWidth) return;
      e.preventDefault();
      if (e.repeat) return;
      if (document.activeElement?.closest("#studio-sidebar, .sp-resizer")) railToggle.current.focus();
      setCollapsed(prev => !prev);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const [leftWidth, setLeftWidth] = useState(348);
  const [opsOpen, setOpsOpen] = useState(false);
  const [opsTab, setOpsTab] = useState<"codex" | "claude">("codex");
  const [opsCwd, setOpsCwd] = useState<string | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toast, setToast] = useState<{ id: number; text: string; icon?: string } | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">(() => storedPreference("studio-theme", "dark") === "light" ? "light" : "dark");
  const modeLabel = t(theme === "dark" ? "切换到浅色模式" : "切换到深色模式");
  const [wallpaper, setWallpaper] = useState<Wallpaper>(() => {
    const saved = storedPreference("studio-wallpaper", "");
    if (!saved && storedPreference("triad-particles", "true") === "false") return "plain";
    return saved === "wave" || !saved ? "wave" : "plain";
  });
  useEffect(() => {
    try { localStorage.setItem("studio-wallpaper", wallpaper); } catch { /* In-memory preference only. */ }
  }, [wallpaper]);
  const [loadError, setLoadError] = useState("");

  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const clampWidth = (value: number) => Math.max(300, Math.min(420, value));

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.themeChanging = "";
    root.dataset.theme = theme;
    // Commit both palettes together, even when the pointer rests on a control.
    void root.offsetWidth;
    const frame = requestAnimationFrame(() => { delete root.dataset.themeChanging; });
    try { localStorage.setItem("studio-theme", theme); } catch { /* The current theme still works without storage. */ }
    return () => { cancelAnimationFrame(frame); delete root.dataset.themeChanging; };
  }, [theme]);

  const notify = useCallback((text: string, icon?: string) => {
    setToast({ id: Date.now(), text, icon });
  }, []);

  const fetchSnapshot = useCallback(async (forceQuota = false) => {
    setLoadError("");
    try {
      const res = await fetch(`/api/snapshot${forceQuota ? "?forceQuota=1" : ""}`);
      if (!res.ok) throw new Error(t("连接工作台失败"));
      const next = await res.json() as StudioSnapshot;
      setSnapshot(next);
      setLoadError("");
      return next;
    } catch (cause) { setLoadError(cause instanceof Error ? cause.message : t("加载失败")); }
  }, []);

  useEffect(() => {
    void fetchSnapshot(false);

    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onopen = () => setConnected(true);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "snapshot" && msg.data) {
            setSnapshot(msg.data as StudioSnapshot);
          }
        } catch {
          // Ignore malformed WS message
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (!closed) reconnectTimer = window.setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [fetchSnapshot]);

  useEffect(() => {
    if (!snapshot) return;
    setSelectedTaskId(id => {
      const known = snapshot.ledger.some(entry => entry.id === id || entry.detailSource?.id === id)
        || snapshot.activeRuns.some(run => run.id === id);
      return known ? id : snapshot.ledger[0]?.id ?? snapshot.activeRuns[0]?.id ?? null;
    });
  }, [snapshot]);

  const handleRefreshQuota = useCallback(async () => {
    setRefreshingQuota(true);
    try {
      const res = await fetch("/api/quota/refresh", { method: "POST" });
      if (!res.ok) throw new Error(t("刷新额度失败"));
      setSnapshot((await res.json()) as StudioSnapshot);
      notify(t("额度已更新"));
    } catch (cause) { notify(cause instanceof Error ? cause.message : t("刷新额度失败"), "!"); }
    finally {
      setRefreshingQuota(false);
    }
  }, [notify]);

  const openOps = useCallback((tab: "codex" | "claude", cwd?: string) => {
    setSettingsOpen(false);
    setOpsTab(tab);
    setOpsCwd(cwd);
    setOpsOpen(true);
  }, []);

  const startChat = useCallback((cwd = "") => {
    setDraft(current => current?.cwd === cwd ? current : { id: "chat-" + crypto.randomUUID(), cwd });
    setMobilePane("conversation");
  }, []);

  // A snapshot can arrive before the first request returns. Only open this
  // conversation if the user is still in the draft that created it.
  useLayoutEffect(() => {
    if (!draft || !snapshot?.ledger.some(entry => entry.id === draft.id)) return;
    setSelectedTaskId(draft.id);
    setDraft(null);
  }, [snapshot, draft]);

  const handleConfigSaved = useCallback(
    (next: StudioConfig) => {
      setSnapshot((prev) => (prev ? { ...prev, config: next } : prev));
      void fetchSnapshot(false);
    },
    [fetchSnapshot]
  );

  const selectTask = (id: string, source = snapshot) => {
    const run = source?.activeRuns.find(run => run.id === id);
    setSelectedWorker(run?.source === "codex-job" ? run.id : undefined);
    id = run?.conversationId ?? id;
    const entry = source?.ledger.find(item => item.id === id || item.detailSource?.id === id);
    if (entry) markRead(entry);
    setDraft(null);
    setSelectedTaskId(id);
    setMobilePane("conversation");
  };
  // An active run can arrive before its ledger entry, or be linked by detailSource.id.
  const selectedRun = snapshot?.activeRuns.find(run => run.id === selectedTaskId);
  const selectedEntry = snapshot?.ledger.find(entry => entry.id === selectedTaskId || entry.detailSource?.id === selectedTaskId)
    ?? (selectedRun ? null : snapshot?.ledger[0] ?? null);

  const commands = useMemo<CommandItem[]>(() => [
    { id: "new-chat", label: t("新对话"), keywords: "new chat 新建对话 添加项目", icon: <Icon name="plus" />, onSelect: () => startChat(), disabled: !snapshot },
    { id: "dispatch", label: t("新建结构化任务单"), keywords: "codex task 派单", icon: <AgentLogo agent="codex" size="md" />, onSelect: () => openOps("codex"), disabled: !snapshot },
    { id: "consult", label: t("请示 Claude"), keywords: "claude consult", icon: <AgentLogo agent="claude" size="md" />, onSelect: () => openOps("claude"), disabled: !snapshot },
    { id: "settings", label: t("设置"), keywords: "settings background language access models 语言 語言 背景 权限 權限 模型", icon: <Icon name="sliders" size="md" />, onSelect: () => setSettingsOpen(true) },
    { id: "refresh", label: t("刷新额度"), keywords: "quota refresh", icon: <Icon name="refresh" size="md" />, onSelect: handleRefreshQuota, disabled: refreshingQuota || !snapshot }
  ], [startChat, openOps, handleRefreshQuota, refreshingQuota, snapshot, language]);

  return (
    <div className="sp-shell s-ui" data-wallpaper={wallpaper} data-collapsed={collapsed}>
      {wallpaper === "wave" && <div className="sp-wallpaper" aria-hidden="true"><DotWave /></div>}
      <Tooltip />
      <header className="sp-topbar">
        <div className="sp-brand-group">
          <div className="sp-brand" data-tip={connected ? t("已连接") : t("重连中")}>
            <svg className="sp-brand-mark" viewBox="0 0 331.5 270" fill="currentColor" aria-hidden="true">
              <use href="/triad.svg#triad-mark" />
            </svg>
            <Wordmark />
            <span className="s-sr-only" role="status">{connected ? t("已连接") : t("重连中")}</span>
          </div>
          <button type="button" ref={railToggle} className="sp-icon-btn sp-rail-toggle"
            aria-label={toggleLabel} data-tip={toggleLabel + " · ⌘B"} aria-expanded={!collapsed}
            aria-controls={snapshot ? "studio-sidebar" : undefined} aria-keyshortcuts="Meta+B Control+B"
            onClick={() => setCollapsed(prev => !prev)}><Icon name="panelLeft" size="lg" /></button>
        </div>
        <div className="sp-topbar-right">
          <InlineQuotaStrip quota={snapshot?.quota} onRefresh={handleRefreshQuota} refreshing={refreshingQuota} />
          <div className="sp-topbar-actions">
            <button type="button" className="sp-icon-btn sp-mode-switch" aria-label={modeLabel} data-tip={modeLabel}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
              <Icon key={theme} name={theme === "dark" ? "sun" : "moon"} size="md" />
            </button>
            <button type="button" className="sp-icon-btn sp-settings-trigger" ref={settingsTrigger} onClick={() => setSettingsOpen(true)} aria-controls={settingsOpen ? "studio-settings" : undefined} aria-label={t("设置")} data-tip={t("设置")} aria-haspopup="dialog" aria-expanded={settingsOpen}><Icon name="sliders" size="md" /></button>
          </div>
        </div>
      </header>
      {snapshot?.config.rolesWarning && <div className="sp-roles-banner" role="alert">
        <span>{t("角色配置提示：")}{systemText(snapshot.config.rolesWarning)}</span>
        <button type="button" className="sp-btn-ghost" onClick={() => setSettingsOpen(true)}>{t("打开设置")}</button>
      </div>}

      {!snapshot ? (loadError
        ? <EmptyState kind="error" title={t("工作台暂时无法连接")} hint={loadError}>
            <button type="button" className="sp-btn-ink" onClick={() => void fetchSnapshot(false)}>{t("重新连接")}</button>
          </EmptyState>
        : <WorkspaceLoading />) : <main className="sp-workspace" data-mobile-pane={mobilePane}>
        <nav className="sp-mobile-nav" aria-label={t("工作区视图")}>
          <button type="button" aria-pressed={mobilePane === "list"} onClick={() => setMobilePane("list")}>{t("任务列表")}</button>
          <button type="button" aria-pressed={mobilePane === "conversation"} onClick={() => setMobilePane("conversation")}>{t("对话")}</button>
        </nav>
        <TaskListPane collapsed={collapsed} width={leftWidth} snapshot={snapshot} projects={snapshot.projects} entries={snapshot.ledger}
          selectedId={draft ? null : selectedEntry?.id ?? selectedRun?.id ?? null} agentFilter={agentFilter}
          onSelectAgentFilter={setAgentFilter} onSelect={selectTask} unread={unread} onNewChat={startChat} />
        <div className="sp-resizer" inert={collapsed} role="separator" aria-orientation="vertical" aria-label={t("调整任务列表宽度")}
          aria-valuemin={300} aria-valuemax={420} aria-valuenow={leftWidth} tabIndex={0}
          onKeyDown={event => {
            const widths: Record<string, number> = { Home: 300, End: 420, ArrowLeft: leftWidth - 12, ArrowRight: leftWidth + 12 };
            if (event.key in widths) { event.preventDefault(); setLeftWidth(clampWidth(widths[event.key])); }
          }}
          onPointerDown={event => {
            if (event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { pointer: event.pointerId, x: event.clientX, width: leftWidth };
          }}
          onPointerMove={event => {
            if (drag.current?.pointer === event.pointerId) setLeftWidth(clampWidth(drag.current.width + event.clientX - drag.current.x));
          }}
          onPointerUp={event => {
            if (drag.current?.pointer !== event.pointerId) return;
            setLeftWidth(clampWidth(drag.current.width + event.clientX - drag.current.x));
            drag.current = null;
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }} />
        {draft ? <NewChatPane key={draft.id} draft={draft} config={snapshot.config} onCancel={() => setDraft(null)} onRefresh={() => void fetchSnapshot(false)} />
          : <ConversationPane key={selectedEntry?.id ?? selectedRun?.id ?? "empty"} entry={selectedEntry} activeRun={selectedRun}
              refreshKey={snapshot.generatedAt} onChanged={() => void fetchSnapshot(false)}
              runs={snapshot.activeRuns} config={snapshot.config} selectedWorker={selectedWorker} onSelectWorker={setSelectedWorker}
              onNewChat={() => startChat()} onOpenConsult={() => openOps("claude", selectedEntry?.cwd)} />}
      </main>}

      {settingsOpen && <SettingsPanel anchor={settingsTrigger} onClose={() => setSettingsOpen(false)}
        wallpaper={wallpaper} onWallpaperChange={setWallpaper}
        config={snapshot?.config} onConfigSaved={handleConfigSaved} onNotify={notify} />}
      {snapshot && <OperationsSheet open={opsOpen} initialTab={opsTab} defaultCwd={opsCwd ?? selectedEntry?.cwd} snapshot={snapshot} onClose={() => setOpsOpen(false)} onSuccess={(msg, focusId) => {
        notify(msg);
        if (focusId) selectTask(focusId);
        void fetchSnapshot(false);
      }} />}
      <CommandPalette commands={commands} open={paletteOpen} onOpenChange={setPaletteOpen} />
      {toast && <StatusPill key={toast.id} icon={toast.icon === "!" ? <Icon name="warning" size="sm" /> : toast.icon} onDismiss={() => setToast(null)}>{toast.text}</StatusPill>}
    </div>
  );
}
