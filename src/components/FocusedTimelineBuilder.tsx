import { useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useCaseStore } from "../store/useCaseStore";
import { bestEvidenceDate } from "../utils/evidenceDate";
import { newId } from "../utils/uuid";
import type { EvidenceAnalysis, LibraryFile, TimelineMoment } from "../types/schema";
import type { PageId } from "../types/navigation";

interface SearchHit {
  relativePath: string;
  snippet: string;
  score: number;
}

interface FocusedEvent {
  id: string;
  path: string;
  fileName: string;
  title: string;
  date: string;
  dateSource: string;
  confidence: string;
  snippet?: string;
  score: number;
  existingMoment?: TimelineMoment;
  selected: boolean;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "about", "around", "into", "that", "this", "these", "those",
  "events", "event", "timeline", "timelines", "documents", "document", "evidence", "build", "create",
  "show", "make", "between", "before", "after", "during", "related", "concerning", "regarding",
  "all", "any", "who", "what", "when", "where", "which", "person", "people", "case",
]);

const pathKey = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function titleFor(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\w/, (letter) => letter.toUpperCase());
}

function termsFor(input: string): string[] {
  const quoted = [...input.matchAll(/"([^"]+)"/g)].map((match) => match[1].trim());
  const words = input
    .replace(/"[^"]+"/g, " ")
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9'’-]{2,}/g) ?? [];
  return [...new Set([...quoted, ...words.filter((word) => !STOPWORDS.has(word))])].slice(0, 10);
}

function sortEvents(a: FocusedEvent, b: FocusedEvent): number {
  return a.date.localeCompare(b.date) || a.title.localeCompare(b.title);
}

function timelineType(value: string | undefined): TimelineMoment["fileType"] {
  switch (value) {
    case "pdf": case "image": case "video": case "audio": case "document":
    case "spreadsheet": case "email": case "html": case "text":
      return value;
    case "transcript":
      return "text";
    default:
      return "other";
  }
}

export function FocusedTimelineBuilder({
  onNavigate,
  onCreated,
}: {
  onNavigate: (page: PageId) => void;
  onCreated?: (timelineName: string) => void;
}) {
  const { folderPath, caseData, patchCase, createCaseTimeline, myRole } = useCaseStore();
  const readOnly = myRole === "viewer";
  const library = useMemo(() => caseData?.library ?? [], [caseData?.library]);
  const moments = useMemo(() => caseData?.moments ?? [], [caseData?.moments]);
  const [focus, setFocus] = useState("");
  const [witness, setWitness] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [timelineName, setTimelineName] = useState("");
  const [events, setEvents] = useState<FocusedEvent[]>([]);
  const [building, setBuilding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [created, setCreated] = useState(false);
  const creatingRef = useRef(false);

  const build = async () => {
    if (!folderPath || building || readOnly) return;
    const terms = termsFor(focus);
    if (terms.length === 0) {
      setError("Describe the timeline focus — a person, issue, event, allegation or period.");
      return;
    }
    setBuilding(true);
    setError(null);
    setNotice(null);
    setEvents([]);
    setCreated(false);
    try {
      const hitMap = new Map<string, { score: number; snippets: string[] }>();
      let textIndexHits = 0;
      for (const term of terms) {
        try {
          const hits = await invoke<SearchHit[]>("search_library", {
            folderPath,
            query: term,
            limit: 100,
          });
          for (const hit of Array.isArray(hits) ? hits : []) {
            const key = pathKey(hit.relativePath);
            const entry = hitMap.get(key) ?? { score: 0, snippets: [] };
            entry.score += hit.score;
            if (hit.snippet && entry.snippets.length < 2) entry.snippets.push(hit.snippet);
            hitMap.set(key, entry);
            textIndexHits += 1;
          }
        } catch {
          /* search is best-effort; metadata matching still works */
        }
      }

      const exactName = timelineName.trim() || focus.trim();
      const needleTerms = terms.map((term) => term.toLowerCase());
      const witnessNeedle = witness.trim().toLowerCase();
      const existingByPath = new Map(moments.map((moment) => [pathKey(moment.filePath), moment]));
      const candidates = new Map<string, { file: LibraryFile; score: number; snippets: string[] }>();

      for (const file of library) {
        if (file.missing) continue;
        if (witnessNeedle && !(file.witness ?? "").toLowerCase().includes(witnessNeedle)) continue;
        const key = pathKey(file.relativePath);
        const metadata = [
          file.fileName,
          file.relativePath,
          file.witness ?? "",
          file.notes ?? "",
          ...(file.tags ?? []),
        ].join(" ").toLowerCase();
        let metadataScore = 0;
        for (const term of needleTerms) {
          if (metadata.includes(term)) metadataScore += 6;
        }
        const hit = hitMap.get(key);
        if (!hit && metadataScore === 0) continue;
        candidates.set(key, {
          file,
          score: (hit?.score ?? 0) + metadataScore,
          snippets: hit?.snippets ?? [],
        });
      }

      if (candidates.size === 0) {
        setError("No evidence matched that focus. Try fewer words, a witness name, a tag, a year, or index the case text first.");
        return;
      }

      const needAnalysis = [...candidates.values()]
        .filter(({ file }) => !file.analysis)
        .map(({ file }) => file.relativePath)
        .slice(0, 120);
      const analyses = new Map<string, EvidenceAnalysis>();
      for (let index = 0; index < needAnalysis.length; index += 40) {
        const chunk = needAnalysis.slice(index, index + 40);
        try {
          const results = await invoke<EvidenceAnalysis[]>("analyze_evidence", {
            folderPath,
            filesJson: JSON.stringify(chunk),
            maxFiles: null,
          });
          for (const analysis of Array.isArray(results) ? results : []) {
            if (analysis.relativePath) analyses.set(pathKey(analysis.relativePath), analysis);
          }
        } catch {
          /* per-chunk failure is reported below for affected documents */
        }
      }
      if (analyses.size > 0) {
        await patchCase((current) => ({
          ...current,
          library: (current.library ?? []).map((file) => {
            const analysis = analyses.get(pathKey(file.relativePath));
            return analysis ? { ...file, analysis } : file;
          }),
        }));
      }

      const nextEvents: FocusedEvent[] = [];
      for (const [key, candidate] of candidates) {
        const { file, score, snippets } = candidate;
        const existing = existingByPath.get(key);
        const analysis = analyses.get(key) ?? file.analysis;
        const best = bestEvidenceDate(analysis);
        const date = existing?.dateManual ? existing.date : best?.date ?? existing?.date;
        if (!date) continue;
        if (fromDate && date < fromDate) continue;
        if (toDate && date > toDate) continue;
        nextEvents.push({
          id: `focus-${key}`,
          path: file.relativePath,
          fileName: file.fileName,
          title: existing?.title || titleFor(file.fileName),
          date,
          dateSource: existing?.dateManual ? "Manual timeline date" : best?.source ?? "Existing timeline date",
          confidence: existing?.dateManual ? "highest" : best?.confidence ?? "lowest",
          snippet: snippets[0],
          score,
          existingMoment: existing,
          selected: true,
        });
      }
      nextEvents.sort(sortEvents);
      setEvents(nextEvents);
      setTimelineName(exactName);
      if (nextEvents.length === 0) {
        setError("Matching evidence was found, but none had usable dates in that range. Widen the range or run Analyze dates & metadata.");
      } else {
        setNotice(
          `${nextEvents.length} event${nextEvents.length === 1 ? "" : "s"} matched “${focus.trim()}”` +
            (textIndexHits === 0 ? " from metadata only. Run Index all for full-text matching." : "."),
        );
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBuilding(false);
    }
  };

  const toggle = (id: string) => {
    setEvents((current) => current.map((event) => (event.id === id ? { ...event, selected: !event.selected } : event)));
  };

  const create = async () => {
    if (!folderPath || readOnly || created || creatingRef.current) return;
    const selected = events.filter((event) => event.selected);
    if (selected.length === 0) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const currentMoments = useCaseStore.getState().caseData?.moments ?? moments;
      const currentByPath = new Map(currentMoments.map((moment) => [pathKey(moment.filePath), moment]));
      const newMoments: TimelineMoment[] = [];
      const ids: string[] = [];
      const approvedByPath = new Map<string, TimelineMoment>();
      for (const event of selected) {
        const alreadyOnTimeline = event.existingMoment ?? currentByPath.get(pathKey(event.path));
        if (alreadyOnTimeline) {
          ids.push(alreadyOnTimeline.id);
          approvedByPath.set(pathKey(event.path), alreadyOnTimeline);
          continue;
        }
        const file = library.find((item) => pathKey(item.relativePath) === pathKey(event.path));
        const moment: TimelineMoment = {
          id: newId(),
          exhibitNumber: file?.exhibitNumber?.trim() ?? "",
          date: event.date,
          title: event.title,
          filePath: event.path,
          fileType: timelineType(file?.fileType),
          sticker: "none",
          highlights: [],
          summary: file?.notes?.trim() || event.snippet || undefined,
          tags: (file?.tags ?? []).length > 0 ? [...(file?.tags ?? [])] : undefined,
          witness: file?.witness,
          exhibitStatus: file?.exhibitStatus ?? "none",
        };
        newMoments.push(moment);
        ids.push(moment.id);
        approvedByPath.set(pathKey(event.path), moment);
      }
      if (newMoments.length > 0) {
        await patchCase(
          (current) => ({
            ...current,
            moments: [...current.moments, ...newMoments].sort(
              (a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title),
            ),
          }),
          { activity: { action: "autopilot:focused-moments", detail: `${newMoments.length} events for ${timelineName || focus}` } },
        );
      }
      const name = timelineName.trim() || focus.trim() || "Focused timeline";
      const id = await createCaseTimeline(
        name,
        [...new Set(ids)],
        `Focused timeline built around: ${focus.trim()}`,
      );
      setCreated(true);
      setEvents((current) =>
        current.map((event) =>
          event.selected
            ? { ...event, existingMoment: approvedByPath.get(pathKey(event.path)) }
            : event,
        ),
      );
      setNotice(`Created “${name}” with ${ids.length} event${ids.length === 1 ? "" : "s"}. Open Timeline and select it to review and present.`);
      onCreated?.(name);
      void id;
    } catch (err) {
      setError(String(err));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const selectedCount = events.filter((event) => event.selected).length;

  return (
    <section className="rounded-3xl border border-violet-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[0.2em] text-violet-600">Build a timeline around what matters</div>
          <h2 className="mt-1 text-xl font-black text-slate-900">What should this timeline be about?</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Describe a witness, issue, event, allegation or period. LexChrono searches the case text and metadata, finds the evidence, dates it and builds a focused timeline proposal. Nothing is added until you create it.
          </p>
        </div>
        <button type="button" onClick={() => onNavigate("documents")} className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-[11px] font-bold text-slate-600">Open Documents</button>
      </div>

      <div className="mt-4 grid gap-3 lg:grid-cols-[1fr_170px_170px_180px]">
        <label className="text-xs font-semibold text-slate-600">
          Focus
          <input
            value={focus}
            onChange={(event) => setFocus(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void build(); }}
            placeholder="Describe what this timeline should cover"
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-medium text-slate-900"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Witness contains <span className="font-normal text-slate-400">(optional)</span>
          <input value={witness} onChange={(event) => setWitness(event.target.value)} placeholder="Witness name" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm" />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          From <span className="font-normal text-slate-400">(optional)</span>
          <input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm" />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          To <span className="font-normal text-slate-400">(optional)</span>
          <input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm" />
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void build()}
          disabled={building || readOnly || !focus.trim()}
          className="rounded-xl bg-violet-600 px-5 py-2.5 text-sm font-black text-white hover:bg-violet-500 disabled:opacity-40"
        >
          {building ? "Finding evidence & building…" : "Build focused timeline"}
        </button>
        <span className="text-[11px] text-slate-500">Searches indexed document text plus filenames, tags, witness and notes. Manual dates always win.</span>
      </div>

      {error && <div className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
      {notice && <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}

      {events.length > 0 && (
        <div className="mt-5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-slate-900">Proposed timeline</h3>
            <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-bold text-violet-800">{events.length} matching events</span>
            <span className="text-[11px] text-slate-500">{selectedCount} selected</span>
            <button type="button" onClick={() => setEvents((current) => current.map((event) => ({ ...event, selected: true })))} className="ml-auto text-[11px] font-bold text-blue-700">Select all</button>
            <button type="button" onClick={() => setEvents((current) => current.map((event) => ({ ...event, selected: false })))} className="text-[11px] font-bold text-slate-500">Clear</button>
          </div>

          <div className="mt-2 max-h-[42vh] overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
            {events.map((event) => (
              <label key={event.id} className="flex cursor-pointer gap-3 px-3 py-2.5 hover:bg-slate-50">
                <input type="checkbox" checked={event.selected} onChange={() => toggle(event.id)} className="mt-1" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-slate-900">{event.title}</span>
                    {event.existingMoment && <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[9px] font-bold text-blue-800">already on timeline</span>}
                    {event.confidence === "highest" && <span className="rounded-full bg-red-100 px-2 py-0.5 text-[9px] font-bold text-red-800">manual date</span>}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">{event.date} · {event.dateSource} · {event.confidence}</div>
                  {event.snippet && <div className="mt-1 line-clamp-2 rounded bg-slate-50 px-2 py-1 text-[10px] text-slate-500">{event.snippet}</div>}
                  <div className="mt-0.5 truncate font-mono text-[9px] text-slate-400">{event.path}</div>
                </div>
              </label>
            ))}
          </div>

          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="min-w-[220px] flex-1 text-xs font-semibold text-slate-600">
              Timeline name
              <input value={timelineName} onChange={(event) => setTimelineName(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-semibold" />
            </label>
            <button type="button" onClick={() => void create()} disabled={creating || created || readOnly || selectedCount === 0} className="rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-bold text-white disabled:opacity-40">
              {created ? "Timeline created" : creating ? "Creating…" : `Create timeline (${selectedCount})`}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
