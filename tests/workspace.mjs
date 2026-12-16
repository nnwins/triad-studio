import { chromium } from "playwright";
import { createServer } from "vite";

export async function workspace() {
  const server = await createServer({ configFile: false, logLevel: "error", esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0, hmr: false } });
  await server.listen();
  // PLAYWRIGHT_CHANNEL (e.g. "chrome") runs against an installed browser instead of Playwright's bundled Chromium.
  const channel = process.env.PLAYWRIGHT_CHANNEL || undefined;
  const browser = await chromium.launch({ channel, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: "Asia/Shanghai",
    permissions: ["clipboard-read", "clipboard-write", "microphone"] });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const timestamp = new Date(Date.now() - 134000).toISOString();
  const task = { id: "work", projectId: "desk", projectName: "Triad Studio", timestamp, status: "running",
    from: "gemini", to: "codex", channel: "codex", model: "Codex Pro", cwd: "/demo/triad-studio",
    summary: "工作台多模态输入与语音交互", durationMs: null };
  const pool = { fiveHourRemaining: 62, fiveHourResetsAt: "2026-12-12T13:00:00Z" };
  const snapshot = { generatedAt: timestamp, quota: { gemini: { ...pool, fiveHourRemaining: 20 }, claude: pool,
    codex: { remainingPercent: 19, resetsAt: pool.fiveHourResetsAt } },
    config: { permissions: {}, gemini: {}, claude: {}, codex: {} },
    projects: [{ id: "desk", name: task.projectName, cwd: task.cwd, status: "running" }],
    activeRuns: [{ ...task, agent: "codex", startedAt: timestamp, source: "codex-job" }],
    ledger: [task, { ...task, id: "plan", channel: "claude", to: "claude", status: "completed", durationMs: 60000,
      model: "Claude", summary: "评估三模型协作方案" }] };
  const blocks = [
    { type: "brief", agent: "gemini", id: "brief", body: "把交互记录按模型和任务组织，确保切换视图时保留上下文。" },
    { type: "user_message", target: "gemini", text: "先看看当前的改动。", id: "user", ts: timestamp },
    { type: "commentary", agent: "codex", title: "检查工作台结构", text: "正在核对组件。", id: "notes" },
    { type: "command", command: "npm run build", output: "Build complete", exitCode: 0, id: "command" },
    { type: "diff_group", id: "diff", files: [{ path: "src/App.tsx", added: 1, removed: 0, hunks: "+<TaskHeader />" }] },
    { type: "final_markdown", id: "result", agent: "codex", markdown: "### 当前进展\n\n已整理工作区的布局和任务状态。切换到 **Diff** 可以查看本次修改。" }
  ];
  const sent = [];
  const files = new Map();
  let socket;
  await page.routeWebSocket("**/ws", ws => { socket = ws; });
  const push = () => socket.send(JSON.stringify({ type: "snapshot", data: snapshot }));
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postDataJSON();
    if (path === "/api/attachments") {
      const url = "/api/attachments/" + files.size;
      const buffer = Buffer.from(body.dataBase64, "base64");
      files.set(url, { body: buffer, contentType: body.mimeType });
      return route.fulfill({ json: { ok: true, attachment: { id: url, url, path: "/demo/" + body.name, name: body.name,
        size: buffer.length, mimeType: body.mimeType, durationSeconds: body.durationSeconds,
        kind: body.mimeType.startsWith("audio/") ? "audio" : body.mimeType.startsWith("image/") ? "image" : "file" } } });
    }
    if (files.has(path)) return route.fulfill(files.get(path));
    if (path === "/api/intervene") {
      sent.push(body);
      blocks.push({ ...body, type: "user_message", id: "sent-" + sent.length, ts: new Date().toISOString() });
    }
    if (path.endsWith("/cancel")) { task.status = "cancelled"; snapshot.activeRuns = []; }
    return route.fulfill({ json: path.startsWith("/api/stream/") ? { ok: true, blocks }
      : path === "/api/snapshot" || path === "/api/quota/refresh" ? snapshot : { ok: true } });
  });
  const load = async () => {
    await page.goto(server.resolvedUrls.local[0]);
    await page.waitForSelector(".cs-stream", { timeout: 5000 });
  };
  const close = async () => { await browser.close(); await server.close(); };
  return { page, snapshot, blocks, sent, errors, files, load, push, close };
}
