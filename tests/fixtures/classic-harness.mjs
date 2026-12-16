import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

// Fake agy/codex CLIs plus a Studio server in a throwaway HOME. The fakes log
// every call so tests can pin exact command lines, working directories and input.
export const SESSION = "11111111-2222-4333-8444-555555555555";
export const EFFORT = 'model_reasoning_effort="xhigh"';
export const AGY_CONV = "agy-conv-0001";

const AGY = `
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + "/agy-calls.jsonl", JSON.stringify({ argv, cwd: process.cwd(), consult: process.env.TRIAD_STUDIO_CONSULT }) + "\\n");
if (argv[0] === "models") {
  console.log("gemini-4-neon-high  Gemini 4 Neon (High)\\ngemini-4-neon-xhigh  Gemini 4 Neon (XHigh)\\ngemini-4-neon-low  Gemini 4 Neon (Low)\\nclaude-opus-5-5-medium  Claude Opus 5.5 (Medium)");
  process.exit(0);
}
if (argv[0] === "usage") {
  const file = process.env.HOME + "/agy-usage.txt";
  const usage = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (usage === "FAIL") { console.error("usage unavailable"); process.exit(1); }
  process.stdout.write(usage);
  process.exit(0);
}
const p = argv.indexOf("-p");
if (p < 0) process.exit(0);
const prompt = argv[p + 1];
const model = argv[argv.indexOf("--model") + 1];
if (argv.includes("--output-format")) {
  // Executor call: mimic agy's stream-json events, including headless auto-denials.
  const resume = argv.indexOf("--conversation");
  const conv = resume >= 0 ? argv[resume + 1] : "${AGY_CONV}";
  const out = event => console.log(JSON.stringify(event));
  const step = (i, state, tool_name, parameters, error) => out({ event: "step_update", step_update: { conversation_id: conv, step_index: i,
    state, step_type: "tool", tool_name, tool_info: { name: tool_name, parameters, ...(error ? { error: { type: "denied", message: error } } : {}) } } });
  out({ event: "init", conversation_id: conv, init: { model, cwd: process.cwd(), permission_mode: "request-review" } });
  step(1, "DONE", "write_file", { Path: process.cwd() + "/note.txt" });
  if (prompt.includes("DO-slow")) await new Promise(r => setTimeout(r, 60000));
  if (prompt.includes("DO-fail")) { console.error("AGY_ERROR model unavailable"); process.exit(3); }
  const denied = prompt.includes("DO-deny");
  if (denied) step(2, "ERROR", "run_command", { CommandLine: "npm test" }, 'permission check failed for command "npm test"');
  out({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: denied ? "" : resume >= 0 ? "AGY-RESUMED-OK" : "AGY-EXEC-OK",
    denied_actions: denied ? [{ action: "command", display_name: "Bash" }] : [] } });
  process.exit(0);
}
if (model.startsWith("claude-")) { console.log("ADVICE-OK"); process.exit(0); }
if (model === "gemini-4-carbon-low") { console.log("测试短标题"); process.exit(0); }
if (prompt.includes("# 执行报告")) { console.log(JSON.stringify({ route: "direct", reply: "ACCEPTED" })); process.exit(0); }
const codex = (name) => ({ route: "codex", reply: "working", codexSummary: "任务" + name, codexPrompt: "DO-" + name });
const routes = {
  hi: { route: "direct", reply: "HELLO" },
  ask: { route: "claude", reply: "asking", claudeReason: "architecture", claudePrompt: "Q-ask" },
  design: { route: "review_then_code", reply: "reviewing", claudePrompt: "Q-design", codexSummary: "设计实现", codexPrompt: "DO-design" },
  build: codex("build"), fix: codex("fix"), slow: codex("slow"), fail: codex("fail"),
  plannerfail: { route: "direct", reply: "GEMINI-FALLBACK" }
};
console.log(JSON.stringify(routes[prompt.split("\\n").at(-1)] ?? { route: "direct", reply: "UNKNOWN" }));
`;

const CODEX = `
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("codex-cli 0.0-test"); process.exit(0); }
const stdin = argv.at(-1) === "-" ? fs.readFileSync(0, "utf8") : "";
const schemaAt = argv.indexOf("--output-schema");
const schema = schemaAt >= 0 ? JSON.parse(fs.readFileSync(argv[schemaAt + 1], "utf8")) : undefined;
fs.appendFileSync(process.env.HOME + "/codex-calls.jsonl", JSON.stringify({ argv, cwd: process.cwd(), stdin, pid: process.pid, schema }) + "\\n");
if (schema) {
  // Planner call: answer with the neutral route names, or the old ones for "legacy".
  const last = stdin.split("\\n").at(-1);
  if (last === "plannerfail") { console.error("planner unavailable"); process.exit(2); }
  const none = { executorSummary: null, executorPrompt: null, advisorReason: null, advisorPrompt: null };
  const exec = name => ({ ...none, route: "executor", reply: "working", executorSummary: "任务" + name, executorPrompt: "DO-" + name });
  const plans = {
    hi: { ...none, route: "direct", reply: "CODEX-HELLO" },
    ask: { ...none, route: "advisor", reply: "asking", advisorReason: "architecture", advisorPrompt: "Q-ask" },
    design: { route: "review_then_execute", reply: "reviewing", advisorReason: null, advisorPrompt: "Q-design",
      executorSummary: "设计实现", executorPrompt: "DO-design" },
    reviewdeny: { route: "review_then_execute", reply: "reviewing", advisorReason: null, advisorPrompt: "Q-deny",
      executorSummary: "拒绝", executorPrompt: "DO-deny" },
    build: exec("build"), fix: exec("fix"), deny: exec("deny"), slow: exec("slow"), fail: exec("fail"),
    legacy: { route: "codex", reply: "working", codexSummary: "旧字段", codexPrompt: "DO-legacy" }
  };
  const answer = stdin.includes("# 执行报告") ? { route: "direct", reply: "CODEX-ACCEPTED" } : plans[last] ?? { ...none, route: "direct", reply: "UNKNOWN" };
  fs.writeFileSync(argv[argv.indexOf("-o") + 1], JSON.stringify(answer));
  process.exit(0);
}
console.log("session id: ${SESSION}\\nuser\\n" + (stdin || argv.at(-1)) + "\\ncodex\\nworking");
if (stdin.includes("DO-slow")) await new Promise(r => setTimeout(r, 60000));
if (stdin.includes("DO-fail")) process.exit(3);
fs.writeFileSync(argv[argv.indexOf("-o") + 1], argv[1] === "resume" ? "RESUMED-OK" : "EXEC-OK");
`;

// Tests pin the classic preset unless they pass { preset: null } (a fresh
// install, no config file) or another preset name.
export async function startStudio(t, label = "classic", { preset = "classic" } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), label + " ")));
  if (preset) {
    mkdirSync(join(home, ".triad-studio"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".triad-studio", "config.json"), JSON.stringify({ roles: { preset } }, null, 2) + "\n");
  }
  const stub = (name, code) => {
    const file = join(home, name + ".mjs");
    writeFileSync(file, '#!/usr/bin/env node\nimport fs from "node:fs";\n' + code, { mode: 0o700 });
    return file;
  };
  const agy = stub("agy", AGY);
  const codexBin = stub("codex", CODEX);
  const net = createServer().listen(0, "127.0.0.1");
  await once(net, "listening");
  const port = net.address().port;
  await new Promise(done => net.close(done));
  const child = spawn(process.execPath, ["dist-server/index.js"], {
    env: { PATH: process.env.PATH, HOME: home, PORT: String(port), AGY_BIN: agy, CODEX_BIN: codexBin },
    stdio: ["ignore", "pipe", "inherit"]
  });
  // Stop the server before deleting its HOME, or it keeps writing there and the test file never exits.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });

  const data = join(home, ".triad-studio");
  const lines = file => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const api = async (path, body, method = body ? "POST" : "GET") => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {})
    });
    return [res.status, await res.json()];
  };
  const chats = new Map();
  return {
    home, data, agy, codexBin, api, lines,
    agyCalls: () => lines(join(home, "agy-calls.jsonl")).filter(c => c.argv.includes("-p")),
    agyAllCalls: () => lines(join(home, "agy-calls.jsonl")),
    codexCalls: () => lines(join(home, "codex-calls.jsonl")),
    meta: id => JSON.parse(readFileSync(join(data, "jobs", id, "meta.json"), "utf8")),
    project: name => join(home, "Documents", "Triad Studio", name),
    chatId: chat => chats.get(chat),
    async wait(check, label) {
      for (let i = 0; i < 200; i++) { if (await check()) return; await delay(50); }
      assert.fail("timed out: " + label);
    },
    send(chat, text) {
      const first = !chats.has(chat);
      if (first) chats.set(chat, "chat-" + randomUUID());
      return api("intervene", { taskId: chats.get(chat), taskType: "event", text,
        ...(first ? { newChat: true, projectName: chat } : {}) });
    },
    routerArgs: (prompt, extra = []) => ["--model", "gemini-4-neon-high", "--effort", "high", "--mode",
      extra.length ? "auto" : "plan", ...extra, "--disable-slash-commands", "-p", prompt]
  };
}
