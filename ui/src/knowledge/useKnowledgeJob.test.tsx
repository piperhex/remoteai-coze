// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobPeer } from "../jobSocket.fixture";
import { api } from "../api";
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
