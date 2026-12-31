import { ApiError } from "./api";
import { msg } from "./i18n";

export interface JobUpdate<E, R = unknown> {
  status: "running" | "completed" | "failed" | "cancelled";
  events: { sequence: number; event: E }[];
  lastSequence: number;
  result?: R | null;
  error?: string | null;
}

interface Subscription {
  id: string;
  after: number;
  update: (job: JobUpdate<unknown>) => void;
  error: (error: ApiError, after: number) => void;
}

type Frame = { type: "ready" } |
  { type: "error"; subscription: number | null; status: number; error: string } |
  ({ type: "job"; subscription: number; id: string } & JobUpdate<unknown>);

const subscriptions = new Map<number, Subscription>();
let nextId = 0;
let socket: WebSocket | undefined;
let credential: string | undefined;
let ready = false;
let retries = 0;
let retry: ReturnType<typeof setTimeout> | undefined;
let handshake: ReturnType<typeof setTimeout> | undefined;
const session = () => sessionStorage.getItem("coze-session") ?? "";
const unavailable = () => new ApiError(msg("coze.core.couldnTCompleteTheActionTryAgain"), 503);

function disconnect() {
  const old = socket;
  socket = undefined;
  ready = false;
  clearTimeout(handshake);
  old?.close();
}

function release(subscription: number) {
  if (!subscriptions.delete(subscription)) return;
  if (!subscriptions.size) {
    disconnect();
    clearTimeout(retry);
    retry = credential = undefined;
    retries = 0;
  } else if (ready) {
    socket?.send(JSON.stringify({ type: "unsubscribe", subscription }));
  }
}

function fail(error: ApiError, subscription?: number | null) {
  if (subscription == null) {
    disconnect();
    for (const id of [...subscriptions.keys()]) fail(error, id);
    return;
  }
  const item = subscriptions.get(subscription);
  release(subscription);
  item?.error(error, item.after);
}

function reconnect() {
  disconnect();
  if (!subscriptions.size || retry !== undefined) return;
  if (retries >= 8) { fail(unavailable()); return; }
  const delay = Math.min(250 * 2 ** retries++, 8000);
  retry = setTimeout(() => { retry = undefined; connect(); }, delay);
}

function subscribe(subscription: number, item: Subscription) {
  socket?.send(JSON.stringify({ type: "subscribe", subscription, id: item.id, after: item.after }));
}

function receive(frame: Frame) {
  if (frame.type === "error") {
    fail(new ApiError(frame.error, frame.status), frame.subscription);
    return;
  }
  if (frame.type === "ready" && !ready) {
    ready = true;
    clearTimeout(handshake);
    subscriptions.forEach((item, id) => subscribe(id, item));
    return;
  }
  if (!ready || frame.type !== "job") { fail(unavailable()); return; }
  const item = subscriptions.get(frame.subscription);
  if (!item || item.id !== frame.id) return;
  if (!Array.isArray(frame.events) || !Number.isSafeInteger(frame.lastSequence) ||
    !["running", "completed", "failed", "cancelled"].includes(frame.status)) {
    fail(unavailable(), frame.subscription);
    return;
  }
  // Replay can overlap the last delivered page. Never skip a missing sequence.
  const events = frame.events.filter(({ sequence }) => sequence > item.after);
  if (events.some(({ sequence }, index) => sequence !== item.after + index + 1) ||
    frame.lastSequence < item.after + events.length ||
    (frame.status !== "running" && frame.lastSequence !== item.after + events.length)) {
    reconnect();
    return;
  }
  retries = 0;
  item.after += events.length;
  if (frame.status !== "running") release(frame.subscription);
  item.update({ ...frame, events });
}

function connect() {
  if (socket || retry !== undefined || !subscriptions.size) return;
  if (credential !== session()) { fail(unavailable()); return; }
  const url = new URL("/api/v1/jobs/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let peer: WebSocket;
  try { peer = new WebSocket(url.href); }
  catch { reconnect(); return; }
  socket = peer;
  handshake = setTimeout(() => { if (socket === peer) reconnect(); }, 10000);
  peer.onopen = () => {
    if (socket !== peer) return;
    if (credential !== session()) { fail(unavailable()); return; }
    peer.send(JSON.stringify({ type: "authenticate", token: credential }));
  };
  peer.onmessage = (event) => {
    if (socket !== peer) return;
    if (credential !== session()) { fail(unavailable()); return; }
    let frame: Frame;
    try { frame = JSON.parse(event.data); }
    catch { fail(unavailable()); return; }
    receive(frame);
  };
  peer.onclose = () => { if (socket === peer) reconnect(); };
  peer.onerror = () => { if (socket === peer) reconnect(); };
}

/**
 * One socket per window. Only a transport failure schedules another connection.
 * On failure, the caller may explicitly resume this job from the last delivered
 * sequence. The server's lastSequence can point beyond the current page.
 */
export function watchJob<E, R = unknown>(id: string, update: (job: JobUpdate<E, R>) => void,
  error: Subscription["error"], after = 0): () => void {
  if (credential !== undefined && credential !== session()) fail(unavailable());
  credential = session();
  const subscription = ++nextId;
  const item: Subscription = { id, after, update: (job) => update(job as JobUpdate<E, R>), error };
  subscriptions.set(subscription, item);
  if (ready) subscribe(subscription, item);
  else connect();
  return () => release(subscription);
}
