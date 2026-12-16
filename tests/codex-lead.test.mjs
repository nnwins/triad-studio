import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGY_CONV, startStudio } from "./fixtures/classic-harness.mjs";

// Codex plans, Claude advises through agy, Gemini executes through agy. A fresh
// install starts here; the classic preset is pinned by the baseline suites.
test("codex-lead: fresh install, agy executor, resume, denials, advisor, custom roles", { timeout: 120000 }, async t => {
  const s = await startStudio(t, "codex lead", { preset: null });
  const { data, api, agyAllCalls, codexCalls, meta, wait, project, lines } = s;
  const configPath = join(data, "config.json");
  const onDisk = () => JSON.parse(readFileSync(configPath, "utf8"));
  const execCalls = () => agyAllCalls().filter(c => c.argv.includes("--output-format"));
  const jobFile = (id, name) => readFileSync(join(data, "jobs", id, name), "utf8");
  const stream = async chat => (await api("stream/event/" + s.chatId(chat)))[1].blocks;
  const entry = async chat => (await api("snapshot"))[1].ledger.find(e => e.id === s.chatId(chat));
  const execArgs = (prompt, extra = []) => ["--model", "gemini-4-neon-high", "--effort", "high", "--mode", "accept-edits",
    "--output-format", "stream-json", ...extra, "-p", prompt];
  const NO_COMMANDS = "\n\n# 执行环境限制\n你在无人值守模式下运行：可以读取和修改当前项目内的文件，但终端命令会被自动拒绝。";

  await t.test("a fresh install writes codex-lead roles next to the original fields", async () => {
    const [, config] = await api("config");
    assert.equal(config.rolesWarning, undefined);
    assert.equal(config.roles.preset, "codex-lead");
    assert.deepEqual(config.roles.planner, { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", permission: "read-only",
      autoApprove: false, fallback: { enabled: false } });
    assert.deepEqual(config.roles.advisor, { provider: "agy", model: "claude-opus-5-5", effort: "medium", permission: "read-only", autoApprove: false });
    assert.deepEqual(config.roles.executor, { provider: "agy", model: "gemini-4-neon", effort: "high", permission: "accept-edits", autoApprove: false });
    const file = onDisk();
    assert.deepEqual(file.roles, config.roles);
    for (const key of ["permissions", "gemini", "claude", "codex", "quotaCacheTtlSeconds", "studioPort", "observatoryUrl"]) assert.ok(key in file, key);
  });

  let job;
  await t.test("executor: agy job in accept-edits with stream-json and no approval skipping", async () => {
    const [status, body] = await s.send("exec", "build");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.routedTo, "codex");
    assert.match(body.jobId, /^task-[0-9a-f-]{36}$/);
    job = body.jobId;
    await wait(() => meta(job).status === "completed", "agy job");
    const call = execCalls().at(-1);
    const prompt = call.argv.at(-1);
    assert.deepEqual(call.argv, execArgs(prompt));
    assert.ok(prompt.startsWith("DO-build" + NO_COMMANDS), prompt);
    assert.equal(call.cwd, project("exec"));
    const m = meta(job);
    assert.deepEqual([m.provider, m.role, m.model, m.kind, m.summary, m.phase, m.exitCode, m.cwd],
      ["agy", "executor", "gemini-4-neon-high", "task", "任务build", "done", 0, project("exec")]);
    assert.deepEqual(m.args, execArgs(prompt).slice(0, -2));
    assert.equal(m.deniedActions, undefined);
    assert.deepEqual(readdirSync(join(data, "jobs", job)).sort(), ["agy.log", "meta.json", "output.txt"]);
    assert.equal(jobFile(job, "output.txt"), "AGY-EXEC-OK");
    assert.deepEqual(JSON.parse(jobFile(job, "agy.log").split("\n")[0]).prompt, prompt);
    // Codex only planned: every Codex call was a schema-checked planner call.
    assert.ok(codexCalls().every(c => c.schema));
    const blocks = await stream("exec");
    assert.ok(blocks.some(b => b.type === "final_markdown" && b.agent === "gemini" && b.role === "executor" && b.markdown === "AGY-EXEC-OK"));
    // Labels follow the roles: Codex answers as planner, Gemini works as executor.
    const replies = blocks.filter(b => b.type === "final_markdown" && b.id.endsWith("-gemini"));
    assert.ok(replies.length);
    for (const b of replies) assert.deepEqual([b.agent, b.role, b.model], ["codex", "planner", "gpt-6.3-astra"]);
    const row = await entry("exec");
    assert.deepEqual([row.channel, row.agent, row.role, row.needsReview], ["gemini", "codex", "planner", undefined]);
    assert.deepEqual([...row.participants].sort(), ["codex", "gemini"]);
    assert.ok(blocks.some(b => b.type === "diff_group" && b.files[0].path === project("exec") + "/note.txt"));
  });

  await t.test("resume: a follow-up continues the same agy conversation in place", async () => {
    const [status, body] = await s.send("exec", "fix");
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual([body.jobId, body.resumedSessionId, body.interrupted], [job, AGY_CONV, false]);
    assert.ok(codexCalls().at(-1).stdin.includes("当前任务状态：这是一条已有执行任务。"));
    await wait(() => meta(job).status === "completed" && execCalls().length === 2, "agy resume");
    const call = execCalls().at(-1);
    assert.deepEqual(call.argv, execArgs(call.argv.at(-1), ["--conversation", AGY_CONV]));
    assert.ok(call.argv.at(-1).startsWith("DO-fix" + NO_COMMANDS));
    const m = meta(job);
    assert.equal(m.phase, "done");
    assert.ok(m.studioResumeId);
    assert.deepEqual(m.studioReplies.map(r => r.markdown), ["AGY-EXEC-OK"]);
    assert.equal(jobFile(job, "output.txt"), "AGY-RESUMED-OK");
    assert.ok(jobFile(job, "agy.log").includes(`"event":"triad_resume"`));
    const finals = (await stream("exec")).filter(b => b.type === "final_markdown" && b.agent === "gemini").map(b => b.markdown);
    assert.deepEqual(finals.filter(m => m.startsWith("AGY-")), ["AGY-EXEC-OK", "AGY-RESUMED-OK"]);
  });

  await t.test("denied actions mark the job for review and reach the acceptance", async () => {
    const [status, body] = await s.send("deny", "reviewdeny");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.routedTo, "review_then_code");
    const record = join(data, "interventions", s.chatId("deny") + ".jsonl");
    await wait(() => lines(record).at(-1)?.acceptance, "acceptance");
    const id = lines(record).at(-1).linkedJobId;
    assert.deepEqual([lines(record).at(-1).route, lines(record).at(-1).routedTo], [body.routedTo, "codex"]);
    const m = meta(id);
    assert.deepEqual([m.status, m.phase, m.exitCode], ["completed", "needs review", 0]);
    assert.deepEqual(m.deniedActions, [{ action: "command", displayName: "Bash" }]);
    assert.match(jobFile(id, "output.txt"), /部分操作被拒绝/);
    const acceptance = codexCalls().filter(c => c.schema && c.stdin.includes("# 执行报告")).at(-1);
    assert.ok(acceptance.stdin.endsWith("[工作台记录] 执行者被拒绝的操作（未执行，相关结果未经验证）：Bash"), acceptance.stdin);
    const blocks = await stream("deny");
    assert.ok(blocks.some(b => b.type === "guard_notice" && b.title === "需要人工核对" && b.message.includes("Bash")));
    assert.ok(blocks.some(b => b.type === "command" && b.command === "npm test" && b.exitCode === 1));
    const accepted = blocks.find(b => b.id.endsWith("-acceptance"));
    assert.deepEqual([accepted.agent, accepted.role, accepted.model], ["codex", "planner", "gpt-6.3-astra"]);
    assert.equal((await entry("deny")).needsReview, true);
    assert.equal((await entry("exec")).needsReview, undefined);
  });

  await t.test("failure: an agy error exit marks the job failed", async () => {
    const [status, body] = await s.send("fail", "fail");
    assert.equal(status, 200, JSON.stringify(body));
    await wait(() => meta(body.jobId).status === "failed", "failed job");
    assert.equal(meta(body.jobId).exitCode, 3);
    assert.match(meta(body.jobId).phase, /^agy exited 3: AGY_ERROR model unavailable/);
  });

  await t.test("interrupt: a follow-up while running stops agy and resumes its conversation", async () => {
    const [status, body] = await s.send("slow", "slow");
    assert.equal(status, 200, JSON.stringify(body));
    await wait(() => execCalls().some(c => c.argv.at(-1).startsWith("DO-slow")) && meta(body.jobId).pid, "slow start");
    const oldPid = meta(body.jobId).pid;
    const [code, next] = await s.send("slow", "fix");
    assert.equal(code, 200, JSON.stringify(next));
    assert.deepEqual([next.jobId, next.interrupted, next.resumedSessionId], [body.jobId, true, AGY_CONV]);
    await wait(() => meta(body.jobId).status === "completed", "resumed after interrupt");
    assert.throws(() => process.kill(oldPid, 0));
    assert.deepEqual(execCalls().at(-1).argv.slice(-4, -2), ["--conversation", AGY_CONV]);
    assert.equal(jobFile(body.jobId, "output.txt"), "AGY-RESUMED-OK");
  });

  await t.test("advisor: Claude through claude-advisor.mjs stays read-only despite claudeAutoApprove", async () => {
    const [ps] = await api("config", { permissions: { claudeAutoApprove: true } }, "PUT");
    assert.equal(ps, 200);
    assert.equal(onDisk().roles.preset, "codex-lead");
    const [status, body] = await s.send("advisor", "ask");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.routedTo, "claude");
    assert.equal(body.output, "ADVICE-OK");
    assert.match(body.consultId, /^consult-/);
    const call = agyAllCalls().filter(c => c.consult === "1").at(-1);
    assert.deepEqual(call.argv, ["--model", "claude-opus-5-5-medium", "--mode", "plan", "--effort", "medium", "-p", call.argv.at(-1)]);
    assert.ok(call.argv.at(-1).includes("## 咨询内容\nQ-ask"));
  });

  let codexJob;
  await t.test("custom roles: Codex and Gemini advisors and a Codex executor use their own models", async () => {
    const custom = (advisor, executor) => api("config", { roles: { preset: "custom", advisor, ...(executor ? { executor } : {}) } }, "PUT");
    let [status, saved] = await custom({ provider: "codex", model: "gpt-6.2-sol", effort: "low" },
      { provider: "codex", model: "gpt-6.2-astra", effort: "medium", permission: "accept-edits", autoApprove: false });
    assert.equal(status, 200, JSON.stringify(saved));
    let [, body] = await s.send("custom", "ask");
    assert.equal(body.output, "EXEC-OK");
    const advisorCall = codexCalls().at(-1);
    assert.deepEqual(advisorCall.argv, ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6.2-sol",
      "-c", 'model_reasoning_effort="low"', "-o", advisorCall.argv.at(-2), "-"]);
    assert.ok(advisorCall.stdin.startsWith("你正在作为只读高级顾问（关键架构与方案评审）"));

    [, body] = await s.send("custom", "build");
    codexJob = body.jobId;
    await wait(() => meta(codexJob).status === "completed", "codex executor");
    const execCall = codexCalls().filter(c => !c.schema && !c.argv.includes("--ephemeral")).at(-1);
    assert.deepEqual(execCall.argv, ["exec", "-m", "gpt-6.2-astra", "-c", 'model_reasoning_effort="medium"', "--skip-git-repo-check",
      "--sandbox", "workspace-write", "-o", join(data, "jobs", codexJob, "output.txt"), "-"]);
    assert.deepEqual([meta(codexJob).provider, meta(codexJob).role, meta(codexJob).model], ["codex", "executor", "gpt-6.2-astra"]);

    [status, saved] = await custom({ provider: "agy", model: "gemini-4-carbon", effort: "low" });
    assert.equal(status, 200, JSON.stringify(saved));
    [, body] = await s.send("custom-gemini", "ask");
    assert.equal(body.output, "测试短标题");
    const geminiCall = agyAllCalls().at(-1);
    assert.deepEqual(geminiCall.argv, ["--model", "gemini-4-carbon-low", "--effort", "low", "--mode", "plan", "-p", geminiCall.argv.at(-1)]);
  });

  await t.test("switching the executor provider continues in a new job that records resumedFrom", async () => {
    const [ps] = await api("config", { roles: { preset: "codex-lead" } }, "PUT");
    assert.equal(ps, 200);
    const [status, body] = await s.send("custom", "fix");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.resumedFrom, codexJob);
    assert.notEqual(body.jobId, codexJob);
    await wait(() => meta(body.jobId).status === "completed", "restarted job");
    assert.equal(meta(body.jobId).resumedFrom, codexJob);
    assert.equal(meta(body.jobId).provider, "agy");
    const prompt = execCalls().at(-1).argv.at(-1);
    assert.ok(prompt.startsWith("DO-fix\n\n# 上一个执行任务（codex，任务build）的结果，仅供参考\n\nEXEC-OK" + NO_COMMANDS), prompt);
    await delay(50);
    assert.equal(meta(codexJob).status, "completed");
  });
});
