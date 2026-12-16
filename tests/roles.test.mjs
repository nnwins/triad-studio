import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EFFORT, startStudio } from "./fixtures/classic-harness.mjs";
import { parsePlannerOutput } from "../dist-server/roles/planner.js";

const LEGACY = {
  permissions: { fullAccess: false, geminiTurbo: false, codexAutoApprove: false, claudeAutoApprove: true, codexReadOnly: false },
  gemini: { model: "gemini-4-neon", effort: "high" },
  claude: { model: "claude-opus-5-5", effort: "medium", defaultModel: "claude-opus-5-5-medium", heavyModel: "claude-opus-5-5-high",
    fallbackModel: "claude-sonnet-5-5-medium", warnThresholdPercent: 35, blockThresholdPercent: 15, maxTimeoutSeconds: 180 },
  codex: { model: "gpt-6.3-astra", effort: "xhigh" },
  quotaCacheTtlSeconds: 90, studioPort: 4325, observatoryUrl: "http://127.0.0.1:4320"
};
const ro = { permission: "read-only", autoApprove: false };
const classic = (extra = {}) => ({
  preset: "classic",
  planner: { provider: "agy", model: "gemini-4-neon", effort: "high", ...ro, fallback: { enabled: false } },
  advisor: { provider: "agy", model: "claude-opus-5-5", effort: "medium", permission: "read-only", autoApprove: true },
  executor: { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", permission: "accept-edits", autoApprove: false },
  ...extra
});
const codexLead = {
  preset: "codex-lead",
  planner: { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", ...ro, fallback: { enabled: false } },
  advisor: { provider: "agy", model: "claude-opus-5-5", effort: "medium", ...ro },
  executor: { provider: "agy", model: "gemini-4-neon", effort: "high", permission: "accept-edits", autoApprove: false }
};

test("planner decisions accept the neutral and the original field names", () => {
  assert.deepEqual(parsePlannerOutput(JSON.stringify({ route: "executor", reply: "r", executorSummary: " s ", executorPrompt: "p",
    advisorReason: null, advisorPrompt: null })),
  { route: "codex", reply: "r", codexSummary: "s", codexPrompt: "p", claudeReason: undefined, claudePrompt: undefined });
  assert.deepEqual(parsePlannerOutput(JSON.stringify({ route: "claude", reply: "r", claudeReason: "stuck", claudePrompt: "q" })),
    { route: "claude", reply: "r", codexSummary: undefined, codexPrompt: undefined, claudeReason: "stuck", claudePrompt: "q" });
  assert.equal(parsePlannerOutput('{"route":"advisor","reply":"r"}').route, "claude");
  assert.equal(parsePlannerOutput('{"route":"review_then_execute","reply":"r"}').route, "review_then_code");
  assert.equal(parsePlannerOutput('{"route":"review_then_code","reply":"r"}').route, "review_then_code");
  assert.equal(parsePlannerOutput('{"route":"codex","reply":"r"}').route, "codex");
  assert.equal(parsePlannerOutput('{"route":"nonsense","reply":"r"}').route, "direct");
  assert.deepEqual(parsePlannerOutput("plain text"), { route: "direct", reply: "plain text" });
});

test("roles: config compatibility, presets, validation and the planner", { timeout: 90000 }, async t => {
  const s = await startStudio(t, "roles");
  const { data, api, agyCalls, codexCalls, meta, wait, lines, routerArgs } = s;
  const configPath = join(data, "config.json");
  const onDisk = () => JSON.parse(readFileSync(configPath, "utf8"));
  const writeConfig = config => writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  const getConfig = async () => (await api("config"))[1];

  await t.test("a config without roles reads as classic and is not rewritten", async () => {
    writeConfig(LEGACY);
    const before = readFileSync(configPath, "utf8");
    const config = await getConfig();
    assert.deepEqual(config.roles, classic());
    assert.equal(config.rolesWarning, undefined);
    assert.equal(readFileSync(configPath, "utf8"), before);

    writeConfig({ ...LEGACY, permissions: { ...LEGACY.permissions, codexReadOnly: true, codexAutoApprove: true } });
    const readOnly = await getConfig();
    assert.deepEqual(readOnly.roles.executor, { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", permission: "read-only", autoApprove: false });
  });

  await t.test("saving writes roles next to every original field", async () => {
    writeConfig(LEGACY);
    const [status, saved] = await api("config", { gemini: { effort: "xhigh" } }, "PUT");
    assert.equal(status, 200, JSON.stringify(saved));
    const file = onDisk();
    const expectedLegacy = structuredClone(LEGACY);
    expectedLegacy.gemini.effort = "xhigh";
    assert.deepEqual({ ...file, roles: undefined }, { ...expectedLegacy, roles: undefined });
    assert.deepEqual(file.roles, classic({ planner: { ...classic().planner, effort: "xhigh" } }));
    assert.deepEqual(saved.roles, file.roles);
    assert.equal("rolesWarning" in file, false);
  });

  await t.test("unusable roles fall back to codex-lead with a visible warning", async () => {
    const cases = [
      [{ preset: "bogus" }, /未知的角色预设「bogus」/],
      ["broken", /角色配置格式无效/],
      [{ ...codexLead, preset: "custom", planner: { ...codexLead.planner, provider: "nope" } }, /planner\.provider 无效/],
      [{ ...codexLead, preset: "custom", executor: { ...codexLead.executor, provider: "codex" } }, /executor 的模型 gemini-4-neon 不能通过 codex 调用/],
      [{ ...codexLead, preset: "custom", advisor: { provider: "agy", model: "claude-opus-5-5" } }, /advisor 缺少模型或推理强度/]
    ];
    for (const [roles, warning] of cases) {
      writeConfig({ ...LEGACY, roles });
      const config = await getConfig();
      assert.match(config.rolesWarning, warning);
      assert.match(config.rolesWarning, /已改用 codex-lead 预设/);
      assert.deepEqual(config.roles, codexLead);
      // A legacy-only save keeps the stored roles so they can still be fixed.
      await api("config", { gemini: { effort: "high" } }, "PUT");
      assert.deepEqual(onDisk().roles, roles);
    }
  });

  await t.test("planner and advisor are always read-only", async () => {
    writeConfig({ ...LEGACY, roles: { ...codexLead, preset: "custom",
      planner: { ...codexLead.planner, permission: "accept-edits", autoApprove: true },
      advisor: { ...codexLead.advisor, permission: "accept-edits" } } });
    const config = await getConfig();
    assert.equal(config.roles.preset, "custom");
    assert.deepEqual(config.roles.planner, codexLead.planner);
    assert.equal(config.roles.advisor.permission, "read-only");
    assert.match(config.rolesWarning, /planner 只能只读，已改为只读；advisor 只能只读，已改为只读/);
  });

  await t.test("invalid roles are rejected on save and leave the file alone", async () => {
    writeConfig(LEGACY);
    const before = readFileSync(configPath, "utf8");
    const [status, body] = await api("config", { roles: { preset: "custom", executor: { provider: "codex", model: "gemini-4-neon" } } }, "PUT");
    assert.equal(status, 400);
    assert.match(body.error, /executor 的模型 gemini-4-neon 不能通过 codex 调用/);
    assert.equal(readFileSync(configPath, "utf8"), before);
  });

  await t.test("codex-lead preset is built from the per-agent model choices", async () => {
    writeConfig(LEGACY);
    // Full access must not reach the planner.
    await api("config", { permissions: { geminiTurbo: true, claudeAutoApprove: true, codexAutoApprove: true } }, "PUT");
    const [status, saved] = await api("config", { roles: { preset: "codex-lead" } }, "PUT");
    assert.equal(status, 200, JSON.stringify(saved));
    assert.deepEqual(saved.roles, codexLead);
    assert.deepEqual(onDisk().roles, codexLead);
    assert.equal(onDisk().permissions.fullAccess, true);
    assert.deepEqual(onDisk().gemini, LEGACY.gemini);
  });

  const plannerCall = () => codexCalls().filter(c => c.schema).at(-1);
  const assertCodexPlanner = (call, schemaRequired) => {
    const schemaPath = call.argv[call.argv.indexOf("--output-schema") + 1];
    const out = call.argv[call.argv.indexOf("-o") + 1];
    assert.deepEqual(call.argv, ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6.3-astra",
      "-c", EFFORT, "--output-schema", schemaPath, "-o", out, "-"]);
    assert.ok(!call.argv.some(a => a.includes("danger") || a.includes("approval")));
    assert.deepEqual(call.schema.required, schemaRequired);
    assert.equal(call.schema.additionalProperties, false);
    assert.ok(!existsSync(schemaPath) && !existsSync(out));
  };

  await t.test("codex planner: read-only, ephemeral, schema-checked, neutral prompt", async () => {
    const [status, body] = await s.send("lead-direct", "hi");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.routedTo, "direct");
    assert.equal(body.reply, "CODEX-HELLO");
    const call = plannerCall();
    assertCodexPlanner(call, ["route", "reply", "executorSummary", "executorPrompt", "advisorReason", "advisorPrompt"]);
    assert.deepEqual(call.schema.properties.route.enum, ["direct", "advisor", "executor", "review_then_execute"]);
    assert.equal(call.cwd, s.project("lead-direct"));
    assert.ok(call.stdin.startsWith("你是 Triad Studio 多 Agent 工作台的规划者 Codex。只读顾问是 Claude，执行者是 Gemini。\n"));
    assert.ok(call.stdin.includes('"route": "direct" | "executor" | "advisor" | "review_then_execute"'));
    assert.ok(call.stdin.endsWith("# 用户的最新消息\nhi"));
    assert.equal(agyCalls().length, 0);
  });

  await t.test("neutral and original route names both dispatch", async () => {
    const executorCalls = () => s.agyAllCalls().filter(c => c.argv.includes("--output-format"));
    for (const [chat, text, prompt, summary] of [["lead-build", "build", "DO-build", "任务build"], ["lead-legacy", "legacy", "DO-legacy", "旧字段"]]) {
      const [status, body] = await s.send(chat, text);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.routedTo, "codex");
      await wait(() => meta(body.jobId).status === "completed", chat);
      assert.ok(executorCalls().at(-1).argv.at(-1).startsWith(prompt + "\n\n# 执行环境限制\n"));
      assert.equal(meta(body.jobId).summary, summary);
      assert.equal(meta(body.jobId).provider, "agy");
    }
  });

  await t.test("acceptance runs on the planner", async () => {
    const [status, body] = await s.send("lead-review", "design");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.routedTo, "review_then_code");
    const record = join(data, "interventions", s.chatId("lead-review") + ".jsonl");
    await wait(() => existsSync(record) && readFileSync(record, "utf8").includes("CODEX-ACCEPTED"), "acceptance");
    const call = plannerCall();
    assertCodexPlanner(call, ["route", "reply"]);
    assert.ok(call.stdin.startsWith("你是 Triad Studio 中负责验收的 Codex。"));
    assert.ok(call.stdin.endsWith("# 用户原话\ndesign\n# 执行报告（仅供核对）\nAGY-EXEC-OK"));
    const last = lines(record).at(-1);
    assert.deepEqual([last.acceptance.text, last.acceptance.model], ["CODEX-ACCEPTED", "gpt-6.3-astra"]);
  });

  await t.test("planner fallback is off by default and uses the other provider when on", async () => {
    const agyBefore = agyCalls().length;
    const [failed, error] = await s.send("lead-fail", "plannerfail");
    assert.equal(failed, 500);
    assert.equal(error.error, "planner unavailable");
    assert.equal(agyCalls().length, agyBefore);

    const [status, saved] = await api("config", { roles: { preset: "codex-lead", planner: { fallback: { enabled: true } } } }, "PUT");
    assert.equal(status, 200, JSON.stringify(saved));
    assert.equal(onDisk().roles.planner.fallback.enabled, true);
    const [ok, body] = await s.send("lead-fallback", "plannerfail");
    assert.equal(ok, 200, JSON.stringify(body));
    assert.equal(body.reply, "GEMINI-FALLBACK");
    const fallback = agyCalls().at(-1);
    assert.deepEqual(fallback.argv, routerArgs(fallback.argv.at(-1)));
    assert.ok(fallback.argv.at(-1).startsWith("你是 Triad Studio 多 Agent 工作台的规划者 Gemini。只读顾问是 Claude，执行者是 Gemini。"));
  });

  await t.test("switching back to classic restores the original planner call", async () => {
    const [status, saved] = await api("config", { roles: { preset: "classic" } }, "PUT");
    assert.equal(status, 200, JSON.stringify(saved));
    assert.equal(saved.roles.preset, "classic");
    assert.equal(saved.roles.planner.provider, "agy");
    const [, body] = await s.send("back-classic", "hi");
    assert.equal(body.reply, "HELLO");
    const call = agyCalls().at(-1);
    assert.deepEqual(call.argv, routerArgs(call.argv.at(-1)));
    assert.ok(call.argv.at(-1).startsWith("你是 Triad Studio 多 Agent 工作台的中枢总控 Gemini。\n"));
  });
});
