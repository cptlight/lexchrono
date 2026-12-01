import { useMemo, useState } from "react";
import type { CaseTimelineGroup, TimelineMoment } from "../types/schema";
import { useCaseStore } from "../store/useCaseStore";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";

interface Props {
  group: CaseTimelineGroup | null;
  groups: CaseTimelineGroup[];
  moments: TimelineMoment[];
  onSave: (name: string, description: string, momentIds: string[], parentId: string | null) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

export function TimelineGroupBuilder({ group, groups, moments, onSave, onDelete, onClose }: Props) {
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [parentId, setParentId] = useState<string>(group?.parentId ?? "");
  const [query, setQuery] = useState("");
  const folderPath = useCaseStore((state) => state.folderPath);
  const textSearch = useDocumentTextSearch(folderPath, query, 200);
  const [selected, setSelected] = useState<Set<string>>(
    new Set(group?.momentIds ?? []),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return moments.filter((moment) =>
      !needle
        ? true
        : [moment.title, moment.date, moment.witness ?? "", moment.exhibitNumber, ...(moment.tags ?? [])]
            .join(" ")
            .toLowerCase()
            .includes(needle) || textSearch.paths.has(normalizeSearchPath(moment.filePath)),
    );
  }, [moments, query, textSearch.paths]);

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const save = async () => {
    if (!name.trim()) {
      setError("Give this timeline a name.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(name.trim(), description.trim(), [...selected], parentId || null);
      onClose();
    } catch (err) {
      setError(String(err));
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-5">
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="border-b border-slate-200 px-5 py-4">
          <h2 className="text-lg font-bold text-slate-900">
            {group ? "Edit timeline" : "New timeline"}
          </h2>
          <p className="text-xs text-slate-500">
            Select the events to include. A named timeline is presented independently from All evidence.
          </p>
        </header>
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-600">
              Name
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Timeline name"
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
                autoFocus
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Description (optional)
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What is this timeline about?"
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </label>
          </div>

          <div className="mt-4 flex items-center gap-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search title, date, witness or extracted text…"
              className="flex-1 rounded-xl border border-slate-300 px-3 py-2 text-sm"
            />
            <button type="button" onClick={() => setSelected(new Set(filtered.map((m) => m.id)))} className="rounded-lg bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700">
              Select shown
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="rounded-lg bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700">
              Clear
            </button>
          </div>

          <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
            <span>{selected.size} moment{selected.size === 1 ? "" : "s"} selected</span>
            <span>{filtered.length} shown</span>
          </div>

          <div className="mt-2 max-h-[42vh] overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
            {filtered.map((moment) => (
              <label key={moment.id} className="flex cursor-pointer items-start gap-3 px-3 py-2 text-xs hover:bg-slate-50">
                <input
                  type="checkbox"
                  checked={selected.has(moment.id)}
                  onChange={() => toggle(moment.id)}
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold text-slate-800">
                    {moment.exhibitNumber ? `Exhibit ${moment.exhibitNumber} · ` : ""}
                    {moment.title || moment.filePath}
                  </span>
                  <span className="block text-[10px] text-slate-500">
                    {moment.date || "No date"}
                    {moment.witness ? ` · witness: ${moment.witness}` : ""}
                    {(moment.tags ?? []).length > 0 ? ` · ${(moment.tags ?? []).join(", ")}` : ""}
                  </span>
                </span>
              </label>
            ))}
            {filtered.length === 0 && <div className="p-6 text-center text-xs text-slate-500">No moments match.</div>}
          </div>
          {error && <div className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
        </div>
        <footer className="flex items-center gap-2 border-t border-slate-200 px-5 py-3">
          {group && onDelete && (
            <button
              type="button"
              onClick={() => void onDelete()}
              className="rounded-xl bg-red-50 px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-100"
            >
              Delete timeline
            </button>
          )}
          <button type="button" onClick={onClose} className="ml-auto rounded-xl px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-100">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="rounded-xl bg-blue-600 px-5 py-2 text-sm font-bold text-white hover:bg-blue-500 disabled:opacity-40"
          >
            {saving ? "Saving…" : group ? "Save timeline" : "Create timeline"}
          </button>
        </footer>
      </div>
    </div>
  );
}
