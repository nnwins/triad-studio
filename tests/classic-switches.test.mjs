import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EFFORT, SESSION, startStudio } from "./fixtures/classic-harness.mjs";

const TURBO = ["--dangerously-skip-permissions"];
const FULL = ["-c", 'approval_policy="never"', "-c", 'sandbox_mode="danger-full-access"'];

// Pins how the classic permission switches reach the agy and codex command lines.
test("classic baseline: permission switches", { timeout: 90000 }, async t => {
  const s = await startStudio(t, "classic switches");
  const { data, api, agyCalls, codexCalls, meta, wait, routerArgs } = s;
  const out = id => join(data, "jobs", id, "output.txt");
  const setPermissions = async permissions => {
    const [status, body] = await api("config", { permissions }, "PUT");
    assert.equal(status, 200, JSON.stringify(body));
    return body.config?.permissions ?? body.permissions;
  };

  // The one intended change from the original classic behavior: geminiTurbo and fullAccess
  // used to run the router with `--mode auto --dangerously-skip-permissions`. The planner is
  // now always read-only, so it stays in plan mode with no permission bypass.
  const assertPlannerReadOnly = argv => {
    assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
    assert.ok(!argv.includes("--dangerously-skip-permissions"));
    assert.deepEqual(argv, routerArgs(argv.at(-1)));
  };

  await t.test("geminiTurbo: planner stays read-only, acceptance stays plan, others untouched", async () => {
    const permissions = await setPermissions({ geminiTurbo: true });
    assert.deepEqual(permissions, { fullAccess: false, geminiTurbo: true, claudeAutoApprove: false,
      codexAutoApprove: false, codexReadOnly: false });

    let before = agyCalls().length;
    const [, direct] = await s.send("turbo", "hi");
    assert.equal(direct.reply, "HELLO");
    assertPlannerReadOnly(agyCalls()[before].argv);

    before = agyCalls().length;
    const codexBefore = codexCalls().length;
    const [, review] = await s.send("turbo-review", "design");
    assert.equal(review.routedTo, "review_then_code");
    const calls = agyCalls().slice(before);
    assertPlannerReadOnly(calls[0].argv);
    assert.deepEqual(calls[1].argv, ["--model", "claude-opus-5-5-medium", "--mode", "plan", "--effort", "medium", "-p", calls[1].argv.at(-1)]);
    await wait(() => agyCalls().some(c => c.argv.at(-1).includes("# 执行报告")), "turbo acceptance");
    const acceptance = agyCalls().find(c => c.argv.at(-1).includes("# 执行报告"));
    assert.deepEqual(acceptance.argv, routerArgs(acceptance.argv.at(-1)));
    const job = codexCalls()[codexBefore];
    assert.deepEqual(job.argv.slice(0, 8), ["exec", "-m", "gpt-6.3-astra", "-c", EFFORT, "--skip-git-repo-check",
      "--sandbox", "workspace-write"]);
  });

  let fullJob;
  await t.test("fullAccess: advisor and executor skip approvals, planner stays read-only", async () => {
    const permissions = await setPermissions({ geminiTurbo: true, claudeAutoApprove: true, codexAutoApprove: true });
    assert.deepEqual(permissions, { fullAccess: true, geminiTurbo: true, claudeAutoApprove: true,
      codexAutoApprove: true, codexReadOnly: false });

    let before = agyCalls().length;
    const [, advice] = await s.send("full-advisor", "ask");
    assert.equal(advice.output, "ADVICE-OK");
    const [router, consult] = agyCalls().slice(before);
    assertPlannerReadOnly(router.argv);
    assert.deepEqual(consult.argv, ["--model", "claude-opus-5-5-medium", "--mode", "plan", "--effort", "medium",
      ...TURBO, "-p", consult.argv.at(-1)]);

    const codexBefore = codexCalls().length;
    const [, build] = await s.send("full-executor", "build");
    fullJob = build.jobId;
    await wait(() => meta(fullJob).status === "completed", "full access job");
    assert.deepEqual(codexCalls()[codexBefore].argv, ["exec", "-m", "gpt-6.3-astra", "-c", EFFORT, ...FULL,
      "--skip-git-repo-check", "--sandbox", "danger-full-access", "-o", out(fullJob), "-"]);
    // The job record keeps the requested sandbox; only the shim widens it.
    assert.deepEqual(meta(fullJob).args, ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-o", out(fullJob), "-"]);

    const [, resumed] = await s.send("full-executor", "fix");
    assert.equal(resumed.jobId, fullJob);
    await wait(() => codexCalls().length === codexBefore + 2 && meta(fullJob).status === "completed", "full access resume");
    assert.deepEqual(codexCalls()[codexBefore + 1].argv, ["exec", "resume", "-m", "gpt-6.3-astra", "-c", EFFORT, ...FULL,
      "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "-o", out(fullJob), SESSION, "DO-fix"]);

    const [, ro] = await api("dispatch/codex", { cwd: s.project("full-executor"), summary: "s", prompt: "DO-readonly", write: false });
    await wait(() => meta(ro.jobId).status === "completed", "read-only job under full access");
    assert.deepEqual(codexCalls().at(-1).argv, ["exec", "-m", "gpt-6.3-astra", "-c", EFFORT,
      "--skip-git-repo-check", "--sandbox", "read-only", "-o", out(ro.jobId), "-"]);
  });

  await t.test("codexReadOnly: executor and resume forced read-only, auto approve cleared", async () => {
    const permissions = await setPermissions({ codexReadOnly: true });
    assert.deepEqual(permissions, { fullAccess: false, geminiTurbo: true, claudeAutoApprove: true,
      codexAutoApprove: false, codexReadOnly: true });

    const codexBefore = codexCalls().length;
    const [, build] = await s.send("readonly", "build");
    await wait(() => meta(build.jobId).status === "completed", "read-only executor");
    assert.deepEqual(codexCalls()[codexBefore].argv, ["exec", "-m", "gpt-6.3-astra", "-c", EFFORT,
      "--skip-git-repo-check", "--sandbox", "read-only", "-o", out(build.jobId), "-"]);
    assert.deepEqual(meta(build.jobId).args.slice(1, 4), ["--skip-git-repo-check", "--sandbox", "read-only"]);

    // A job started with write access before the switch is resumed read-only.
    const [, resumed] = await s.send("full-executor", "fix");
    assert.equal(resumed.jobId, fullJob);
    await wait(() => codexCalls().length === codexBefore + 2 && meta(fullJob).status === "completed", "read-only resume");
    assert.deepEqual(codexCalls().at(-1).argv, ["exec", "resume", "-m", "gpt-6.3-astra", "-c", EFFORT,
      "-c", 'sandbox_mode="read-only"', "--skip-git-repo-check", "-o", out(fullJob), SESSION, "DO-fix"]);
  });
});

// Interrupting a running Codex job with a follow-up resumes the same session.
test("classic baseline: interrupt a running job and resume it", { timeout: 60000 }, async t => {
  const s = await startStudio(t, "classic interrupt");
  const { data, codexCalls, meta, wait } = s;
  const [, slow] = await s.send("interrupt", "slow");
  await wait(() => codexCalls().some(c => c.stdin === "DO-slow"), "slow start");
  const slowPid = codexCalls().find(c => c.stdin === "DO-slow").pid;
  const shimPid = meta(slow.jobId).pid;

  const [status, body] = await s.send("interrupt", "fix");
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.routedTo, "codex");
  assert.equal(body.jobId, slow.jobId);
  assert.equal(body.interrupted, true);
  assert.equal(body.resumedSessionId, SESSION);
  await wait(() => meta(slow.jobId).status === "completed", "resumed job");
  await delay(300);
  assert.throws(() => process.kill(slowPid, 0));
  assert.throws(() => process.kill(shimPid, 0));
  const m = meta(slow.jobId);
  assert.equal(m.phase, "done");
  assert.equal(m.exitCode, 0);
  assert.equal(m.studioReplies, undefined);
  const dir = join(data, "jobs", slow.jobId);
  assert.deepEqual(codexCalls().at(-1).argv, ["exec", "resume", "-m", "gpt-6.3-astra", "-c", EFFORT,
    "-c", 'sandbox_mode="workspace-write"', "--skip-git-repo-check", "-o", join(dir, "output.txt"), SESSION, "DO-fix"]);
  assert.equal(readFileSync(join(dir, "output.txt"), "utf8"), "RESUMED-OK");
  const log = readFileSync(join(dir, "codex.log"), "utf8");
  assert.ok(log.startsWith(`session id: ${SESSION}\nuser\nDO-slow\n`));
  assert.ok(log.includes(`[Triad Studio] 继续原会话 (${SESSION})`));
});
