import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOME = os.homedir();
export const RUNTIME_DIR = process.env.TRIAD_RUNTIME_DIR || fileURLToPath(new URL("../../runtime/", import.meta.url));
export const runtimeScript = (name: string) => path.join(RUNTIME_DIR, "scripts", name);

export const CODEX_DISPATCH_SCRIPT = runtimeScript("codex-dispatch.mjs");
export const CODEX_SHIM_SCRIPT = runtimeScript("codex-exec-shim.mjs");
export const CLAUDE_ADVISOR_SCRIPT = runtimeScript("claude-advisor.mjs");
export const AGY_DISPATCH_SCRIPT = runtimeScript("agy-dispatch.mjs");
