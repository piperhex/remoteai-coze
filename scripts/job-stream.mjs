// Disposable smoke fixtures use the editor's public job stream, including its origin checks.
import WebSocket from "ws";

export function watchJob({ url, token, id, timeoutMs }) {
  const origin = new URL(url);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.username || origin.password) {
    throw new Error("Expected local Coze runtime");
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${origin.host}/api/v1/jobs/ws`, { origin: origin.origin });
    const events = [];
    let sawRunningDelta = false;
    const timer = setTimeout(() => finish(new Error("Job stream timed out")), timeoutMs);
    let done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }
    socket.on("open", () => socket.send(JSON.stringify({ type: "authenticate", token })));
    socket.on("error", () => finish(new Error("Job stream unavailable")));
    socket.on("close", () => finish(new Error("Job stream interrupted")));
    socket.on("message", (data) => {
      try {
        const frame = JSON.parse(data.toString());
        if (frame.type === "ready") {
          socket.send(JSON.stringify({ type: "subscribe", subscription: 1, id, after: 0 }));
          return;
        }
        if (frame.type !== "job" || frame.id !== id || frame.subscription !== 1) {
          throw new Error("Job subscription rejected");
        }
        for (const entry of frame.events) {
          if (entry.sequence !== events.length + 1) throw new Error("Job events out of order");
          events.push(entry);
          sawRunningDelta ||= frame.status === "running" && entry.event.type === "delta";
        }
        if (frame.status === "running") return;
        if (events.length !== frame.lastSequence) throw new Error("Incomplete job events");
        finish(null, { ...frame, events, sawRunningDelta });
      } catch (error) { finish(error); }
    });
  });
}
