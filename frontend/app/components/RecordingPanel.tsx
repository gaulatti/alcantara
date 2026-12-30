import { Button } from "@gaulatti/bleecker";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  RecordingPart,
  RecordingStatus,
  WholeRecording,
} from "../models/broadcast";
import {
  fetchRecordingStatus,
  newRecordingCommandKey,
  RecordingApiError,
  sendRecordingCommand,
} from "../services/recording";
import { requestTapeDownloadUrl } from "../services/tape";

const stateLabels: Record<RecordingStatus["state"], string> = {
  disabled: "Recording disabled",
  idle: "Ready to record",
  requested: "Start requested",
  active: "Recording active",
  finalizing: "Finalizing — media is not safe yet",
  complete: "Complete — final artifact verified",
  failed: "Recording failed — broadcast controls remain available",
};

const failureLabels: Record<string, string> = {
  "disk-exhausted": "Insufficient free disk space",
  "quota-exhausted": "Recording storage quota reached",
  "capture-failed": "Capture failed",
  "restart-exhausted": "Recorder restart budget exhausted",
  "manifest-corrupt": "Manifest verification failed",
  "segment-corrupt": "Segment verification failed",
  "finalize-failed": "Finalization failed",
  "final-artifact-invalid": "Final artifact verification failed",
  unknown: "Unclassified recording failure",
};

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(value) / Math.log(1000)),
    units.length - 1,
  );
  return `${(value / 1000 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function formatDuration(value: number): string {
  const seconds = Math.max(0, Math.floor(value));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function hasDiskWarning(status: RecordingStatus): boolean {
  const disk = status.disk;
  if (!disk) return false;
  return (
    disk.freeBytes <= disk.minimumFreeBytes * 1.25 ||
    (disk.quotaBytes > 0 && disk.usageBytes >= disk.quotaBytes * 0.9)
  );
}

const partLabels: Record<RecordingPart["state"], string> = {
  recording: "Recording",
  finalizing: "Finalizing",
  complete: "Complete",
  partial: "Partial",
  failed: "Failed",
};

/** The parts Croccante recorded, newest first, each with its download when it has a file. */
function RecordedParts({
  parts,
  downloading,
  onDownload,
}: {
  parts: RecordingPart[];
  downloading: string | null;
  onDownload: (partId: string) => void;
}) {
  if (parts.length === 0) return null;
  return (
    <ul aria-label="Recorded files" className="mt-3 space-y-1">
      {parts.map((part) => (
        <li
          key={part.id}
          className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary"
        >
          <span>
            {part.startedAt
              ? new Date(part.startedAt).toLocaleString()
              : part.id}{" "}
            · {partLabels[part.state]} · {formatDuration(part.durationSeconds)}{" "}
            · {formatBytes(part.bytes)}
          </span>
          {part.downloadable ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={downloading !== null}
              onClick={() => onDownload(part.id)}
            >
              {downloading === part.id ? "Preparing…" : "Download .ts"}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** What a recording's joins mean for whoever opens the file, or nothing when it has none. */
function joinsNote(discontinuities: number): string {
  if (discontinuities <= 0) return "";
  return discontinuities === 1
    ? "1 join may show a brief jump"
    : `${discontinuities} joins may show a brief jump`;
}

/**
 * The recordings Croccante lists whole, newest first: one row and one download each. The parts stay available,
 * closed, under "Parts".
 */
function WholeRecordings({
  recordings,
  parts,
  downloading,
  onDownload,
}: {
  recordings: WholeRecording[];
  parts: RecordingPart[];
  downloading: string | null;
  onDownload: (id: string) => void;
}) {
  return (
    <>
      <ul aria-label="Recordings" className="mt-3 space-y-1">
        {recordings.map((recording) => {
          const note = joinsNote(recording.discontinuities);
          return (
            <li
              key={recording.id}
              className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary"
            >
              <span>
                {recording.startedAt
                  ? new Date(recording.startedAt).toLocaleString()
                  : recording.id}{" "}
                · {partLabels[recording.state]} ·{" "}
                {formatDuration(recording.durationSeconds)} ·{" "}
                {formatBytes(recording.bytes)} · {recording.parts} part
                {recording.parts === 1 ? "" : "s"}
                {note ? ` · ${note}` : ""}
              </span>
              {recording.downloadable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={downloading !== null}
                  onClick={() => onDownload(recording.id)}
                >
                  {downloading === recording.id
                    ? "Preparing…"
                    : "Download recording (.ts)"}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {parts.length > 0 ? (
        <details className="mt-2 text-xs text-text-secondary">
          <summary className="cursor-pointer select-none">Parts</summary>
          <RecordedParts
            parts={parts}
            downloading={downloading}
            onDownload={onDownload}
          />
        </details>
      ) : null}
    </>
  );
}

function recordingErrorMessage(error: unknown): string {
  return error instanceof RecordingApiError
    ? error.message
    : "Recording control is temporarily unavailable.";
}

export function RecordingStatusView({
  status,
  busy,
  message,
  onStart,
  onStop,
  onRefresh,
  downloading = null,
  onDownload,
}: {
  status: RecordingStatus | null;
  busy: "start" | "stop" | null;
  message: string;
  onStart: () => void;
  onStop: () => void;
  onRefresh: () => void;
  downloading?: string | null;
  onDownload?: (partId: string) => void;
}) {
  const canStart =
    status?.enabled === true &&
    ["idle", "complete", "failed"].includes(status.state);
  const canStop =
    status?.enabled === true && ["requested", "active"].includes(status.state);
  const diskWarning = status ? hasDiskWarning(status) : false;

  return (
    <section
      aria-label="Program recording"
      data-recording-state={status?.state ?? "unavailable"}
      className="px-4 py-3 text-text-primary"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {status?.state === "active" ? (
              <span className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-black tracking-widest text-white shadow-[0_0_12px_rgba(220,38,38,0.5)]">
                REC
              </span>
            ) : null}
            {diskWarning ? (
              <span className="rounded border border-amber-600/60 bg-amber-950 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-200">
                Disk warning
              </span>
            ) : null}
          </div>
          <p
            role="status"
            aria-live="polite"
            className={`mt-1 text-sm font-semibold ${status?.state === "failed" ? "text-terracotta" : status?.state === "finalizing" ? "text-accent-yellow" : "text-text-primary"}`}
          >
            {status
              ? stateLabels[status.state]
              : "Recording status unavailable"}
          </p>
          {status ? (
            <p className="mt-1 text-xs text-text-secondary">
              {formatDuration(status.durationSeconds)} ·{" "}
              {formatBytes(
                status.state === "complete" && status.finalBytes > 0
                  ? status.finalBytes
                  : status.bytes,
              )}{" "}
              · {status.segmentCount} segment
              {status.segmentCount === 1 ? "" : "s"}
              {status.restarts > 0 ? ` · ${status.restarts} restarts` : ""}
            </p>
          ) : null}
          {status?.state === "failed" && status.error ? (
            <p className="mt-1 text-xs text-red-300">
              {failureLabels[status.error] ?? failureLabels.unknown}
            </p>
          ) : null}
          {diskWarning && status?.disk ? (
            <p className="mt-1 text-xs text-amber-300">
              {formatBytes(status.disk.freeBytes)} free; recording requires a{" "}
              {formatBytes(status.disk.minimumFreeBytes)} reserve.
            </p>
          ) : null}
          {message ? (
            <p role="alert" className="mt-1 text-xs text-amber-200">
              {message}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!status ? (
            <Button
              type="button"
              onClick={onRefresh}
              size="sm"
              variant="secondary"
            >
              Retry status
            </Button>
          ) : null}
          {canStart ? (
            <Button
              type="button"
              onClick={onStart}
              disabled={busy !== null}
              size="sm"
              variant="destructive"
            >
              {busy === "start" ? "Requesting…" : "Start recording"}
            </Button>
          ) : null}
          {canStop ? (
            <Button
              type="button"
              onClick={onStop}
              disabled={busy !== null}
              size="sm"
              variant="secondary"
            >
              {busy === "stop" ? "Stopping…" : "Stop and finalize"}
            </Button>
          ) : null}
        </div>
      </div>
      {status?.wholeRecordings?.length && onDownload ? (
        <WholeRecordings
          recordings={status.wholeRecordings}
          parts={status.recordings ?? []}
          downloading={downloading}
          onDownload={onDownload}
        />
      ) : status?.recordings && onDownload ? (
        <RecordedParts
          parts={status.recordings}
          downloading={downloading}
          onDownload={onDownload}
        />
      ) : null}
    </section>
  );
}

export function RecordingPanel({ programId }: { programId: string }) {
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const [message, setMessage] = useState("");
  const [downloading, setDownloading] = useState<string | null>(null);
  const retryCommand = useRef<{
    action: "start" | "stop";
    key: string;
  } | null>(null);

  const refresh = useCallback(
    async (clearMessage = true) => {
      try {
        setStatus(await fetchRecordingStatus(programId));
        if (clearMessage) setMessage("");
      } catch (error) {
        setStatus(null);
        if (clearMessage) {
          setMessage(recordingErrorMessage(error));
        }
      }
    },
    [programId],
  );

  useEffect(() => {
    setStatus(null);
    setMessage("");
    retryCommand.current = null;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_500);
    const reconcile = () => void refresh();
    const reconcileVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", reconcile);
    window.addEventListener("online", reconcile);
    document.addEventListener("visibilitychange", reconcileVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", reconcile);
      window.removeEventListener("online", reconcile);
      document.removeEventListener("visibilitychange", reconcileVisible);
    };
  }, [refresh]);

  const command = async (action: "start" | "stop") => {
    if (
      action === "stop" &&
      !window.confirm(
        status?.recorder === "croccante"
          ? "Stop recording and begin finalization? Recording cannot resume, and the file can be downloaded once Croccante has closed it."
          : "Stop recording and begin finalization? Recording cannot resume, and the media is not complete until Alana verifies the final artifact.",
      )
    ) {
      return;
    }
    const pending = retryCommand.current;
    const key =
      pending?.action === action ? pending.key : newRecordingCommandKey(action);
    setBusy(action);
    setMessage("");
    try {
      const next = await sendRecordingCommand(programId, action, key);
      retryCommand.current = null;
      setStatus(next);
    } catch (error) {
      if (!(error instanceof RecordingApiError) || error.status >= 500) {
        retryCommand.current = { action, key };
      } else {
        retryCommand.current = null;
      }
      setMessage(recordingErrorMessage(error));
      await refresh(false);
    } finally {
      setBusy(null);
    }
  };

  const download = async (partId: string) => {
    setDownloading(partId);
    try {
      window.location.assign(await requestTapeDownloadUrl(programId, partId));
    } catch {
      setMessage("Could not prepare the download.");
    } finally {
      setDownloading(null);
    }
  };

  return (
    <RecordingStatusView
      status={status}
      busy={busy}
      message={message}
      onStart={() => void command("start")}
      onStop={() => void command("stop")}
      onRefresh={() => void refresh()}
      downloading={downloading}
      onDownload={(partId) => void download(partId)}
    />
  );
}
