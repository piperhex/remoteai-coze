import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

async function openKnowledge(page: Page, theme: string) {
  const methods: string[] = [];
  const resource = { id: "kb", kind: "knowledge", name: "园艺手册", description: "", draft: {}, revision: 1 };
  const responses: Record<string, unknown> = {
    access_info: { role: "owner" }, list_resources: [resource], models: [], releases: [],
    list_access: [], list_documents: [{ id: "doc", name: "春播指南", bytes: 1024, chunks: 2 }],
    list_document_sources: [{ documentId: "doc", kind: "web", url: "https://example.com/spring" }],
    import_web_document_start: { id: "original" }, job_cancel: { cancelled: true },
  };
  await page.route("**/api", async (route) => {
    const { method, params } = route.request().postDataJSON() as { method: string; params?: unknown };
    methods.push(method);
    expect(Object.hasOwn(responses, method)).toBe(true);
    if (method === "job_cancel") expect(params).toEqual({ id: "original" });
    await route.fulfill({ json: responses[method] });
  });
  await page.goto(`/#lang=zh&theme=${theme}`);
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  await page.getByRole("button", { name: /园艺手册/ }).click();
  await page.getByRole("tab", { name: "网页", exact: true }).click();
  await page.getByLabel("网页地址").fill("https://example.com/garden");
  return methods;
}

async function simulateImport(page: Page, cancelOffline: boolean) {
  let offline = false, connections = 0;
  let peer: WebSocketRoute;
  const subscriptions: { id: string; after: number }[] = [];
  await page.routeWebSocket("**/api/v1/jobs/ws", (socket) => {
    peer = socket;
    connections++;
    socket.onMessage(async (message) => {
      const frame = JSON.parse(message.toString()) as {
        type: string; id: string; subscription: number; after: number;
      };
      if (offline) return socket.close();
      if (frame.type === "authenticate") return socket.send(JSON.stringify({ type: "ready" }));
      if (frame.type !== "subscribe") return;
      const { id, subscription, after } = frame;
      subscriptions.push({ id, after });
      const status = after && cancelOffline ? "cancelled" : "running";
      const sequence = after + 1;
      socket.send(JSON.stringify({ type: "job", id, subscription, status, lastSequence: sequence,
        events: [{ sequence, event: { type: "progress", stage: "index", completed: sequence, total: 3 } }] }));
    });
  });
  return {
    disconnect() { offline = true; return peer.close(); },
    reconnect() { offline = false; },
    get connections() { return connections; },
    subscriptions,
  };
}

for (const cancelOffline of [false, true]) {
  const theme = cancelOffline ? "dark" : "light";
  test(`keeps a disconnected knowledge import available for ${cancelOffline ? "cancellation" : "progress"}`,
    async ({ page }, testInfo) => {
      if (cancelOffline) await page.setViewportSize({ width: 900, height: 850 });
      await page.clock.install();
      const host = await simulateImport(page, cancelOffline);
      const methods = await openKnowledge(page, theme);
      const start = page.getByRole("button", { name: /导入网页$/ });
      const refresh = page.getByRole("button", { name: "更新网页内容", exact: true });
      const resume = page.getByRole("button", { name: "查看进度", exact: true });
      const cancel = page.getByRole("button", { name: "取消导入", exact: true });
      const status = page.locator(".panel [role=status]");
      await start.click();
      await expect(status).toContainText("1 / 3");
      await host.disconnect();
      await expect.poll(async () => {
        await page.clock.fastForward(8000);
        return resume.isVisible();
      }, { intervals: [100], timeout: 15000 }).toBe(true);
      expect(host.connections).toBe(9);
      await expect(status).toContainText("暂时无法获取导入进度");
      await expect(start).toBeDisabled();
      await expect(refresh).toBeDisabled();
      await expect(cancel).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath(`${theme}-disconnected.png`), animations: "disabled" });
      host.reconnect();
      await (cancelOffline ? cancel : resume).click();
      await expect(status).toContainText(cancelOffline ? "已取消导入" : "2 / 3");
      await expect(resume).toHaveCount(0);
      if (cancelOffline) {
        await expect(start).toBeEnabled();
        await expect(refresh).toBeEnabled();
        await expect(cancel).toHaveCount(0);
      } else {
        await expect(start).toBeDisabled();
        await expect(cancel).toBeEnabled();
      }
      await page.screenshot({ path: testInfo.outputPath(`${theme}-recovered.png`), animations: "disabled" });
      expect(host.subscriptions).toEqual([{ id: "original", after: 0 }, { id: "original", after: 1 }]);
      expect(methods.filter((name) => name.endsWith("_start"))).toEqual(["import_web_document_start"]);
      expect(methods.filter((name) => name === "job_cancel")).toHaveLength(cancelOffline ? 1 : 0);
    });
}
