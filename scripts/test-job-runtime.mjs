// Run after npm run build, npm run prepare:model and cargo build --locked.
// This fixture exercises the packaged editor against its real loopback server.
// Only the remote model provider is replaced with a deterministic local stream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { testBrowserLaunchOptions } from "./test-browser.mjs";
import { watchJob } from "./job-stream.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const evidence = join(root, ".codex-tmp", "job-runtime");
mkdirSync(evidence, { recursive: true });
const workspace = mkdtempSync(join(evidence, "workspace-"));
const executable = process.platform === "win32" ? "remoteai-coze.exe" : "remoteai-coze";
const credential = () => randomBytes(32).toString("hex");
const token = credential();
const proxyToken = credential();
let runtime, browser, page, pending;
const methods = [], controls = [], cursors = [], updates = [], errors = [];
const delta = (content, stop = false) => "data: " + JSON.stringify({
  choices: [{ delta: { content }, finish_reason: stop ? "stop" : null }],
}) + "\n\n";
const model = createServer((request, response) => {
  request.resume();
  if (request.headers.authorization !== "Bearer " + proxyToken) return response.writeHead(401).end();
  if (request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify({ data: [{ id: "local", display_name: "本地模型" }] }));
  }
  if (request.url !== "/v1/chat/completions") return response.writeHead(404).end();
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(delta("先检查种子是否饱满，"));
  pending = response;
});

async function capture(name) {
  await page.screenshot({ path: join(evidence, name + ".png"), animations: "disabled" });
}

try {
  copyFileSync(join(root, "target", "debug", executable), join(workspace, executable));
  cpSync(join(root, "dist", "ui"), join(workspace, "ui"), { recursive: true });
  mkdirSync(join(workspace, "models"));
  for (const name of ["config.json", "model.safetensors", "tokenizer.json"]) {
    linkSync(join(root, "dist", "models", name), join(workspace, "models", name));
  }
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  runtime = spawn(join(workspace, executable), ["--serve"], {
    cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, RAYON_NUM_THREADS: "2" },
  });
  const ready = once(runtime.stdout, "data", { signal: AbortSignal.timeout(30000) });
  runtime.stdin.write(JSON.stringify({ dataDir: join(workspace, "data"), token,
    proxyUrl: "http://127.0.0.1:" + model.address().port + "/v1", proxyToken }) + "\n");
  const { url } = JSON.parse(String((await ready)[0]));
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const command = async (method, params) => {
    const response = await fetch(url + "/api", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200, method + " failed");
    return response.json();
  };
  const create = (kind, name, draft) => command("save_resource", { kind, name, description: "", draft });
  await create("agent", "种植助手", { prompt: "解答日常种植问题。", model: "local", temperature: 0.7 });
  await create("knowledge", "种植手册", {});
  const flow = await create("workflow", "问候流程", {
    nodes: [
      { id: "start", name: "开始", type: "start", x: 25, y: 70 },
      { id: "welcome", name: "拼接问候语", type: "template", template: "你好，欢迎来到花园！", x: 280, y: 70 },
      { id: "end", name: "结束", type: "end", value: "{{welcome.output}}", x: 535, y: 70 },
    ],
    edges: [{ source: "start", target: "welcome" }, { source: "welcome", target: "end" }],
  });
  const smoke = await command("run_start", { resourceId: flow.id, input: {} });
  const done = await watchJob({ url, token, id: smoke.id, timeoutMs: 20000 });
  assert.equal(done.status, "completed");
  assert.equal(done.result.output, "你好，欢迎来到花园！");

  browser = await chromium.launch(testBrowserLaunchOptions());
  page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
  page.setDefaultTimeout(25000);
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("request", (request) => {
    if (request.url() === url + "/api") methods.push(request.postDataJSON().method);
  });
  page.on("websocket", (peer) => {
    assert.equal(peer.url(), url.replace("http://", "ws://") + "/api/v1/jobs/ws");
    peer.on("framesent", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      controls.push(frame.type);
      if (frame.type === "subscribe") cursors.push(frame.after);
    });
    peer.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === "job") updates.push({ status: frame.status,
        events: frame.events.map(({ event }) => event.type) });
    });
  });
  await page.addInitScript((session) => {
    sessionStorage.setItem("coze-session", session);
    // Keep a handle to the real connection so the test can disconnect it mid-answer.
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); window.disconnectJob = () => this.close(); }
    };
  }, token);
  await page.goto(url + "/#lang=zh");
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: /种植助手/ }).click();
  const preview = page.locator(".chat-preview");
  await preview.locator("textarea").fill("怎么挑选适合春播的种子？");
  await preview.getByRole("button", { name: /发\s*送/ }).click();
  await expect(preview.getByText("先检查种子是否饱满，", { exact: true })).toBeVisible({ timeout: 20000 });
  const before = { methods: methods.length, controls: controls.length, updates: updates.length };
  // Hold a real model response past all three historical polling intervals.
  await page.waitForTimeout(1800);
  assert.deepEqual({ methods: methods.length, controls: controls.length, updates: updates.length }, before);
  await capture("chat-streaming");
  await page.evaluate(() => window.disconnectJob());
  pending.write(delta("再挑选表皮完整、"));
  await expect(preview.locator(".chat-message.assistant").last()).toContainText("先检查种子是否饱满，再挑选表皮完整、");
  assert.equal(cursors.length, 2);
  assert.ok(cursors[1] > 0);
  pending.end(delta("没有霉斑的种子。", true) + "data: [DONE]\n\n");
  await expect(preview.locator(".chat-message.assistant").last()).toContainText("再挑选表皮完整");
  await expect(preview.locator("textarea")).toBeEnabled();
  await capture("chat-completed");
  await preview.locator("textarea").fill("下雨前适合播种吗？");
  await preview.getByRole("button", { name: /发\s*送/ }).click();
  await expect(preview.locator('[aria-live="polite"]').last()).toContainText("先检查种子是否饱满");
  await preview.getByRole("button", { name: /停\s*止/ }).click();
  await expect(preview.getByText("已停止生成。")).toBeVisible();
  await expect(preview.locator("textarea")).toBeEnabled();
  await capture("chat-cancelled");

  await button("工作流").click();
  await page.getByRole("button", { name: /问候流程/ }).click();
  await button("试运行").click();
  await button("开始运行").click();
  await expect(page.locator(".run-result")).toContainText("你好，欢迎来到花园！");
  await capture("workflow-completed");
  await page.keyboard.press("Escape");
  await button("返回").click();
  await button("知识库").click();
  await page.getByRole("button", { name: /种植手册/ }).click();
  await page.locator('input[type="file"][accept*=".md"]').setInputFiles({
    name: "春播笔记.md", mimeType: "text/markdown", buffer: Buffer.from("春播时，选择颗粒饱满、表皮完整的种子。"),
  });
  await expect(page.locator('[role="status"]').filter({ hasText: /准备|读取|整理|处理|导入/ }).first())
    .toBeVisible({ timeout: 20000 });
  await capture("knowledge-progress");
  await expect(page.getByText("导入完成", { exact: true })).toBeVisible({ timeout: 180000 });
  await expect(page.getByText("春播笔记.md", { exact: true })).toBeVisible();
  await capture("knowledge-completed");
  await page.waitForTimeout(1200);
  assert.equal(methods.includes("job_status"), false);
  assert.equal(methods.filter((name) => name === "job_cancel").length, 1);
  assert.equal(controls.filter((name) => name === "subscribe").length, 5);
  assert.equal(updates.filter(({ status }) => status === "completed").length, 3);
  assert.equal(updates.filter(({ status }) => status === "cancelled").length, 1);
  assert.deepEqual(errors, []);
  writeFileSync(join(evidence, "requests.json"), JSON.stringify({ methods, controls, cursors, updates, errors }, null, 2));
  console.log("Verified live job streams with no status reads. Screenshots saved in", evidence);
} catch (error) {
  if (page) await capture("failed");
  throw error;
} finally {
  await browser?.close();
  if (runtime && runtime.exitCode === null && runtime.signalCode === null) {
    const exited = once(runtime, "exit");
    runtime.stdin.end();
    const force = setTimeout(() => runtime.kill(), 5000);
    await exited;
    clearTimeout(force);
  }
  model.closeAllConnections(); model.close();
  if (dirname(resolve(workspace)) !== resolve(evidence)) throw new Error("Unexpected fixture directory");
  rmSync(workspace, { recursive: true, force: true, maxRetries: 4 });
}
