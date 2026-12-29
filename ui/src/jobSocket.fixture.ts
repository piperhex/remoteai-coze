import { vi } from "vitest";

type Request = { type: string; id?: string; subscription?: number; after?: number; token?: string };

/** In-memory peer for exercising the real subscription client in hook tests. */
export class JobPeer {
  static all: JobPeer[] = [];
  static install() {
    JobPeer.all = [];
    vi.stubGlobal("WebSocket", JobPeer);
    sessionStorage.setItem("coze-session", "fixture");
  }
  static current() { return JobPeer.all.at(-1)!; }
  readonly sent: Request[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) { JobPeer.all.push(this); }
  close() { this.closed = true; this.onclose?.(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  open() { this.onopen?.(); this.frame({ type: "ready" }); return this; }
  frame(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  subscription(id = "job") {
    const sub = this.sent.find((item) => item.type === "subscribe" && item.id === id);
    if (!sub) throw new Error("Expected subscription for " + id);
    return sub.subscription;
  }
  job(data: Record<string, unknown>, id = "job") {
    this.frame({ type: "job", subscription: this.subscription(id), id, events: [], ...data });
  }
}
