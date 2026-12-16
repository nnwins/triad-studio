import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { groupThreads } from "../dist-server/threads.js";

test("legacy Claude → Claude → Codex stays together without merging unrelated jobs", () => {
  const ts = new Date().toISOString();
  const entries = new Map(["root", "advisor", "worker", "independent"].map(id => [id, {
    id, timestamp: ts, summary: "same", cwd: "/same", status: "completed", channel: id === "advisor" ? "claude" : "codex",
    detailSource: { type: id === "advisor" ? "consult" : "codex-job", id }
  }]));
  const records = new Map([["root", [{ id: "q", target: "claude", ts, resultTs: ts, replyMarkdown: "answer" }]],
    ["advisor", [{ id: "r", target: "codex", ts, linkedJobId: "worker" }]]]);
  const { threads, root } = groupThreads(entries, [], records, (id, answer) => id === "advisor" && answer === "answer");
  assert.equal(root("worker"), "root");
  assert.equal(threads.size, 2);
  assert.equal(threads.get("root").turns.length, 2);
  assert.equal(groupThreads(entries, [], records, () => false).threads.size, 3);
});

test("one chat owns routing, queued edits, parallel worker state, exact resume and consultation history", { timeout: 20000 }, async () => {
  const home = mkdtempSync(resolve(".studio-test-"));
  const plugins = join(home, ".gemini/config/plugins/tri-body/scripts");
  const jobs = join(home, ".triad-studio/jobs");
  const tri = join(home, ".triad-studio");
  const router = join(home, "router.mjs");
  const session = randomUUID();
  const put = (file, data) => writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), { mode: 0o700 });
  const get = file => JSON.parse(readFileSync(file, "utf8"));
  mkdirSync(plugins, { recursive: true });
  mkdirSync(join(tri, "consults"), { recursive: true });
  // New installs default to codex-lead; this suite covers the classic flow.
  put(join(tri, "config.json"), { roles: { preset: "classic" } });
  put(router, `#!/usr/bin/env node
    import fs from "node:fs";
    const prompt = process.argv.at(-1);
    const text = prompt.split("\\n").at(-1);
    if (prompt.includes("# 执行报告")) {
      if (text !== "revised answer") process.exit(1);
      console.log(JSON.stringify({route:"direct",reply:"verified report"}));
      process.exit(0);
    }
    if (text === "begin") await new Promise(resolve => setTimeout(resolve, 350));
    fs.appendFileSync(process.env.HOME + "/routes", JSON.stringify({ text, prompt })+"\\n");
    console.log(JSON.stringify({route: text === "ask" ? "claude" : text.startsWith("design") ? "review_then_code" : "codex", reply: "routing", codexPrompt: text, claudePrompt: text}));
  `);
  put(join(plugins, "codex-dispatch.mjs"), `
    import fs from "node:fs";
    const home = process.env.HOME;
    fs.appendFileSync(home + "/launches", "launch\\n");
    const dir = home + "/.triad-studio/jobs/job";
    fs.mkdirSync(dir, {recursive:true});
    const startedAt = new Date().toISOString();
    fs.writeFileSync(dir+"/meta.json", JSON.stringify({id:"job",studioTurnId:process.env.TRIAD_STUDIO_TURN, cwd:home, summary:"build",
      status:"completed",startedAt,finishedAt:startedAt}));
    fs.writeFileSync(dir+"/codex.log","session id: ${session}\\nuser\\ninternal prompt\\ncodex\\nfirst answer\\n");
    fs.writeFileSync(dir+"/output.txt","first answer");
    console.log("Job ID: job");
  `);
  put(join(plugins, "codex-exec-shim.mjs"), `
    import fs from "node:fs";
    fs.writeFileSync(process.env.HOME+"/resume",JSON.stringify(process.argv));
    fs.writeFileSync(process.argv[process.argv.indexOf("-o")+1],"revised answer");
  `);
  put(join(plugins, "claude-advisor.mjs"), `
    import fs from "node:fs";
    const dir=process.env.HOME+"/.triad-studio";
    const question=process.argv[process.argv.indexOf("--prompt")+1];
    if (question.startsWith("design error")) {console.error("advisor unavailable"); process.exit(1);}
    const design=question.startsWith("design");
    const answer=design?"show a preview":"expert answer";
    const summary = {id:design?"review":"advice",to:"claude",cwd:process.env.HOME,summary:"ask",studioTurnId:process.env.TRIAD_STUDIO_TURN};
    const event = (status) => fs.appendFileSync(dir+"/events.jsonl",JSON.stringify({...summary,status,type:"consult",timestamp:new Date().toISOString()})+"\\n");
    fs.writeFileSync(dir+"/active.json",JSON.stringify([{...summary,agent:"claude",pid:process.pid}]));
    event("running");
    await new Promise(resolve => setTimeout(resolve, 350));
    fs.writeFileSync(dir+"/consults/"+summary.id+".md","# Report\\n## Prompt\\nask\\n## Advisor Output\\n"+answer+"\\n");
    fs.writeFileSync(dir+"/active.json","[]");
    event("completed");
    console.log("launcher diagnostics");
    console.log(answer);
  `);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(done => listener.close(done));
  const child = spawn(process.execPath, ["dist-server/index.js"], {
    env: { ...process.env, HOME: home, TRIAD_RUNTIME_DIR: join(plugins, ".."), PORT: String(port), AGY_BIN: router }, stdio: ["ignore", "pipe", "inherit"]
  });
  try {
    await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    const api = async (path, body) => {
      const response = await fetch("http://127.0.0.1:" + port + "/api/" + path, body && {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      return [response.status, await response.json()];
    };
    const wait = async check => {
      for (let i = 0; i < 100; i++) { if (await check()) return; await delay(35); }
      assert.fail("condition timed out");
    };
    const taskId = "chat-" + randomUUID();
    const send = (text, extra) => api("intervene", { taskId, taskType: "event", text, cwd: home, ...extra });
    const snapshot = async () => (await api("snapshot"))[1];
    const stream = async () => (await api("stream/event/" + taskId))[1];
    assert.equal((await send("begin", {newChat:true, respondAsync:true}))[0], 202);
    assert.equal((await send("edit", {respondAsync:true}))[0], 202);
    assert.ok((await stream()).blocks.some(b => b.title === "排队"));
    await wait(async () => existsSync(join(home,"resume")) && (await snapshot()).ledger[0].status === "completed");
    assert.deepEqual(get(join(home,"resume")).slice(-2), [session, "edit"]);
    const blocks = (await stream()).blocks;
    assert.deepEqual(blocks.filter(b => b.type === "user_message").map(b => b.text), ["begin","edit"]);
    assert.deepEqual(blocks.filter(b => b.agent === "codex" && b.type === "final_markdown").map(b => b.markdown), ["first answer","revised answer"]);
    assert.ok(blocks.every(b => b.type !== "job_link" && b.type !== "brief"));
    const routes = readFileSync(join(home,"routes"), "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(routes[1].prompt.includes("first answer"));
    assert.equal((await send("ask", {respondAsync:true}))[0], 202);
    await wait(async () => (await snapshot()).activeRuns.some(run => run.id === "advice"));
    const advising = await snapshot();
    assert.equal(advising.ledger.length, 1);
    assert.equal(advising.activeRuns.length, 1);
    assert.equal(advising.activeRuns[0].conversationId, taskId);
    await wait(async () => (await snapshot()).ledger[0].status === "completed");
    assert.equal((await stream()).blocks.filter(b => b.markdown === "expert answer").length, 1);
    const [reviewCode, review] = await send("design and implement");
    assert.equal(reviewCode, 200);
    assert.equal(review.routedTo, "review_then_code");
    await wait(async () => (await snapshot()).ledger[0].status === "completed");
    const instruction = get(join(home,"resume")).at(-1);
    assert.match(instruction, /design and implement/);
    assert.match(instruction, /show a preview/);
    assert.doesNotMatch(instruction, /launcher diagnostics/);
    await wait(async () => (await stream()).blocks.at(-1)?.markdown === "verified report");
    const messages = (await stream()).blocks;
    assert.deepEqual(messages.filter(b=>b.type==="final_markdown").slice(-4).map(b=>b.agent), ["gemini","claude","codex","gemini"]);
    assert.equal(messages.filter(b => b.markdown === "show a preview").length, 1);
    assert.equal((await snapshot()).ledger.length, 1);
    const [failed, reason] = await send("design error");
    assert.equal(failed, 500);
    assert.match(reason.error, /advisor unavailable/);
    assert.equal(get(join(home,"resume")).at(-1), instruction);
    const studioTurnId = get(join(jobs,"job/meta.json")).studioTurnId;
    for (const id of ["job","other"]) {
      mkdirSync(join(jobs,id), {recursive:true});
      put(join(jobs,id,"meta.json"), {id, cwd:home, studioTurnId, status:"running", pid:process.pid, summary:id, createdAt:new Date().toISOString()});
    }
    const active = await snapshot();
    assert.equal(active.ledger.length, 1);
    assert.equal(active.projects[0].counts.running, 1);
    assert.equal(active.activeRuns.length, 2);
    assert.ok(active.activeRuns.every(r => r.conversationId === taskId));
    assert.equal((await send("cross", { workerId:"unrelated" }))[0], 400);
    for (const id of ["job","other"]) {
      const file = join(jobs,id,"meta.json");
      put(file, {...get(file),status:"completed",pid:null});
    }
    const [code, error] = await send("missing", {workerId:"other"});
    assert.equal(code, 500);
    assert.match(error.error, /原 Codex 会话/);
    assert.equal(readFileSync(join(home, "launches"),"utf8"), "launch\n");
    assert.equal((await snapshot()).ledger[0].status,"failed");
  } finally {
    if (child.exitCode === null) { child.kill(); await once(child,"exit"); }
    rmSync(home, { recursive: true, force: true });
  }
});
