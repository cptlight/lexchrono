import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import type { CaseTimeline, HistorySnapshot } from "../types/schema";
import { pickExportPath, safeFileStem, writeTextExport } from "../utils/exporters";

interface Props {
  onClose: () => void;
}

interface PreviewInfo {
  name: string;
  caseTitle: string;
  moments: number;
  exhibits: number;
  comments: number;
  transcripts: number;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function formatStamp(snapshot: HistorySnapshot): string {
  const parsed = snapshot.savedAt ? Date.parse(snapshot.savedAt) : Number.NaN;
  const ms = Number.isFinite(parsed) ? parsed : snapshot.modifiedMs;
  if (!Number.isFinite(ms)) return "Unknown time";
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** Modal list of automatic `.lex_history` snapshots with preview/restore/export. */
export function VersionHistory({ onClose }: Props) {
  const { folderPath, openFolder } = useCaseStore();
  const [snapshots, setSnapshots] = useState<HistorySnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewInfo | null>(null);

  const load = useCallback(async () => {
    if (!folderPath) {
      setSnapshots([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await invoke<HistorySnapshot[]>("list_history", { folderPath });
      const sorted = [...(Array.isArray(list) ? list : [])].sort(
        (a, b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0),
      );
      setSnapshots(sorted);
    } catch (err) {
      setSnapshots([]);
      setError(`Could not load version history: ${describeError(err)}`);
    } finally {
      setLoading(false);
    }
  }, [folderPath]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busyName) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busyName, onClose]);

  const showPreview = async (snapshot: HistorySnapshot) => {
    if (!folderPath) return;
    if (preview?.name === snapshot.name) {
      setPreview(null);
      return;
    }
    setBusyName(snapshot.name);
    setError(null);
    try {
      const raw = await invoke<string>("read_history", { folderPath, name: snapshot.name });
      const parsed = JSON.parse(raw) as CaseTimeline;
      setPreview({
        name: snapshot.name,
        caseTitle: parsed.caseTitle || "Untitled case",
        moments: parsed.moments?.length ?? 0,
        exhibits: parsed.moments?.filter((moment) => moment.fileType !== "video").length ?? 0,
        comments: parsed.comments?.length ?? 0,
        transcripts: parsed.transcriptIndex?.length ?? 0,
      });
    } catch (err) {
      setError(`Could not read that snapshot: ${describeError(err)}`);
    } finally {
      setBusyName(null);
    }
  };

  const restore = async (snapshot: HistorySnapshot) => {
    if (!folderPath || busyName) return;
    const ok = await confirm(
      `Restore the version from ${formatStamp(snapshot)}?\n\nYour current case is snapshotted first, so this can be undone from version history.`,
      { title: "Restore this version?", kind: "warning", okLabel: "Restore", cancelLabel: "Cancel" },
    );
    if (!ok) return;
    setBusyName(snapshot.name);
    setError(null);
    setStatus(null);
    try {
      await invoke<string>("restore_history", { folderPath, name: snapshot.name });
      try {
        await openFolder(folderPath);
      } catch {
        // Restore succeeded; a reload hiccup should not look like a failed restore.
      }
      onClose();
    } catch (err) {
      setError(`Could not restore that version: ${describeError(err)}`);
      setBusyName(null);
    }
  };

  const exportSnapshot = async (snapshot: HistorySnapshot) => {
    if (!folderPath || busyName) return;
    setBusyName(snapshot.name);
    setError(null);
    setStatus(null);
    try {
      const raw = await invoke<string>("read_history", { folderPath, name: snapshot.name });
      const destination = await pickExportPath(
        `${safeFileStem(snapshot.name, "snapshot")}.json`,
        "JSON file",
        ["json"],
      );
      if (destination) {
        await writeTextExport(destination, raw);
        setStatus(`Snapshot exported to ${destination}`);
      }
    } catch (err) {
      setError(`Could not export that snapshot: ${describeError(err)}`);
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="version-history-title"
        className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col"
      >
        <div className="flex items-start justify-between gap-4 px-6 pt-6 pb-4 border-b border-slate-200">
          <div>
            <h2 id="version-history-title" className="text-2xl font-bold text-slate-900">
              Version History
            </h2>
            <p className="text-sm text-slate-500 mt-1">
              Automatic snapshots from the shared case folder. Restore any version if something
              goes wrong.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading || Boolean(busyName) || !folderPath}
              className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-slate-700 disabled:opacity-50"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={Boolean(busyName)}
              aria-label="Close version history"
              className="w-9 h-9 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xl font-bold leading-none disabled:opacity-40"
            >
              &times;
            </button>
          </div>
        </div>

        <div className="px-6 py-4 overflow-y-auto flex-1">
          {error && (
            <div
              role="alert"
              className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </div>
          )}
          {status && (
            <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 break-all">
              {status}
            </div>
          )}

          {!folderPath ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-10 text-center text-sm text-slate-500">
              Open a case folder to see its saved versions.
            </div>
          ) : loading ? (
            <div className="flex items-center gap-3 text-slate-600 py-6">
              <span
                className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600"
                aria-hidden="true"
              />
              <span className="text-sm font-medium">Loading saved versions&hellip;</span>
            </div>
          ) : snapshots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-10 text-center text-sm text-slate-500">
              No saved versions yet. LexChrono creates one automatically each time the case is
              saved.
            </div>
          ) : (
            <ul className="space-y-2">
              {snapshots.map((snapshot) => {
                const busy = busyName === snapshot.name;
                const isPreviewed = preview?.name === snapshot.name;
                return (
                  <li
                    key={snapshot.name}
                    className="rounded-xl border border-slate-200 hover:border-slate-300 p-3"
                  >
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="text-xl" aria-hidden="true">
                        🕘
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-slate-900 truncate" title={snapshot.name}>
                          {formatStamp(snapshot)}
                        </div>
                        <div className="text-xs text-slate-500 font-mono truncate" title={snapshot.name}>
                          {snapshot.name} &middot; {formatSize(snapshot.bytes)}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void showPreview(snapshot)}
                          disabled={Boolean(busyName)}
                          className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 disabled:opacity-50"
                        >
                          {busy ? "Working…" : isPreviewed ? "Hide" : "Preview"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void exportSnapshot(snapshot)}
                          disabled={Boolean(busyName)}
                          className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 disabled:opacity-50"
                        >
                          Export JSON
                        </button>
                        <button
                          type="button"
                          onClick={() => void restore(snapshot)}
                          disabled={Boolean(busyName)}
                          className="px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
                        >
                          Restore
                        </button>
                      </div>
                    </div>

                    {isPreviewed && preview && (
                      <div className="mt-3 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600">
                        <div className="font-semibold text-slate-800">{preview.caseTitle}</div>
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                          <span>{preview.moments} moments</span>
                          <span>{preview.exhibits} exhibits</span>
                          <span>{preview.comments} comments</span>
                          <span>{preview.transcripts} transcripts</span>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-200 text-xs text-slate-500">
          Snapshots live in the case folder&rsquo;s <span className="font-mono">.lex_history</span>{" "}
          folder, so co-counsel sees the same versions when the folder is shared.
        </div>
      </div>
    </div>
  );
}
