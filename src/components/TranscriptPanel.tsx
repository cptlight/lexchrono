import { useEffect, useMemo, useState } from "react";
import { confirm as showConfirm, message as showMessage, open } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { newId } from "../utils/uuid";
import type { Designation, TranscriptDoc, TranscriptPosition } from "../types/schema";

interface Props {
  transcriptId: string;
  onClose: () => void;
  /** Called after a designation is armed for presentation (the shell moves to Present). */
  onPresent?: () => void;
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

function comparePositions(a: TranscriptPosition, b: TranscriptPosition): number {
  if (a.page !== b.page) return a.page - b.page;
  return a.line - b.line;
}

function formatClock(timeMs: number | undefined): string {
  if (typeof timeMs !== "number" || !Number.isFinite(timeMs) || timeMs < 0) return "";
  const totalSeconds = timeMs / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const tenths = Math.floor((totalSeconds - Math.floor(totalSeconds)) * 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

function positionLabel(position: TranscriptPosition): string {
  return `p. ${position.page} · line ${position.line}`;
}

function toRelativePath(absolutePath: string, folderPath: string | null): string {
  let rel = absolutePath;
  if (folderPath) {
    const base = folderPath.replace(/[\\/]+$/, "");
    if (rel === base) rel = "";
    else if (rel.startsWith(base + "/") || rel.startsWith(base + "\\")) rel = rel.slice(base.length + 1);
    else if (rel.startsWith(base)) rel = rel.slice(base.length);
  }
  return rel.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function TranscriptPanel({ transcriptId, onClose, onPresent }: Props) {
  const {
    folderPath,
    myRole,
    loadTranscript,
    saveTranscriptDoc,
    deleteTranscript,
    updateCourtroom,
    logPresentation,
  } = useCaseStore();
  const readOnly = myRole === "viewer";

  const [doc, setDoc] = useState<TranscriptDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [start, setStart] = useState<TranscriptPosition | null>(null);
  const [end, setEnd] = useState<TranscriptPosition | null>(null);
  const [label, setLabel] = useState("");
  const [issue, setIssue] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadTranscript(transcriptId)
      .then((loaded) => {
        if (cancelled) return;
        setDoc(loaded);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(`Could not load the transcript: ${describeError(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [transcriptId, loadTranscript]);

  // Escape closes the panel (unless a save is in flight).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || saving) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  const designations = useMemo(() => doc?.designations ?? [], [doc?.designations]);

  const selectionActive = start !== null && end !== null;

  const inSelection = (position: TranscriptPosition): boolean => {
    if (!start || !end) return false;
    return comparePositions(position, start) >= 0 && comparePositions(position, end) <= 0;
  };

  const clickLine = (page: number, lineNumber: number, timeMs?: number) => {
    const position: TranscriptPosition = { page, line: lineNumber, timeMs };
    if (!start || selectionActive) {
      setStart(position);
      setEnd(null);
      return;
    }
    if (comparePositions(position, start) >= 0) setEnd(position);
    else setStart(position);
  };

  const clearSelection = () => {
    setStart(null);
    setEnd(null);
    setLabel("");
    setIssue("");
    setNotes("");
  };

  const persist = async (next: TranscriptDoc, successNotice?: string): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      await saveTranscriptDoc(next);
      setDoc(next);
      if (successNotice) setNotice(successNotice);
    } catch (err) {
      setError(`Could not save the transcript: ${describeError(err)}`);
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const saveDesignation = async () => {
    if (!doc || !start || readOnly) return;
    if (!label.trim()) {
      setError("Give the designation a short label first (e.g. “Admission — p.12”).");
      return;
    }
    setNotice(null);
    const designation: Designation = {
      id: newId(),
      label: label.trim(),
      issue: issue.trim() || undefined,
      start,
      end: end ?? start,
      notes: notes.trim() || undefined,
    };
    const next: TranscriptDoc = { ...doc, designations: [...(doc.designations ?? []), designation] };
    try {
      await persist(next, `Designation “${designation.label}” saved.`);
      clearSelection();
    } catch {
      /* error already surfaced */
    }
  };

  const removeDesignation = async (designation: Designation) => {
    if (!doc || readOnly) return;
    const ok = await showConfirm(`Delete the designation “${designation.label}”?`, {
      title: "Delete designation",
      kind: "warning",
    }).catch(() => false);
    if (!ok) return;
    const next: TranscriptDoc = {
      ...doc,
      designations: (doc.designations ?? []).filter((item) => item.id !== designation.id),
    };
    try {
      await persist(next, `Deleted “${designation.label}”.`);
    } catch {
      /* error already surfaced */
    }
  };

  const playDesignation = async (designation: Designation) => {
    if (!doc) return;
    const startMs = typeof designation.start.timeMs === "number" ? designation.start.timeMs : 0;
    const endMs =
      typeof designation.end.timeMs === "number" && designation.end.timeMs >= startMs
        ? designation.end.timeMs
        : typeof designation.start.timeMs === "number"
          ? designation.start.timeMs
          : 0;
    updateCourtroom({
      layout: "transcript",
      transcriptId: doc.id,
      activeClip: { startMs, endMs },
      // Untimed transcripts still open on the designation's start page; the
      // stage derives the page from startMs when a timecoded clip is used.
      currentPage: Math.max(0, (designation.start.page ?? 1) - 1),
      isBlackout: false,
      isPresenting: true,
      videoTimestampMs: startMs,
      isVideoPlaying: false,
    });
    await logPresentation("transcript-designation", `${designation.label} (${positionLabel(designation.start)})`).catch(
      () => undefined,
    );
    onPresent?.();
  };

  const presentTranscript = async () => {
    if (!doc) return;
    updateCourtroom({
      layout: "transcript",
      transcriptId: doc.id,
      activeClip: null,
      isBlackout: false,
      isPresenting: true,
    });
    await logPresentation("transcript", doc.name).catch(() => undefined);
    onPresent?.();
  };

  const chooseVideo = async () => {
    if (!doc || readOnly) return;
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Choose the linked video for this transcript",
        defaultPath: folderPath ?? undefined,
        filters: [{ name: "Video", extensions: ["mp4", "mov", "webm", "m4v"] }],
      });
      if (typeof picked !== "string") return;
      const relativePath = toRelativePath(picked, folderPath);
      if (!relativePath) {
        await showMessage("Choose a video file that lives inside the case folder.", {
          title: "Video must be in the case folder",
          kind: "warning",
        }).catch(() => {});
        return;
      }
      const next: TranscriptDoc = { ...doc, videoPath: relativePath };
      await persist(next, `Linked video: ${relativePath}`);
    } catch (err) {
      setError(`Could not link the video: ${describeError(err)}`);
    }
  };

  const clearVideo = async () => {
    if (!doc || readOnly) return;
    const next: TranscriptDoc = { ...doc, videoPath: undefined };
    try {
      await persist(next, "Video link cleared.");
    } catch {
      /* error already surfaced */
    }
  };

  const removeTranscript = async () => {
    if (!doc || readOnly) return;
    const ok = await showConfirm(
      `Delete the transcript “${doc.name}” and all of its designations from this case?`,
      { title: "Delete transcript", kind: "warning" },
    ).catch(() => false);
    if (!ok) return;
    setSaving(true);
    try {
      await deleteTranscript(doc.id);
      onClose();
    } catch (err) {
      setError(`Could not delete the transcript: ${describeError(err)}`);
      setSaving(false);
    }
  };

  const totalLines = useMemo(
    () => (doc?.pages ?? []).reduce((sum, page) => sum + page.lines.length, 0),
    [doc?.pages],
  );

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="transcript-panel-title"
        className="bg-white rounded-2xl shadow-2xl w-full max-w-[1400px] h-[92vh] flex flex-col overflow-hidden"
      >
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-3 px-6 py-4 border-b border-slate-200 bg-slate-50">
          <div className="min-w-0">
            <div className="text-xs font-black uppercase tracking-[0.25em] text-blue-600">Transcript</div>
            <h2 id="transcript-panel-title" className="text-2xl font-black text-slate-900 truncate">
              {doc?.name ?? "Loading transcript…"}
            </h2>
            {doc && (
              <p className="text-xs text-slate-500 font-mono truncate" title={doc.filePath}>
                {doc.filePath} · {doc.pages.length} page{doc.pages.length === 1 ? "" : "s"} · {totalLines} lines
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void presentTranscript()}
              disabled={!doc}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold disabled:opacity-50"
            >
              📺 Present transcript
            </button>
            <button
              type="button"
              onClick={() => void removeTranscript()}
              disabled={!doc || readOnly || saving}
              className="px-4 py-2.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-bold disabled:opacity-40"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close transcript"
              className="w-10 h-10 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-700 text-xl font-bold leading-none"
            >
              &times;
            </button>
          </div>
        </header>

        {(error || notice) && (
          <div className="px-6 pt-3 space-y-2">
            {error && (
              <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
                {error}
              </div>
            )}
            {notice && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
                {notice}
              </div>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 flex min-h-0">
          {/* Transcript viewer */}
          <div className="flex-1 min-w-0 flex flex-col">
            <div className="px-5 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-700">
                Click a line to start a designation, then click the last line.
              </span>
              {start && (
                <span className="text-xs font-bold text-amber-800 bg-amber-100 rounded-full px-3 py-1">
                  {positionLabel(start)}
                  {end ? ` → ${positionLabel(end)}` : " → click the end line"}
                </span>
              )}
            </div>

            <div className="flex-1 overflow-y-auto bg-white">
              {loading ? (
                <div className="flex items-center gap-3 text-slate-600 p-8">
                  <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600" />
                  <span className="text-sm font-medium">Loading transcript&hellip;</span>
                </div>
              ) : !doc ? (
                <p className="p-8 text-sm text-slate-500">No transcript loaded.</p>
              ) : doc.pages.length === 0 ? (
                <p className="p-8 text-sm text-slate-500">This transcript has no pages.</p>
              ) : (
                <div className="divide-y divide-slate-200">
                  {doc.pages.map((page) => (
                    <section key={page.page} aria-label={`Transcript page ${page.page}`}>
                      <div className="sticky top-0 z-10 bg-slate-100 border-b border-slate-200 px-5 py-1.5 text-xs font-black uppercase tracking-wider text-slate-500">
                        Page {page.page}
                      </div>
                      <div className="py-1">
                        {page.lines.map((line) => {
                          const position: TranscriptPosition = {
                            page: page.page,
                            line: line.line,
                            timeMs: line.timeMs,
                          };
                          const selected = inSelection(position);
                          const isStart = start !== null && comparePositions(start, position) === 0;
                          const isEnd = end !== null && comparePositions(end, position) === 0;
                          return (
                            <button
                              key={`${page.page}-${line.line}`}
                              type="button"
                              onClick={() => clickLine(page.page, line.line, line.timeMs)}
                              className={`w-full text-left flex items-start gap-3 px-5 py-1.5 transition ${
                                isStart || isEnd
                                  ? "bg-amber-300/70"
                                  : selected
                                    ? "bg-amber-100"
                                    : "hover:bg-slate-50"
                              }`}
                            >
                              <span className="w-10 shrink-0 text-right text-xs font-mono text-slate-400 pt-0.5">
                                {line.line}
                              </span>
                              <span className="w-24 shrink-0 text-xs font-bold text-slate-600 truncate pt-0.5" title={line.speaker}>
                                {line.speaker ?? ""}
                              </span>
                              <span className="w-14 shrink-0 text-[11px] font-mono text-slate-400 pt-0.5">
                                {formatClock(line.timeMs)}
                              </span>
                              <span className="flex-1 text-[15px] leading-snug text-slate-900 whitespace-pre-wrap">
                                {line.text}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Sidebar: designation builder + list */}
          <aside className="w-[400px] shrink-0 border-l border-slate-200 bg-slate-50 flex flex-col min-h-0">
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4">
                <h3 className="text-sm font-black uppercase tracking-wider text-slate-500 mb-2">
                  New designation
                </h3>
                {!start ? (
                  <p className="text-sm text-slate-500">
                    Select the first line in the transcript on the left. You will then pick the last line.
                  </p>
                ) : (
                  <>
                    <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs font-semibold text-amber-900 space-y-0.5">
                      <div>Start: {positionLabel(start)}</div>
                      <div>{end ? `End: ${positionLabel(end)}` : "End: click the last line"}</div>
                    </div>
                    <div className="mt-3 space-y-2">
                      <input
                        value={label}
                        onChange={(e) => setLabel(e.target.value)}
                        disabled={readOnly || saving}
                        placeholder="Label (e.g. Admission on cross)"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                      />
                      <input
                        value={issue}
                        onChange={(e) => setIssue(e.target.value)}
                        disabled={readOnly || saving}
                        placeholder="Issue (optional)"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                      />
                      <textarea
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        disabled={readOnly || saving}
                        rows={2}
                        placeholder="Notes for yourself (optional)"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm resize-y focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                      />
                    </div>
                    <div className="flex items-center gap-2 mt-3">
                      <button
                        type="button"
                        onClick={() => void saveDesignation()}
                        disabled={readOnly || saving || !end}
                        className="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm disabled:opacity-50"
                      >
                        {saving ? "Saving…" : end ? "Save designation" : "Select end line"}
                      </button>
                      <button
                        type="button"
                        onClick={clearSelection}
                        disabled={saving}
                        className="px-3 py-2.5 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-semibold text-sm"
                      >
                        Clear
                      </button>
                    </div>
                  </>
                )}
              </section>

              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-black uppercase tracking-wider text-slate-500">
                    Designations
                  </h3>
                  <span className="text-xs font-semibold text-slate-400">{designations.length}</span>
                </div>
                {designations.length === 0 ? (
                  <p className="text-sm text-slate-500 bg-white rounded-xl border border-slate-200 p-3">
                    No designations yet. Mark the passages you will read or play in court.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {designations.map((designation) => (
                      <li
                        key={designation.id}
                        className="bg-white rounded-xl border border-slate-200 shadow-sm p-3"
                      >
                        <div className="font-bold text-slate-900 text-sm">{designation.label}</div>
                        <div className="text-xs text-slate-500 mt-0.5">
                          {positionLabel(designation.start)}
                          {comparePositions(designation.start, designation.end) !== 0
                            ? ` → ${positionLabel(designation.end)}`
                            : ""}
                          {designation.issue ? ` · ${designation.issue}` : ""}
                        </div>
                        {designation.notes && (
                          <p className="text-xs text-slate-500 mt-1 line-clamp-2">{designation.notes}</p>
                        )}
                        <div className="flex items-center gap-2 mt-2">
                          <button
                            type="button"
                            onClick={() => void playDesignation(designation)}
                            className="flex-1 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold"
                          >
                            ▶ Play in court
                          </button>
                          <button
                            type="button"
                            onClick={() => void removeDesignation(designation)}
                            disabled={readOnly || saving}
                            className="px-3 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-xs font-bold disabled:opacity-40"
                          >
                            Delete
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4">
                <h3 className="text-sm font-black uppercase tracking-wider text-slate-500 mb-2">
                  Linked video
                </h3>
                <p className="text-sm text-slate-700 break-all font-mono">
                  {doc?.videoPath ?? "No video linked."}
                </p>
                <div className="flex items-center gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => void chooseVideo()}
                    disabled={!doc || readOnly || saving}
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold disabled:opacity-50"
                  >
                    Choose video…
                  </button>
                  {doc?.videoPath && (
                    <button
                      type="button"
                      onClick={() => void clearVideo()}
                      disabled={readOnly || saving}
                      className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold disabled:opacity-40"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-2">
                  The video file stays in the case folder. Timed transcript lines drive clip playback.
                </p>
              </section>
            </div>

            <div className="border-t border-slate-200 p-4 bg-white">
              <button
                type="button"
                onClick={onClose}
                className="w-full px-4 py-2.5 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-semibold text-sm"
              >
                Close transcript
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
