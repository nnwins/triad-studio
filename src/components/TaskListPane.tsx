import { t } from "../i18n";
import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LedgerEntry, ProjectSummary, StudioSnapshot } from "../types";
import { AGENT_BRAND, AgentLogo, EmptyState, Icon, type Agent } from "../ui";
import { formatDateTimeCompact, formatDuration } from "../utils/format";
import { ModelStatusCard } from "./ModelStatusCard";
import { RunStatusIcon } from "./RunStatusIcon";

interface TaskListPaneProps {
  width: number;
  collapsed: boolean;
  snapshot: StudioSnapshot;
  projects: ProjectSummary[];
  entries: LedgerEntry[];
  selectedId: string | null;
  agentFilter: "all" | Agent;
  onSelectAgentFilter: (agent: "all" | Agent) => void;
  unread: (entry: LedgerEntry) => boolean;
  onSelect: (id: string) => void;
  onNewChat: (cwd?: string) => void;
}

type StatusFilter = "all" | "running" | "needs_human";

export const TaskListPane: React.FC<TaskListPaneProps> = ({
  width, collapsed,
  snapshot,
  projects,
  entries,
  selectedId,
  agentFilter,
  onSelectAgentFilter,
  unread,
  onSelect,
  onNewChat
}) => {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const selectedProjectId = entries.find(entry => entry.id === selectedId)?.projectId;
  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((item) => {
      if (agentFilter !== "all" && item.from !== agentFilter && item.to !== agentFilter && item.channel !== agentFilter && !item.participants?.includes(agentFilter)) return false;
      if (filter === "running" && item.status !== "running") return false;
      if (filter === "needs_human" && !item.needsHuman && item.status !== "blocked" && item.status !== "failed") return false;
      if (q) {
        const hay = `${item.summary} ${item.projectName} ${item.model} ${item.domain} ${item.cwd}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, agentFilter, filter, query]);

  const groupedProjects = useMemo(() => {
    const byProject = new Map<string, LedgerEntry[]>();
    for (const item of filteredEntries) {
      const list = byProject.get(item.projectId) ?? [];
      list.push(item);
      byProject.set(item.projectId, list);
    }

    const q = query.trim().toLowerCase();
    return projects
      .map((proj) => ({
        project: proj,
        items: byProject.get(proj.id) ?? []
      }))
      .filter(({ project, items }) => {
        if (items.length > 0) return true;
        if (filter !== "all" || agentFilter !== "all") return false;
        if (q) return project.name.toLowerCase().includes(q) || project.cwd.toLowerCase().includes(q);
        return true;
      });
  }, [projects, filteredEntries, filter, agentFilter, query]);

  const filtering = Boolean(query.trim()) || filter !== "all" || agentFilter !== "all";
  function clearFilters() {
    setQuery("");
    setFilter("all");
    onSelectAgentFilter("all");
    search.current?.focus({ preventScroll: true });
  }

  const listRef = useRef<HTMLDivElement>(null);
  const [revealId, setRevealId] = useState<string | null>(null);
  function selectRun(id: string) {
    const root = snapshot.activeRuns.find(run => run.id === id)?.conversationId ?? id;
    const entry = entries.find(item => item.id === root || item.detailSource?.id === root);
    if (entry) {
      if (!filteredEntries.includes(entry)) {
        setQuery("");
        setFilter("all");
        onSelectAgentFilter("all");
      }
      setCollapsedProjects(current => current[entry.projectId] ? { ...current, [entry.projectId]: false } : current);
      setRevealId(entry.id);
    }
    onSelect(id);
  }
  useLayoutEffect(() => {
    if (!revealId) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(revealId)}"]`);
    if (row?.offsetParent) row.scrollIntoView({ block: "nearest" });
    setRevealId(null);
  }, [revealId]);

  const toggleProject = (id: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  function startChat(project?: ProjectSummary) {
    if (project) setCollapsedProjects(current => ({ ...current, [project.id]: false }));
    setFilter("all");
    setQuery("");
    onSelectAgentFilter("all");
    onNewChat(project?.cwd);
  }

  return (
    <aside id="studio-sidebar" className="sp-left-pane" inert={collapsed} style={{ "--pane-width": width + "px" } as React.CSSProperties} aria-label={t("项目与任务列表")}>
      <div className="sp-sidebar-content">
        <ModelStatusCard runs={snapshot.activeRuns} config={snapshot.config} ledger={entries} selectedTaskId={selectedId} onSelectRun={selectRun} selected={agentFilter} onSelect={onSelectAgentFilter} />
        <div className="sp-left-head">
          <div className="sp-left-title-row">
            <h2>{t("项目")} <span>{groupedProjects.length}</span></h2>
            <button type="button" className="sp-mini-action" onClick={() => startChat()}>
              <Icon name="plus" size="sm" />
              <span>{t("添加项目")}</span>
            </button>
          </div>

          <div className="sp-filter-row" role="group" aria-label={t("任务筛选")}>
            {(
              [
                ["all", t("全部")],
                ["running", t("进行中")],
                ["needs_human", t("需介入")]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                data-label={label}
                className={`sp-filter-pill ${filter === key ? "is-active" : ""}`}
                onClick={() => setFilter(key)}
              >
                <span>{label}</span>
              </button>
            ))}
          </div>

          <div className="sp-search-box">
            <Icon name="search" size="sm" />
            <input
              ref={search} type="search"
              aria-label={t("搜索项目或任务")}
              placeholder={t("搜索项目或任务")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && <button type="button" className="s-search-clear" aria-label={t("清空搜索")}
              onClick={() => { setQuery(""); search.current?.focus(); }}><Icon name="close" size="sm" /></button>}
          </div>
        </div>

        <div className="sp-task-list" ref={listRef}>
          {groupedProjects.length === 0 ? (
            filtering ? <EmptyState kind="search" title={t("没有匹配的任务")} hint={t("试试其他关键词或清除筛选。")}>
              <button type="button" className="sp-btn-ghost" onClick={clearFilters}>{t("清除筛选")}</button>
            </EmptyState> : <EmptyState kind="task" title={t("还没有项目")} hint={t("添加本地项目，集中查看任务和进度。")}>
              <button type="button" className="sp-btn-ink" onClick={() => startChat()}><Icon name="plus" size="sm" />{t("添加项目")}</button>
            </EmptyState>
          ) : (
            groupedProjects.map(({ project, items }) => {
              const isCollapsed = Boolean(collapsedProjects[project.id]);
              return (
                <div key={project.id} className="sp-project-group">
                  <div className="sp-project-head">
                    <button
                      type="button"
                      className="sp-project-toggle"
                      data-selected={project.id === selectedProjectId || undefined}
                      aria-expanded={!isCollapsed}
                      aria-controls={`project-${project.id}`}
                      onClick={event => { event.currentTarget.focus({ preventScroll: true }); toggleProject(project.id); }}
                      data-tip={project.cwd}
                    >
                      <Icon
                        name="chevronDown"
                        size="sm"
                        style={{
                          transform: isCollapsed ? "rotate(-90deg)" : undefined,
                          transition: "transform 140ms ease",
                          color: "var(--ink-3)",
                          flexShrink: 0
                        }}
                      />
                      <span className="sp-project-name">{project.name}</span>
                      <span className="sp-project-count">{items.length}</span>
                    </button>
                    <button
                      type="button"
                      className="sp-project-add-btn"
                      onClick={() => startChat(project)}
                      data-tip={t("在 {name} 中新建对话", { name: project.name })}
                      aria-label={t("在 {name} 中新建对话", { name: project.name })}
                    >
                      <Icon name="plus" size="sm" />
                    </button>
                  </div>

                  <div className="sp-collapse" data-open={!isCollapsed} inert={isCollapsed} id={`project-${project.id}`}>
                    <div><div className="sp-project-items">
                      {items.length === 0 ? (
                        <div className="sp-project-empty">
                          <span>{filtering ? t("项目内没有匹配的任务") : t("暂无任务")}</span>
                          <button type="button" className="sp-mini-action" onClick={filtering ? clearFilters : () => startChat(project)}>
                            {filtering ? t("清除筛选") : t("新对话")}
                          </button>
                        </div>
                      ) : (
                        items.map((item, index) => {
                          const agent: Agent = item.agent ?? item.channel;
                          const brand = AGENT_BRAND[agent];
                          const selected = item.id === selectedId;
                          const running = item.status === "running";
                          const attention = item.needsHuman || item.status === "failed" || item.status === "blocked";
                          return (
                            <button
                              key={item.id}
                              data-entry-id={item.id}
                              type="button"
                              className={`sp-task-row ${selected ? "is-selected" : ""}`}
                              style={{ "--row-delay": Math.min(index, 6) * 16 + "ms" } as React.CSSProperties}
                              aria-current={selected ? "true" : undefined}
                              onClick={() => onSelect(item.id)}
                            >
                              <div className="sp-task-row-body">
                                <div className="sp-task-title-line">
                                  <span className="sp-task-row-title" data-tip={item.summary}>{item.summary}</span>
                                  {(running || unread(item)) && <RunStatusIcon running={running} attention={attention} />}
                                </div>
                                <div className="sp-task-row-meta">
                                  <span className="sp-agent-speaker-tag">
                                    <AgentLogo agent={agent} size="sm" />
                                    <span>{brand.name}</span>
                                  </span>
                                  {item.needsReview && !attention && !running && <span className="sp-task-review"
                                    data-tip={t("执行者有操作被拒绝，结果需要人工核对")}>{t("待核对")}</span>}
                                  <span className="s-mono">
                                    {attention
                                      ? t("需介入")
                                      : running
                                        ? t("进行中")
                                        : item.durationMs !== null
                                          ? formatDuration(item.durationMs)
                                          : formatDateTimeCompact(item.timestamp)}
                                  </span>
                                </div>
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div></div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
};
