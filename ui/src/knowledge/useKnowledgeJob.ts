import { useCallback, useEffect, useState } from "react";
import { watchJob } from "../jobSocket";
import { api, ApiError, errorText } from "../api";
import { displayText, msg, useT } from "../i18n";

interface Progress { type?: string; stage?: string; completed?: number; total?: number }
interface JobProgress { label: string; completed?: number; total?: number }
interface ImportWatch { id: string; after: number; state: "watching" | "disconnected" | "checking" }
type ImportStart = Promise<{ id: string } | { error: string }>;

// The panel can unmount before the server returns an ID. Keep only the in-flight
// start per knowledge base in this window, then hand the ID to session storage.
const startingImports = new Map<string, ImportStart>();
const preparing = { label: msg("coze.index.preparingImport") };

function submitImport(storageKey: string, method: string, params: unknown): ImportStart {
  const request = api<{ id: string }>(method, params).then(({ id }) => {
    sessionStorage.setItem(storageKey, id);
    return { id };
  }).catch((error: unknown) => ({ error: errorText(error) }))
    .finally(() => startingImports.delete(storageKey));
  startingImports.set(storageKey, request);
  return request;
}

const watchFromStart = (id: string | null): ImportWatch | undefined =>
  id ? { id, after: 0, state: "watching" } : undefined;

const stages: Record<string, string> = {
  parse: msg("coze.index.readingDocument"), download: msg("coze.index.readingWebPage"),
  recognize: msg("coze.index.recognizingContent"), index: msg("coze.index.indexingKnowledge"),
};
const stageLabel = (stage = "") =>
  Object.prototype.hasOwnProperty.call(stages, stage) ? stages[stage] : msg("coze.index.processing");

function useImportStatus(watch: ImportWatch | undefined, cancelling: boolean, progress?: JobProgress) {
  const t = useT();
  if (watch?.state === "disconnected") return t("coze.knowledge.progressUnavailable");
  if (cancelling) return t("coze.index.cancelingImport");
  if (watch?.state === "checking") return t("coze.knowledge.checkingProgress");
  if (!progress) return watch ? t("coze.index.processing") : "";
  const label = displayText(progress.label);
  return progress.total
    ? t("coze.index.message", { stage: label, completed: progress.completed ?? 0, total: progress.total })
    : label;
}

export function useKnowledgeJob(options: {
  scope: string; onComplete: () => Promise<void>; onError: (error: string) => void;
}) {
  const { scope, onComplete, onError } = options;
  const storageKey = `coze-import-${scope}`;
  const [watch, setWatch] = useState(() => watchFromStart(sessionStorage.getItem(storageKey)));
  const [pending, setPending] = useState(() => startingImports.get(storageKey));
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<JobProgress | undefined>(pending && preparing);
  const { id: jobId, after, state } = watch ?? {};
  const disconnected = state === "disconnected";
  const start = useCallback(async (method: string, params: unknown) => {
    // A file may have finished reading after another import was already accepted.
    if (jobId || startingImports.has(storageKey) || sessionStorage.getItem(storageKey)) return;
    const request = submitImport(storageKey, method, params);
    setPending(request);
    setProgress(preparing);
    onError("");
    await request;
  }, [jobId, onError, storageKey]);
  useEffect(() => {
    if (!pending) return;
    let active = true;
    void pending.then((result) => {
      if (!active) return;
      setPending(undefined);
      if ("id" in result) setWatch(watchFromStart(result.id));
      else { setProgress(undefined); onError(result.error); }
    });
    return () => { active = false; };
  }, [pending, onError]);
  const finish = useCallback((id: string, status?: JobProgress) => {
    if (sessionStorage.getItem(storageKey) === id) sessionStorage.removeItem(storageKey);
    setWatch(undefined); setCancelling(false); setProgress(status);
  }, [storageKey]);
  const missing = useCallback((id: string) => {
    finish(id);
    onError(msg("coze.index.theLastImportHasAlreadyEndedOrTheConnectionRestarted"));
  }, [finish, onError]);
  useEffect(() => {
    if (!jobId || disconnected) return;
    return watchJob<Progress>(jobId, (job) => {
      for (const { event } of job.events) {
        if (event.type !== "progress") continue;
        setProgress({ label: stageLabel(event.stage), completed: event.completed, total: event.total });
      }
      if (job.status === "running") {
        setWatch((current) => current?.state === "checking" ? { ...current, state: "watching" } : current);
        return;
      }
      finish(jobId, job.status === "completed" ? { label: msg("coze.index.importComplete") }
        : job.status === "cancelled" ? { label: msg("coze.index.importCanceled") } : undefined);
      // The panel translates the runtime error when rendering it.
      if (job.status === "failed") onError(job.error || msg("coze.index.couldnTCompleteTheImportTryAgain"));
      if (job.status === "completed") void onComplete().catch((error: unknown) => onError(errorText(error)));
    }, (error, delivered) => {
      if (error.status === 404) return missing(jobId);
      // Losing the subscription says nothing about whether the server finished the import.
      setWatch({ id: jobId, after: delivered, state: "disconnected" });
      if (error.status !== 503) onError(errorText(error));
    }, after);
  }, [jobId, after, disconnected, finish, missing, onComplete, onError]);
  const resume = () => {
    if (!jobId || sessionStorage.getItem(storageKey) !== jobId) return;
    onError("");
    setWatch((current) => current?.state === "disconnected" ? { ...current, state: "checking" } : current);
  };
  const cancel = async () => {
    if (!jobId || cancelling || sessionStorage.getItem(storageKey) !== jobId) return;
    setCancelling(true);
    try {
      await api("job_cancel", { id: jobId });
      // The acknowledgement is not a terminal outcome. Observe the same job until it ends.
      resume();
    } catch (error) {
      if (sessionStorage.getItem(storageKey) !== jobId) return;
      if (error instanceof ApiError && error.status === 404) return missing(jobId);
      setCancelling(false); onError(errorText(error));
    }
  };
  return {
    busy: Boolean(pending || watch), progress: useImportStatus(watch, cancelling, progress),
    start, cancel, cancellable: Boolean(watch) && !cancelling, disconnected, resume,
  };
}
