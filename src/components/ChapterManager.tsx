import { useMemo, useState } from "react";
import type { CaseChapter, TimelineMoment } from "../types/schema";
import { newId } from "../utils/uuid";

const COLORS = ["#2f6a4e", "#2362a9", "#9d5bc2", "#e2442c", "#a77a11", "#0f766e", "#be185d", "#4f46e5"];

interface Props {
  chapters: CaseChapter[];
  moments: TimelineMoment[];
  onSave: (chapters: CaseChapter[]) => Promise<void>;
  onClose: () => void;
}

export function ChapterManager({ chapters, moments, onSave, onClose }: Props) {
  const [draft, setDraft] = useState<CaseChapter[]>(() => chapters.map((chapter) => ({ ...chapter, momentIds: [...chapter.momentIds] })));
  const [selectedId, setSelectedId] = useState<string | null>(chapters[0]?.id ?? null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = draft.find((chapter) => chapter.id === selectedId) ?? null;
  const sorted = [...draft].sort((a, b) => a.order - b.order);
  const filteredMoments = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return [...moments]
      .sort((a, b) => a.date.localeCompare(b.date))
      .filter((moment) => !needle || [moment.title, moment.date, moment.exhibitNumber, moment.witness, ...(moment.tags ?? [])].join(" ").toLowerCase().includes(needle));
  }, [moments, query]);

  const addChapter = () => {
    const chapter: CaseChapter = {
      id: newId(),
      name: `Chapter ${draft.length + 1}`,
      description: "",
      color: COLORS[draft.length % COLORS.length],
      order: draft.length,
      momentIds: [],
    };
    setDraft((current) => [...current, chapter]);
    setSelectedId(chapter.id);
  };

  const patchSelected = (patch: Partial<CaseChapter>) => {
    if (!selected) return;
    setDraft((current) => current.map((chapter) => chapter.id === selected.id ? { ...chapter, ...patch } : chapter));
  };

  const moveChapter = (id: string, direction: -1 | 1) => {
    const ordered = [...draft].sort((a, b) => a.order - b.order);
    const index = ordered.findIndex((chapter) => chapter.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ordered.length) return;
    [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
    setDraft(ordered.map((chapter, order) => ({ ...chapter, order })));
  };

  const removeChapter = (id: string) => {
    setDraft((current) => current.filter((chapter) => chapter.id !== id).map((chapter, order) => ({ ...chapter, order })));
    setSelectedId((current) => current === id ? null : current);
  };

  const toggleMoment = (momentId: string) => {
    if (!selected) return;
    const belongs = selected.momentIds.includes(momentId);
    setDraft((current) => current.map((chapter) => {
      const nextIds = chapter.id === selected.id
        ? (belongs ? chapter.momentIds.filter((id) => id !== momentId) : [...chapter.momentIds, momentId])
        : chapter.momentIds.filter((id) => id !== momentId);
      return { ...chapter, momentIds: nextIds };
    }));
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(draft.map((chapter, order) => ({ ...chapter, order, updatedAt: new Date().toISOString() })));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-lg font-black text-slate-900">Chapters</h2>
            <p className="mt-1 text-xs text-slate-500">Group key events into a narrative for the Ribbon. A moment belongs to one chapter. Chapter order controls the Ribbon bands and legend.</p>
          </div>
          <button onClick={onClose} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="grid min-h-0 flex-1 gap-0 md:grid-cols-[300px_1fr]">
          <div className="border-r border-slate-200 p-3">
            <button onClick={addChapter} className="w-full rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white">+ Add chapter</button>
            <div className="mt-2 space-y-1.5 overflow-y-auto">
              {sorted.map((chapter, index) => (
                <div key={chapter.id} className={`rounded-lg border p-2 ${selectedId === chapter.id ? "border-violet-400 bg-violet-50" : "border-slate-200"}`}>
                  <button onClick={() => setSelectedId(chapter.id)} className="flex w-full items-center gap-2 text-left">
                    <span className="h-3 w-3 rounded-full" style={{ background: chapter.color || COLORS[index % COLORS.length] }} />
                    <span className="min-w-0 flex-1 truncate text-xs font-bold text-slate-800">{chapter.name}</span>
                    <span className="text-[10px] text-slate-400">{chapter.momentIds.length}</span>
                  </button>
                  <div className="mt-1 flex gap-1">
                    <button onClick={() => moveChapter(chapter.id, -1)} disabled={index === 0} className="rounded px-1 text-[10px] text-slate-500 hover:bg-white disabled:opacity-30">↑</button>
                    <button onClick={() => moveChapter(chapter.id, 1)} disabled={index === sorted.length - 1} className="rounded px-1 text-[10px] text-slate-500 hover:bg-white disabled:opacity-30">↓</button>
                    <button onClick={() => removeChapter(chapter.id)} className="ml-auto rounded px-1 text-[10px] text-rose-600 hover:bg-white">Delete</button>
                  </div>
                </div>
              ))}
              {draft.length === 0 && <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No chapters yet. Add one to begin.</p>}
            </div>
          </div>
          <div className="min-h-0 p-3">
            {selected ? (
              <>
                <div className="grid gap-2 sm:grid-cols-[1fr_120px]">
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">Chapter name<input value={selected.name} onChange={(event) => patchSelected({ name: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm font-normal normal-case" /></label>
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">Colour<input type="color" value={selected.color || "#2f6a4e"} onChange={(event) => patchSelected({ color: event.target.value })} className="mt-1 h-9 w-full cursor-pointer rounded-lg border border-slate-300 bg-white p-1" /></label>
                  <label className="sm:col-span-2 text-[10px] font-black uppercase tracking-wider text-slate-500">Description<input value={selected.description ?? ""} onChange={(event) => patchSelected({ description: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm font-normal normal-case" placeholder="Optional short summary" /></label>
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter moments by title, date, exhibit or witness…" className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-2 text-xs" />
                  <span className="text-[10px] font-bold text-slate-500">{selected.momentIds.length} assigned</span>
                </div>
                <div className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-slate-200">
                  {filteredMoments.map((moment) => {
                    const checked = selected.momentIds.includes(moment.id);
                    return (
                      <label key={moment.id} className={`flex cursor-pointer items-start gap-2 border-b border-slate-100 px-2.5 py-2 last:border-0 ${checked ? "bg-violet-50" : "hover:bg-slate-50"}`}>
                        <input type="checkbox" checked={checked} onChange={() => toggleMoment(moment.id)} className="mt-0.5" />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5 text-[10px]"><b className="text-slate-800">{moment.date || "No date"}</b><span className="text-slate-400">·</span><span className="text-slate-500">{moment.exhibitNumber ? `Exhibit ${moment.exhibitNumber}` : "No exhibit"}</span>{moment.featured && <span className="rounded bg-amber-100 px-1 text-amber-800">★ key</span>}</span>
                          <span className="mt-0.5 block truncate text-xs text-slate-700">{moment.title || moment.filePath}</span>
                        </span>
                      </label>
                    );
                  })}
                  {filteredMoments.length === 0 && <p className="p-4 text-center text-xs text-slate-500">No moments match this filter.</p>}
                </div>
              </>
            ) : <div className="flex h-40 items-center justify-center text-sm text-slate-500">Select or add a chapter.</div>}
          </div>
        </div>
        <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3">
          <span className="text-[11px] text-slate-500">{draft.length} chapters · {draft.reduce((total, chapter) => total + chapter.momentIds.length, 0)} assignments</span>
          <div className="flex gap-2"><button onClick={onClose} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700">Cancel</button><button onClick={() => void save()} disabled={busy} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-black text-white">{busy ? "Saving…" : "Save chapters"}</button></div>
        </div>
        {error && <div className="border-t border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-800">{error}</div>}
      </div>
    </div>
  );
}
