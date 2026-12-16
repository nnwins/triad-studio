import { languages, locale, setLocale, systemText, t, type Message } from "../i18n";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import type { ModelOption, ModelsCatalog, RoleConfig, RoleName, RolePreset, RoleProvider, RolesConfig, StudioConfig } from "../types";
import { ROLE_LABELS, ROLE_NAMES, classicRoles, codexLeadRoles, roleAgent } from "../roles";
import { AGENT_BRAND, AgentLogo, LoadingLabel, Icon, Select, type Wallpaper, type Agent } from "../ui";

interface SettingsPanelProps {
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  wallpaper: Wallpaper;
  onWallpaperChange: (value: Wallpaper) => void;
  config?: StudioConfig;
  onConfigSaved: (next: StudioConfig) => void;
  onNotify: (message: string) => void;
}

const FALLBACK_CATALOG: Record<Agent, ModelOption[]> = {
  gemini: [
    { value: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { value: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
    { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh", "max"] }
  ],
  claude: [
    { value: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
    { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] }
  ],
  codex: [
    { value: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    { value: "gpt-6.2-astra", label: "GPT-6.2 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    { value: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    { value: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] }
  ]
};

const effortNames: Record<string, Message> = {
  minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "超高"
};
const accessChoices = {
  gemini: [
    ["plan", "规划模式", "先生成方案，保留权限确认。"],
    ["auto", "完全访问", "自动执行，无需逐次确认。"]
  ],
  claude: [
    ["ask", "按需确认", "仅提供建议，保留权限确认。"],
    ["auto", "自动批准", "仅提供建议，跳过权限确认。"]
  ],
  codex: [
    ["read", "只读", "可以读取文件，不能修改。"],
    ["project", "项目内读写", "只能在工作区内修改文件。"],
    ["auto", "完全访问", "可修改项目外的文件，无需逐次确认。"]
  ]
} as const;

function accessFrom({ permissions: p }: StudioConfig) {
  return {
    gemini: p.fullAccess || p.geminiTurbo ? "auto" : "plan",
    claude: (p.claudeAutoApprove ?? p.fullAccess) ? "auto" : "ask",
    codex: p.codexReadOnly ? "read" : p.fullAccess || p.codexAutoApprove ? "auto" : "project"
  };
}

const presetChoices: ReadonlyArray<readonly [RolePreset, Message]> = [
  ["codex-lead", "Codex 主导"], ["classic", "经典"], ["custom", "自定义"]
];
const providerChoices: ReadonlyArray<readonly [RoleProvider, string]> = [["codex", "Codex CLI"], ["agy", "agy"]];
const executorAccess: ReadonlyArray<readonly [string, Message]> = [
  ["read-only", "只读"], ["accept-edits", "可编辑文件"], ["auto", "可编辑，自动批准"]
];

function executorMode(role: RoleConfig) {
  return role.permission === "read-only" ? "read-only" : role.autoApprove ? "auto" : "accept-edits";
}

interface RolesSectionProps {
  roles: RolesConfig;
  warning?: string;
  catalog: (agent: Agent) => ModelOption[];
  onChange: (next: RolesConfig) => void;
  onPreset: (preset: RolePreset) => void;
}

function RolesSection({ roles, warning, catalog, onChange, onPreset }: RolesSectionProps) {
  const classic = roles.preset === "classic";
  const modelsFor = (provider: RoleProvider) => provider === "codex" ? catalog("codex") : [...catalog("gemini"), ...catalog("claude")];
  // Editing a preset's roles turns it into a custom setup.
  const update = (name: RoleName, patch: Partial<RoleConfig>) =>
    onChange({ ...roles, preset: "custom", [name]: { ...roles[name], ...patch } });
  return <fieldset className="sp-model-section sp-roles-section">
    <legend className="s-sr-only">{t("角色分工")}</legend>
    <div className="sp-legend-row">
      <span aria-hidden="true">{t("角色分工")}</span>
      <Select label={t("角色预设")} value={roles.preset}
        options={presetChoices.map(([value, key]) => ({ value, label: t(key) }))} onChange={next => onPreset(next as RolePreset)} />
    </div>
    {warning && <p role="alert" className="sp-roles-warning">{t("角色配置提示：")}{systemText(warning)}</p>}
    {classic ? <p className="sp-access-hint">{t("经典模式：Gemini 规划，Claude 提供建议，Codex 执行。模型和权限在下方按模型设置。")}</p>
      : <div className="sp-model-config">
        <div className="sp-model-head sp-role-head" aria-hidden="true">
          <span>{t("调用方式")}</span><span>{t("模型")}</span><span>{t("思考程度")}</span><span>{t("访问权限")}</span>
        </div>
        {ROLE_NAMES.map(name => {
          const role = roles[name];
          const models = modelsFor(role.provider);
          const efforts = models.find(item => item.value === role.model)?.efforts ?? FALLBACK_CATALOG[roleAgent(role)][0].efforts;
          const title = t(ROLE_LABELS[name]);
          const label = (key: Message) => title + " " + t(key);
          return <div className="sp-model-card-row" key={name} role="group" aria-label={title}>
            <div className="sp-model-name"><AgentLogo agent={roleAgent(role)} size="sm" />{title}
              <span className="sp-role-agent">{AGENT_BRAND[roleAgent(role)].name}</span></div>
            <div className="sp-model-controls sp-role-controls">
              <Select label={label("调用方式")} value={role.provider}
                options={providerChoices.map(([value, text]) => ({ value, label: text }))} onChange={next => {
                  const provider = next as RoleProvider;
                  if (provider === role.provider) return;
                  const first = modelsFor(provider)[0];
                  update(name, { provider, model: first.value, effort: first.efforts.includes(role.effort) ? role.effort : first.efforts.at(-1)! });
                }} />
              <Select label={label("模型")} value={role.model} options={models} onChange={model => {
                const levels = models.find(item => item.value === model)?.efforts;
                update(name, { model, effort: levels?.length && !levels.includes(role.effort) ? levels.at(-1)! : role.effort });
              }} />
              <Select label={label("思考程度")} value={role.effort}
                options={efforts.map(level => ({ label: effortNames[level] ? t(effortNames[level]) : level, value: level }))}
                onChange={effort => update(name, { effort })} />
              {name === "executor"
                ? <Select label={label("访问权限")} value={executorMode(role)}
                    options={executorAccess.map(([value, key]) => ({ value, label: t(key) }))}
                    onChange={mode => update(name, { permission: mode === "read-only" ? "read-only" : "accept-edits", autoApprove: mode === "auto" })} />
                : <span className="sp-role-fixed">{t("只读")}</span>}
            </div>
            {name === "executor" && role.provider === "agy" &&
              <p className="sp-access-hint">{t("通过 agy 执行时只能编辑文件，不能运行终端命令；被拒绝的操作会标记为待核对。")}</p>}
          </div>;
        })}
      </div>}
  </fieldset>;
}
type ConfigFormProps = Pick<SettingsPanelProps, "onConfigSaved" | "onNotify"> & {
  config: StudioConfig;
  close: () => void;
  children: React.ReactNode;
};

function ConfigForm({ config, onConfigSaved, onNotify, close, children }: ConfigFormProps) {
  const [draft, setDraft] = useState(config);
  const [catalog, setCatalog] = useState<ModelsCatalog | null>(null);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [access, setAccess] = useState(() => accessFrom(config));
  const [roles, setRoles] = useState<RolesConfig>(() => config.roles ?? classicRoles(config));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const catalogFor = (agent: Agent) => catalog?.[agent]?.length ? catalog[agent] : FALLBACK_CATALOG[agent];

  function choosePreset(preset: RolePreset) {
    const fallback = roles.planner.fallback.enabled;
    if (preset === "codex-lead") setRoles(codexLeadRoles(draft, fallback));
    else if (preset === "classic") setRoles(classicRoles(draft, fallback));
    else setRoles({ ...roles, preset });
  }

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/models", { signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json()) as ModelsCatalog;
        if (!controller.signal.aborted) setCatalog(data);
      } catch { /* fall back to defaults */ }
    })();
    return () => controller.abort();
  }, []);

  async function refreshModels() {
    if (refreshingModels) return;
    setError("");
    setRefreshingModels(true);
    try {
      const res = await fetch("/api/models/refresh", { method: "POST" });
      if (!res.ok) throw new Error("刷新模型列表失败");
      const data = (await res.json()) as ModelsCatalog;
      setCatalog(data);
      onNotify(t("模型列表已更新"));
    } catch {
      setError("刷新模型列表失败");
    } finally {
      setRefreshingModels(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const savedPreset = config.roles?.preset ?? "classic";
    // Classic roles follow the per-agent fields, so only send roles for other presets or a switch to classic.
    const rolesBody = roles.preset !== "classic"
      ? { roles: { preset: roles.preset, planner: { provider: roles.planner.provider, model: roles.planner.model, effort: roles.planner.effort },
          advisor: { provider: roles.advisor.provider, model: roles.advisor.model, effort: roles.advisor.effort },
          executor: { provider: roles.executor.provider, model: roles.executor.model, effort: roles.executor.effort,
            permission: roles.executor.permission, autoApprove: roles.executor.autoApprove } } }
      : savedPreset !== "classic" || config.rolesWarning ? { roles: { preset: "classic" } } : {};
    const permissions = {
      fullAccess: Object.values(access).every(mode => mode === "auto"),
      geminiTurbo: access.gemini === "auto",
      claudeAutoApprove: access.claude === "auto",
      codexAutoApprove: access.codex === "auto",
      codexReadOnly: access.codex === "read"
    };
    setError("");
    setSaving(true);
    try {
      const response = await fetch("/api/config", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ permissions, gemini: draft.gemini, codex: draft.codex,
            claude: { model: draft.claude.model, effort: draft.claude.effort }, ...rolesBody })
      });
      if (response.status === 400) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        setError(body?.error || "保存配置失败，请重试");
        return;
      }
      if (!response.ok) throw new Error("保存配置失败，请重试");
      const next: StudioConfig = await response.json();
      onConfigSaved(next);
      onNotify(t("设置已保存"));
      close();
    } catch {
      setError("保存配置失败，请重试");
    } finally { setSaving(false); }
  }

  return <form noValidate onSubmit={save} onChange={() => { if (error) setError(""); }} className="sp-settings-form">
    <div className="sp-settings-scroll">
      {children}
      <div className="sp-roles-wrap" inert={saving}>
        <RolesSection roles={roles} warning={config.rolesWarning} catalog={catalogFor} onChange={setRoles} onPreset={choosePreset} />
      </div>
      <fieldset disabled={saving} className="sp-model-section">
        <legend className="s-sr-only">{t("模型与权限")}</legend>
        <div className="sp-legend-row">
          <span aria-hidden="true">{t("模型与权限")}</span>
          <button type="button" className={refreshingModels ? "sp-mini-action is-busy" : "sp-mini-action"}
            onClick={() => void refreshModels()} disabled={refreshingModels}>
            <Icon name="refresh" size="sm" />{refreshingModels ? t("刷新中…") : t("刷新模型")}
          </button>
        </div>
        {roles.preset !== "classic" && <p className="sp-access-hint">{t("按模型的设置用于经典模式和备用规划。")}</p>}
        <div className="sp-model-config">
          <div className="sp-model-head" aria-hidden="true">
            <span>{t("模型")}</span><span>{t("思考程度")}</span><span>{t("访问权限")}</span>
          </div>
          {(["gemini", "claude", "codex"] as const).map(agent => {
            const models = catalogFor(agent);
            const { model, effort } = draft[agent];
            const efforts = models.find(item => item.value === model)?.efforts ?? FALLBACK_CATALOG[agent][0].efforts;
            const name = AGENT_BRAND[agent].name;
            const choices = accessChoices[agent];
            const selected = choices.find(([mode]) => mode === access[agent])!;
            const label = (key: Message) => name + " " + t(key);
            return <div className="sp-model-card-row" key={agent} role="group" aria-label={name}>
              <div className="sp-model-name"><AgentLogo agent={agent} size="sm" />{name}</div>
              <div className="sp-model-controls">
                <Select label={label("模型")} value={model} options={models} onChange={nextModel => {
                  const levels = models.find(item => item.value === nextModel)?.efforts;
                  const nextEffort = levels?.length && !levels.includes(effort) ? levels.at(-1)! : effort;
                  setDraft({ ...draft, [agent]: { ...draft[agent], model: nextModel, effort: nextEffort } });
                }} />
                <Select label={label("思考程度")} value={effort}
                  options={efforts.map(level => ({ label: effortNames[level] ? t(effortNames[level]) : level, value: level }))}
                  onChange={next => setDraft({ ...draft, [agent]: { ...draft[agent], effort: next } })} />
                <Select label={label("访问权限")} value={access[agent]}
                  options={choices.map(([value, key]) => ({ value, label: t(key) }))}
                  onChange={next => setAccess({ ...access, [agent]: next })} />
              </div>
              <p key={selected[0]} className="sp-access-hint" aria-live="polite">{t(selected[2])}</p>
            </div>;
          })}
        </div>
      </fieldset>
    </div>
    <footer className="sp-settings-footer">
      {error ? <span role="alert" className="sp-inline-error">{systemText(error)}</span> : <span />}
      <button type="button" className="sp-btn-ghost" onClick={close} disabled={saving}>{t("取消")}</button>
      <button type="submit" className="sp-btn-ink" disabled={saving}>{saving ? <LoadingLabel>{t("保存中")}</LoadingLabel> : t("保存设置")}</button>
    </footer>
  </form>;
}

// Anchor the narrow top edge to the trigger, then let the lower edge catch up.
const genie: Keyframe[] = [
  { transform: "translateY(-10px) scale(.06,.025) skewX(-13deg)", opacity: 0, borderRadius: "46% 12px 20px 45%", offset: 0 },
  { transform: "scale(.66,.43) skewX(-4deg)", opacity: 1, borderRadius: "15% 18px 20px 20%", offset: .42 },
  { transform: "scale(1.007,1.012)", borderRadius: "20px", offset: .82 },
  { transform: "none", opacity: 1, borderRadius: "20px" }
];

export function SettingsPanel({ anchor, onClose, config, wallpaper, onWallpaperChange, onConfigSaved, onNotify }: SettingsPanelProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const motion = useRef<Animation | null>(null);
  const closing = useRef(false);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const trigger = anchor.current!;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const topbarBottom = trigger.closest(".sp-topbar")?.getBoundingClientRect().bottom ?? rect.bottom;
      dialog.style.setProperty("--anchor-top", `${Math.max(rect.bottom, topbarBottom) + 8}px`);
      dialog.style.setProperty("--anchor-right", `${Math.max(8, document.documentElement.clientWidth - rect.right)}px`);
    };
    place();
    dialog.showModal();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const animation = reduced.matches ? null : dialog.animate(genie, { duration: 290, easing: "cubic-bezier(.23,.72,.3,1)", fill: "both" });
    motion.current = animation;
    const settle = () => { if (reduced.matches) animation?.finish(); };
    reduced.addEventListener("change", settle);
    window.addEventListener("resize", place);
    return () => {
      animation?.cancel();
      motion.current = null;
      reduced.removeEventListener("change", settle);
      window.removeEventListener("resize", place);
      dialog.close();
      trigger.focus({ preventScroll: true });
    };
  }, [anchor]);

  function close() {
    if (closing.current || !ref.current?.open) return;
    closing.current = true;
    const animation = motion.current;
    if (!animation || window.matchMedia("(prefers-reduced-motion: reduce)").matches) { onClose(); return; }
    animation.playbackRate = -1.6;
    animation.onfinish = onClose;
    animation.play();
  }

  const appearance = <fieldset className="sp-local-settings">
    <div className="sp-setting-row"><span>{t("界面语言")}</span>
      <Select label={t("界面语言")} value={locale()} options={languages} onChange={setLocale} />
    </div>
    <div className="sp-setting-row"><span>{t("背景主题")}</span><div className="sp-theme-options" role="group" aria-label={t("背景主题")}>
      {(["plain", "wave"] as const).map(id => <button type="button" key={id} aria-pressed={wallpaper === id} onClick={() => onWallpaperChange(id)}>
        {id === "plain" ? t("默认") : t("点阵波浪")}
      </button>)}
    </div></div>
  </fieldset>;

  return <dialog ref={ref} id="studio-settings" className="s-ui sp-settings-panel" aria-labelledby="studio-settings-title"
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
    }}>
    <header className="sp-settings-header"><h2 id="studio-settings-title">{t("设置")}</h2></header>
    {config ? <ConfigForm config={config} onConfigSaved={onConfigSaved} onNotify={onNotify} close={close}>{appearance}</ConfigForm>
      : <div className="sp-settings-scroll">{appearance}<LoadingLabel>{t("正在读取配置")}</LoadingLabel></div>}
  </dialog>;
}
