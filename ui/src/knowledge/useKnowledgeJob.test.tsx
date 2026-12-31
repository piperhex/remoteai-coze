// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobPeer } from "../jobSocket.fixture";
import { api, ApiError } from "../api";
import { setLanguage } from "../i18n";
import { useKnowledgeJob } from "./useKnowledgeJob";

vi.mock("../api", async (importOriginal) => ({ ...await importOriginal<typeof import("../api")>(), api: vi.fn() }));
let root: Root | undefined;
let value: ReturnType<typeof useKnowledgeJob>;
const onError = vi.fn();
const onComplete = vi.fn(async () => {});
function Fixture() { value = useKnowledgeJob({ scope: "kb", onComplete, onError }); return null; }

beforeEach(async () => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear(); JobPeer.install();
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Fixture />));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  await act(async () => setLanguage("zh"));
  vi.resetAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("keeps the stage as data and translates the progress when the language changes", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => value.start("import_document_start", {}));
  const peer = JobPeer.current().open();
  await act(async () => peer.job({ status: "running", lastSequence: 1,
    events: [{ sequence: 1, event: { type: "progress", stage: "index", completed: 2, total: 5 } }] }));
  expect(value.progress).toBe("正在整理知识（2 / 5）");
  await act(async () => setLanguage("ru"));
  expect(value.progress).toBe("Индексация знаний… (2 из 5)");
  await act(async () => setLanguage("en"));
  expect(value.progress).toBe("Indexing knowledge… (2 / 5)");
  await act(async () => vi.advanceTimersByTime(60000));
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => peer.job({ status: "completed", lastSequence: 1 }));
  expect(value.progress).toBe("Import complete");
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it("reports an unknown stage as processing and passes Rust errors on untranslated", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => value.start("import_document_start", {}));
  const peer = JobPeer.current().open();
  await act(async () => peer.job({ status: "running", lastSequence: 1,
    events: [{ sequence: 1, event: { type: "progress", stage: "constructor" } }] }));
  expect(value.progress).toBe("正在处理");
  await act(async () => setLanguage("en"));
  await act(async () => peer.job({ status: "failed", lastSequence: 1, error: "文件内容无法读取。" }));
  expect(onError).toHaveBeenLastCalledWith("文件内容无法读取。");
  expect(value.progress).toBe("");
});

it("treats a missing job (status 404) as finished, whatever the error text", async () => {
  sessionStorage.setItem("coze-import-kb", "old");
  await act(async () => root?.render(<Fixture key="restored" />));
  const peer = JobPeer.current().open();
  await act(async () => peer.frame({ type: "error", subscription: peer.subscription("old"), status: 404, error: "Not found" }));
  expect(sessionStorage.getItem("coze-import-kb")).toBeNull();
  expect(onError).toHaveBeenLastCalledWith("coze.index.theLastImportHasAlreadyEndedOrTheConnectionRestarted");
  expect(value.busy).toBe(false);
});

async function exhaustRetries() {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => value.start("import_document_start", {}));
  const peer = JobPeer.current().open();
  await act(async () => {
    // The server still has a second page. Only sequence 1 was actually delivered.
    peer.job({ status: "running", lastSequence: 2,
      events: [{ sequence: 1, event: { type: "progress", stage: "parse" } }] });
    peer.close();
    for (const delay of [250, 500, 1000, 2000, 4000, 8000, 8000, 8000]) {
      vi.advanceTimersByTime(delay);
      JobPeer.current().close();
    }
    vi.advanceTimersByTime(120000);
  });
  expect(JobPeer.all).toHaveLength(9);
  expect(sessionStorage.getItem("coze-import-kb")).toBe("job");
  expect(value.busy).toBe(true);
  expect(value.cancellable).toBe(true);
  expect(value.disconnected).toBe(true);
  expect(value.progress).toContain("暂时无法获取导入进度");
  return peer;
}

it("keeps the original import locked after reconnect exhaustion and resumes only its undelivered events", async () => {
  const staleStart = value.start;
  const peer = await exhaustRetries();
  await act(async () => {
    await value.start("refresh_web_document_start", {});
    await staleStart("import_web_document_start", {});
    peer.job({ status: "completed", lastSequence: 1 });
    setLanguage("en");
  });
  expect(value.progress).toContain("Import progress is unavailable");
  expect(JobPeer.all).toHaveLength(9);
  expect(onComplete).not.toHaveBeenCalled();
  await act(async () => value.resume());
  expect(value.progress).toBe("Checking import progress…");
  const resumed = JobPeer.current().open();
  expect(resumed.sent.at(-1)).toMatchObject({ type: "subscribe", id: "job", after: 1 });
  await act(async () => resumed.job({ status: "running", lastSequence: 2,
    events: [{ sequence: 2, event: { type: "progress", stage: "index", completed: 3, total: 4 } }] }));
  expect(value.progress).toBe("Indexing knowledge… (3 / 4)");
  expect(value.disconnected).toBe(false);
  expect(value.cancellable).toBe(true);
  await act(async () => resumed.job({ status: "completed", lastSequence: 2 }));
  expect(onComplete).toHaveBeenCalledOnce();
  expect(value.busy).toBe(false);
  expect(sessionStorage.getItem("coze-import-kb")).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it("can cancel a disconnected import, retaining the ID until a terminal event confirms it", async () => {
  await exhaustRetries();
  vi.mocked(api).mockRejectedValueOnce(new ApiError("offline", 502)).mockResolvedValueOnce({ cancelled: true });
  await act(async () => value.cancel());
  expect(onError).toHaveBeenLastCalledWith("offline");
  expect(value.cancellable).toBe(true);
  expect(value.disconnected).toBe(true);
  await act(async () => value.cancel());
  expect(api).toHaveBeenLastCalledWith("job_cancel", { id: "job" });
  expect(sessionStorage.getItem("coze-import-kb")).toBe("job");
  expect(value.busy).toBe(true);
  const resumed = JobPeer.current().open();
  expect(resumed.sent.at(-1)).toMatchObject({ id: "job", after: 1 });
  await act(async () => resumed.job({ status: "cancelled", lastSequence: 2,
    events: [{ sequence: 2, event: { type: "progress", stage: "index" } }] }));
  expect(value.progress).toBe("已取消导入");
  expect(value.busy).toBe(false);
  expect(value.cancellable).toBe(false);
  expect(sessionStorage.getItem("coze-import-kb")).toBeNull();
  expect(onComplete).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(3);
});

it("restores the cancel control without progress events and does not forget an unconfirmed import", async () => {
  sessionStorage.setItem("coze-import-kb", "old");
  await act(async () => root?.render(<Fixture key="restored" />));
  const peer = JobPeer.current().open();
  await act(async () => peer.job({ status: "running", lastSequence: 0 }, "old"));
  expect(value.progress).toBeTruthy();
  expect(value.cancellable).toBe(true);
  await act(async () => peer.frame({ type: "error", subscription: peer.subscription("old"), status: 500, error: "busy" }));
  expect(sessionStorage.getItem("coze-import-kb")).toBe("old");
  expect(value.disconnected).toBe(true);
  await act(async () => value.resume());
  const resumed = JobPeer.current().open();
  await act(async () => resumed.job({ status: "failed", lastSequence: 0, error: "failed" }, "old"));
  expect(onError).toHaveBeenLastCalledWith("failed");
  expect(value.busy).toBe(false);
  expect(sessionStorage.getItem("coze-import-kb")).toBeNull();
  expect(api).not.toHaveBeenCalled();
});

it("allows a fresh import if cancellation confirms a missing job and resets its cursor", async () => {
  await exhaustRetries();
  vi.mocked(api).mockRejectedValueOnce(new ApiError("gone", 404)).mockResolvedValueOnce({ id: "next" });
  await act(async () => value.cancel());
  expect(value.busy).toBe(false);
  expect(value.disconnected).toBe(false);
  expect(sessionStorage.getItem("coze-import-kb")).toBeNull();
  await act(async () => value.start("import_document_start", {}));
  expect(JobPeer.current().open().sent.at(-1)).toMatchObject({ id: "next", after: 0 });
});

it("ignores a late cancellation error when a different job is already running", async () => {
  let rejectCancel!: (error: Error) => void;
  vi.mocked(api).mockResolvedValueOnce({ id: "job" })
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectCancel = reject; }))
    .mockResolvedValueOnce({ id: "next" });
  await act(async () => value.start("import_document_start", {}));
  const peer = JobPeer.current().open();
  let request!: Promise<void>;
  await act(async () => { request = value.cancel(); });
  await act(async () => peer.job({ status: "completed", lastSequence: 0 }));
  await act(async () => value.start("import_document_start", {}));
  await act(async () => {
    rejectCancel(new ApiError("gone", 404));
    await request;
  });
  expect(onError).toHaveBeenLastCalledWith("");
  expect(value.busy).toBe(true);
  expect(sessionStorage.getItem("coze-import-kb")).toBe("next");
});

it("rejoins a pending start when the panel reopens before the import ID arrives", async () => {
  let accept!: (result: { id: string }) => void;
  vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }))
    .mockResolvedValueOnce({ id: "duplicate" });
  let request!: Promise<void>;
  await act(async () => { request = value.start("import_document_start", {}); });
  await act(async () => root?.render(<Fixture key="reopened" />));
  expect(value.busy).toBe(true);
  await act(async () => value.start("import_web_document_start", {}));
  expect(api).toHaveBeenCalledOnce();
  await act(async () => { accept({ id: "original" }); await request; });
  expect(sessionStorage.getItem("coze-import-kb")).toBe("original");
  expect(value.cancellable).toBe(true);
  expect(JobPeer.current().open().sent.at(-1)).toMatchObject({ id: "original", after: 0 });
});

it("releases a rejected start without submitting it again", async () => {
  vi.mocked(api).mockRejectedValueOnce(new ApiError("rejected", 400)).mockResolvedValueOnce({ id: "next" });
  await act(async () => value.start("import_document_start", {}));
  expect(onError).toHaveBeenLastCalledWith("rejected");
  expect(value.busy).toBe(false);
  expect(value.progress).toBe("");
  expect(JobPeer.all).toHaveLength(0);
  expect(api).toHaveBeenCalledOnce();
  await act(async () => value.start("import_document_start", {}));
  expect(JobPeer.current().open().sent.at(-1)).toMatchObject({ id: "next", after: 0 });
});
