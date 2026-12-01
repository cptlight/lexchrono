import { useEffect, useMemo, useRef, useState } from "react";
import { useCaseStore } from "../store/useCaseStore";
import type { LibraryFile, TimelineMoment } from "../types/schema";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";
import { effectiveTimelineMomentIds } from "../utils/timelines";

interface Props {
  activeMomentId: string | null;
  onSelect: (momentId: string) => void;
  className?: string;
}

const PAGE_SIZE = 300;
const LOAD_MORE_SIZE = 200;
const LOAD_MORE_THRESHOLD_PX = 600;

const TYPE_META: Record<string, { icon: string; label: string }> = {
  pdf: { icon: "📄", label: "PDF" },
  image: { icon: "🖼️", label: "IMG" },
  video: { icon: "🎬", label: "VID" },
  audio: { icon: "🎧", label: "AUD" },
  document: { icon: "📝", label: "DOC" },
  spreadsheet: { icon: "📊", label: "XLS" },
  email: { icon: "✉️", label: "EML" },
  text: { icon: "📃", label: "TXT" },
  html: { icon: "🌐", label: "WEB" },
  other: { icon: "📎", label: "FILE" },
};

function typeMeta(fileType: string): { icon: string; label: string } {
  return TYPE_META[fileType] ?? { icon: "📎", label: fileType.slice(0, 3).toUpperCase() };
}

/** Normalise paths so library metadata matches moments regardless of separators. */
function normalizeKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function formatRowDate(date: string): string {
  if (!date) return "No date";
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  try {
    return parsed.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return date;
  }
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function formatGroupLabel(group: string): string {
  if (!group) return "No date";
  const [year, month] = group.split("-");
  const index = Number(month) - 1;
  if (year && index >= 0 && index < 12) return `${MONTH_NAMES[index]} ${year}`;
  return group;
}

type BrowserRow =
  | { key: string; kind: "header"; label: string }
  | {
      key: string;
      kind: "row";
      moment: TimelineMoment;
      flagged: boolean;
      flagReason: string;
    };

/**
 * PowerPoint-style chronology browser for the Present page: every exhibit in
 * chronological order while the enlarged active document stays in the preview.
 * Only clicks select; scrolling this panel never changes the displayed exhibit.
 */
export function TimelineBrowser({ activeMomentId, onSelect, className = "" }: Props) {
  const allMoments = useCaseStore((state) => state.caseData?.moments);
  const library = useCaseStore((state) => state.caseData?.library);
  const timelines = useCaseStore((state) => state.caseData?.timelines);
  const presentationTimelineId = useCaseStore((state) => state.courtroom.timelineId);
  const folderPath = useCaseStore((state) => state.folderPath);
  const moments = useMemo(() => {
    const group = timelines?.find((item) => item.id === presentationTimelineId);
    if (!group) return allMoments;
    const ids = new Set(effectiveTimelineMomentIds(timelines, group));
    return (allMoments ?? []).filter((moment) => ids.has(moment.id));
  }, [allMoments, timelines, presentationTimelineId]);

  const [query, setQuery] = useState("");
  const textSearch = useDocumentTextSearch(folderPath, query, 100);
  const [dateIssuesOnly, setDateIssuesOnly] = useState(false);
  const [keyOnly, setKeyOnly] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const listRef = useRef<HTMLDivElement>(null);
  const lastActivatedRef = useRef<string | null>(null);

  const libraryByPath = useMemo(() => {
    const map = new Map<string, LibraryFile>();
    for (const file of library ?? []) map.set(normalizeKey(file.relativePath), file);
    return map;
  }, [library]);

  const sortedMoments = useMemo(() => {
    const list = [...(moments ?? [])];
    list.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.exhibitNumber.localeCompare(b.exhibitNumber, undefined, { numeric: true }),
    );
    return list;
  }, [moments]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sortedMoments.filter((moment) => {
      if (keyOnly && !moment.featured) return false;
      if (dateIssuesOnly) {
        const file = libraryByPath.get(normalizeKey(moment.filePath));
        if (!file?.analysis?.redFlag) return false;
      }
      if (!needle) return true;
      const metadata = (
        moment.exhibitNumber.toLowerCase().includes(needle) ||
        moment.date.toLowerCase().includes(needle) ||
        moment.title.toLowerCase().includes(needle) ||
        moment.filePath.toLowerCase().includes(needle)
      );
      return metadata || textSearch.paths.has(normalizeSearchPath(moment.filePath));
    });
  }, [sortedMoments, dateIssuesOnly, keyOnly, query, libraryByPath, textSearch.paths]);

  const featuredCount = sortedMoments.filter((moment) => moment.featured).length;

  // Restart paging whenever the visible set changes.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [query, dateIssuesOnly, keyOnly]);

  const shown = filtered.slice(0, visibleCount);

  const rows = useMemo<BrowserRow[]>(() => {
    const entries: BrowserRow[] = [];
    let group = "";
    for (const moment of shown) {
      const monthKey = moment.date ? moment.date.slice(0, 7) : "";
      if (monthKey !== group) {
        group = monthKey;
        entries.push({
          key: `header-${monthKey || "undated"}-${moment.id}`,
          kind: "header",
          label: formatGroupLabel(monthKey),
        });
      }
      const analysis = libraryByPath.get(normalizeKey(moment.filePath))?.analysis;
      entries.push({
        key: moment.id,
        kind: "row",
        moment,
        flagged: analysis?.redFlag === true,
        flagReason: analysis?.flags?.length ? analysis.flags.join(" · ") : "Date issue flagged",
      });
    }
    return entries;
  }, [shown, libraryByPath]);

  // A changed filter/search should re-reveal the active exhibit.
  useEffect(() => {
    lastActivatedRef.current = null;
  }, [filtered]);

  // Keep the active exhibit visible when it changes (next/prev, jump, click).
  useEffect(() => {
    if (!activeMomentId) return;
    const index = filtered.findIndex((moment) => moment.id === activeMomentId);
    if (index < 0) return;

    if (index >= visibleCount) {
      setVisibleCount(Math.min(filtered.length, Math.max(PAGE_SIZE, index + 50)));
      return;
    }

    if (lastActivatedRef.current === activeMomentId) return;
    lastActivatedRef.current = activeMomentId;

    const container = listRef.current;
    if (!container) return;
    const selector = `[data-moment-id="${activeMomentId.replace(/"/g, '\\"')}"]`;
    const element = container.querySelector<HTMLElement>(selector);
    if (element) element.scrollIntoView({ block: "nearest" });
  }, [activeMomentId, filtered, visibleCount]);

  const onScroll = (): void => {
    const element = listRef.current;
    if (!element) return;
    if (visibleCount >= filtered.length) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < LOAD_MORE_THRESHOLD_PX) {
      setVisibleCount((count) => Math.min(filtered.length, count + LOAD_MORE_SIZE));
    }
  };

  const totalLabel = `${filtered.length.toLocaleString()} ${filtered.length === 1 ? "exhibit" : "exhibits"}`;
  const headerCount =
    filtered.length === sortedMoments.length
      ? totalLabel
      : `${totalLabel} of ${sortedMoments.length.toLocaleString()}`;

  return (
    <section
      data-timeline-panel="true"
      className={`flex h-full min-h-0 flex-col border-r border-slate-800 bg-slate-950 text-slate-100 ${className}`}
      aria-label="Timeline of all exhibits"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-800 px-3 py-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
          All exhibits
        </span>
        <span
          className="ml-auto rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-300"
          title="Exhibits shown / total in the chronology"
        >
          {headerCount}
        </span>
      </div>

      <div className="shrink-0 border-b border-slate-800 px-3 py-2">
        <div className="relative">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search exhibits and extracted text…"
            aria-label="Search exhibits by title, date, exhibit number or file"
            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              title="Clear search"
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1 text-xs text-slate-400 hover:text-white"
            >
              ✕
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDateIssuesOnly((value) => !value)}
          aria-pressed={dateIssuesOnly}
          className={`mt-2 flex w-full items-center justify-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold transition ${
            dateIssuesOnly
              ? "bg-slate-100 text-slate-900 hover:bg-white"
              : "bg-slate-800 text-slate-300 hover:bg-slate-700"
          }`}
          title="Only show exhibits whose document date and metadata disagree (from Documents analysis)"
        >
          ⚠ Date issues only
        </button>
        <button
          type="button"
          onClick={() => setKeyOnly((value) => !value)}
          aria-pressed={keyOnly}
          className={`mt-1 flex w-full items-center justify-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold transition ${
            keyOnly
              ? "bg-slate-100 text-slate-900 hover:bg-white"
              : "bg-slate-800 text-slate-300 hover:bg-slate-700"
          }`}
          title="Only show events you have starred as key events on the Timeline page"
        >
          ★ Key events only{featuredCount > 0 ? ` (${featuredCount})` : ""}
        </button>
      </div>

      <div
        ref={listRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1"
      >
        {sortedMoments.length === 0 && (
          <div className="px-2 py-8 text-center text-xs text-slate-500">
            No exhibits in this case yet.
          </div>
        )}

        {sortedMoments.length > 0 && filtered.length === 0 && (
          <div className="px-2 py-8 text-center text-xs text-slate-500">
            {dateIssuesOnly
              ? "No exhibits with date issues yet. Analyze documents in the Documents page to populate this filter."
              : "No exhibits match this search."}
          </div>
        )}

        {rows.map((row) => {
          if (row.kind === "header") {
            return (
              <div
                key={row.key}
                className="sticky top-0 z-10 bg-slate-950/95 px-1 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500"
              >
                {row.label}
              </div>
            );
          }

          const moment = row.moment;
          const meta = typeMeta(moment.fileType);
          const isActive = moment.id === activeMomentId;

          return (
            <button
              key={row.key}
              type="button"
              data-moment-id={moment.id}
              onClick={() => onSelect(moment.id)}
              aria-current={isActive ? "true" : undefined}
              title={`Exhibit ${moment.exhibitNumber || "—"} — ${moment.title || moment.filePath}${
                row.flagged ? ` (⚠ ${row.flagReason})` : ""
              }`}
              className={`mb-1 w-full rounded-lg border-l-4 px-2 py-1.5 text-left transition ${
                isActive
                  ? "border-slate-400 bg-slate-800 text-white ring-1 ring-slate-500/40"
                  : "border-transparent text-slate-200 hover:bg-slate-800/80"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`truncate text-[11px] font-bold ${
                    isActive ? "text-slate-100" : "text-slate-400"
                  }`}
                >
                  Ex. {moment.exhibitNumber || "—"}
                </span>
                <span className="shrink-0 text-[10px] text-slate-400">{formatRowDate(moment.date)}</span>
              </div>
              <div className="mt-0.5 line-clamp-2 text-xs font-semibold leading-snug">
                {moment.title || moment.filePath}
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-slate-300">
                  {meta.icon} {meta.label}
                </span>
                {moment.featured && (
                  <span
                    className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-900"
                    title="Key event"
                  >
                    ★ KEY
                  </span>
                )}
                {(moment.annotations?.length ?? 0) > 0 && (
                  <span
                    className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-300"
                    title={`${moment.annotations?.length ?? 0} saved highlight(s)`}
                  >
                    ✍ {moment.annotations?.length}
                  </span>
                )}
                {row.flagged && (
                  <span
                    className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-300"
                    title={row.flagReason}
                  >
                    ⚠
                  </span>
                )}
                {isActive && (
                  <span className="ml-auto text-[9px] font-bold uppercase tracking-wide text-slate-400">
                    Showing
                  </span>
                )}
              </div>
            </button>
          );
        })}

        {visibleCount < filtered.length && (
          <div className="py-2 text-center text-[10px] text-slate-500">
            Showing {shown.length.toLocaleString()} of {filtered.length.toLocaleString()} — scroll for more
          </div>
        )}
      </div>
    </section>
  );
}
