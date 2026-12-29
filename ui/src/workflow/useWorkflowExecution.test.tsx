// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobPeer } from "../jobSocket.fixture";
import { api } from "../api";
import { useWorkflowExecution } from "./useWorkflowExecution";

vi.mock("../api", () => ({ api: vi.fn(), errorText: (error: unknown) => String(error) }));
let root: Root | undefined;
let value: ReturnType<typeof useWorkflowExecution>;
function Fixture() { value = useWorkflowExecution(); return null; }

beforeEach(async () => {
  JobPeer.install();
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Fixture />));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.resetAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("applies streamed text and drains the final event page before showing the interaction", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => value.start("run_start", { input: {} }));
  const peer = JobPeer.current().open();
  await act(async () => vi.advanceTimersByTime(2000));
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => peer.job({ status: "running", lastSequence: 2,
    events: [{ sequence: 1, event: { type: "delta", text: "你好" } }] }));
  expect(value.busy).toBe(true);
  await act(async () => peer.job({ status: "completed", lastSequence: 2,
    events: [{ sequence: 2, event: { type: "node", trace: { nodeId: "end" } } }],
    result: { id: "run", status: "paused", trace: [], output: null,
      interaction: { nodeId: "ask", prompt: "继续吗？", fields: [], choices: ["继续"] } } }));
  expect(value.text).toBe("你好"); expect(value.trace).toEqual([{ nodeId: "end" }]);
  expect(value.run?.status).toBe("paused"); expect(value.busy).toBe(false);
  await act(async () => vi.advanceTimersByTime(2000));
  expect(api).toHaveBeenCalledTimes(1);
  expect(peer.closed).toBe(true);
});

it("sends cancellation while subscribed and cleans up on unmount", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => value.start("resume_run_start", { runId: "paused", input: { answer: "继续" } }));
  const peer = JobPeer.current().open();
  vi.mocked(api).mockResolvedValueOnce({ cancelled: true });
  await act(async () => value.cancel());
  expect(api).toHaveBeenLastCalledWith("job_cancel", { id: "job" });
  await act(async () => root?.unmount()); root = undefined;
  expect(peer.closed).toBe(true);
  await act(async () => peer.job({ status: "cancelled", lastSequence: 0 }));
  await act(async () => vi.advanceTimersByTime(5000));
  expect(api).toHaveBeenCalledTimes(2);
});
