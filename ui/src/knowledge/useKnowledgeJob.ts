import { displayText } from '../i18n/index';
import { useCallback, useEffect, useRef, useState } from "react";
import { watchJob } from "../jobSocket";
import { api, errorText } from "../api";
import { msg, useT } from "../i18n";

interface Progress { type?: string; stage?: string; completed?: number; total?: number }
/** Import progress as data: `label` is a Chinese source string, translated when it is rendered. */
interface JobProgress { label: string; completed?: number; total?: number }

const stages: Record<string, string> = {
  parse: msg("coze.index.readingDocument"), download: msg("coze.index.readingWebPage"), recognize: msg("coze.index.recognizingContent"), index: msg("coze.index.indexingKnowledge"),
};
const stageLabel = (stage = "") =>
  Object.prototype.hasOwnProperty.call(stages, stage) ? stages[stage] : msg("coze.index.processing");

export function useKnowledgeJob(options: {
  scope: string; onComplete: () => Promise<void>; onError: (error: string) => void;
}) {
  const { scope, onComplete, onError } = options;
  const t = useT();
  const storageKey = `coze-import-${scope}`;
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(storageKey) ?? "");
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<JobProgress>();
  const pending = useRef(false);
  const start = useCallback(async (method: string, params: unknown) => {
    if (pending.current || jobId) return;
    pending.current = true; setStarting(true); setProgress({ label: msg("coze.index.preparingImport") }); onError("");
    try {
      const result = await api<{ id: string }>(method, params);
      sessionStorage.setItem(storageKey, result.id); setJobId(result.id);
    } catch (error) { onError(errorText(error)); setProgress(undefined); }
    finally { pending.current = false; setStarting(false); }
  }, [jobId, onError, storageKey]);
  useEffect(() => {
    if (!jobId) return;
    return watchJob<Progress>(jobId, (job) => {
      for (const { event } of job.events) {
        if (event.type !== "progress") continue;
        setProgress({ label: stageLabel(event.stage), completed: event.completed, total: event.total });
      }
      if (job.status === "running") return;
      sessionStorage.removeItem(storageKey); setJobId("");
      setProgress(job.status === "completed" ? { label: msg("coze.index.importComplete") }
        : job.status === "cancelled" ? { label: msg("coze.index.importCanceled") } : undefined);
      // The panel translates the runtime error when rendering it.
      if (job.status === "failed") onError(job.error || msg("coze.index.couldnTCompleteTheImportTryAgain"));
      if (job.status === "completed") void onComplete().catch((error: unknown) => onError(errorText(error)));
    }, (error) => {
      if (error.status !== 503) sessionStorage.removeItem(storageKey);
      setJobId(""); setProgress(undefined);
      onError(error.status === 404 ? msg("coze.index.theLastImportHasAlreadyEndedOrTheConnectionRestarted")
        : errorText(error));
    });
  }, [jobId, onComplete, onError, storageKey]);
  const cancel = async () => {
    if (!jobId) return;
    setProgress({ label: msg("coze.index.cancelingImport") });
    try { await api("job_cancel", { id: jobId }); }
    catch (error) { onError(errorText(error)); }
  };
  const label = progress ? displayText(progress.label) : "";
  const text = progress?.total
    ? t("coze.index.message", { stage: label, completed: progress.completed ?? 0, total: progress.total })
    : label;
  return { busy: starting || Boolean(jobId), progress: text, start, cancel, cancellable: Boolean(jobId) };
}
