import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { startStudio } from "./fixtures/classic-harness.mjs";

const run = promisify(execFile);
const SCRIPTS = join(process.cwd(), "runtime", "scripts");
const usage = (claude5h, claudeWeek = 90) => [
  "Gemini Models          Weekly Limit Remaining     99%   2026-12-18 23:23 CST",
  "Gemini Models          Five Hour Limit Remaining  88%   2026-12-12 15:58 CST",
  `Claude and GPT models  Weekly Limit Remaining     ${claudeWeek}%`,
  `Claude and GPT models  Five Hour Limit Remaining  ${claude5h}%  2026-12-12 16:00 CST`
].join("\n");

// Pins quota-check.mjs parsing and the claude-advisor quota guard tiers.
test("classic baseline: quota check and Claude quota guard", { timeout: 90000 }, async t => {
  const s = await startStudio(t, "classic quota");
  const { home, data, agy, agyAllCalls, agyCalls } = s;
  const env = { PATH: process.env.PATH, HOME: home, AGY_BIN: agy };
  const node = async (script, args, extra = {}) => {
    try {
      const r = await run(process.execPath, [join(SCRIPTS, script), ...args], { env: { ...env, ...extra }, cwd: home });
      return { code: 0, ...r };
    } catch (err) {
      return { code: err.code, stdout: err.stdout, stderr: err.stderr };
    }
  };
  const setUsage = text => {
    writeFileSync(join(home, "agy-usage.txt"), text);
    rmSync(join(data, "quota-cache.json"), { force: true });
  };
  const quota = async (...args) => JSON.parse((await node("quota-check.mjs", ["--json", ...args])).stdout);
  const usageCalls = () => agyAllCalls().filter(c => c.argv[0] === "usage").length;
  // The server refreshes quota on its own; only lookups made inside a consult count here.
  const consultUsageCalls = () => agyAllCalls().filter(c => c.argv[0] === "usage" && c.consult === "1").length;

  await t.test("quota-check parses agy usage and caches the snapshot", async () => {
    for (const [five, week, effective, guard] of [[80, 90, 80, "open"], [20, 90, 20, "warn"], [60, 10, 10, "blocked"],
      [35, 90, 35, "open"], [15, 90, 15, "warn"]]) {
      setUsage(usage(five, week));
      const snap = await quota();
      assert.equal(snap.fromCache, false);
      assert.equal(snap.claude.ok, true);
      assert.equal(snap.claude.fiveHourRemaining, five);
      assert.equal(snap.claude.fiveHourResetsAt, "2026-12-12 16:00 CST");
      assert.equal(snap.claude.weeklyRemaining, week);
      assert.equal(snap.claude.weeklyResetsAt, null);
      assert.equal(snap.claude.effectiveRemaining, effective);
      assert.equal(snap.claude.guardState, guard, `${five}/${week}`);
      assert.equal(snap.claude.warnThresholdPercent, 35);
      assert.equal(snap.claude.blockThresholdPercent, 15);
      assert.equal(snap.gemini.fiveHourRemaining, 88);
      assert.equal(snap.gemini.weeklyRemaining, 99);
      assert.equal(snap.codex.ok, false);
    }
    const calls = usageCalls();
    assert.equal((await quota()).fromCache, true);
    assert.equal(usageCalls(), calls);
    assert.equal((await quota("--force")).fromCache, false);
    assert.equal(usageCalls(), calls + 1);

    setUsage("FAIL");
    const failed = await quota();
    assert.equal(failed.claude.ok, false);
    assert.equal(failed.claude.effectiveRemaining, null);
    assert.equal(failed.claude.guardState, "unknown");
    assert.ok(failed.claude.error);
  });

  await t.test("claude-advisor guard tiers (dry run)", async () => {
    const dry = async (quotaPct, args = [], extra = {}) => {
      const r = await node("claude-advisor.mjs", ["--dry-run", "--mock-quota", String(quotaPct), "--prompt", "q", ...args], extra);
      return { code: r.code, ...JSON.parse(r.stdout).decision };
    };
    const pick = d => [d.code, d.allowed, d.tier, d.selectedModel];
    assert.deepEqual(pick(await dry(50)), [0, true, "open", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(35)), [0, true, "open", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(50, ["--heavy"])), [0, true, "open", "claude-opus-5-5-high"]);
    assert.deepEqual(pick(await dry(20)), [0, true, "downgraded", "claude-sonnet-5-5-medium"]);
    assert.deepEqual(pick(await dry(20, ["--model", "claude-opus-5-5-high"])), [42, false, "warn_confirm", "claude-opus-5-5-high"]);
    assert.deepEqual(pick(await dry(20, ["--force"])), [0, true, "open", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(15)), [0, true, "downgraded", "claude-sonnet-5-5-medium"]);
    assert.deepEqual(pick(await dry(14)), [42, false, "blocked", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(14, ["--force"])), [0, true, "open", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(10, ["--reason", "explicit"])), [0, true, "explicit", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(4, ["--reason", "explicit"])), [42, false, "critical", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(4, ["--reason", "explicit", "--force"])), [0, true, "explicit", "claude-opus-5-5-medium"]);
    assert.deepEqual(pick(await dry(1, ["--force"], { TRIAD_STUDIO_CONSULT: "1" })), [0, true, "studio", "claude-opus-5-5-medium"]);
  });

  await t.test("claude-advisor blocks a CLI consult on live quota without calling Claude", async () => {
    setUsage(usage(10));
    const before = agyCalls().length;
    const r = await node("claude-advisor.mjs", ["--prompt", "q", "--cwd", home]);
    assert.equal(r.code, 42);
    assert.match(r.stderr, /^\[Quota Guard Blocked\] Claude 剩余额度为 10%，低于拦截阈值 15%。/);
    assert.equal(agyCalls().length, before);
    const events = readFileSync(join(data, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const blocked = events.at(-1);
    assert.equal(blocked.type, "consult_blocked");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.quotaRemaining, 10);

    setUsage(usage(20));
    const down = await node("claude-advisor.mjs", ["--prompt", "q", "--cwd", home]);
    assert.equal(down.code, 0);
    assert.equal(down.stdout.trim(), "ADVICE-OK");
    assert.equal(agyCalls().at(-1).argv[1], "claude-sonnet-5-5-medium");
  });

  await t.test("Studio consults bypass the guard and skip the quota lookup", async () => {
    setUsage(usage(5));
    const [status, body] = await s.send("quota", "ask");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.output, "ADVICE-OK");
    assert.equal(agyCalls().at(-1).argv[1], "claude-opus-5-5-medium");
    assert.equal(consultUsageCalls(), 0);
    const report = readFileSync(join(data, "consults", body.consultId + ".md"), "utf8");
    assert.ok(report.includes("- **Quota Remaining (before call)**: unknown%"));
    assert.ok(!report.includes("Guard Decision"));
  });
});
