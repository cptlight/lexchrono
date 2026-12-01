import { useEffect, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { newId } from "../utils/uuid";
import type { PresentationLayout, SavedStage } from "../types/schema";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";

interface Props {
  onClose: () => void;
}

const LAYOUTS: Array<{ id: PresentationLayout; icon: string; label: string; description: string }> = [
  {
    id: "single",
    icon: "🖼",
    label: "Single",
    description: "One exhibit fills the jury display. The classic view.",
  },
  {
    id: "split",
    icon: "🪟",
    label: "Split",
    description: "Two exhibits side by side — compare documents, photo vs. report.",
  },
  {
    id: "transcript",
    icon: "📜",
    label: "Transcript",
    description: "Exhibit plus scrolling transcript with the designated passage highlighted.",
  },
];

/**
 * Presentation layout chooser: single / split / transcript, the secondary
 * moment or transcript picker, and named saved stages persisted on the case.
 */
export function PresentationLayoutPicker({ onClose }: Props) {
  const { caseData, courtroom, setPresentationLayout, updateCourtroom, patchCase, folderPath } = useCaseStore();

  const [layout, setLayout] = useState<PresentationLayout>(courtroom.layout ?? "single");
  const [secondaryId, setSecondaryId] = useState<string>(courtroom.secondaryMomentId ?? "");
  const [secondaryPage, setSecondaryPage] = useState<number>(courtroom.secondaryPage ?? 0);
  const [transcriptId, setTranscriptId] = useState<string>(courtroom.transcriptId ?? "");
  const [stageName, setStageName] = useState("");
  const [momentFilter, setMomentFilter] = useState("");
  const textSearch = useDocumentTextSearch(folderPath, momentFilter, 100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Escape closes the chooser; the Present page skips its global shortcuts
  // while a modal is open (data-lex-modal-open).
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  const moments = caseData?.moments ?? [];
  const transcripts = caseData?.transcriptIndex ?? [];
  const stages = caseData?.stages ?? [];
  const active = moments.find((m) => m.id === courtroom.activeMomentId);

  const filteredMoments = moments.filter((m) => {
    const query = momentFilter.trim().toLowerCase();
    if (!query) return true;
    return (
      m.exhibitNumber.toLowerCase().includes(query) ||
      m.title.toLowerCase().includes(query) ||
      m.date.includes(query) ||
      textSearch.paths.has(normalizeSearchPath(m.filePath))
    );
  });

  const apply = () => {
    setPresentationLayout(layout);
    updateCourtroom({
      layout,
      secondaryMomentId: layout === "split" ? secondaryId || null : null,
      secondaryPage: layout === "split" ? secondaryPage : 0,
      transcriptId: layout === "transcript" ? transcriptId || null : null,
    });
    onClose();
  };

  const saveStage = async () => {
    if (!caseData) return;
    const fallbackName =
      layout === "single" ? "Single exhibit" : layout === "split" ? "Split view" : "Transcript view";
    const name = stageName.trim() || fallbackName;
    const stage: SavedStage = {
      id: newId(),
      name,
      layout,
      primaryMomentId: courtroom.activeMomentId ?? undefined,
      secondaryMomentId: layout === "split" ? secondaryId || undefined : undefined,
      transcriptId: layout === "transcript" ? transcriptId || undefined : undefined,
      primaryPage: courtroom.currentPage,
      secondaryPage: layout === "split" ? secondaryPage : 0,
      showAnnotations: courtroom.showAnnotations ?? true,
      createdAt: new Date().toISOString(),
    };
    setBusy(true);
    setError(null);
    try {
      await patchCase(
        (current) => ({ ...current, stages: [...(current.stages ?? []), stage] }),
        { activity: { action: "stage:save", detail: name } },
      );
      setStageName("");
    } catch (err) {
      setError(`Could not save the stage: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const applyStage = (stage: SavedStage) => {
    setPresentationLayout(stage.layout);
    updateCourtroom({
      layout: stage.layout,
      activeMomentId: stage.primaryMomentId ?? courtroom.activeMomentId,
      currentPage: stage.primaryPage ?? 0,
      secondaryMomentId: stage.secondaryMomentId ?? null,
      secondaryPage: stage.secondaryPage ?? 0,
      transcriptId: stage.transcriptId ?? null,
      showAnnotations: stage.showAnnotations ?? true,
    });
    onClose();
  };

  const deleteStage = async (stage: SavedStage) => {
    let confirmed = false;
    try {
      confirmed = await confirmDialog(`Delete saved stage "${stage.name}"?`, {
        title: "Delete saved stage",
        kind: "warning",
      });
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await patchCase(
        (current) => ({
          ...current,
          stages: (current.stages ?? []).filter((s) => s.id !== stage.id),
        }),
        { activity: { action: "stage:delete", detail: stage.name } },
      );
    } catch (err) {
      setError(`Could not delete the stage: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const layoutLabel = (candidate: PresentationLayout) =>
    LAYOUTS.find((entry) => entry.id === candidate)?.label ?? candidate;

  return (
    <div
      data-lex-modal-open="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white text-slate-900 shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="text-xl font-bold">Presentation layout</h2>
            <p className="text-sm text-slate-500">
              Choose what the jury sees, then save the setup as a reusable stage.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-slate-100 px-3 py-2 text-sm font-semibold hover:bg-slate-200"
          >
            Close
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          <div className="mb-4 rounded-xl bg-slate-100 px-4 py-2 text-sm text-slate-600">
            Now showing: <span className="font-semibold text-slate-900">{active ? `Exhibit ${active.exhibitNumber} — ${active.title}` : "no exhibit"}</span>
            {" · "}page {courtroom.currentPage + 1}
          </div>

          {/* Layout cards */}
          <div className="grid grid-cols-3 gap-3">
            {LAYOUTS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => setLayout(entry.id)}
                className={`rounded-2xl border-2 p-4 text-left transition ${
                  layout === entry.id
                    ? "border-blue-600 bg-blue-50"
                    : "border-slate-200 hover:border-slate-400"
                }`}
              >
                <div className="mb-1 text-2xl">{entry.icon}</div>
                <div className="font-bold">{entry.label}</div>
                <div className="mt-1 text-xs leading-relaxed text-slate-500">{entry.description}</div>
              </button>
            ))}
          </div>

          {/* Split: secondary exhibit */}
          {layout === "split" && (
            <div className="mt-5 rounded-2xl border border-slate-200 p-4">
              <div className="mb-2 flex items-center justify-between gap-3">
                <h3 className="font-bold">Secondary exhibit</h3>
                <input
                  value={momentFilter}
                  onChange={(e) => setMomentFilter(e.target.value)}
                  placeholder="Search exhibits and extracted text…"
                  className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
                {filteredMoments.length === 0 && (
                  <div className="py-6 text-center text-sm text-slate-400">No matching exhibits.</div>
                )}
                {filteredMoments.map((moment) => {
                  const isActive = moment.id === courtroom.activeMomentId;
                  return (
                    <button
                      key={moment.id}
                      type="button"
                      onClick={() => {
                        setSecondaryId(moment.id);
                        setSecondaryPage(0);
                      }}
                      className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left text-sm transition ${
                        secondaryId === moment.id
                          ? "border-blue-500 bg-blue-50"
                          : "border-transparent hover:bg-slate-100"
                      }`}
                    >
                      <span className="w-16 shrink-0 text-xs font-bold text-blue-700">
                        Ex. {moment.exhibitNumber || "—"}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{moment.title || moment.filePath}</span>
                      <span className="shrink-0 text-xs text-slate-400">{moment.date}</span>
                      {isActive && (
                        <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                          primary
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {secondaryId === courtroom.activeMomentId && secondaryId && (
                <div className="mt-2 text-xs text-amber-700">
                  Tip: pick an exhibit different from the primary one — otherwise both panes show the same document.
                </div>
              )}
              <div className="mt-3 flex items-center gap-2 text-sm">
                <span className="font-semibold">Secondary page</span>
                <button
                  type="button"
                  onClick={() => setSecondaryPage((p) => Math.max(0, p - 1))}
                  className="rounded-lg bg-slate-200 px-3 py-1 font-bold hover:bg-slate-300"
                >
                  −
                </button>
                <span className="w-8 text-center font-mono font-bold">{secondaryPage + 1}</span>
                <button
                  type="button"
                  onClick={() => setSecondaryPage((p) => p + 1)}
                  className="rounded-lg bg-slate-200 px-3 py-1 font-bold hover:bg-slate-300"
                >
                  +
                </button>
              </div>
            </div>
          )}

          {/* Transcript: picker */}
          {layout === "transcript" && (
            <div className="mt-5 rounded-2xl border border-slate-200 p-4">
              <h3 className="mb-2 font-bold">Transcript</h3>
              {transcripts.length === 0 ? (
                <div className="text-sm text-slate-500">
                  No transcripts in this case yet. Import one from the Documents page, then come back.
                </div>
              ) : (
                <div className="space-y-1">
                  {transcripts.map((transcript) => (
                    <button
                      key={transcript.id}
                      type="button"
                      onClick={() => setTranscriptId(transcript.id)}
                      className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left text-sm transition ${
                        transcriptId === transcript.id
                          ? "border-blue-500 bg-blue-50"
                          : "border-transparent hover:bg-slate-100"
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate font-semibold">{transcript.name}</span>
                      <span className="shrink-0 text-xs text-slate-400">
                        {transcript.pageCount} pages
                        {transcript.designations?.length ? ` · ${transcript.designations.length} designations` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Saved stages */}
          <div className="mt-6 rounded-2xl border border-slate-200 p-4">
            <div className="mb-2 flex items-center justify-between gap-3">
              <h3 className="font-bold">Saved stages</h3>
              <span className="text-xs text-slate-500">
                Remember this layout for opening / closing / cross-examination.
              </span>
            </div>
            {stages.length === 0 ? (
              <div className="mb-3 text-sm text-slate-400">No saved stages yet.</div>
            ) : (
              <div className="mb-3 max-h-44 space-y-1 overflow-y-auto pr-1">
                {stages.map((stage) => (
                  <div
                    key={stage.id}
                    className="flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate font-semibold">{stage.name}</span>
                    <span className="shrink-0 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                      {layoutLabel(stage.layout)}
                    </span>
                    <button
                      type="button"
                      onClick={() => applyStage(stage)}
                      className="shrink-0 rounded-lg bg-blue-600 px-3 py-1 text-xs font-bold text-white hover:bg-blue-500"
                    >
                      Apply
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteStage(stage)}
                      disabled={busy}
                      className="shrink-0 rounded-lg bg-red-100 px-2 py-1 text-xs font-bold text-red-700 hover:bg-red-200 disabled:opacity-40"
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex gap-2">
              <input
                value={stageName}
                onChange={(e) => setStageName(e.target.value)}
                placeholder="Name this stage (e.g. Opening — chronology)"
                className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void saveStage()}
                disabled={busy}
                className="shrink-0 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {busy ? "Saving…" : "Save current"}
              </button>
            </div>
          </div>

          {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-slate-200 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-slate-200 px-5 py-2.5 font-semibold hover:bg-slate-300"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={apply}
            className="rounded-xl bg-blue-600 px-6 py-2.5 font-bold text-white hover:bg-blue-500"
          >
            Apply layout
          </button>
        </div>
      </div>
    </div>
  );
}
