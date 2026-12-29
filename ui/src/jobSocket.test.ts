// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchJob } from "./jobSocket";
import { JobPeer } from "./jobSocket.fixture";

const stops: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  JobPeer.install();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers(); vi.unstubAllGlobals();
  sessionStorage.clear();
});

it("multiplexes active jobs, sends credentials only once in the first frame and stays quiet", () => {
  const update = vi.fn(), error = vi.fn();
  stops.push(watchJob("job", update, error), watchJob("other", update, error));
  const peer = JobPeer.current().open();
  expect(peer.url).toBe("ws://" + location.host + "/api/v1/jobs/ws");
  expect(peer.sent).toEqual([
    { type: "authenticate", token: "fixture" },
    { type: "subscribe", id: "job", subscription: peer.subscription(), after: 0 },
    { type: "subscribe", id: "other", subscription: peer.subscription("other"), after: 0 },
  ]);
  vi.advanceTimersByTime(120000);
  expect(peer.sent).toHaveLength(3);
  stops[0]();
  expect(peer.sent.at(-1)).toEqual({ type: "unsubscribe", subscription: peer.subscription() });
  peer.job({ status: "completed", lastSequence: 0 });
  expect(update).not.toHaveBeenCalled();
  peer.job({ status: "completed", lastSequence: 0 }, "other");
  expect(update).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  expect(peer.closed).toBe(true);
  vi.advanceTimersByTime(60000);
  expect(JobPeer.all).toHaveLength(1);
});

it("resumes from the last delivered sequence, ignores old peers and retries gaps without duplication", () => {
  const update = vi.fn(), error = vi.fn();
  stops.push(watchJob("job", update, error));
  const peer = JobPeer.current().open();
  const entry = (sequence: number) => ({ sequence, event: { type: "delta", text: String(sequence) } });
  peer.job({ status: "running", lastSequence: 1, events: [entry(1)] });
  peer.close();
  vi.advanceTimersByTime(250);
  const resumed = JobPeer.current().open();
  expect(resumed.sent.at(-1)?.after).toBe(1);
  peer.job({ status: "failed", lastSequence: 1 });
  resumed.job({ status: "running", lastSequence: 3, events: [entry(3)] });
  expect(resumed.closed).toBe(true);
  vi.advanceTimersByTime(500);
  const recovered = JobPeer.current().open();
  expect(recovered.sent.at(-1)?.after).toBe(1);
  recovered.job({ status: "completed", lastSequence: 3, events: [entry(1), entry(2), entry(3)] });
  expect(update.mock.calls.flatMap(([value]) => value.events)).toEqual([entry(1), entry(2), entry(3)]);
  expect(error).not.toHaveBeenCalled();
});

it("stops reconnecting on unmount or an authorization failure", () => {
  const error = vi.fn();
  const stop = watchJob("job", vi.fn(), error);
  JobPeer.current().open().close();
  stop();
  vi.advanceTimersByTime(60000);
  expect(JobPeer.all).toHaveLength(1);
  stops.push(watchJob("other", vi.fn(), error));
  JobPeer.current().frame({ type: "error", subscription: null, status: 401, error: "expired" });
  expect(error.mock.calls[0][0].status).toBe(401);
  vi.advanceTimersByTime(60000);
  expect(JobPeer.all).toHaveLength(2);
});

it("never delivers a previous session's result under a new account", () => {
  const update = vi.fn(), error = vi.fn();
  stops.push(watchJob("job", update, error));
  const peer = JobPeer.current().open();
  sessionStorage.setItem("coze-session", "different");
  peer.job({ status: "completed", lastSequence: 0 });
  expect(update).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledOnce();
  expect(peer.closed).toBe(true);
});
