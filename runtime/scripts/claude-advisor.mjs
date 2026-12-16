#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getQuotaSnapshot } from "./quota-check.mjs";
import {
  CONSULTS_DIR,
  appendEvent,
  ensureTriBodyDirs,
  newEventId,
  readConfig,
  removeActiveTask,
  upsertActiveTask
} from "./tri-body-telemetry.mjs";

function parseArgs(argv) {
  const opts = {
    reason: "general",
    summary: "",
    prompt: "",
    promptFile: "",
    contexts: [],
    model: "",
    cwd: process.cwd(),
    heavy: false,
    force: false,
    dryRun: false,
    mockQuota: null
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--reason") opts.reason = argv[++i] ?? "general";
    else if (a === "--summary") opts.summary = argv[++i] ?? "";
    else if (a === "--prompt") opts.prompt = argv[++i] ?? "";
    else if (a === "--prompt-file") opts.promptFile = argv[++i] ?? "";
    else if (a === "--context") opts.contexts.push(argv[++i]);
    else if (a === "--model") opts.model = argv[++i] ?? "";
    else if (a === "--cwd") opts.cwd = argv[++i] ?? process.cwd();
    else if (a === "--heavy") opts.heavy = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--mock-quota") opts.mockQuota = Number.parseFloat(argv[++i]);
    else if (!a.startsWith("--") && !opts.prompt) opts.prompt = a;
  }
  return opts;
}

function resolveAgyBin() {
  const local = path.join(os.homedir(), ".local", "bin", "agy");
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN;
  if (fs.existsSync(local)) return local;
  return "agy";
}

function decideModelAndGuard(opts, config, effectiveRemaining) {
  const { model, effort, defaultModel, heavyModel, fallbackModel, warnThresholdPercent, blockThresholdPercent } = config.claude;
  const configuredDefault = model && effort ? `${model}-${effort}` : defaultModel;
  const configuredHeavy = model ? `${model}-high` : heavyModel;
  const requestedOpus = opts.model
    ? opts.model.includes("opus")
    : configuredDefault.includes("opus");
  const targetModel = opts.model || (opts.heavy ? configuredHeavy : configuredDefault);

  if (opts.force && process.env.TRIAD_STUDIO_CONSULT === "1") {
    return { allowed: true, tier: "studio", selectedModel: targetModel, message: "使用工作台所选模型。" };
  }

  // Explicit user request bypasses warn/block down to 5%
  if (opts.reason === "explicit") {
    if (typeof effectiveRemaining === "number" && effectiveRemaining < 5 && !opts.force) {
      return {
        allowed: false,
        tier: "critical",
        selectedModel: targetModel,
        message: `Claude 剩余额度仅 ${effectiveRemaining}%（低于 5% 极低水位）。请确认是否继续调用 ${targetModel}（确认后加 --force）。`
      };
    }
    return {
      allowed: true,
      tier: "explicit",
      selectedModel: targetModel,
      message: "用户显式指定，按目标模型放行。"
    };
  }

  if (typeof effectiveRemaining !== "number") {
    return {
      allowed: true,
      tier: "unknown",
      selectedModel: targetModel,
      message: "未能读取实时额度，按默认模型继续。"
    };
  }

  if (effectiveRemaining < blockThresholdPercent && !opts.force) {
    return {
      allowed: false,
      tier: "blocked",
      selectedModel: targetModel,
      message: `Claude 剩余额度为 ${effectiveRemaining}%，低于拦截阈值 ${blockThresholdPercent}%。请先向 用户 汇报剩余额度并征得同意后再加 --force 执行。`
    };
  }

  if (effectiveRemaining < warnThresholdPercent) {
    if (opts.model && requestedOpus && !opts.force) {
      return {
        allowed: false,
        tier: "warn_confirm",
        selectedModel: opts.model,
        message: `Claude 剩余额度为 ${effectiveRemaining}%（低于 ${warnThresholdPercent}% 预警线）。建议改用 ${fallbackModel}，或确认后加 --force 调用 ${opts.model}。`
      };
    }
    if (!opts.force) {
      return {
        allowed: true,
        tier: "downgraded",
        selectedModel: fallbackModel,
        message: `Claude 剩余额度 ${effectiveRemaining}% 处于预警区间（${blockThresholdPercent}%~${warnThresholdPercent}%），自动降级为 ${fallbackModel}。`
      };
    }
  }

  return {
    allowed: true,
    tier: "open",
    selectedModel: targetModel,
    message: `额度充足（${effectiveRemaining}% >= ${warnThresholdPercent}%），放行 ${targetModel}。`
  };
}

function buildAdvisorPrompt(opts) {
  const reasonLabel = {
    aesthetic: "界面与视觉/动效审美定调",
    architecture: "关键架构与方案评审",
    stuck: "连续卡壳疑难根因诊断",
    explicit: "用户显式指定顾问评审",
    general: "高级技术与设计顾问咨询"
  }[opts.reason] ?? opts.reason;

  const parts = [
    `你正在作为只读高级顾问（${reasonLabel}）协助 用户的三体工作流。`,
    "重要约束：不要调用任何终端命令、文件写入或外部工具，直接基于下面提供的上下文一次性输出精炼、结构化、可直接落地的定调建议或根因判断。",
    ""
  ];

  let promptBody = opts.prompt;
  if (opts.promptFile && fs.existsSync(opts.promptFile)) {
    promptBody = fs.readFileSync(opts.promptFile, "utf8");
  }
  parts.push("## 咨询内容", promptBody || "(未提供具体问题)");

  for (const ctxPath of opts.contexts) {
    if (!ctxPath || !fs.existsSync(ctxPath)) continue;
    const raw = fs.readFileSync(ctxPath, "utf8");
    const clipped = raw.length > 16000 ? raw.slice(0, 16000) + "\n... [truncated]" : raw;
    parts.push("", `## 附带上下文文件: ${ctxPath}`, "```", clipped, "```");
  }

  return parts.join("\n");
}

function runAgyConsult({ model, effort, fullAccess, prompt, cwd, timeoutSeconds }) {
  return new Promise((resolve, reject) => {
    const bin = resolveAgyBin();
    const args = ["--model", model, "--mode", "plan"];
    if (effort) args.push("--effort", effort);
    if (fullAccess) args.push("--dangerously-skip-permissions");
    args.push("-p", prompt);
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutSeconds * 1000);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });
  });
}

async function main() {
  ensureTriBodyDirs();
  const opts = parseArgs(process.argv.slice(2));
  const config = readConfig();
  const consultId = newEventId("consult");
  const summary = opts.summary || (opts.prompt ? opts.prompt.slice(0, 48) : `Claude ${opts.reason} 咨询`);

  let effectiveRemaining;
  let quotaSnap = null;
  if (opts.dryRun && typeof opts.mockQuota === "number" && !Number.isNaN(opts.mockQuota)) {
    effectiveRemaining = opts.mockQuota;
  } else if (!(opts.force && process.env.TRIAD_STUDIO_CONSULT === "1")) {
    quotaSnap = getQuotaSnapshot();
    effectiveRemaining = quotaSnap.claude.effectiveRemaining;
  }

  const decision = decideModelAndGuard(opts, config, effectiveRemaining);

  if (opts.dryRun) {
    process.stdout.write(
      JSON.stringify(
        {
          dryRun: true,
          consultId,
          reason: opts.reason,
          effectiveRemaining,
          decision
        },
        null,
        2
      ) + "\n"
    );
    process.exit(decision.allowed ? 0 : 42);
  }

  if (!decision.allowed) {
    appendEvent({
      id: consultId,
      type: "consult_blocked",
      from: "gemini",
      to: "claude",
      domain: opts.reason,
      model: decision.selectedModel,
      status: "blocked",
      summary,
      cwd: opts.cwd,
      quotaRemaining: effectiveRemaining,
      detail: decision.message
    });
    process.stderr.write(`[Quota Guard Blocked] ${decision.message}\n`);
    process.exit(42);
  }

  const composedPrompt = buildAdvisorPrompt(opts);
  const startedAt = Date.now();

  upsertActiveTask({
    id: consultId,
    agent: "claude",
    from: "gemini",
    to: "claude",
    domain: opts.reason,
    model: decision.selectedModel,
    summary,
    cwd: opts.cwd,
    pid: process.pid
  });

  appendEvent({
    id: `${consultId}-start`,
    refId: consultId,
    type: "consult_start",
    from: "gemini",
    to: "claude",
    domain: opts.reason,
    model: decision.selectedModel,
    status: "running",
    summary,
    cwd: opts.cwd,
    quotaRemaining: effectiveRemaining,
    guardNote: decision.message
  });

  try {
    const res = await runAgyConsult({
      model: decision.selectedModel,
      // Outside the classic preset Studio passes the advisor role's effort and keeps it read-only.
      effort: process.env.TRIAD_ADVISOR_EFFORT || config.claude?.effort,
      fullAccess: process.env.TRIAD_ADVISOR_READ_ONLY === "1" ? false
        : Boolean(config.permissions?.claudeAutoApprove ?? config.permissions?.fullAccess),
      prompt: composedPrompt,
      cwd: opts.cwd,
      timeoutSeconds: config.claude.maxTimeoutSeconds ?? 180
    });

    const durationMs = Date.now() - startedAt;
    const reportPath = path.join(CONSULTS_DIR, `${consultId}.md`);
    const reportContent = [
      `# Claude Advisor Report (${consultId})`,
      "",
      `- **Timestamp**: ${new Date().toISOString()}`,
      `- **Reason**: ${opts.reason}`,
      `- **Model**: ${decision.selectedModel}`,
      `- **Quota Remaining (before call)**: ${effectiveRemaining ?? "unknown"}%`,
      ...(decision.tier === "studio" ? [] : [`- **Guard Decision**: ${decision.tier} — ${decision.message}`]),
      `- **Duration**: ${(durationMs / 1000).toFixed(1)}s`,
      `- **Exit Code**: ${res.code}${res.timedOut ? " (timeout)" : ""}`,
      "",
      "## Prompt",
      "",
      composedPrompt,
      "",
      "## Advisor Output",
      "",
      res.stdout || "(empty stdout)",
      res.stderr ? `\n## Stderr\n\n\`\`\`\n${res.stderr}\n\`\`\`\n` : ""
    ].join("\n");

    fs.writeFileSync(reportPath, reportContent, "utf8");
    removeActiveTask(consultId);

    const ok = res.code === 0 && !res.timedOut && res.stdout.length > 0;
    appendEvent({
      id: consultId,
      type: ok ? "consult_done" : "consult_failed",
      from: "gemini",
      to: "claude",
      domain: opts.reason,
      model: decision.selectedModel,
      status: ok ? "completed" : "failed",
      summary,
      cwd: opts.cwd,
      durationMs,
      quotaRemaining: effectiveRemaining,
      reportPath,
      guardNote: decision.message
    });

    if (res.stdout) process.stdout.write(res.stdout + "\n");
    if (!ok && res.stderr) process.stderr.write(res.stderr + "\n");
    process.exit(ok ? 0 : res.code || 1);
  } catch (err) {
    removeActiveTask(consultId);
    appendEvent({
      id: consultId,
      type: "consult_failed",
      from: "gemini",
      to: "claude",
      domain: opts.reason,
      model: decision.selectedModel,
      status: "failed",
      summary,
      cwd: opts.cwd,
      durationMs: Date.now() - startedAt,
      detail: err?.message ?? String(err)
    });
    process.stderr.write(`Claude advisor error: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  }
}

main();
