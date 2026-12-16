import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { statSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

test("local API stores files, forwards references to both workers and replays messages", { timeout: 20000 }, async () => {
  // Keep all provider calls, watchers and attachment writes inside an isolated test HOME.
  const home = mkdtempSync(resolve(".studio-test-"));
  const plugins = join(home, ".gemini/config/plugins/tri-body/scripts");
  mkdirSync(plugins, { recursive: true });
  const router = join(home, "router.mjs");
  writeFileSync(router, `#!/usr/bin/env node
    const route = process.argv.at(-1).endsWith("unused") ? "direct" :
      process.argv.at(-1).includes("test-claude") ? "claude" : "codex";
    console.log(JSON.stringify({ route, codexPrompt: "review", claudePrompt: "review" }));
  `, { mode: 0o700 });
  for (const name of ["codex-dispatch", "claude-advisor"]) {
    writeFileSync(join(plugins, name + ".mjs"), `
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.HOME + "/${name}.json", JSON.stringify(process.argv));
      console.log("Job ID: demo-result");
    `);
  }
  const temp = createServer().listen(0, "127.0.0.1");
  await once(temp, "listening");
  const port = temp.address().port;
  await new Promise(done => temp.close(done));
  const interrupted = "chat-" + randomUUID();
  const triBody = join(home, ".triad-studio");
  mkdirSync(join(triBody, "chats"), { recursive: true });
  mkdirSync(join(triBody, "interventions"), { recursive: true });
  // New installs default to codex-lead; this suite covers the classic workers.
  writeFileSync(join(triBody, "config.json"), JSON.stringify({ roles: { preset: "classic" } }));
  const ts = new Date().toISOString();
  writeFileSync(join(triBody, "chats", interrupted + ".json"), JSON.stringify({ id: interrupted, cwd: home,
    pid: 0, timestamp: ts, updated: ts, status: "running", summary: "unused", model: "test" }));
  writeFileSync(join(triBody, "interventions", interrupted + ".jsonl"), JSON.stringify({
    id: randomUUID(), ts, target: "gemini", text: "unused", status: "running" }));
  const child = spawn(process.execPath, ["dist-server/index.js"], {
    env: { ...process.env, PORT: String(port), HOME: home, TRIAD_RUNTIME_DIR: join(plugins, ".."), AGY_BIN: router }, stdio: ["ignore", "pipe", "inherit"]
  });
  try {
    await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    const api = (path, data) => fetch("http://127.0.0.1:" + port + path, data && {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
    });
    const bytes = readFileSync("public/triad-32.png");
    const { attachment } = await (await api("/api/attachments", {
      mimeType: "image/png", name: "图片.png", dataBase64: bytes.toString("base64")
    })).json();
    assert.ok(attachment.path.startsWith(home + "/"));
    assert.deepEqual(Buffer.from(await (await api(attachment.url)).arrayBuffer()), bytes);
    const message = { taskId: "demo-attachments", taskType: "event", cwd: home, target: "gemini", attachments: [attachment] };
    assert.equal((await api("/api/intervene", { ...message, attachments: Array(11).fill(attachment) })).status, 400);
    for (const [target, worker] of [["codex", "codex-dispatch"], ["claude", "claude-advisor"]]) {
      const answer = await (await api("/api/intervene", { ...message, text: "test-" + target })).json();
      assert.equal(answer.ok, true, JSON.stringify(answer));
      const args = JSON.parse(readFileSync(join(home, worker + ".json"), "utf8"));
      assert.ok(args.some(arg => arg.includes("review") && arg.includes(attachment.path)));
    }
    const stream = await (await api("/api/stream/event/demo-attachments")).json();
    assert.deepEqual(stream.blocks.filter(block => block.attachments).map(block => block.attachments), [[attachment], [attachment]]);

    const start = { taskId: "chat-" + randomUUID(), taskType: "event", newChat: true, target: "gemini",
      text: "unused", cwd: "", projectName: "设计稿" };
    const send = data => api("/api/intervene", data);
    const lookup = async id => (await (await api("/api/snapshot")).json()).ledger.find(entry => entry.id === id);
    assert.equal((await lookup(interrupted)).status, "failed");
    assert.equal((await send({ ...start, taskId: interrupted, newChat: false })).status, 200);
    assert.equal((await lookup(interrupted)).status, "completed");
    const automatic = { ...start, taskId: "chat-" + randomUUID(), projectName: "" };
    assert.equal((await send(automatic)).status, 200);
    assert.ok((await lookup(automatic.taskId)).cwd.startsWith(join(home, "Documents", "Triad Studio", "Project ")));
    const root = join(home, "Documents", "Triad Studio", start.projectName);
    assert.equal((await send({ ...start, projectName: "../escape" })).status, 400);
    assert.equal((await send({ ...start, cwd: join(home, "missing") })).status, 400);
    assert.equal((await send(start)).status, 200);
    assert.ok(statSync(root).isDirectory());
    assert.equal((await lookup(start.taskId)).cwd, root);
    assert.equal((await send(start)).status, 409);
    assert.equal((await send({ ...start, newChat: false, cwd: home })).status, 200);
    assert.equal((await lookup(start.taskId)).cwd, root);
    const chat = await (await api("/api/stream/event/" + start.taskId)).json();
    assert.equal(chat.blocks.filter(block => block.type === "user_message").length, 2);
    const second = { ...start, taskId: "chat-" + randomUUID() };
    assert.equal((await send(second)).status, 200);
    assert.equal((await lookup(second.taskId)).cwd, root + " 2");
    const reuse = { ...start, taskId: "chat-" + randomUUID(), cwd: root };
    assert.equal((await send(reuse)).status, 200);
    assert.equal((await lookup(reuse.taskId)).cwd, root);
  } finally {
    if (child.exitCode === null) { child.kill(); await once(child, "exit"); }
    rmSync(home, { recursive: true, force: true });
  }
});
