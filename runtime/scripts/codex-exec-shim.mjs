#!/usr/bin/env node
import { spawn } from "node:child_process";

import { readConfig } from "./tri-body-telemetry.mjs";

const config = readConfig();
const rawArgs = process.argv.slice(2);
const realBin = process.env.CODEX_BIN || "codex";

// Only augment `codex exec ...` calls; pass version/login/etc through verbatim.
let args = [...rawArgs];
if (args[0] === "exec") {
  // A read-only Studio task must stay read-only, even when resuming.
  const studio = process.env.TRIAD_STUDIO_CODEX;
  // Studio sets TRIAD_CODEX_* when Codex runs as a configured executor role
  // outside the classic preset; those values replace the per-agent fields.
  const roleAutoApprove = process.env.TRIAD_CODEX_AUTO_APPROVE;
  const readOnly = studio === "read-only" || (roleAutoApprove === undefined && config.permissions?.codexReadOnly === true);
  const fullAccess = !readOnly && (roleAutoApprove !== undefined ? roleAutoApprove === "1"
    : Boolean(config.permissions?.fullAccess || config.permissions?.codexAutoApprove));
  const codexModel = process.env.TRIAD_CODEX_MODEL || config.codex?.model;
  const codexEffort = process.env.TRIAD_CODEX_EFFORT || config.codex?.effort;
  const rest = args.slice(1);
  const isResume = rest[0] === "resume";

  if (isResume) {
    const resumeRest = rest.slice(1);
    const cleaned = [];
    for (let i = 0; i < resumeRest.length; i++) {
      if (["-s", "--sandbox", "-C", "--cd"].includes(resumeRest[i]) && i + 1 < resumeRest.length) {
        i++;
      } else {
        cleaned.push(resumeRest[i]);
      }
    }
    const injected = [];
    if (codexModel && !cleaned.includes("-m") && !cleaned.includes("--model")) {
      injected.push("-m", codexModel);
    }
    if (codexEffort) {
      injected.push("-c", `model_reasoning_effort="${codexEffort}"`);
    }
    if (fullAccess) {
      injected.push("-c", 'approval_policy="never"', "-c", 'sandbox_mode="danger-full-access"');
      if (!cleaned.includes("--dangerously-bypass-approvals-and-sandbox")) {
        injected.push("--dangerously-bypass-approvals-and-sandbox");
      }
    }
    if (readOnly || (studio && !fullAccess)) {
      injected.push("-c", readOnly ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"');
    }
    args = ["exec", "resume", ...injected, ...cleaned];
  } else {
    const rewritten = [];
    for (let i = 0; i < rest.length; i++) {
      if ((readOnly || fullAccess) && (rest[i] === "-s" || rest[i] === "--sandbox") && i + 1 < rest.length) {
        rewritten.push(rest[i], readOnly ? "read-only" : "danger-full-access");
        i++;
      } else {
        rewritten.push(rest[i]);
      }
    }

    const injected = [];
    if (codexModel && !rewritten.includes("-m") && !rewritten.includes("--model")) {
      injected.push("-m", codexModel);
    }
    if (codexEffort) {
      injected.push("-c", `model_reasoning_effort="${codexEffort}"`);
    }
    if (fullAccess) {
      injected.push("-c", 'approval_policy="never"', "-c", 'sandbox_mode="danger-full-access"');
      if (!rewritten.includes("-s") && !rewritten.includes("--sandbox")) {
        injected.push("-s", "danger-full-access");
      }
    }

    if (readOnly && !rewritten.includes("-s") && !rewritten.includes("--sandbox")) injected.push("-s", "read-only");
    args = ["exec", ...injected, ...rewritten];
  }
}

const child = spawn(realBin, args, { stdio: "inherit" });

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {
      /* child already gone */
    }
  });
}

child.on("error", (err) => {
  process.stderr.write(`codex-exec-shim error: ${err.message}\n`);
  process.exit(1);
});
child.on("close", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
