import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { watchJob, type JobUpdate } from "../jobSocket";
import { msg } from "../i18n";
import type { Message, Resource } from "../types";

interface ToolTrace { id: string; name: string; input?: unknown; output?: unknown }
interface Event { sequence: number; event: { type: string; text?: string; conversationId?: string;
  step?: number; id?: string; name?: string; input?: unknown; output?: unknown } }
interface ChatResult { conversationId: string; message: Message }
interface ChatSession { id?: string; stopped: boolean; unsubscribe?: () => void; cancelling?: boolean }
interface Options { resourceId: string; save?: () => Promise<Resource>; published?: boolean }

export function useAgentChat({ resourceId, save, published = false }: Options) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversation, setConversation] = useState<string>();
  const [conversations, setConversations] = useState<{ id: string; title: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [live, setLive] = useState("");
  const [step, setStep] = useState(0);
  const [traces, setTraces] = useState<ToolTrace[]>([]);
  const active = useRef<ChatSession>({ stopped: false });
  const refresh = (session: ChatSession) => api<{ id: string; title: string }[]>("conversations", { id: resourceId })
    .then((items) => { if (!session.stopped) setConversations(items); });
  useEffect(() => {
    const session: ChatSession = { stopped: false };
    active.current = session;
    setBusy(false);
    void refresh(session).catch((error: unknown) => { if (!session.stopped) setError(errorText(error)); });
    return () => {
      session.stopped = true;
      session.unsubscribe?.();
      if (session.id && !session.cancelling) void api("job_cancel", { id: session.id }).catch(() => undefined);
    };
  }, [resourceId]);

  const selectConversation = async (id?: string) => {
    setError(""); setConversation(id); setLive(""); setTraces([]);
    try { setMessages(id ? await api<Message[]>("messages", { id }) : []); }
    catch (error) { setError(errorText(error)); }
  };
  const apply = ({ event }: Event) => {
    if (event.type === "conversation") setConversation(event.conversationId);
    if (event.type === "delta") setLive((text) => text + (event.text ?? ""));
    if (event.type === "step") { setStep(event.step ?? 1); setLive(""); }
    if (event.type === "tool_start") setTraces((items) => [...items,
      { id: event.id ?? "", name: event.name ?? "", input: event.input }]);
    if (event.type === "tool_end") setTraces((items) => {
      const item = items.find((item) => item.id === event.id);
      return item ? items.map((item) => item.id === event.id ? { ...item, output: event.output } : item)
        : [...items, { id: event.id ?? "", name: event.name ?? "", output: event.output }];
    });
  };
  const complete = async (session: ChatSession, job: JobUpdate<Event["event"], ChatResult>) => {
    try {
      if (job.result) {
        setConversation(job.result.conversationId);
        const history = await api<Message[]>("messages", { id: job.result.conversationId });
        if (session.stopped) return;
        setMessages(history); setLive("");
      } else {
        // AgentPreview translates runtime messages when rendered.
        setError(job.status === "cancelled" ? msg("coze.agents.generationStopped")
          : job.error ?? msg("coze.agents.couldnTFinishTheAnswerTryAgain"));
      }
      await refresh(session);
    } catch (error) { if (!session.stopped) setError(errorText(error)); }
    if (!session.stopped) setBusy(false);
  };
  const send = async (text: string) => {
    const session = active.current;
    if (!text.trim() || busy || session.stopped) return false;
    setBusy(true); setError(""); setLive(""); setTraces([]); setStep(0);
    try {
      if (save) await save();
      if (session.stopped) return false;
      const job = await api<{ id: string }>("chat_start", { agentId: resourceId,
        conversationId: conversation, message: text, published });
      if (session.stopped) { await api("job_cancel", { id: job.id }); return false; }
      session.id = job.id; session.cancelling = false;
      setMessages((items) => [...items, { role: "user", content: text, citations: [] }]);
      session.unsubscribe = watchJob<Event["event"], ChatResult>(job.id, (update) => {
        if (session.stopped || session.id !== job.id) return;
        update.events.forEach(apply);
        if (update.status === "running") return;
        session.id = undefined;
        void complete(session, update);
      }, (error) => {
        if (session.stopped || session.id !== job.id) return;
        session.id = undefined;
        setError(errorText(error)); setBusy(false);
      });
      return true;
    } catch (error) {
      if (!session.stopped) { setError(errorText(error)); setBusy(false); }
      return false;
    }
  };
  const cancel = async () => {
    const session = active.current;
    if (!session.id || session.cancelling) return;
    session.cancelling = true;
    try { await api("job_cancel", { id: session.id }); }
    catch (error) {
      session.cancelling = false;
      if (!session.stopped) setError(errorText(error));
    }
  };
  return { messages, conversation, conversations, busy, error, live, step, traces,
    send, cancel, selectConversation, clearError: () => setError("") };
}
