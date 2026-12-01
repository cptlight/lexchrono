import { useMemo, useState } from "react";
import type { CaseTimeline, TimelineMoment } from "../types/schema";
import { useCaseStore } from "../store/useCaseStore";
import {
  exportTimelineSharePdf,
  setReportExportContext,
} from "../utils/exporters";
import { normaliseReportProfile } from "../utils/reportProfiles";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";

interface Props {
  initialMoments: TimelineMoment[];
  allMoments: TimelineMoment[];
  viewLabel: string;
  groupName?: string;
  folderPath: string;
  caseData: CaseTimeline;
  onClose: () => void;
}

export function ShareTimelineModal({
  initialMoments,
  allMoments,
  viewLabel,
  groupName,
  folderPath,
  caseData,
  onClose,
}: Props) {
  const editor = useCaseStore((state) => state.editor);
  const [mode, setMode] = useState<"current" | "choose">("current");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(initialMoments.map((moment) => moment.id)));
  const [search, setSearch] = useState("");
  const textSearch = useDocumentTextSearch(folderPath, search, 200);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const hashes = useMemo(() => hashMapForLibrary(caseData.library), [caseData.library]);
  const uniqueInitial = useMemo(
    () => dedupeDocumentMoments(initialMoments, caseData.timelines, hashes).moments,
    [initialMoments, caseData.timelines, hashes],
  );
  const uniqueAll = useMemo(
    () => dedupeDocumentMoments(allMoments, caseData.timelines, hashes).moments,
    [allMoments, caseData.timelines, hashes],
  );
  const collapsedCopies = allMoments.length - uniqueAll.length;

  const selectedMoments = useMemo(() => {
    if (mode === "current") return uniqueInitial;
    return uniqueAll.filter((moment) => selectedIds.has(moment.id));
  }, [mode, uniqueInitial, uniqueAll, selectedIds]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return uniqueAll;
    return uniqueAll.filter((moment) =>
      [moment.title, moment.date, moment.exhibitNumber, moment.filePath, moment.witness, ...(moment.tags ?? [])]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle) || textSearch.paths.has(normalizeSearchPath(moment.filePath)),
    );
  }, [uniqueAll, search, textSearch.paths]);

  const selectAllVisible = () => {
    setSelectedIds((current) => {
      const next = new Set(current);
      filtered.forEach((moment) => next.add(moment.id));
      return next;
    });
  };

  const exportShare = async () => {
    if (selectedMoments.length === 0) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setReportExportContext({
        mode: "ask",
        directory: null,
        profile: normaliseReportProfile(caseData.reportProfile),
      });
      const saved = await exportTimelineSharePdf({
        folderPath,
        caseData,
        moments: selectedMoments,
        viewLabel,
        groupName,
        preparedBy: editor.name.trim() || undefined,
      });
      if (saved) setResult(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-lg font-black text-slate-900">Share this timeline section</h2>
            <p className="mt-1 text-xs text-slate-500">Choose exactly which moments the recipient receives. The PDF contains the timeline first, then one evidence page per selected moment.</p>
          </div>
          <button onClick={onClose} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setMode("current")}
              className={`rounded-xl border p-3 text-left ${mode === "current" ? "border-blue-500 bg-blue-50 ring-2 ring-blue-100" : "border-slate-200 bg-white hover:bg-slate-50"}`}
            >
              <div className="text-xs font-black text-slate-900">Use the current view</div>
              <div className="mt-1 text-[11px] leading-relaxed text-slate-600">The {uniqueInitial.length} moment{uniqueInitial.length === 1 ? "" : "s"} currently shown by your filters and selected timeline.</div>
              <div className="mt-1 text-[10px] font-bold text-blue-700">{groupName || "No custom timeline selected"} · {viewLabel}</div>
            </button>
            <button
              type="button"
              onClick={() => { setSelectedIds(new Set(uniqueInitial.map((moment) => moment.id))); setMode("choose"); }}
              className={`rounded-xl border p-3 text-left ${mode === "choose" ? "border-blue-500 bg-blue-50 ring-2 ring-blue-100" : "border-slate-200 bg-white hover:bg-slate-50"}`}
            >
              <div className="text-xs font-black text-slate-900">Choose exact moments</div>
              <div className="mt-1 text-[11px] leading-relaxed text-slate-600">Tick the exact entries to include. Duplicate event copies are collapsed; distinct events sharing a source remain separate.</div>
              <div className="mt-1 text-[10px] font-bold text-blue-700">{selectedIds.size} selected</div>
            </button>
          </div>

          {collapsedCopies > 0 && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-900">
              {collapsedCopies} duplicate event cop{collapsedCopies === 1 ? "y" : "ies"} collapsed. Distinct events sharing one source document remain separate cards.
            </div>
          )}

          {mode === "current" ? (
            <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
              <b>{selectedMoments.length} moment{selectedMoments.length === 1 ? "" : "s"}</b> will be included. Change the Timeline page filters or select a custom timeline first, then reopen this window to share a different section.
            </div>
          ) : (
            <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50">
              <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-2.5">
                <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search date, exhibit, title or full text…" className="min-w-[200px] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500" />
                <button type="button" onClick={selectAllVisible} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[11px] font-bold text-slate-700">Select shown</button>
                <button type="button" onClick={() => setSelectedIds(new Set())} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[11px] font-bold text-slate-700">Clear</button>
                <span className="text-[10px] font-bold text-slate-500">{selectedMoments.length} selected</span>
              </div>
              <div className="max-h-64 overflow-y-auto p-1.5">
                {filtered.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-500">No moments match that search.</div>
                ) : filtered.map((moment) => {
                  const checked = selectedIds.has(moment.id);
                  return (
                    <label key={moment.id} className={`flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-xs ${checked ? "bg-blue-50" : "hover:bg-white"}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) => {
                          setSelectedIds((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(moment.id);
                            else next.delete(moment.id);
                            return next;
                          });
                        }}
                        className="mt-0.5"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-800">{moment.exhibitNumber ? `Exhibit ${moment.exhibitNumber}` : "No exhibit number"}</span>
                          <span className="text-slate-400">·</span>
                          <span className="text-slate-500">{moment.date || "No date"}</span>
                          {moment.featured && <span className="rounded bg-amber-100 px-1 text-[9px] font-bold text-amber-800">★ key</span>}
                        </span>
                        <span className="mt-0.5 block truncate text-slate-600">{moment.title || moment.filePath || "Untitled moment"}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] leading-relaxed text-slate-600">
            <b>What the PDF will contain:</b> a visual timeline of the selected {selectedMoments.length} moment{selectedMoments.length === 1 ? "" : "s"}, clickable links to an evidence page for each moment, the active report standard's court/jurisdiction and confidentiality footer, and printed page references. Private notes and annotations are excluded. This is a shared copy, not a filed copy.
          </div>

          {error && <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">{error}</div>}
          {result && <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 break-all">Saved: {result}</div>}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-5 py-3">
          <span className="text-[11px] font-semibold text-slate-500">{selectedMoments.length} moment{selectedMoments.length === 1 ? "" : "s"} selected</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700">{result ? "Close" : "Cancel"}</button>
            <button onClick={() => void exportShare()} disabled={busy || selectedMoments.length === 0} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-black text-white hover:bg-blue-700 disabled:opacity-40">{busy ? "Building PDF…" : "Choose location & export PDF"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
