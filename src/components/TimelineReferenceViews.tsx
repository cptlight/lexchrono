import { useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { CaseChapter, CaseTimelineGroup, TimelineMoment } from "../types/schema";
import { effectiveTimelineMomentIds, timelineDepth, timelineDescendants } from "../utils/timelines";

const CREAM = "#faf8f5";
const CARD = "#fffdfa";
const INK = "#151c28";
const MUTED = "#67707d";
const BORDER = "#dde3e1";
const GREEN = "#2f6b4f";

const CHAPTER_COLOURS = [
  { accent: "#2f6a4e", tint: "rgba(47,106,78,0.035)", border: "rgba(47,106,78,0.26)", edge: "rgba(47,106,78,0.14)" },
  { accent: "#2362a9", tint: "rgba(35,98,169,0.035)", border: "rgba(35,98,169,0.26)", edge: "rgba(35,98,169,0.14)" },
  { accent: "#9d5bc2", tint: "rgba(157,91,194,0.035)", border: "rgba(157,91,194,0.26)", edge: "rgba(157,91,194,0.14)" },
  { accent: "#e2442c", tint: "rgba(226,68,44,0.035)", border: "rgba(226,68,44,0.26)", edge: "rgba(226,68,44,0.14)" },
  { accent: "#a77a11", tint: "rgba(167,122,17,0.045)", border: "rgba(167,122,17,0.28)", edge: "rgba(167,122,17,0.14)" },
];

type Size = "XS" | "S" | "M" | "L";
type Photos = "none" | "thumb" | "cover";
type TextSize = "title" | "summary" | "full";
type GroupBy = "none" | "chapter" | "category" | "time";
type ColourBy = "category" | "chapter" | "none";

export interface DisplaySettings {
  size: Size;
  photos: Photos;
  text: TextSize;
  groupBy: GroupBy;
  colourBy: ColourBy;
}

export interface RiverViewSettings extends DisplaySettings {
  groups: "auto" | "side" | "sequence";
  scale: "proportional" | "condensed" | "equal";
  spacing: number;
  sides: "both" | "one";
  width: "narrow" | "standard" | "wide";
  rail: boolean;
  reveal: boolean;
}

export interface RibbonViewSettings extends DisplaySettings {
  groups: "auto" | "side" | "sequence";
  scale: "proportional" | "condensed" | "equal";
  rows: 1 | 2 | 3 | "all";
  cluster: "auto" | "disabled";
  overview: boolean;
}

export interface ReferenceSettings {
  river: RiverViewSettings;
  ribbon: RibbonViewSettings;
}

export const DEFAULT_REFERENCE_SETTINGS: ReferenceSettings = {
  river: {
    size: "M",
    photos: "none",
    text: "full",
    groupBy: "chapter",
    colourBy: "chapter",
    groups: "auto",
    scale: "equal",
    spacing: 50,
    sides: "both",
    width: "wide",
    rail: true,
    reveal: true,
  },
  ribbon: {
    size: "S",
    photos: "cover",
    text: "title",
    groupBy: "chapter",
    colourBy: "chapter",
    groups: "auto",
    scale: "proportional",
    rows: "all",
    cluster: "auto",
    overview: true,
  },
};

const SIZE_SCALE: Record<Size, number> = { XS: 0.84, S: 0.92, M: 1, L: 1.08 };

function groupKey(moment: TimelineMoment, by: GroupBy): string {
  if (by === "time") return moment.date.slice(0, 4) || "Undated";
  if (by === "category") return moment.tags?.[0] || moment.fileType || "Evidence";
  if (by === "chapter") {
    const year = moment.date.slice(0, 4) || "Undated";
    return `Chapter ${year}`;
  }
  return "All events";
}

function grouped(moments: TimelineMoment[], by: GroupBy, chapters?: CaseChapter[]): Array<{ key: string; moments: TimelineMoment[] }> {
  if (by === "none") return [{ key: "", moments }];
  const map = new Map<string, TimelineMoment[]>();
  const chapterByMoment = new Map<string, CaseChapter>();
  for (const chapter of chapters ?? []) {
    for (const momentId of chapter.momentIds) chapterByMoment.set(momentId, chapter);
  }
  for (const moment of moments) {
    const chapter = by === "chapter" ? chapterByMoment.get(moment.id) : undefined;
    const key = chapter?.name ?? groupKey(moment, by);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(moment);
  }
  return Array.from(map.entries()).map(([key, list]) => ({ key, moments: list }));
}

function dateRange(moments: TimelineMoment[]): string {
  const dates = moments.map((moment) => moment.date).filter(Boolean).sort();
  if (dates.length === 0) return "No dates";
  return dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} – ${dates[dates.length - 1]}`;
}

function kicker(moment: TimelineMoment): string {
  return [moment.date, moment.tags?.[0] || moment.fileType].filter(Boolean).join(" · ").toUpperCase();
}

function photoUrl(folderPath: string | null, moment: TimelineMoment): string | null {
  if (!folderPath || moment.fileType !== "image") return null;
  return convertFileSrc(
    `${folderPath.replace(/[\\/]+$/, "")}/${moment.filePath.replace(/^[\\/]+/, "")}`,
  );
}

interface CommonProps {
  moments: TimelineMoment[];
  folderPath: string | null;
  readOnly: boolean;
  onOpen: (moment: TimelineMoment) => void;
  onToggleFeatured: (moment: TimelineMoment) => void;
  annotationCount: (moment: TimelineMoment) => number;
  redFlag: (moment: TimelineMoment) => boolean;
  remaining?: number;
  onShowMore?: () => void;
}

function LoadMore({ remaining, onShowMore }: { remaining?: number; onShowMore?: () => void }) {
  if (!onShowMore || !remaining || remaining <= 0) return null;
  return (
    <div className="pb-8 text-center">
      <button
        type="button"
        onClick={onShowMore}
        className="rounded-full border border-[#dde3e1] bg-[#fffdfa] px-4 py-2 text-[12px] font-semibold text-[#2f6b4f] hover:bg-white"
      >
        Load {Math.min(200, remaining)} more · {remaining.toLocaleString()} remaining
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* River                                                               */
/* ------------------------------------------------------------------ */

export function RiverReference({ moments, settings, ...common }: CommonProps & { settings: RiverViewSettings }) {
  const groups = useMemo(() => grouped(moments, settings.groupBy), [moments, settings.groupBy]);
  const maxWidth = settings.width === "wide" ? 480 : settings.width === "standard" ? 430 : 380;
  const gap = Math.round(36 + settings.spacing * 0.9);
  const showRail = settings.rail;
  let colourIndex = 0;

  return (
    <div style={{ background: CREAM, color: INK, fontFamily: "LexInter, Inter, system-ui, sans-serif" }}>
      <div className="mx-auto w-full max-w-[1180px] px-8 pb-16 pt-8">
        {groups.map((group) => {
          const colour = CHAPTER_COLOURS[colourIndex++ % CHAPTER_COLOURS.length];
          return (
            <section key={group.key} className="relative">
              <div className="relative mb-7 flex flex-col items-center">
                {showRail && (
                  <div
                    className="absolute left-1/2 top-0 h-full w-px -translate-x-1/2"
                    style={{ background: "rgba(47,107,79,0.32)" }}
                    aria-hidden="true"
                  />
                )}
                <div
                  className="relative z-10 flex items-center gap-2 rounded-full border bg-[#faf8f5] px-3 py-1.5 text-[12px] font-semibold"
                  style={{ borderColor: BORDER, color: GREEN, fontFamily: "LexMerriweather, Georgia, serif", fontSize: 15 }}
                >
                  <span className="text-[10px]">⌄</span>
                  {group.key || "Timeline"}
                  <span className="font-sans text-[11px] font-normal text-[#67707d]">
                    {group.moments.length} event{group.moments.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="relative z-10 mt-1 text-[11px] tracking-wide text-[#7b8490]">
                  {group.moments.length} events · {dateRange(group.moments)}
                </div>
              </div>

              <div className="relative">
                {showRail && (
                  <div
                    className="absolute left-1/2 top-0 bottom-0 w-px -translate-x-1/2"
                    style={{ background: "rgba(47,107,79,0.34)" }}
                    aria-hidden="true"
                  />
                )}
                {group.moments.map((moment, index) => {
                  const onRight = settings.sides === "both" && index % 2 === 1;
                  return (
                    <div
                      key={moment.id}
                      className={`relative flex ${onRight ? "justify-start pl-[52%]" : "justify-end pr-[52%]"}`}
                      style={{ marginBottom: gap }}
                    >
                      {showRail && (
                        <span
                          className="absolute left-1/2 top-1/2 z-10 h-[11px] w-[11px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-[#faf8f5]"
                          style={{ borderColor: GREEN }}
                          aria-hidden="true"
                        />
                      )}
                      <div
                        className="relative z-10 w-full cursor-pointer"
                        style={{
                          maxWidth,
                          opacity: 1,
                          transform: "none",
                          transition: settings.reveal ? "opacity .4s, transform .4s" : undefined,
                        }}
                        onClick={() => common.onOpen(moment)}
                      >
                        {!common.readOnly && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              common.onToggleFeatured(moment);
                            }}
                            className="absolute right-2 top-2 z-20 rounded-full px-2 py-1 text-base leading-none"
                            style={{ background: moment.featured ? "#fef3c7" : "rgba(250,248,245,.9)", color: moment.featured ? "#b45309" : "#aab2bd" }}
                            title={moment.featured ? "Remove from key events" : "Mark as key event"}
                          >
                            {moment.featured ? "★" : "☆"}
                          </button>
                        )}
                        <div
                          className="overflow-hidden rounded-2xl border transition-all duration-200 hover:-translate-y-px"
                          style={{
                            background: CARD,
                            borderColor: BORDER,
                            boxShadow: "0 12px 32px -18px rgba(21,28,40,.20)",
                          }}
                        >
                          <div className="px-6 pb-5 pt-5" style={{ fontSize: 16 * SIZE_SCALE[settings.size] }}>
                            <div
                              className="mb-[5px] text-[11px] font-semibold uppercase tracking-[0.15em]"
                              style={{ color: colour.accent }}
                            >
                              {kicker(moment)}
                            </div>
                            <h3
                              className="mb-[7px] font-bold leading-[1.18]"
                              style={{
                                fontFamily: "LexMerriweather, Georgia, serif",
                                fontSize: 25 * SIZE_SCALE[settings.size],
                              }}
                            >
                              {moment.title || moment.filePath}
                            </h3>
                            {settings.text !== "title" && (
                              <p
                                className="leading-[1.65]"
                                style={{ color: MUTED, fontSize: 15 * SIZE_SCALE[settings.size] }}
                              >
                                {settings.text === "full"
                                  ? moment.summary || moment.presenterNotes || moment.filePath
                                  : (moment.summary || moment.filePath || "").slice(0, 180)}
                              </p>
                            )}
                            <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t pt-3.5 text-[11px] text-[#6b7480]" style={{ borderColor: "#e9eeec" }}>
                              <span className="uppercase tracking-wide">{moment.fileType}</span>
                              <span className="truncate" title={moment.filePath}>{moment.filePath}</span>
                              {common.annotationCount(moment) > 0 && (
                                <span className="font-semibold" style={{ color: "#7c3aed" }}>✍ {common.annotationCount(moment)}</span>
                              )}
                              {common.redFlag(moment) && <span className="font-semibold text-red-700">⚠ date issue</span>}
                              {moment.featured && <span className="font-semibold" style={{ color: "#a16207" }}>★ key</span>}
                            </div>
                            {(moment.tags ?? []).length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {(moment.tags ?? []).slice(0, 4).map((tag) => (
                                  <span key={tag} className="rounded-full border px-2 py-0.5 text-[10px]" style={{ borderColor: BORDER, color: MUTED }}>{tag}</span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                      {showRail && (
                        <div
                          className={`pointer-events-none absolute top-1/2 h-px w-[3.2%] ${onRight ? "left-[50%]" : "right-[50%]"}`}
                          style={{ background: "rgba(47,107,79,0.4)" }}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
        <LoadMore remaining={common.remaining} onShowMore={common.onShowMore} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Ribbon                                                              */
/* ------------------------------------------------------------------ */

type RibbonExtras = {
  chapters?: CaseChapter[];
  timelines?: CaseTimelineGroup[];
  activeTimelineId?: string | null;
  onSelectTimeline?: (id: string) => void;
  onTagPeriod?: (name: string, momentIds: string[]) => Promise<void>;
  onCreateChild?: (name: string, momentIds: string[]) => Promise<void>;
};

const CHILD_COLOURS = ["#2362a9", "#9d5bc2", "#a77a11", "#e2442c", "#0f766e", "#be185d", "#4f46e5", "#2f6a4e"];

function ribbonDate(moment: TimelineMoment): string {
  return moment.date && Number.isFinite(Date.parse(`${moment.date}T00:00:00`)) ? moment.date : "";
}

function ribbonPercent(date: string, min: string, max: string): number {
  if (!date || !min || !max) return 0;
  const t = Date.parse(`${date}T00:00:00`);
  const a = Date.parse(`${min}T00:00:00`);
  const b = Date.parse(`${max}T00:00:00`);
  if (!Number.isFinite(t) || !Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.max(0, Math.min(100, ((t - a) / (b - a)) * 100));
}

function childTimelines(timelines: CaseTimelineGroup[] | undefined, activeTimelineId: string | null | undefined): CaseTimelineGroup[] {
  // Under "All evidence" show every custom timeline, including children, so a
  // nested hierarchy is never invisible. When a parent is selected, show its
  // direct children beneath it.
  return activeTimelineId
    ? (timelines ?? []).filter((group) => (group.parentId ?? null) === activeTimelineId)
    : (timelines ?? []);
}

function childMoments(group: CaseTimelineGroup, moments: TimelineMoment[], timelines: CaseTimelineGroup[] | undefined): TimelineMoment[] {
  const ids = new Set(effectiveTimelineMomentIds(timelines, group));
  return moments.filter((moment) => ids.has(moment.id));
}

function formatRange(moments: TimelineMoment[]): string {
  const dates = moments.map((moment) => ribbonDate(moment)).filter(Boolean).sort();
  if (dates.length === 0) return "No dated events";
  return dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} → ${dates[dates.length - 1]}`;
}

function TemplateEvent({ moment, colour, onOpen }: { moment: TimelineMoment; colour: string; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="flex w-full items-start gap-2 rounded border border-[#eee7db] bg-white px-2 py-1.5 text-left hover:border-[#c9bfae]">
      <span className="mt-1 h-2 w-2 flex-none rounded-full" style={{ background: colour }} />
      <span className="min-w-0 flex-1">
        <span className="block text-[9px] font-bold" style={{ color: colour }}>{moment.date || "Undated"}</span>
        <span className="mt-0.5 block truncate text-[10px] text-[#18202b]">{moment.title || moment.filePath}</span>
      </span>
    </button>
  );
}

function ChildTimelineTemplates({ moments, timelines, activeTimelineId, onSelectTimeline, onOpen }: {
  moments: TimelineMoment[];
  timelines: CaseTimelineGroup[] | undefined;
  activeTimelineId: string | null | undefined;
  onSelectTimeline?: (id: string) => void;
  onOpen: (moment: TimelineMoment) => void;
}) {
  const [template, setTemplate] = useState(1);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const children = childTimelines(timelines, activeTimelineId);
  const data = children.map((group, index) => ({ group, colour: CHILD_COLOURS[index % CHILD_COLOURS.length], moments: childMoments(group, moments, timelines) }));
  const all = data.flatMap((entry) => entry.moments);
  const dates = all.map((moment) => ribbonDate(moment)).filter(Boolean).sort();
  const minDate = dates[0] ?? "";
  const maxDate = dates[dates.length - 1] ?? "";
  const focused = data.find((entry) => entry.group.id === focusedId) ?? data[0];

  const selectTimeline = (id: string) => {
    setFocusedId(id);
    onSelectTimeline?.(id);
  };

  if (data.length === 0) {
    return (
      <div className="mt-4 rounded-xl border border-dashed border-[#cfc5b5] bg-[#fffdfa] px-4 py-3 text-[11px]" style={{ color: MUTED }}>
        No child timelines beneath this timeline yet. Create one with <b>+ Timeline</b>, choose this timeline as its parent, and it will appear here in the selected template.
      </div>
    );
  }

  const templateButton = (value: number, label: string) => (
    <button key={value} type="button" onClick={() => setTemplate(value)} className={`whitespace-nowrap rounded-lg px-2 py-1.5 text-[10px] font-bold transition ${template === value ? "bg-[#1b222c] text-white" : "bg-[#faf6ef] text-[#5f655f] hover:bg-[#f0e9db]"}`}>{value}. {label}</button>
  );

  return (
    <div className="mt-5">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div>
          <div className="text-[9px] font-black uppercase tracking-[0.14em]" style={{ color: MUTED }}>Child timelines beneath the parent ribbon</div>
          <div className="mt-0.5 text-[12px] font-bold" style={{ color: INK }}>{data.length} custom timeline{data.length === 1 ? "" : "s"} · {activeTimelineId ? "children of the selected parent" : "all custom timelines"} · test template {template} of 8</div>
        </div>
        <div className="ml-auto flex flex-wrap gap-1">
          {[
            [1, "Swimlanes"], [2, "Sections"], [3, "Filmstrip"], [4, "Accordion"],
            [5, "Columns"], [6, "Ledger"], [7, "Focus rail"], [8, "Matrix"],
          ].map(([value, label]) => templateButton(value as number, label as string))}
        </div>
      </div>

      {template === 1 && (
        <div className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
          <div className="ml-[164px] flex h-7 border-b border-[#e3dbcd] bg-[#faf6ef] text-[9px]" style={{ color: MUTED }}>
            {[0, 1, 2, 3, 4].map((index) => { const time = minDate && maxDate ? Date.parse(`${minDate}T00:00:00`) + ((Date.parse(`${maxDate}T00:00:00`) - Date.parse(`${minDate}T00:00:00`)) * index) / 4 : 0; return <span key={index} className="flex-1 pt-2">{time ? new Date(time).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "—"}</span>; })}
          </div>
          {data.map(({ group, colour, moments: laneMoments }) => (
            <div key={group.id} className="flex min-h-[72px] border-b border-[#eee7db] last:border-b-0">
              <button type="button" onClick={() => selectTimeline(group.id)} className="w-[164px] flex-none border-r border-[#e3dbcd] bg-[#faf6ef] px-3 py-2.5 text-left hover:bg-[#f3ecdf]">
                <span className="flex items-center gap-1.5 text-[10px] font-bold" style={{ color: INK }}><span className="h-2 w-2 rounded-full" style={{ background: colour }} />{group.name}</span>
                <span className="mt-0.5 block text-[8px]" style={{ color: MUTED }}>{laneMoments.length} events · {formatRange(laneMoments)}</span>
              </button>
              <div className="relative flex-1">
                <div className="absolute left-0 right-0 top-1/2 h-px bg-[#d9cfbf]" />
                {laneMoments.map((moment) => <button key={moment.id} type="button" onClick={() => onOpen(moment)} title={`${moment.date} · ${moment.title}`} className="absolute top-1/2 z-10 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[#fffdfa] shadow-sm" style={{ left: `${ribbonPercent(ribbonDate(moment), minDate, maxDate)}%`, background: colour }} />)}
              </div>
            </div>
          ))}
        </div>
      )}

      {template === 2 && (
        <div className="grid gap-2 md:grid-cols-2">
          {data.map(({ group, colour, moments: sectionMoments }) => (
            <div key={group.id} className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
              <button type="button" onClick={() => selectTimeline(group.id)} className="flex w-full items-center gap-2 border-b border-[#eee7db] bg-[#faf6ef] px-3 py-2 text-left">
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: colour }} /><b className="text-[11px]" style={{ color: INK }}>{group.name}</b><span className="text-[9px]" style={{ color: MUTED }}>{sectionMoments.length}</span><span className="ml-auto text-[9px]" style={{ color: MUTED }}>Open</span>
              </button>
              <div className="max-h-44 space-y-1 overflow-auto p-2">{sectionMoments.slice(0, 8).map((moment) => <TemplateEvent key={moment.id} moment={moment} colour={colour} onOpen={() => onOpen(moment)} />)}{sectionMoments.length === 0 && <div className="p-2 text-[10px]" style={{ color: MUTED }}>No events in this period.</div>}</div>
            </div>
          ))}
        </div>
      )}

      {template === 3 && (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {data.map(({ group, colour, moments: stripMoments }) => (
            <div key={group.id} className="w-[270px] flex-none overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
              <button type="button" onClick={() => selectTimeline(group.id)} className="w-full border-b border-[#eee7db] bg-[#faf6ef] px-3 py-2 text-left"><span className="flex items-center gap-1.5 text-[11px] font-bold" style={{ color: INK }}><span className="h-2 w-2 rounded-full" style={{ background: colour }} />{group.name}</span><span className="mt-0.5 block text-[8px]" style={{ color: MUTED }}>{stripMoments.length} events · {formatRange(stripMoments)}</span></button>
              <div className="relative mx-3 mt-5 h-8"><div className="absolute left-0 right-0 top-1/2 h-px bg-[#d9cfbf]" />{stripMoments.map((moment) => <button key={moment.id} type="button" onClick={() => onOpen(moment)} title={moment.title} className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white" style={{ left: `${ribbonPercent(ribbonDate(moment), minDate, maxDate)}%`, background: colour }} />)}</div>
              <div className="flex gap-1 overflow-x-auto px-2 pb-3">{stripMoments.slice(0, 4).map((moment) => <button key={moment.id} type="button" onClick={() => onOpen(moment)} className="w-[58px] flex-none rounded border border-[#eee7db] bg-white p-1 text-left text-[8px] leading-tight" style={{ color: MUTED }}><b className="block text-[7px]" style={{ color: colour }}>{moment.date?.slice(5)}</b><span className="line-clamp-2">{moment.title}</span></button>)}</div>
            </div>
          ))}
        </div>
      )}

      {template === 4 && (
        <div className="space-y-1.5">
          {data.map(({ group, colour, moments: sectionMoments }) => (
            <details key={group.id} open className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
              <summary className="flex cursor-pointer list-none items-center gap-2 bg-[#faf6ef] px-3 py-2"><span className="h-2.5 w-2.5 rounded-full" style={{ background: colour }} /><b className="text-[11px]" style={{ color: INK }}>{group.name}</b><span className="text-[9px]" style={{ color: MUTED }}>{sectionMoments.length} events · {formatRange(sectionMoments)}</span><span className="ml-auto text-[10px]" style={{ color: MUTED }}>▾</span></summary>
              <div className="grid gap-1 p-2 md:grid-cols-2">{sectionMoments.slice(0, 10).map((moment) => <TemplateEvent key={moment.id} moment={moment} colour={colour} onOpen={() => onOpen(moment)} />)}</div>
            </details>
          ))}
        </div>
      )}

      {template === 5 && (
        <div className="flex gap-2 overflow-x-auto pb-2">
          {data.map(({ group, colour, moments: columnMoments }) => (
            <div key={group.id} className="flex w-[230px] flex-none flex-col rounded-xl border border-[#dde3e1] bg-[#faf6ef]">
              <button type="button" onClick={() => selectTimeline(group.id)} className="border-b border-[#e3dbcd] px-2.5 py-2 text-left"><span className="flex items-center gap-1.5 text-[10px] font-bold" style={{ color: INK }}><span className="h-2 w-2 rounded-full" style={{ background: colour }} />{group.name}</span><span className="mt-0.5 block text-[8px]" style={{ color: MUTED }}>{columnMoments.length} events</span></button>
              <div className="flex-1 space-y-1 p-1.5">{columnMoments.map((moment) => <button key={moment.id} type="button" onClick={() => onOpen(moment)} className="block w-full rounded border-l-2 bg-white px-2 py-1.5 text-left" style={{ borderColor: colour }}><span className="block text-[8px] font-bold" style={{ color: colour }}>{moment.date || "Undated"}</span><span className="mt-0.5 block line-clamp-2 text-[9px]" style={{ color: INK }}>{moment.title || moment.filePath}</span></button>)}</div>
            </div>
          ))}
        </div>
      )}

      {template === 6 && (
        <div className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
          <table className="w-full text-left text-[10px]"><thead className="bg-[#faf6ef] text-[8px] uppercase tracking-wider" style={{ color: MUTED }}><tr><th className="px-3 py-2">Child timeline</th><th className="px-2 py-2">Date range</th><th className="px-2 py-2">Events</th><th className="px-2 py-2">Key events</th><th className="px-2 py-2">Open</th></tr></thead><tbody>{data.map(({ group, colour, moments: rowMoments }) => <tr key={group.id} className="border-t border-[#eee7db]"><td className="px-3 py-2"><span className="flex items-center gap-1.5 font-bold" style={{ color: INK }}><span className="h-2 w-2 rounded-full" style={{ background: colour }} />{group.name}</span></td><td className="px-2 py-2" style={{ color: MUTED }}>{formatRange(rowMoments)}</td><td className="px-2 py-2">{rowMoments.length}</td><td className="px-2 py-2">{rowMoments.filter((moment) => moment.featured).length}</td><td className="px-2 py-2"><button type="button" onClick={() => selectTimeline(group.id)} className="rounded border border-[#d4cbbb] bg-white px-2 py-1 text-[9px] font-bold">Focus</button></td></tr>)}</tbody></table>
        </div>
      )}

      {template === 7 && (
        <div className="grid gap-2 md:grid-cols-[220px_1fr]">
          <div className="space-y-1 rounded-xl border border-[#dde3e1] bg-[#faf6ef] p-1.5">{data.map(({ group, colour, moments: railMoments }) => <button key={group.id} type="button" onClick={() => setFocusedId(group.id)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left ${focused?.group.id === group.id ? "bg-white shadow-sm" : "hover:bg-white/60"}`}><span className="h-2 w-2 rounded-full" style={{ background: colour }} /><span className="min-w-0 flex-1"><b className="block truncate text-[10px]" style={{ color: INK }}>{group.name}</b><span className="text-[8px]" style={{ color: MUTED }}>{railMoments.length} events</span></span></button>)}</div>
          {focused && <div className="rounded-xl border border-[#dde3e1] bg-[#fffdfa] p-3"><div className="mb-2 flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-full" style={{ background: focused.colour }} /><b className="text-[12px]" style={{ color: INK }}>{focused.group.name}</b><span className="text-[9px]" style={{ color: MUTED }}>{focused.moments.length} events · {formatRange(focused.moments)}</span><button type="button" onClick={() => selectTimeline(focused.group.id)} className="ml-auto rounded border border-[#d4cbbb] px-2 py-1 text-[9px] font-bold">Open timeline</button></div><div className="max-h-56 space-y-1 overflow-auto">{focused.moments.map((moment) => <TemplateEvent key={moment.id} moment={moment} colour={focused.colour} onOpen={() => onOpen(moment)} />)}</div></div>}
        </div>
      )}

      {template === 8 && (
        <div className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
          <div className="ml-[154px] grid grid-cols-6 border-b border-[#e3dbcd] bg-[#faf6ef] text-[8px]" style={{ color: MUTED }}>{["", "", "", "", "", ""].map((_, index) => <span key={index} className="px-1 py-2">{minDate && maxDate ? new Date(Date.parse(`${minDate}T00:00:00`) + ((Date.parse(`${maxDate}T00:00:00`) - Date.parse(`${minDate}T00:00:00`)) * index) / 5).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "—"}</span>)}</div>
          {data.map(({ group, colour, moments: matrixMoments }) => <div key={group.id} className="flex border-b border-[#eee7db] last:border-b-0"><button type="button" onClick={() => selectTimeline(group.id)} className="w-[154px] flex-none border-r border-[#e3dbcd] bg-[#faf6ef] px-2 py-3 text-left"><span className="flex items-center gap-1.5 text-[9px] font-bold" style={{ color: INK }}><span className="h-2 w-2 rounded-full" style={{ background: colour }} />{group.name}</span><span className="mt-0.5 block text-[8px]" style={{ color: MUTED }}>{matrixMoments.length} events</span></button><div className="relative h-16 flex-1">{matrixMoments.map((moment) => <button key={moment.id} type="button" onClick={() => onOpen(moment)} title={moment.title} className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[#fffdfa]" style={{ left: `${ribbonPercent(ribbonDate(moment), minDate, maxDate)}%`, background: colour }} />)}</div></div>)}
        </div>
      )}

      <div className="mt-2 text-[9px]" style={{ color: MUTED }}>Template {template} · click a child timeline label to focus it, or an event dot/card to open the evidence.</div>
    </div>
  );
}

type RibbonDensity = "expanded" | "compact" | "ledger";

interface SpineLane {
  id: string;
  name: string;
  depth: number;
  colour: string;
  moments: TimelineMoment[];
  groupId: string | null;
  parent: boolean;
}

function spineDate(moment: TimelineMoment): string {
  return moment.date && Number.isFinite(Date.parse(`${moment.date}T00:00:00`)) ? moment.date : "";
}

function spineRange(moments: TimelineMoment[]): string {
  const dates = moments.map((moment) => spineDate(moment)).filter(Boolean).sort();
  if (dates.length === 0) return "No dated events";
  return dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} → ${dates[dates.length - 1]}`;
}

function SpineEventCard({ moment, left, colour, onOpen, compact = false, nodeTop }: { moment: TimelineMoment; left: number; colour: string; onOpen: () => void; compact?: boolean; nodeTop?: number }) {
  if (compact) {
    return (
      <button type="button" onClick={onOpen} title={`${moment.date} · ${moment.title || moment.filePath}`} className="absolute z-20 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[#fffdfa] shadow-sm" style={{ left, top: nodeTop ?? "50%", background: moment.featured ? "#a77a2e" : colour }} />
    );
  }
  return (
    <button type="button" onClick={onOpen} className="absolute top-1 z-20 w-[188px] rounded-md border border-[#e3dbcd] bg-[#fffdfa] p-2 text-left shadow-sm transition hover:border-[#c9bfae] hover:shadow" style={{ left }}>
      <span className="inline-block min-w-[72px] rounded bg-[#eef4ef] px-1 py-0.5 text-[9px] font-black" style={{ color: colour }}>{moment.date || "Undated"}</span>
      <span className="ml-1 line-clamp-2 align-middle text-[11px] font-bold leading-tight text-[#18202b]">{moment.title || moment.filePath}</span>
      <span className="mt-1 block truncate text-[8.5px] text-[#8d8374]">{moment.exhibitNumber ? `Ex. ${moment.exhibitNumber}` : "No exhibit"}{moment.featured ? " · ★ key" : ""}{moment.evidencePaths?.length ? ` · ${moment.evidencePaths.length + 1} files` : ""}</span>
    </button>
  );
}

function SpineLaneHeader({ lane, flags, onFocus, onOpenTimeline, focused }: { lane: SpineLane; flags: number[]; onFocus: () => void; onOpenTimeline?: () => void; focused: boolean }) {
  const max = Math.max(1, ...flags);
  return (
    <div className={`w-[220px] flex-none border-r border-[#e3dbcd] px-2.5 py-2 ${lane.parent ? "bg-[#f5efe3]" : focused ? "bg-[#f6f2e8]" : "bg-[#faf6ef]"}`}>
      <button type="button" onClick={onFocus} className="w-full text-left">
        <span className="flex items-center gap-1.5 text-[12px] font-black text-[#18202b]">
          <span className="text-[13px]" style={{ color: lane.colour }}>{lane.parent ? "◆" : "◇"}</span>
          <span className="min-w-0 flex-1 truncate">{lane.name}</span>
          <span className="text-[8px] text-[#8d8374]">▾</span>
        </span>
        <span className="mt-1 flex flex-wrap gap-1 text-[9px] text-[#8d8374]"><span>{lane.moments.length} events</span><span>·</span><span>{spineRange(lane.moments)}</span></span>
        <span className="mt-1 flex h-2 items-end gap-[1px]">
          {flags.map((count, index) => <i key={index} className="block w-[4px]" style={{ height: `${Math.max(2, Math.round((count / max) * 8))}px`, background: count > 0 ? "#b45309" : "#e3dbcd" }} />)}
          <span className="ml-1 text-[8px] font-bold text-[#9a5b13]">{flags.reduce((total, count) => total + count, 0)} flags</span>
        </span>
      </button>
      {onOpenTimeline && !lane.parent && <button type="button" onClick={onOpenTimeline} className="mt-1 block text-[9px] font-bold text-[#2362a9] underline">Open timeline</button>}
    </div>
  );
}

function SpineBranches({ moments, chapters, timelines, activeTimelineId, onSelectTimeline, onTagPeriod, onCreateChild, settings, ...common }: CommonProps & RibbonExtras & { settings: RibbonViewSettings }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [density, setDensity] = useState<RibbonDensity>("expanded");
  const [compressed, setCompressed] = useState(false);
  const [focusLane, setFocusLane] = useState<string | null>(null);
  const [openCluster, setOpenCluster] = useState<string | null>(null);
  const [periodFrom, setPeriodFrom] = useState("");
  const [periodTo, setPeriodTo] = useState("");
  const [periodName, setPeriodName] = useState("");
  const [periodNotice, setPeriodNotice] = useState<string | null>(null);
  const topLevelTimelines = (timelines ?? []).filter((group) => !(group.parentId ?? null));
  const explicitRoot = activeTimelineId ? (timelines ?? []).find((group) => group.id === activeTimelineId) : null;
  // With exactly one top-level timeline, treat it as the implicit parent spine
  // under All evidence. This avoids showing the same 24 events twice as both
  // "All evidence" and a parent timeline.
  const rootGroup = explicitRoot ?? (topLevelTimelines.length === 1 ? topLevelTimelines[0] : null);
  const rootDepth = rootGroup ? timelineDepth(timelines, rootGroup) : 0;
  const rootName = rootGroup?.name || "Case chronology · All evidence";
  const rootColour = rootGroup?.color || "#2f6b4f";
  const rootMoments = rootGroup ? moments.filter((moment) => effectiveTimelineMomentIds(timelines, rootGroup).includes(moment.id)) : moments;
  const descendants = rootGroup ? timelineDescendants(timelines, rootGroup.id) : (timelines ?? []);
  const lanes: SpineLane[] = [
    { id: "__root", name: rootName, depth: 0, colour: rootColour, moments: rootMoments, groupId: rootGroup?.id ?? null, parent: true },
    ...descendants.map((group, index) => ({
      id: group.id,
      name: group.name,
      depth: Math.max(1, timelineDepth(timelines, group) - rootDepth),
      colour: group.color || ["#2362a9", "#9d5bc2", "#a77a12", "#e2442c", "#0f766e"][index % 5],
      moments: moments.filter((moment) => effectiveTimelineMomentIds(timelines, group).includes(moment.id)),
      groupId: group.id,
      parent: false,
    })),
  ];
  const dated = rootMoments.map((moment) => spineDate(moment)).filter(Boolean).sort();
  const minDate = dated[0] ?? "";
  const maxDate = dated[dated.length - 1] ?? "";
  const uniqueDates = Array.from(new Set(dated));
  const pad = 34;
  const totalWidth = Math.max(1200, Math.min(6500, 900 + rootMoments.length * 22));
  const percentFor = (date: string): number => {
    if (!date || !minDate || !maxDate) return 0;
    if (compressed) {
      const index = uniqueDates.indexOf(date);
      return uniqueDates.length <= 1 ? 0 : (index / (uniqueDates.length - 1)) * 100;
    }
    const time = Date.parse(`${date}T00:00:00`);
    const min = Date.parse(`${minDate}T00:00:00`);
    const max = Date.parse(`${maxDate}T00:00:00`);
    return max > min ? Math.max(0, Math.min(100, ((time - min) / (max - min)) * 100)) : 0;
  };
  const xFor = (date: string): number => pad + (percentFor(date) / 100) * (totalWidth - pad * 2);
  const ticks = Array.from({ length: 7 }, (_, index) => {
    if (compressed) {
      const date = uniqueDates[Math.round((uniqueDates.length - 1) * index / 6)] ?? minDate;
      return { left: xFor(date), label: date };
    }
    const min = Date.parse(`${minDate}T00:00:00`);
    const max = Date.parse(`${maxDate}T00:00:00`);
    const time = min + ((max - min) * index) / 6;
    return { left: xFor(new Date(time).toISOString().slice(0, 10)), label: new Date(time).toLocaleDateString(undefined, { month: "short", year: "numeric" }) };
  });
  const chapterBands = (() => {
    if ((chapters ?? []).length > 0) {
      return [...(chapters ?? [])].sort((a, b) => a.order - b.order).map((chapter, index) => {
        const chapterMoments = rootMoments.filter((moment) => chapter.momentIds.includes(moment.id));
        const dates = chapterMoments.map((moment) => spineDate(moment)).filter(Boolean).sort();
        if (dates.length === 0) return null;
        const left = xFor(dates[0]);
        const right = xFor(dates[dates.length - 1]);
        return { key: chapter.id, name: chapter.name, left, width: Math.max(20, right - left), colour: chapter.color || CHAPTER_COLOURS[index % CHAPTER_COLOURS.length].accent };
      }).filter((band): band is NonNullable<typeof band> => Boolean(band));
    }
    const years = Array.from(new Set(dated.map((date) => date.slice(0, 4))));
    return years.map((year, index) => {
      const yearDates = dated.filter((date) => date.startsWith(year));
      return { key: year, name: year, left: xFor(yearDates[0] ?? minDate), width: Math.max(20, xFor(yearDates[yearDates.length - 1] ?? maxDate) - xFor(yearDates[0] ?? minDate)), colour: CHAPTER_COLOURS[index % CHAPTER_COLOURS.length].accent };
    });
  })();
  const flagBins = (lane: SpineLane): number[] => {
    const bins = Array.from({ length: 12 }, () => 0);
    for (const moment of lane.moments) {
      if (!common.redFlag(moment)) continue;
      const index = Math.min(11, Math.max(0, Math.floor((percentFor(spineDate(moment)) / 100) * 12)));
      bins[index] += 1;
    }
    return bins;
  };
  const visibleLanes = density === "ledger" ? lanes : focusLane ? lanes.filter((lane) => lane.id === "__root" || lane.id === focusLane) : lanes;
  const laneHeight = density === "compact" ? 54 : 98;
  const contentHeight = 74 + visibleLanes.reduce((total, lane) => total + (lane.parent ? laneHeight + 24 : laneHeight), 0) + 16;
  const viewportHeight = Math.min(620, Math.max(300, contentHeight));
  const dataCountText = `${rootMoments.length} events · ${new Set(rootMoments.map((moment) => moment.filePath)).size} documents`;
  const rangeFrom = periodFrom || minDate;
  const rangeTo = periodTo || maxDate;
  const selectedPeriodMoments = rootMoments.filter((moment) => {
    const date = spineDate(moment);
    return Boolean(date) && (!rangeFrom || date >= rangeFrom) && (!rangeTo || date <= rangeTo);
  });
  const periodLeft = xFor(rangeFrom);
  const periodWidth = Math.max(2, xFor(rangeTo) - periodLeft);
  const createPeriod = async (child: boolean) => {
    if (selectedPeriodMoments.length === 0) return;
    const ids = selectedPeriodMoments.map((moment) => moment.id);
    const name = periodName.trim() || (child ? "Nested period" : "New period");
    try {
      if (child && onCreateChild) await onCreateChild(name, ids);
      else if (onTagPeriod) await onTagPeriod(name, ids);
      setPeriodNotice(child ? "Child timeline created." : "Period tagged as a chapter.");
      setPeriodName("");
    } catch (error) {
      setPeriodNotice(String(error));
    }
  };

  return (
    <div style={{ background: CREAM, color: INK, fontFamily: "LexInter, Inter, system-ui, sans-serif" }}>
      <div className="mx-auto w-full max-w-[1700px] px-4 pb-10 sm:px-6">
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-[#dde3e1] bg-[#fffdfa] px-2.5 py-2">
          <div className="min-w-0 text-[12px] text-[#67707d]"><b className="text-[#18202b]">{rootName}</b><span className="mx-1 text-[#b3a999]">›</span>{rootGroup ? "children" : "all custom timelines"}<span className="ml-2 text-[10px] text-[#8b8274]">{dataCountText}</span></div>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            <span className="text-[8px] font-black uppercase tracking-wider text-[#8b8274]">Period</span>
            <input type="date" value={rangeFrom} min={minDate} max={maxDate} onChange={(event) => setPeriodFrom(event.target.value)} className="rounded border border-[#d4cbbb] bg-white px-2 py-1 text-[10px]" aria-label="Period start" />
            <span className="text-[10px] text-[#8b8274]">→</span>
            <input type="date" value={rangeTo} min={minDate} max={maxDate} onChange={(event) => setPeriodTo(event.target.value)} className="rounded border border-[#d4cbbb] bg-white px-2 py-1 text-[10px]" aria-label="Period end" />
            <span className="rounded bg-[#f0e9db] px-2 py-1 text-[10px] font-bold text-[#665c4d]">{selectedPeriodMoments.length}</span>
            <input value={periodName} onChange={(event) => setPeriodName(event.target.value)} placeholder="Name period" className="w-28 rounded border border-[#d4cbbb] bg-white px-2 py-1 text-[10px]" />
            <button type="button" onClick={() => void createPeriod(false)} disabled={!onTagPeriod || selectedPeriodMoments.length === 0} className="rounded bg-[#1b222c] px-2.5 py-1.5 text-[10px] font-bold text-white disabled:opacity-40">Tag chapter</button>
            <button type="button" onClick={() => void createPeriod(true)} disabled={!onCreateChild || selectedPeriodMoments.length === 0} className="rounded border border-[#d4cbbb] bg-white px-2.5 py-1.5 text-[10px] font-bold text-[#3f4650] disabled:opacity-40">Child</button>
            <span className="mx-1 h-4 w-px bg-[#e3dbcd]" />
            {(["expanded", "compact", "ledger"] as RibbonDensity[]).map((value) => <button key={value} type="button" onClick={() => setDensity(value)} className={`rounded-md px-2.5 py-1.5 text-[10px] font-bold capitalize ${density === value ? "bg-[#1b222c] text-white" : "bg-[#faf6ef] text-[#5f655f]"}`} title={`${value} density`}>{value}</button>)}
            <span className="mx-1 h-4 w-px bg-[#e3dbcd]" />
            <button type="button" onClick={() => setFocusLane(null)} className={`rounded-md px-2.5 py-1.5 text-[10px] font-bold ${!focusLane ? "bg-[#1b222c] text-white" : "bg-[#faf6ef] text-[#5f655f]"}`}>All lanes</button>
            <button type="button" onClick={() => setFocusLane(focusLane ? null : (lanes[1]?.id ?? "__root"))} className={`rounded-md px-2.5 py-1.5 text-[10px] font-bold ${focusLane ? "bg-[#1b222c] text-white" : "bg-[#faf6ef] text-[#5f655f]"}`}>Focus</button>
            <span className="mx-1 h-4 w-px bg-[#e3dbcd]" />
            <button type="button" onClick={() => setCompressed((value) => !value)} className={`rounded-md px-2.5 py-1.5 text-[10px] font-bold ${compressed ? "bg-[#1b222c] text-white" : "bg-[#faf6ef] text-[#5f655f]"}`}>{compressed ? "Compressed time" : "Proportional time"}</button>
            <button type="button" onClick={() => { const viewport = scrollRef.current; if (!viewport) return; viewport.scrollTo({ left: 0, behavior: "smooth" }); }} className="rounded-md bg-[#faf6ef] px-2.5 py-1.5 text-[10px] font-bold text-[#5f655f]">Beginning</button>
          </div>
        </div>

        {density === "ledger" ? (
          <div className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
            <table className="w-full text-left text-[10px]"><thead className="bg-[#faf6ef] text-[8px] uppercase tracking-wider text-[#8d8374]"><tr><th className="px-3 py-2">Timeline</th><th className="px-2 py-2">Date range</th><th className="px-2 py-2">Events</th><th className="px-2 py-2">Key</th><th className="px-2 py-2">Flags</th><th className="px-2 py-2">Open</th></tr></thead><tbody>{lanes.map((lane) => <tr key={lane.id} className="border-t border-[#eee7db]"><td className="px-3 py-2"><span className="flex items-center gap-1.5 font-bold"><span style={{ color: lane.colour }}>{lane.parent ? "◆" : "◇"}</span>{lane.name}</span></td><td className="px-2 py-2 text-[#67707d]">{spineRange(lane.moments)}</td><td className="px-2 py-2">{lane.moments.length}</td><td className="px-2 py-2">{lane.moments.filter((moment) => moment.featured).length}</td><td className="px-2 py-2">{lane.moments.filter((moment) => common.redFlag(moment)).length}</td><td className="px-2 py-2">{lane.groupId && <button type="button" onClick={() => onSelectTimeline?.(lane.groupId!)} className="rounded border border-[#d4cbbb] bg-white px-2 py-1 text-[9px] font-bold">Open</button>}</td></tr>)}</tbody></table>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-[#dde3e1] bg-[#fffdfa]">
            <div ref={scrollRef} className="relative overflow-auto" style={{ height: "min(76vh, 820px)", minHeight: 440 }}>
              <div style={{ position: "relative", width: totalWidth, minWidth: "100%", height: contentHeight }}>
                <div className="sticky top-0 z-20 h-[34px] border-b border-[#e3dbcd] bg-[#faf6ef]" style={{ marginLeft: 220 }}>
                  {ticks.map((tick, index) => <span key={`${tick.label}-${index}`} className="absolute top-2 -translate-x-1/2 text-[10px] text-[#8d8374]" style={{ left: tick.left }}>{tick.label}</span>)}
                </div>
                <div className="absolute top-[34px] left-[220px] right-0 h-[24px] border-b border-[#eee7db]">
                  {chapterBands.map((band) => <div key={band.key} className="absolute top-0 flex h-full items-center overflow-hidden whitespace-nowrap border-r border-[#fffdfa] px-1.5 text-[9px] font-bold" style={{ left: band.left, width: band.width, background: `${band.colour}1c`, color: band.colour }} title={band.name}>{band.name}</div>)}
                </div>
                <div className="absolute left-[220px] right-0 top-[58px] bottom-0" style={{ background: "repeating-linear-gradient(90deg,transparent 0,transparent calc(12.5% - 1px),#eee7db calc(12.5% - 1px),#eee7db 12.5%)" }} />
                <div className="pointer-events-none absolute bottom-0 top-[58px] z-0 border-x-2 border-[#2f6b4f] bg-[#2f6b4f]/[0.06]" style={{ left: 220 + periodLeft, width: periodWidth }} />
                {visibleLanes.map((lane) => {
                  const flags = flagBins(lane);
                  const grouped: Array<{ x: number; moments: TimelineMoment[] }> = [];
                  for (const moment of [...lane.moments].sort((a, b) => xFor(spineDate(a)) - xFor(spineDate(b)))) {
                    const x = xFor(spineDate(moment));
                    const previous = grouped[grouped.length - 1];
                    if (previous && x - previous.x < 212) previous.moments.push(moment);
                    else grouped.push({ x, moments: [moment] });
                  }
                  const isFocused = focusLane === lane.id;
                  return (
                    <div key={lane.id} className={`relative flex border-b border-[#f0e9de] ${focusLane && !isFocused && !lane.parent ? "opacity-35" : ""}`} style={{ height: lane.parent ? laneHeight + 30 : laneHeight }}>
                      <SpineLaneHeader lane={lane} flags={flags} focused={isFocused} onFocus={() => setFocusLane(lane.parent ? null : (isFocused ? null : lane.id))} onOpenTimeline={lane.groupId && !lane.parent ? () => onSelectTimeline?.(lane.groupId!) : undefined} />
                      <div className="relative flex-1" style={{ marginRight: 8 }}>
                        <div className="absolute left-0 right-0 h-px" style={{ top: lane.parent ? 92 : 72, background: lane.parent ? "#7d735f" : "#d7cdbd", height: lane.parent ? 2 : 1 }} />
                        {grouped.map((clusterEntry, clusterIndex) => {
                          const cluster = clusterEntry.moments;
                          const lineTop = lane.parent ? 92 : 72;
                          if (cluster.length > 1) {
                            const clusterKey = `${lane.id}-${clusterIndex}`;
                            return (
                              <div key={clusterKey} className="absolute z-30" style={{ left: clusterEntry.x, top: lineTop - 9, transform: "translateX(-50%)" }}>
                                <button type="button" onClick={() => setOpenCluster(openCluster === clusterKey ? null : clusterKey)} className="rounded-full border-2 border-[#fffdfa] bg-[#18202b] px-2 py-1 text-[9px] font-black text-white shadow" title={`${cluster.length} events at this time`}>▣ {cluster.length}</button>
                                {openCluster === clusterKey && <div className="absolute left-0 top-7 z-40 w-56 space-y-1 rounded-lg border border-[#d4cbbb] bg-white p-1.5 shadow-xl">{cluster.map((moment) => <button key={moment.id} type="button" onClick={() => common.onOpen(moment)} className="block w-full rounded px-1.5 py-1 text-left text-[9px] hover:bg-[#faf6ef]"><b className="text-[#2362a9]">{moment.date}</b> · {moment.title || moment.filePath}</button>)}</div>}
                              </div>
                            );
                          }
                          const moment = cluster[0];
                          if (density === "compact") return <SpineEventCard key={moment.id} moment={moment} left={clusterEntry.x} colour={lane.colour} compact nodeTop={lineTop} onOpen={() => common.onOpen(moment)} />;
                          const nodeLeft = clusterEntry.x;
                          const left = Math.min(totalWidth - 204 - 220, Math.max(0, nodeLeft - 94));
                          const isKey = moment.featured;
                          const flagged = common.redFlag(moment);
                          return (
                            <div key={moment.id}>
                              <div className="absolute z-10 w-px bg-[#c9bfae]" style={{ left: nodeLeft, top: 58, height: Math.max(0, lineTop - 58) }} />
                              <button type="button" onClick={() => common.onOpen(moment)} title={`${moment.date} · ${moment.title || moment.filePath}`} className={`absolute z-30 h-3 w-3 -translate-x-1/2 -translate-y-1/2 border-2 border-[#fffdfa] ${isKey ? "rotate-45 rounded-[2px]" : "rounded-full"} ${flagged ? "ring-2 ring-[#f3c46b]" : ""}`} style={{ left: nodeLeft, top: lineTop, background: isKey ? "#a77a12" : lane.colour }} />
                              <SpineEventCard moment={moment} left={left} colour={lane.colour} compact={false} onOpen={() => common.onOpen(moment)} />
                            </div>
                          );
                        })}
                        {density === "expanded" && grouped.length === 0 && <span className="absolute left-2 top-2 text-[8px] text-[#9b9080]">No events in this timeline yet.</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="flex min-h-[24px] items-center gap-3 border-t border-[#eee7db] bg-[#faf6ef] px-2 text-[7px] text-[#7c7365]">
              <span><b>◆</b> parent spine</span><span>◇ child lane</span><span><span className="inline-block h-1.5 w-1.5 rounded-full bg-[#2f6b4f] align-middle" /> event</span><span><span className="inline-block h-1.5 w-1.5 rotate-45 bg-[#a77a12] align-middle" /> key event</span><span><span className="inline-block h-1.5 w-1.5 rounded-full bg-[#f3c46b] align-middle" /> date flag</span><span className="ml-auto">Chapters as bands · proportional time · cluster badges open every event</span>
            </div>
          </div>
        )}
        {periodNotice && <div className="mt-2 rounded border border-[#dde3e1] bg-[#faf6ef] px-2 py-1 text-[9px] text-[#2f6b4f]">{periodNotice}</div>}
        {focusLane && <div className="mt-2 text-[9px] text-[#67707d]">Focused lane: {lanes.find((lane) => lane.id === focusLane)?.name}. <button type="button" className="font-bold text-[#2362a9] underline" onClick={() => setFocusLane(null)}>Show all lanes</button></div>}
        <LoadMore remaining={common.remaining} onShowMore={common.onShowMore} />
      </div>
    </div>
  );
}

export function RibbonReference(props: CommonProps & RibbonExtras & { settings: RibbonViewSettings }) {
  return <SpineBranches {...props} />;
}
