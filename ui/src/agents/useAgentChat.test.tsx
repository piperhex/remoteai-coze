// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobPeer } from "../jobSocket.fixture";
import { api } from "../api";
import { useAgentChat } from "./useAgentChat";

vi.mock("../api", () => ({ api: vi.fn(), errorText: (error: unknown) => String(error) }));
let root: Root | undefined;
let chat: ReturnType<typeof useAgentChat>;
function Fixture() { chat = useAgentChat({ resourceId: "agent", published: true }); return null; }

beforeEach(async () => {
  JobPeer.install();
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api).mockResolvedValue([]);
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Fixture />));
  vi.mocked(api).mockClear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.resetAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("displays live deltas and reads history once after completion", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => { await chat.send("Hello"); });
  expect(api).toHaveBeenCalledWith("chat_start", { agentId: "agent", conversationId: undefined,
    message: "Hello", published: true });
  const peer = JobPeer.current().open();
  await act(async () => vi.advanceTimersByTime(2000));
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => peer.job({ status: "running", lastSequence: 2, events: [
    { sequence: 1, event: { type: "conversation", conversationId: "conversation" } },
    { sequence: 2, event: { type: "delta", text: "Live answer" } },
  ] }));
  expect(chat.live).toBe("Live answer"); expect(chat.busy).toBe(true);
  vi.mocked(api).mockResolvedValueOnce([{ role: "assistant", content: "Live answer", citations: [] }]);
  await act(async () => peer.job({ status: "completed", lastSequence: 2,
    result: { conversationId: "conversation", message: { role: "assistant", content: "Live answer", citations: [] } } }));
  expect(chat.busy).toBe(false); expect(chat.live).toBe("");
  expect(chat.messages[0].content).toBe("Live answer");
  expect(vi.mocked(api).mock.calls.map(([method]) => method)).toEqual(["chat_start", "messages", "conversations"]);
});

it("cancels once and ignores a stale response after unmount", async () => {
  vi.mocked(api).mockResolvedValueOnce({ id: "job" });
  await act(async () => { await chat.send("Hello"); });
  const peer = JobPeer.current().open();
  await act(async () => chat.cancel());
  expect(api).toHaveBeenLastCalledWith("job_cancel", { id: "job" });
  await act(async () => root?.unmount()); root = undefined;
  expect(peer.closed).toBe(true);
  await act(async () => peer.job({ status: "cancelled", lastSequence: 0 }));
  await act(async () => vi.advanceTimersByTime(5000));
  expect(api).toHaveBeenCalledTimes(2);
});
