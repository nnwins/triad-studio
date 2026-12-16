import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workspace } from "./workspace.mjs";

function scenario(name, run) {
  test(name, async () => {
    const studio = await workspace();
    studio.page.setDefaultTimeout(5000);
    try {
      await run(studio);
      assert.deepEqual(studio.errors, []);
    } finally { await studio.close(); }
  });
}

const dimensions = (page, selector) => page.locator(selector).first().evaluate(el => {
  const { width, height } = el.getBoundingClientRect();
  // Fractional animated translations can perturb DOMRect by a few millionths of a pixel.
  return [width, height].map(n => Number(n.toFixed(3)));
});
const button = (page, name) => page.getByRole("button", { name, exact: true });
const waitWidth = (page, n) => page.waitForFunction(width =>
  document.querySelector(".sp-left-pane").getBoundingClientRect().width === width, n);
scenario("wordmark, native usage marks, neutral rings, model flow and reduced motion", async ({ page, load, snapshot }) => {
  await load();
  assert.deepEqual(await dimensions(page, ".sp-quota-ring-logo svg"), [14, 14]);
  assert.deepEqual(await dimensions(page, ".sp-quota-ring-svg"), [24, 24]);
  assert.equal(await page.locator(".sp-quota-ring-logo image").count(), 1);
  await page.locator(".sp-quota-ring-btn").nth(1).hover();
  await page.getByRole("tooltip").waitFor();
  assert.match(await page.getByRole("tooltip").innerText(), /Claude.*62%.*21:00/s);
  const verifyBrand = async blue => {
    const fill = selector => page.locator(selector).first().evaluate(el => getComputedStyle(el).fill);
    assert.equal(await fill(".sp-brand-name circle"), blue);
    assert.notEqual(await fill(".sp-brand-name path"), blue);
    assert.equal(await fill(".sp-quota-ring-btn:nth-child(2) path"), "rgb(217, 119, 87)");
    assert.equal(await fill(".sp-quota-ring-btn:nth-child(3) path"), await fill(".sp-brand-name path"));
    const strokes = await page.locator(".sp-quota-ring-arc").evaluateAll(nodes => nodes.map(el => getComputedStyle(el).stroke));
    assert.equal(strokes.length, 3);
    assert.equal(new Set(strokes).size, 1);
  };
  await verifyBrand("rgb(59, 130, 246)");
  await button(page, "切换到浅色模式").click();
  await verifyBrand("rgb(37, 99, 235)");
  assert.deepEqual(await dimensions(page, ".sp-node-mark"), [48, 48]);
  assert.deepEqual(await dimensions(page, ".sp-node-mark svg"), [32, 32]);
  const flow = page.locator(".sp-active-track");
  assert.equal(await flow.evaluate(el => getComputedStyle(el).animationDuration), "1.4s");
  const filter = button(page, "筛选 Claude 任务");
  await filter.click();
  assert.equal(await page.locator(".sp-task-row").count(), 1);
  assert.equal(await page.locator(".sp-task-row").getAttribute("data-entry-id"), "plan");
  await filter.click();
  assert.equal(await page.locator(".sp-task-row").count(), 2);
  snapshot.activeRuns[0] = { ...snapshot.activeRuns[0], agent: "gemini", from: "claude", to: "gemini" };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await load();
  assert.equal(await flow.getAttribute("d"), "M 79 36 Q 100 45 121 36");
  assert.equal(await flow.evaluate(el => getComputedStyle(el).animationName), "none");
  assert.equal(await page.locator(".triad-stage image").count(), 1);
  await button(page, "切换到深色模式").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
});

scenario("desktop gutters align the top bar and workspace while keeping the wave full bleed", async ({ page, load }) => {
  await load();
  for (const [width, gutter] of [[1512, 78], [1280, 56], [860, 24], [1920, 96]]) {
    await page.setViewportSize({ width, height: 866 });
    const edges = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      return [rect(".sp-brand").left, innerWidth - rect(".sp-settings-trigger").right,
        rect(".sp-left-pane").left, innerWidth - rect(".sp-right-pane").right,
        rect(".sp-wallpaper").left, innerWidth - rect(".sp-wallpaper").right].map(Math.round);
    });
    assert.deepEqual(edges, [gutter, gutter, gutter, gutter, 0, 0]);
  }
});

scenario("sidebar completely collapses, centers content, persists and retains local filters", async ({ page, load }) => {
  await load();
  await waitWidth(page, 348);
  await page.locator(".sp-resizer").press("End");
  await waitWidth(page, 420);
  await page.locator(".sp-search-box input").fill("评估");
  await page.keyboard.press("Meta+b");
  await waitWidth(page, 0);
  await page.waitForFunction(() =>
    document.querySelector(".sp-right-pane").clientWidth === document.querySelector(".sp-workspace").clientWidth);
  const { x, width } = await page.locator(".sp-composer-dock").boundingBox();
  assert.equal(x + width / 2, 640);
  assert.equal(await page.locator("#studio-sidebar").evaluate(el => el.inert), true);
  await button(page, "展开侧栏").click();
  await waitWidth(page, 420);
  assert.equal(await page.locator(".sp-search-box input").inputValue(), "评估");
  await button(page, "收起侧栏").click();
  await waitWidth(page, 0);
  await load();
  await waitWidth(page, 0);
  await page.keyboard.press("Control+b");
  await waitWidth(page, 348);
  await page.locator(".sp-resizer").press("Home");
  await waitWidth(page, 300);
});

scenario("aligned compact task header, edge fades, stop and 8-line text area", async ({ page, load, snapshot, blocks }) => {
  blocks.push({ type: "final_markdown", id: "long", agent: "codex", markdown: "内容\n\n".repeat(80) });
  snapshot.ledger[0].summary = "长标题".repeat(120);
  await load();
  const [width, height] = await dimensions(page, ".sp-stream-header");
  assert.equal(height, 56);
  assert.equal((await dimensions(page, ".sp-stream-inner"))[0], width);
  assert.equal((await dimensions(page, ".sp-intervention-bar"))[0], width);
  assert.equal(await page.locator(".sp-stream-title").evaluate(el => getComputedStyle(el).fontSize), "17px");
  assert.ok(await page.locator(".sp-stream-title").evaluate(el => el.scrollWidth > el.clientWidth));
  assert.equal(await page.locator(".sp-stream-status").getAttribute("data-status"), "running");
  const fade = side => page.waitForFunction(key => parseFloat(document.querySelector(".sp-stream-scroll").style.getPropertyValue(key)) > 0, "--fade-" + side);
  await fade("top");
  await page.locator(".sp-stream-scroll").evaluate(el => { el.scrollTop = 0; el.scrollLeft = 200; });
  await fade("bottom");
  assert.equal(await page.locator(".sp-stream-scroll").evaluate(el => el.scrollLeft), 0);
  await page.locator(".sp-draft textarea").fill("一行\n".repeat(15));
  assert.equal((await dimensions(page, ".sp-draft textarea"))[1], 176);
  await page.locator(".sp-task-stop").click();
  await page.locator(".sp-task-stop").waitFor({ state: "detached" });
});

const png = readFileSync("public/triad-32.png");
const doc = { name: "方案.md", mimeType: "text/markdown", buffer: Buffer.from("Hello") };
scenario("file menu, paste, drop, delete, upload, optimistic send and history", async ({ page, load, sent }) => {
  await load();
  await button(page, "添加附件").click();
  const picked = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "文件" }).click();
  await (await picked).setFiles(doc);
  await page.locator(".sp-draft textarea").focus();
  await page.evaluate(data => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(data)], "image.png", { type: "image/png" }));
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  }, [...png]);
  assert.deepEqual(await dimensions(page, ".sp-previews img"), [48, 48]);
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["drop"], "drop.txt", { type: "text/plain" }));
    return data;
  });
  await page.dispatchEvent(".sp-stream-header", "dragenter", { dataTransfer: transfer });
  await page.getByText("松开以添加").waitFor();
  await page.dispatchEvent(".sp-stream-scroll", "drop", { dataTransfer: transfer });
  await page.locator(".sp-drop-zone").waitFor({ state: "detached" });
  await button(page, "删除 drop.txt").click();
  await page.locator(".sp-draft textarea").fill("检查附件");
  await page.locator(".sp-composer-action").click();
  await page.locator(".sp-sent-files img").waitFor();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].attachments.map(file => file.kind), ["file", "image"]);
  await load();
  assert.equal(await page.locator(".sp-sent-files img").count(), 1);
});

scenario("attachment limits, upload failure and attachment-only send", async ({ page, load, sent }) => {
  await load();
  const picker = page.locator("input[type=file]");
  await picker.setInputFiles({ ...doc, buffer: Buffer.alloc(20 * 1024 * 1024 + 1) });
  await page.getByText("单个附件不能超过 20MB").waitFor();
  await page.route("**/api/attachments", route => route.fulfill({ json: { ok: false, error: "上传失败" } }), { times: 1 });
  await picker.setInputFiles(doc);
  await page.getByText("上传失败").waitFor();
  assert.ok(await page.locator(".sp-composer-action").isDisabled());
  await button(page, "删除 方案.md").click();
  await picker.setInputFiles(Array.from({ length: 11 }, (_, i) => ({ ...doc, name: i + ".md" })));
  await page.getByText("最多添加 10 个附件").waitFor();
  assert.equal(await page.locator(".sp-previews .sp-attachment").count(), 10);
  await page.locator(".sp-composer-action").click();
  await page.locator(".sp-sent-files").waitFor();
  assert.equal(sent[0].attachments.length, 10);
});

// Exercise the real Chromium audio graph and recorder with a synthetic microphone.
// Only the external speech service's event stream is replaced.
async function speechFixture(page, api) {
  await page.addInitScript(api => {
    window.SpeechRecognition = window.webkitSpeechRecognition = undefined;
    if (api) window[api] = class {
      start() { window.recognition = this; }
      stop() { setTimeout(() => this.onend(), 80); }
      abort() { this.onend(); }
      emit(final, interim) {
        const result = (text, isFinal) => Object.assign([{ transcript: text }], { isFinal });
        this.onresult({ results: [result(final, true), result(interim, false)] });
      }
    };
  }, api);
}
const waitForMeter = page => page.waitForFunction(() =>
  [...document.querySelectorAll(".sp-waveform i")].some(el => parseFloat(el.style.height) > 3));
const finish = page => button(page, "结束录音").click();
const record = page => button(page, "语音输入").click();
const draft = page => page.locator(".sp-draft textarea");

scenario("native recorder, 24 RMS bars, playback and no Web Speech fallback", async ({ page, load, sent }) => {
  await speechFixture(page, null);
  await load();
  await button(page, "添加附件").click();
  await page.getByRole("menuitemcheckbox", { name: "听写时附带原音频" }).click();
  await record(page);
  await waitForMeter(page);
  assert.equal(await page.locator(".sp-waveform i").count(), 24);
  await page.getByText("00:01", { exact: true }).waitFor();
  await finish(page);
  await page.getByText("转写失败，已附原音频").waitFor();
  await button(page, "播放").click();
  await button(page, "暂停").click();
  await page.locator(".sp-composer-action").click();
  await page.locator(".sp-sent-files audio").waitFor({ state: "attached" });
  assert.equal(sent[0].attachments[0].kind, "audio");
  assert.ok(sent[0].attachments[0].size > 0);
  assert.ok(sent[0].attachments[0].durationSeconds >= 1);
});

scenario("zh-CN interim, final, press-to-talk, cancellation and original audio opt-in", async ({ page, load, files }) => {
  await speechFixture(page, "webkitSpeechRecognition");
  await load();
  await draft(page).fill("已有内容");
  for (const key of ["Meta","Shift","Space"]) await page.keyboard.down(key);
  await waitForMeter(page);
  assert.deepEqual(await page.evaluate(() => {
    const r = window.recognition;
    r.emit("确认", "暂定");
    return [r.lang, r.interimResults, r.continuous];
  }), ["zh-CN", true, true]);
  await page.locator(".sp-transcript span").waitFor();
  assert.equal(await draft(page).inputValue(), "已有内容确认暂定");
  assert.equal(await page.locator(".sp-transcript span").innerText(), "暂定");
  await page.keyboard.up("Space");
  await page.evaluate(() => window.recognition.emit("确认完毕", ""));
  for (const key of ["Shift","Meta"]) await page.keyboard.up(key);
  await button(page, "语音输入").waitFor();
  assert.equal(await draft(page).inputValue(), "已有内容确认完毕");
  assert.equal(files.size, 0);
  await record(page);
  await waitForMeter(page);
  await page.evaluate(() => window.recognition.emit("要取消", "临时"));
  await page.keyboard.press("Escape");
  assert.equal(await draft(page).inputValue(), "已有内容确认完毕");
  assert.equal(files.size, 0);
  await button(page, "添加附件").click();
  await page.getByRole("menuitemcheckbox", { name: "听写时附带原音频" }).click();
  await record(page);
  await waitForMeter(page);
  await page.evaluate(() => window.recognition.emit("保留音频", ""));
  await finish(page);
  await page.locator(".sp-previews [data-kind=audio]").waitFor();
  assert.equal(await draft(page).inputValue(), "已有内容确认完毕保留音频");
  assert.equal(await page.locator(".sp-inline-error").count(), 0);
});

scenario("recognition errors and denied access never attach audio without consent", async ({ page, load, files }) => {
  await speechFixture(page, "SpeechRecognition");
  await load();
  for (const error of [true, false]) {
    await record(page);
    await waitForMeter(page);
    if (error) await page.evaluate(() => window.recognition.onerror());
    await finish(page);
    await page.getByText("转写失败，请重试").waitFor();
    assert.equal(files.size, 0);
    assert.equal(await page.locator(".sp-previews").count(), 0);
  }
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Denied")); });
  await record(page);
  await page.getByText("无法使用麦克风，请检查设备和权限").waitFor();
  assert.equal(await page.locator(".sp-previews").count(), 0);
});

scenario("local dictation supports cancellation and appends editable text without sending audio", async ({ page, load, files, sent }) => {
  let posts = 0;
  await page.route("**/api/dictation**", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { local: true } });
    posts++;
    assert.ok(route.request().postDataBuffer().length);
    return route.fulfill({ json: { text: "测试本机听写" } });
  });
  await load();
  await draft(page).fill("草稿");
  await record(page);
  await waitForMeter(page);
  await button(page, "取消录音").click();
  assert.equal(posts, 0);
  await record(page);
  await waitForMeter(page);
  await finish(page);
  await button(page, "语音输入").waitFor();
  assert.equal(await draft(page).inputValue(), "草稿测试本机听写");
  assert.ok(await draft(page).isEditable());
  assert.equal(posts, 1);
  assert.equal(files.size, 0);
  assert.equal(sent.length, 0);
});

scenario("localized controls and completed task status in all four desktop locales", async ({ page, load, snapshot }) => {
  snapshot.activeRuns = [];
  snapshot.ledger[0].status = "completed";
  snapshot.ledger[0].durationMs = 2000;
  await page.addInitScript(() => {
    const languages = ["zh-CN", "en", "zh-TW", "zh-HK"];
    const step = Number(sessionStorage.getItem("test-language") ?? 0);
    localStorage.setItem("studio-locale", languages[step]);
    sessionStorage.setItem("test-language", String(step + 1));
  });
  for (const [rail, attach, mic, audio] of [
    ["收起侧栏", "添加附件", "语音输入", "音频"],
    ["Collapse sidebar", "Attach", "Voice input", "Audio"],
    ["收合側欄", "加入附件", "語音輸入", "音訊"],
    ["收合側欄", "加入附件", "語音輸入", "音訊"]
  ]) {
    await load();
    assert.ok(await button(page, rail).isVisible());
    assert.ok(await button(page, mic).isVisible());
    assert.equal(await page.locator(".sp-stream-status").getAttribute("data-status"), "completed");
    assert.equal(await page.locator(".sp-task-duration").innerText(), "2s");
    assert.equal(await page.locator(".sp-active-track").count(), 0);
    await button(page, attach).click();
    await page.getByRole("menuitem", { name: audio, exact: true }).waitFor();
  }
});

scenario("chat opens immediately, reuses a project or chooses a directory, and only creates on send", async ({ page, load, snapshot, sent }) => {
  await load();
  const folder = page.locator(".sp-directory-field input");
  await page.locator(".sp-project-add-btn").click();
  assert.equal(await folder.inputValue(), snapshot.projects[0].cwd);
  await button(page, "取消").click();
  await button(page, "添加项目").click();
  assert.ok(await draft(page).evaluate(el => el === document.activeElement));
  await draft(page).fill("Review the code");
  await button(page, "输入路径").click();
  await draft(page).press("Enter");
  await page.locator(".sp-directory-hint [role=alert]").waitFor();
  assert.equal(await draft(page).inputValue(), "Review the code");
  await page.route("**/api/projects/choose", route => route.fulfill({ json: { ok: true, cwd: "/demo/My Work" } }));
  await button(page, "选择文件夹").click();
  await page.waitForFunction(() => document.querySelector(".sp-directory-field input").value === "/demo/My Work");
  await button(page, "自动新建").click();
  assert.equal(sent.length, 0);
  await folder.fill("Workspace");
  await page.route("**/api/intervene", route => {
    const body = route.request().postDataJSON();
    snapshot.ledger.unshift({ ...snapshot.ledger[0], id: body.taskId, kind: "chat", status: "completed",
      channel: "gemini", summary: body.text, detailSource: { type: "event", id: body.taskId } });
    return route.fallback();
  });
  await draft(page).press("Enter");
  await page.locator(".sp-stream-title", { hasText: "Review the code" }).waitFor();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].newChat);
  assert.equal(sent[0].cwd, "");
  assert.equal(sent[0].projectName, "Workspace");
  assert.equal(sent[0].taskType, "event");
});

scenario("task markers sit to the right, persist until read and return for later results", async ({ page, load, snapshot, push }) => {
  snapshot.ledger[0].summary = "长标题".repeat(60);
  await load();
  const row = page.locator(".sp-task-row[data-entry-id=work]");
  const spinner = row.locator(".sp-status-icon--running");
  const dot = row.locator(".sp-status-icon--unread i");
  await spinner.waitFor();
  assert.equal(await page.locator(".sp-status-icon--unread").count(), 0);
  const title = await row.locator(".sp-task-row-title").boundingBox();
  const mark = await spinner.boundingBox();
  assert.ok(mark.x >= title.x + title.width && mark.width > 0 && mark.y < title.y + title.height);
  const color = await spinner.evaluate(el => getComputedStyle(el).color);
  snapshot.ledger[0].status = "completed";
  snapshot.activeRuns = [];
  push();
  await dot.waitFor();
  assert.notEqual(await dot.evaluate(el => getComputedStyle(el).backgroundColor), color);
  await load();
  await dot.waitFor();
  await row.click();
  await dot.waitFor({ state: "detached" });
  await load();
  assert.equal(await dot.count(), 0);
  snapshot.ledger[0].status = "running";
  push();
  await spinner.waitFor();
  snapshot.ledger[0].status = "completed";
  push();
  await dot.waitFor();
  await row.click();
  assert.equal(await dot.count(), 0);
});

scenario("parallel runs select the same conversation and target only the chosen worker", async ({ page, load, snapshot, sent }) => {
  const root = { ...snapshot.ledger[0], kind: "chat", channel: "gemini", to: "gemini", participants: ["gemini", "codex"],
    runningCodexIds: ["one", "two"], detailSource: { type: "event", id: "work" } };
  snapshot.ledger = [root];
  snapshot.activeRuns = root.runningCodexIds.map(id => ({ ...snapshot.activeRuns[0], id, summary: "执行 " + id, conversationId: root.id }));
  await load();
  await button(page, "筛选 Codex 任务").click();
  assert.equal(await page.locator(".sp-task-row").count(), 1);
  assert.equal(await page.locator(".sp-run-row").count(), 2);
  const draft = page.locator(".sp-draft textarea");
  await draft.fill("只修改第二项");
  await page.locator(".sp-run-row").nth(1).click();
  assert.equal(await draft.inputValue(), "只修改第二项");
  assert.equal(await page.locator(".sp-task-row.is-selected").getAttribute("data-entry-id"), root.id);
  assert.match(await page.locator(".sp-worker-picker [aria-pressed=true]").innerText(), /two/);
  await draft.press("Enter");
  await page.locator(".cs-user-bubble", { hasText: "只修改第二项" }).waitFor();
  assert.equal(sent[0].taskId, root.id);
  assert.equal(sent[0].workerId, "two");
  assert.equal(sent[0].respondAsync, true);
  const stop = page.waitForRequest(req => req.url().endsWith("/api/jobs/two/cancel"));
  await page.locator(".sp-task-stop").click();
  await stop;
});

scenario("role presets, warning banner, needs-review marker and role-aware composer", async ({ page, load, snapshot, errors }) => {
  const legacy = { permissions: { fullAccess: false, geminiTurbo: false, codexAutoApprove: false },
    gemini: { model: "gemini-4-neon", effort: "high" }, claude: { model: "claude-opus-5-5", effort: "medium" },
    codex: { model: "gpt-6.3-astra", effort: "xhigh" } };
  const role = (provider, { model, effort }, permission = "read-only") => ({ provider, model, effort, permission, autoApprove: false });
  const codexLead = { preset: "codex-lead", planner: { ...role("codex", legacy.codex), fallback: { enabled: false } },
    advisor: role("agy", legacy.claude), executor: role("agy", legacy.gemini, "accept-edits") };
  snapshot.config = { ...legacy, roles: codexLead, rolesWarning: "未知的角色预设「x」，已改用 codex-lead 预设。" };
  snapshot.ledger[1].needsReview = true;
  const puts = [];
  await page.route("**/api/config", route => {
    if (route.request().method() !== "PUT") return route.fallback();
    puts.push(route.request().postDataJSON());
    if (puts.length === 1) return route.fulfill({ status: 400, json: { ok: false, error: "executor 的模型无效" } });
    snapshot.config = { ...legacy, roles: { ...codexLead, preset: "classic" } };
    return route.fulfill({ json: snapshot.config });
  });
  await load();
  assert.match(await page.locator(".sp-roles-banner").innerText(), /角色配置提示：未知的角色预设/);
  assert.equal(await page.locator(".sp-task-row[data-entry-id=plan] .sp-task-review").innerText(), "待核对");
  assert.equal(await page.locator(".sp-task-row[data-entry-id=work] .sp-task-review").count(), 0);
  // Codex plans in this preset, so the composer addresses Codex.
  assert.equal(await page.locator(".sp-draft textarea").getAttribute("aria-label"), "告诉 Codex");
  assert.match(await page.locator(".sp-composer-model").innerText(), /Codex/);

  await button(page, "打开设置").click();
  const dialog = page.locator("#studio-settings");
  const preset = dialog.getByRole("combobox", { name: "角色预设" });
  assert.equal(await preset.innerText(), "Codex 主导");
  assert.match(await dialog.locator(".sp-roles-warning").innerText(), /未知的角色预设/);
  assert.equal(await dialog.getByRole("combobox", { name: "执行者 调用方式" }).innerText(), "agy");
  assert.equal(await dialog.getByRole("combobox", { name: "规划者 调用方式" }).innerText(), "Codex CLI");
  await dialog.getByText("通过 agy 执行时只能编辑文件").waitFor();

  await button(page, "保存设置").click();
  await dialog.locator(".sp-inline-error", { hasText: "executor 的模型无效" }).waitFor();
  assert.equal(puts[0].roles.preset, "codex-lead");
  assert.deepEqual(puts[0].roles.executor, { provider: "agy", model: "gemini-4-neon", effort: "high", permission: "accept-edits", autoApprove: false });
  // The rejected save is expected; drop the browser's resource error for it.
  errors.splice(0, errors.length, ...errors.filter(text => !/400/.test(text)));

  await preset.click();
  await page.getByRole("option", { name: "经典" }).click();
  await dialog.getByText("经典模式：Gemini 规划").waitFor();
  await button(page, "保存设置").click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(puts[1].roles, { preset: "classic" });
  await page.locator(".sp-roles-banner").waitFor({ state: "detached" });
});

scenario("diff without line counts shows modified instead of +0 −0", async ({ page, blocks, load }) => {
  blocks.splice(blocks.findIndex(b => b.type === "diff_group") + 1, 0,
    { type: "diff_group", id: "agy-diff", files: [{ path: "todo.html", added: 0, removed: 0, hunks: "" }] });
  await load();
  const labels = await page.locator(".cs-disclosure-label").allInnerTexts();
  assert.ok(labels.includes("修改 1 个文件 +1 −0"), labels.join(" | "));
  assert.ok(labels.includes("修改 1 个文件"), labels.join(" | "));
  const agyGroup = page.locator(".cs-disclosure").filter({ has: page.getByText("todo.html") });
  await agyGroup.locator(".cs-disclosure-row").click();
  assert.equal(await agyGroup.locator(".cs-diff-file-name span").innerText(), "已修改");
  assert.equal(await agyGroup.locator(".cs-diff-output").count(), 0);
  assert.doesNotMatch(await page.locator(".cs-stream").innerText(), /\+0 −0/);
});
