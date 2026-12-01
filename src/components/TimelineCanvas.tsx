import { useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { MomentEditor } from "./MomentEditor";
import { ImportWizard } from "./ImportWizard";
import { TimelineEvidenceModal } from "./TimelineEvidenceModal";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";
import { ShareTimelineModal } from "./ShareTimelineModal";
import {
  DEFAULT_REFERENCE_SETTINGS,
  RibbonReference,
  RiverReference,
  type ReferenceSettings,
} from "./TimelineReferenceViews";
import { TimelineFilters, TimelineStyleSettings } from "./TimelineStyleSettings";
import { TimelineGroupBuilder } from "./TimelineGroupBuilder";
import { ChapterManager } from "./ChapterManager";
import { newId } from "../utils/uuid";
import { effectiveTimelineMomentIds, timelineDepth } from "../utils/timelines";
import type { CaseChapter, CaseTimelineGroup, StickerColor, TimelineMoment } from "../types/schema";

// Tailwind's JIT cannot see dynamic class names such as `bg-${sticker}-500`,
// so map every sticker colour to a statically generated class.
const STICKER_BG: Record<StickerColor, string> = {
  red: "bg-red-500",
  green: "bg-green-500",
  yellow: "bg-yellow-500",
  blue: "bg-blue-500",
  none: "bg-slate-400",
};

type TimelineFont = "system" | "serif" | "sans" | "mono" | "rounded";
type TimelinePreset = "classic" | "paper" | "midnight" | "forest" | "ocean" | "contrast";

interface TimelineTheme {
  preset: TimelinePreset;
  accent: string;
  font: TimelineFont;
  scale: number;
}

const THEME_KEY = "lex_timeline_theme";
const THEME_PRESETS: Record<
  TimelinePreset,
  { label: string; bg: string; card: string; border: string; text: string; muted: string; accent: string; line: string }
> = {
  classic: { label: "Classic", bg: "#f8fafc", card: "#ffffff", border: "#e2e8f0", text: "#1e293b", muted: "#64748b", accent: "#2563eb", line: "#cbd5e1" },
  paper: { label: "Warm paper", bg: "#fbf7ef", card: "#fffdf8", border: "#e7dcc8", text: "#3f3528", muted: "#8a7a63", accent: "#9a6b3f", line: "#d8c7ae" },
  midnight: { label: "Midnight", bg: "#0f172a", card: "#1e293b", border: "#334155", text: "#e2e8f0", muted: "#94a3b8", accent: "#38bdf8", line: "#475569" },
  forest: { label: "Forest", bg: "#f3f7f2", card: "#ffffff", border: "#d7e4d5", text: "#203025", muted: "#647a68", accent: "#2f7d4f", line: "#bcd3bd" },
  ocean: { label: "Ocean", bg: "#f2f8fb", card: "#ffffff", border: "#d6e7ef", text: "#173242", muted: "#607d8c", accent: "#0e7490", line: "#b8d7e3" },
  contrast: { label: "High contrast", bg: "#ffffff", card: "#ffffff", border: "#111827", text: "#111827", muted: "#374151", accent: "#1d4ed8", line: "#111827" },
};

const FONT_STACKS: Record<TimelineFont, string> = {
  system: "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  serif: "Georgia, 'Iowan Old Style', 'Times New Roman', serif",
  sans: "'Helvetica Neue', Arial, sans-serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  rounded: "'Avenir Next', 'Trebuchet MS', 'Segoe UI', sans-serif",
};

function initialTheme(): TimelineTheme {
  const fallback: TimelineTheme = { preset: "classic", accent: THEME_PRESETS.classic.accent, font: "system", scale: 100 };
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<TimelineTheme>;
    return {
      preset: parsed.preset && parsed.preset in THEME_PRESETS ? parsed.preset : fallback.preset,
      accent: typeof parsed.accent === "string" && /^#[0-9a-f]{6}$/i.test(parsed.accent) ? parsed.accent : fallback.accent,
      font: parsed.font && parsed.font in FONT_STACKS ? parsed.font : fallback.font,
      scale: typeof parsed.scale === "number" ? Math.min(130, Math.max(85, parsed.scale)) : 100,
    };
  } catch {
    return fallback;
  }
}

interface RiverSettings {
  rail: "straight" | "winding";
  text: "full" | "summary";
  width: "wide" | "compact";
  density: "compact" | "normal" | "large";
  spacing: number;
  reveal: boolean;
}
interface RibbonSettings {
  rows: 1 | 2 | 3;
  text: "summary" | "full";
  scale: "proportional" | "equal";
  density: "compact" | "normal" | "large";
  zoom: number;
  spacingPercent: number;
  showPhotos: boolean;
  media: "none" | "photos";
}
interface TimelineFormatSettings {
  river: RiverSettings;
  ribbon: RibbonSettings;
  timeScale: "auto" | "years" | "months" | "days";
  cardFormat: "date" | "date-type";
}
const FORMAT_SETTINGS_KEY = "lex_timeline_format_settings";
const DEFAULT_FORMAT_SETTINGS: TimelineFormatSettings = {
  river: { rail: "straight", text: "full", width: "wide", density: "large", spacing: 50, reveal: true },
  ribbon: { rows: 3, text: "summary", scale: "proportional", density: "large", zoom: 10.98, spacingPercent: 90, showPhotos: true, media: "photos" },
  timeScale: "auto",
  cardFormat: "date",
};
function initialFormatSettings(): TimelineFormatSettings {
  try {
    const raw = localStorage.getItem(FORMAT_SETTINGS_KEY);
    if (!raw) return DEFAULT_FORMAT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<TimelineFormatSettings>;
    return {
      ...DEFAULT_FORMAT_SETTINGS,
      ...parsed,
      river: { ...DEFAULT_FORMAT_SETTINGS.river, ...(parsed.river ?? {}) },
      ribbon: { ...DEFAULT_FORMAT_SETTINGS.ribbon, ...(parsed.ribbon ?? {}) },
    };
  } catch {
    return DEFAULT_FORMAT_SETTINGS;
  }
}

type TimelineLayout = "vertical" | "horizontal" | "log" | "river" | "ribbon";
const TIMELINE_LAYOUTS: TimelineLayout[] = ["vertical", "horizontal", "log", "river", "ribbon"];
const LAYOUT_KEY = "lex_timeline_layout";

function initialLayout(): TimelineLayout {
  try {
    const saved = localStorage.getItem(LAYOUT_KEY);
    return TIMELINE_LAYOUTS.includes(saved as TimelineLayout)
      ? (saved as TimelineLayout)
      : "vertical";
  } catch {
    return "vertical";
  }
}

interface CardProps {
  moment: TimelineMoment;
  readOnly: boolean;
  redFlag?: boolean;
  dateFlags?: string[];
  annotationCount?: number;
  onToggleFeatured?: () => void;
  onOpen?: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

function MomentCard({
  moment: m,
  readOnly,
  redFlag,
  dateFlags,
  annotationCount,
  onToggleFeatured,
  onOpen,
  onEdit,
  onDelete,
}: CardProps) {
  return (
    <>
      <div
        onClick={() => (onOpen ? onOpen() : !readOnly && onEdit())}
        className={`tl-card flex-1 bg-white rounded-xl shadow p-4 border ${
          m.featured ? "border-amber-400 ring-2 ring-amber-100" : "border-slate-200"
        } ${readOnly ? "" : "cursor-pointer hover:shadow-md"}`}
      >
        <div className="flex items-start gap-2 mb-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-bold text-blue-600">
              {m.exhibitNumber ? `Exhibit ${m.exhibitNumber}` : "Exhibit"}
            </span>
            <span className="text-xs text-slate-400">{m.date}</span>
          </div>
          {!readOnly && (
            <button
              type="button"
              title={m.featured ? "Remove from key events" : "Mark as key event"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFeatured?.();
              }}
              className={`ml-auto text-sm leading-none rounded px-1.5 py-1 ${
                m.featured ? "text-amber-500 bg-amber-50" : "text-slate-300 hover:text-amber-500"
              }`}
            >
              {m.featured ? "★" : "☆"}
            </button>
          )}
          {readOnly && m.featured && <span className="ml-auto text-amber-500">★</span>}
        </div>
        {m.featured && (
          <div className="text-[11px] font-bold uppercase tracking-wide text-amber-700 mb-1">★ Key event</div>
        )}
        {redFlag && (
          <span
            className="inline-block text-[11px] font-semibold text-red-700 bg-red-100 border border-red-200 rounded-full px-2 py-0.5 mb-1"
            title={(dateFlags ?? []).join("\n") || "Document date does not align with file metadata"}
          >
            ⚠ Date mismatch
          </span>
        )}
        {redFlag && dateFlags && dateFlags.length > 0 && (
          <div className="text-[11px] text-red-700 mb-2 line-clamp-2" title={dateFlags.join("\n")}>
            {dateFlags[0]}
          </div>
        )}
        <div className="font-semibold text-sm text-slate-800 mb-2">{m.title}</div>
        {m.summary && <div className="text-xs text-slate-600 mb-2 line-clamp-3">{m.summary}</div>}
        <div className="text-xs text-slate-500 truncate">{m.filePath}</div>
        <div className="flex items-center gap-2 mt-2">
          <span className="text-xs text-slate-400 uppercase">{m.fileType}</span>
          {m.privateNotesEnc && <span className="text-xs text-amber-600">🔒 Private notes</span>}
          {(annotationCount ?? 0) > 0 && (
            <span className="text-xs font-semibold text-violet-700">✍ {annotationCount} highlight{annotationCount === 1 ? "" : "s"}</span>
          )}
        </div>
        {m.updatedBy && (
          <div className="text-[10px] text-slate-400 mt-1 truncate">Last edit: {m.updatedBy}</div>
        )}
      </div>
      <div className="mt-2 flex items-center gap-4 text-xs">
        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpen?.();
          }}
          className="text-blue-600 hover:underline text-left"
        >
          Open evidence
        </button>
        {!readOnly && (
          <>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onEdit();
              }}
              className="text-slate-500 hover:underline text-left"
            >
              Edit details
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              className="text-red-600 hover:underline text-left"
            >
              Delete
            </button>
          </>
        )}
      </div>
    </>
  );
}


function ShowMore({ remaining, onClick }: { remaining: number; onClick: () => void }) {
  return (
    <div className="text-center mt-4">
      <button
        type="button"
        onClick={onClick}
        className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-sm font-semibold"
      >
        Show more ({remaining} remaining)
      </button>
    </div>
  );
}

function LogRow({
  moment: m,
  readOnly,
  redFlag,
  annotationCount,
  onToggleFeatured,
  onOpen,
  onEdit,
  onDelete,
}: CardProps) {
  return (
    <div
      onClick={() => (onOpen ? onOpen() : !readOnly && onEdit())}
      className={`tl-card grid grid-cols-[126px_1fr] gap-4 items-start border-b border-slate-100 px-4 py-3 last:border-b-0 ${
        m.featured ? "bg-amber-50/70" : "bg-white hover:bg-slate-50"
      } ${readOnly ? "" : "cursor-pointer"}`}
    >
      <div className="text-xs">
        <div className="font-mono font-semibold text-slate-700">{m.date}</div>
        <div className="mt-1 flex items-center gap-1.5 text-slate-400">
          <span>{m.exhibitNumber ? `Ex. ${m.exhibitNumber}` : "Exhibit"}</span>
          {m.featured && <span className="text-amber-500" title="Key event">★</span>}
        </div>
      </div>
      <div className="min-w-0">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-slate-800">
              {m.title || m.filePath}
            </div>
            {m.summary && <div className="mt-0.5 text-xs text-slate-600 line-clamp-2">{m.summary}</div>}
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
              <span className="uppercase">{m.fileType}</span>
              {redFlag && <span className="font-bold text-red-700">⚠ Date mismatch</span>}
              {(annotationCount ?? 0) > 0 && <span className="font-semibold text-violet-700">✍ {annotationCount} highlight{annotationCount === 1 ? "" : "s"}</span>}
              {m.witness && <span>Witness: {m.witness}</span>}
            </div>
          </div>
          {!readOnly && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={(event) => { event.stopPropagation(); onToggleFeatured?.(); }}
                className={`rounded px-1.5 py-1 text-sm ${m.featured ? "text-amber-500" : "text-slate-300 hover:text-amber-500"}`}
                title={m.featured ? "Remove key event" : "Mark key event"}
              >
                {m.featured ? "★" : "☆"}
              </button>
              <button
                type="button"
                onClick={(event) => { event.stopPropagation(); onEdit(); }}
                className="rounded px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-slate-100"
              >
                Edit
              </button>
              <button
                type="button"
                onClick={(event) => { event.stopPropagation(); onDelete(); }}
                className="rounded px-2 py-1 text-[11px] font-semibold text-red-600 hover:bg-red-50"
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function TimelineCanvas() {
  const {
    caseData,
    deleteMoment,
    addMomentsBulk,
    myRole,
    folderPath,
    patchCase,
    createCaseTimeline,
    updateCaseTimeline,
    deleteCaseTimeline,
    dedupeTimelineMoments,
  } = useCaseStore();
  const [editing, setEditing] = useState<TimelineMoment | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [layout, setLayout] = useState<TimelineLayout>(initialLayout);
  const [filter, setFilter] = useState("");
  const textSearch = useDocumentTextSearch(folderPath, filter, 200);
  const [limit, setLimit] = useState(200);
  const [dateIssuesOnly, setDateIssuesOnly] = useState(false);
  const [keyOnly, setKeyOnly] = useState(false);
  const [activeTimelineId, setActiveTimelineId] = useState<string | null>(null);
  const [builderGroup, setBuilderGroup] = useState<CaseTimelineGroup | "new" | null>(null);
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [timelineTreeOpen, setTimelineTreeOpen] = useState(false);
  const [cleaningDuplicates, setCleaningDuplicates] = useState(false);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const [theme, setTheme] = useState<TimelineTheme>(initialTheme);
  const [previewing, setPreviewing] = useState<TimelineMoment | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [formatSettings, setFormatSettings] = useState<TimelineFormatSettings>(initialFormatSettings);
  const [yearFilter, setYearFilter] = useState("all");
  const [referenceSettings, setReferenceSettings] = useState<ReferenceSettings>(() => {
    try {
      const raw = localStorage.getItem("lex_reference_timeline_settings_v2");
      if (!raw) return DEFAULT_REFERENCE_SETTINGS;
      const parsed = JSON.parse(raw) as Partial<ReferenceSettings>;
      return {
        river: { ...DEFAULT_REFERENCE_SETTINGS.river, ...(parsed.river ?? {}) },
        ribbon: { ...DEFAULT_REFERENCE_SETTINGS.ribbon, ...(parsed.ribbon ?? {}) },
      };
    } catch {
      return DEFAULT_REFERENCE_SETTINGS;
    }
  });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [sourceFilter, setSourceFilter] = useState<"all" | "with" | "without">("all");
  const [periodFrom, setPeriodFrom] = useState("");
  const [periodTo, setPeriodTo] = useState("");
  useEffect(() => {
    // Opening the timeline catches up any metadata/OCR dates changed elsewhere.
    void useCaseStore.getState().syncTimelineDatesFromEvidence();
  }, []);

  const updateReference = (next: ReferenceSettings) => {
    setReferenceSettings(next);
    try {
      localStorage.setItem("lex_reference_timeline_settings_v2", JSON.stringify(next));
    } catch {
      /* best effort */
    }
  };
  const [themeOpen, setThemeOpen] = useState(false);
  const palette = THEME_PRESETS[theme.preset];
  const updateFormat = (next: TimelineFormatSettings) => {
    setFormatSettings(next);
    try {
      localStorage.setItem(FORMAT_SETTINGS_KEY, JSON.stringify(next));
    } catch {
      /* best effort */
    }
  };
  const updateTheme = (next: TimelineTheme) => {
    setTheme(next);
    try {
      localStorage.setItem(THEME_KEY, JSON.stringify(next));
    } catch {
      /* preference is best-effort */
    }
  };

  if (!caseData) return null;
  const readOnly = myRole === "viewer";

  const normalizedFilter = filter.trim().toLowerCase();
  const analysisByPath = new Map(
    (caseData.library ?? []).map((file) => [file.relativePath, file.analysis]),
  );
  const issueFor = (moment: TimelineMoment) => analysisByPath.get(moment.filePath) ?? undefined;
  const redFlagCount = caseData.moments.filter((moment) => issueFor(moment)?.redFlag).length;
  const featuredCount = caseData.moments.filter((moment) => moment.featured).length;
  const groups = caseData.timelines ?? [];
  const activeGroup = activeTimelineId
    ? groups.find((group) => group.id === activeTimelineId) ?? null
    : null;
  const timelinePath = useMemo(() => {
    if (!activeGroup) return [];
    const path = [activeGroup];
    const seen = new Set<string>([activeGroup.id]);
    let parent = activeGroup.parentId ? groups.find((group) => group.id === activeGroup.parentId) : null;
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      path.unshift(parent);
      parent = parent.parentId ? groups.find((group) => group.id === parent?.parentId) : null;
    }
    return path;
  }, [activeGroup, groups]);
  const childTimelineCount = activeGroup ? groups.filter((group) => group.parentId === activeGroup.id).length : groups.length;
  const implicitParent = !activeGroup && groups.filter((group) => !group.parentId).length === 1 ? groups.find((group) => !group.parentId) ?? null : null;
  useEffect(() => {
    if (activeTimelineId && !groups.some((group) => group.id === activeTimelineId)) {
      setActiveTimelineId(null);
    }
  }, [activeTimelineId, groups]);
  const dedupeResult = useMemo(
    () => dedupeDocumentMoments(caseData.moments, caseData.timelines, hashMapForLibrary(caseData.library)),
    [caseData.moments, caseData.timelines, caseData.library],
  );
  const uniqueCaseMoments = dedupeResult.moments;
  const baseMoments = activeGroup
    ? uniqueCaseMoments.filter((moment) => effectiveTimelineMomentIds(caseData.timelines, activeGroup).includes(moment.id))
    : uniqueCaseMoments;
  const duplicateFileCount = dedupeResult.removed;
  const years = Array.from(
    new Set(baseMoments.map((moment) => moment.date.slice(0, 4)).filter(Boolean)),
  ).sort();
  const allTags = Array.from(new Set(baseMoments.flatMap((moment) => moment.tags ?? []))).sort();
  const filtered = baseMoments.filter((moment) => {
    if (yearFilter !== "all" && !moment.date.startsWith(yearFilter)) return false;
    if (periodFrom && moment.date < periodFrom) return false;
    if (periodTo && moment.date > periodTo) return false;
    if (tagFilters.length > 0 && !(moment.tags ?? []).some((tag) => tagFilters.includes(tag))) return false;
    if (sourceFilter === "with" && (moment.evidencePaths ?? []).length === 0) return false;
    if (sourceFilter === "without" && (moment.evidencePaths ?? []).length > 0) return false;
    if (dateIssuesOnly && !issueFor(moment)?.redFlag) return false;
    if (keyOnly && !moment.featured) return false;
    if (!normalizedFilter) return true;
    const metadataMatch = [
      moment.title,
      moment.date,
      moment.exhibitNumber,
      moment.filePath,
      moment.witness ?? "",
      ...(moment.tags ?? []),
    ]
      .join(" ")
      .toLowerCase()
      .includes(normalizedFilter);
    return metadataMatch || textSearch.paths.has(normalizeSearchPath(moment.filePath));
  });
  const visibleMoments = filtered.slice(0, limit);

  // Ribbon geometry: a smooth, gently undulating band with events alternating
  // above and below it. Computed once per render; cheap even for hundreds.
  const ribbonCardWidth =
    formatSettings.ribbon.density === "compact" ? 232 : formatSettings.ribbon.density === "large" ? 286 : 260;
  const ribbonStep = Math.round(
    (formatSettings.ribbon.scale === "equal" ? 280 : 250) *
      (formatSettings.ribbon.spacingPercent / 90) +
      formatSettings.ribbon.zoom * 2,
  );
  const RIBBON_CENTER_Y = 310;
  const ribbonWidth = Math.max(980, 340 + Math.max(0, visibleMoments.length - 1) * ribbonStep);
  const ribbonPoints = visibleMoments.map((_, index) => ({
    x:
      visibleMoments.length === 1
        ? ribbonWidth / 2
        : 170 + index * ribbonStep,
    y: RIBBON_CENTER_Y + Math.sin(index * 1.35) * (formatSettings.ribbon.rows === 3 ? 54 : 38),
  }));
  const ribbonPath = (() => {
    const nodes = [
      { x: 42, y: RIBBON_CENTER_Y },
      ...ribbonPoints,
      { x: ribbonWidth - 42, y: RIBBON_CENTER_Y },
    ];
    if (nodes.length < 2) return "";
    let path = `M ${nodes[0].x} ${nodes[0].y}`;
    for (let index = 1; index < nodes.length; index++) {
      const previous = nodes[index - 1];
      const current = nodes[index];
      const dx = current.x - previous.x;
      path += ` C ${previous.x + dx * 0.42} ${previous.y}, ${current.x - dx * 0.42} ${current.y}, ${current.x} ${current.y}`;
    }
    return path;
  })();

  const changeLayout = (next: TimelineLayout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      /* preference is best-effort */
    }
  };

  const toggleFeatured = async (moment: TimelineMoment) => {
    if (readOnly) return;
    await patchCase(
      (current) => ({
        ...current,
        moments: current.moments.map((item) =>
          item.id === moment.id ? { ...item, featured: !item.featured } : item,
        ),
      }),
      {
        activity: {
          action: moment.featured ? "timeline:unfeature" : "timeline:feature",
          detail: moment.title,
          target: moment.id,
        },
      },
    ).catch((err) => {
      console.error("Toggle key event:", err);
    });
  };

  const removeMoment = async (m: TimelineMoment) => {
    if (readOnly) return;
    try {
      const ok = await confirmDialog(`Delete Exhibit ${m.exhibitNumber}?`, {
        title: "Delete moment",
        kind: "warning",
      });
      if (ok) await deleteMoment(m.id);
    } catch (err) {
      console.error("Delete moment failed:", err);
    }
  };

  const tagPeriod = async (name: string, momentIds: string[]) => {
    const chapter: CaseChapter = {
      id: newId(),
      name: name.trim() || `Period ${(caseData.chapters ?? []).length + 1}`,
      description: "Tagged from the Ribbon period selection.",
      color: ["#2f6a4e", "#2362a9", "#9d5bc2", "#e2442c", "#a77a11"][(caseData.chapters ?? []).length % 5],
      order: (caseData.chapters ?? []).length,
      momentIds,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await patchCase((current) => ({ ...current, chapters: [...(current.chapters ?? []), chapter] }), {
      activity: { action: "chapters:tag-period", detail: `${chapter.name} · ${momentIds.length} events` },
    });
  };

  const createChildFromPeriod = async (name: string, momentIds: string[]) => {
    const id = await createCaseTimeline(name.trim() || "Untitled period", momentIds, "Created from a Ribbon period selection.", activeGroup?.id ?? null);
    setActiveTimelineId(id);
  };

  const secondaryClass = moreOpen ? "" : "hidden";

  return (
    <div
      className="lex-timeline flex-1 flex flex-col min-h-0"
      style={
        {
          "--tl-bg": "#faf8f5",
          "--tl-card": "#fffdfa",
          "--tl-border": "#dde3e1",
          "--tl-text": "#151c28",
          "--tl-muted": "#67707d",
          "--tl-accent": "#2362a9",
          "--tl-line": "#dde3e1",
          "--tl-font": "LexInter, Inter, system-ui, sans-serif",
          fontSize: `${theme.scale}%`,
        } as CSSProperties
      }
    >
      <div className="tl-header px-8 pt-6 pb-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <h2
            className="text-xl font-bold text-slate-800 whitespace-nowrap"
            style={{ fontFamily: "LexMerriweather, Georgia, serif", color: "#151c28" }}
          >
            Timeline — {activeGroup ? baseMoments.length : uniqueCaseMoments.length} events
          </h2>
          {activeGroup && (
            <span className="rounded-full bg-violet-100 px-2 py-1 text-[10px] font-bold text-violet-800">
              {activeGroup.name}
            </span>
          )}
          {duplicateFileCount > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-1 text-[10px] font-bold text-amber-900">
              ⚠ {duplicateFileCount} duplicate event cop{duplicateFileCount === 1 ? "y" : "ies"}
            </span>
          )}
          {readOnly && (
            <span className="px-2 py-1 rounded-lg bg-amber-100 text-amber-900 text-xs font-bold uppercase tracking-wide">
              Read-only
            </span>
          )}
        </div>
        <div className="order-3 flex w-full flex-wrap items-center gap-1.5 border-t border-slate-200/70 pt-2">
          <span className="mr-1 text-[9px] font-black uppercase tracking-[0.16em] text-slate-400">View</span>
          {([
            ["vertical", "☰ Vertical"],
            ["horizontal", "▥ Horizontal"],
            ["log", "☷ Log"],
            ["river", "〰 River"],
            ["ribbon", "🎗 Ribbon"],
          ] as Array<[TimelineLayout, string]>).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => changeLayout(value)}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-bold transition ${layout === value ? "bg-slate-900 text-white shadow-sm" : "bg-white text-slate-600 hover:bg-slate-100"}`}
            >
              {label}
            </button>
          ))}
          <span className="ml-auto hidden text-[10px] text-slate-400 sm:block">Click a view to switch · filters below</span>
        </div>
        <div className="order-5 flex w-full flex-wrap items-center gap-2 border-t border-slate-200/70 pt-2 text-[10px] text-slate-500">
          <span className="font-bold text-slate-800">Case chronology</span>
          <span className="text-slate-300">›</span>
          <button type="button" onClick={() => setActiveTimelineId(null)} className="font-semibold text-slate-600 hover:text-blue-700">All evidence</button>
          {!activeGroup && implicitParent && (
            <span className="flex items-center gap-2"><span className="text-slate-300">›</span><button type="button" onClick={() => setActiveTimelineId(implicitParent.id)} className="font-semibold text-slate-600 hover:text-blue-700">{implicitParent.name} <span className="text-[9px] font-normal text-slate-400">(implicit parent)</span></button></span>
          )}
          {timelinePath.map((group) => (
            <span key={group.id} className="flex items-center gap-2">
              <span className="text-slate-300">›</span>
              <button type="button" onClick={() => setActiveTimelineId(group.id)} className="font-semibold text-slate-600 hover:text-blue-700">{group.name}</button>
            </span>
          ))}
          <span className="rounded-full bg-slate-100 px-2 py-0.5 font-bold text-slate-500">{activeGroup ? `${childTimelineCount} child${childTimelineCount === 1 ? "" : "ren"}` : `${groups.length} timeline${groups.length === 1 ? "" : "s"}`}</span>
          <span className="ml-auto text-slate-400">Select a parent to see its nested child lanes</span>
        </div>
        <div className="order-4 flex flex-1 flex-wrap items-center gap-2">
          <div className="relative flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-2 py-1.5 text-xs font-semibold text-slate-600">
            <span className="text-slate-500">Timeline</span>
            <button type="button" onClick={() => setTimelineTreeOpen((open) => !open)} className="flex min-w-[130px] max-w-[210px] items-center gap-1 rounded-lg bg-slate-100 px-2 py-1.5 text-left text-xs font-bold text-slate-800" title="Choose a parent or child timeline">
              <span className="min-w-0 flex-1 truncate">{activeGroup?.name || implicitParent?.name || "All evidence"}</span>
              <span className="text-slate-400">▾</span>
            </button>
            {timelineTreeOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setTimelineTreeOpen(false)} />
                <div className="absolute left-0 top-full z-40 mt-1 max-h-80 w-72 overflow-auto rounded-xl border border-slate-200 bg-white p-1.5 shadow-2xl">
                  <button type="button" onClick={() => { setActiveTimelineId(null); setTimelineTreeOpen(false); }} className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs ${!activeGroup ? "bg-slate-900 text-white" : "hover:bg-slate-100"}`}><span>◆</span><span className="font-bold">All evidence</span><span className="ml-auto text-[10px] opacity-60">{caseData.moments.length}</span></button>
                  {groups.map((group) => (
                    <button key={group.id} type="button" onClick={() => { setActiveTimelineId(group.id); setTimelineTreeOpen(false); }} className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs ${activeGroup?.id === group.id ? "bg-slate-900 text-white" : "hover:bg-slate-100"}`} style={{ paddingLeft: 8 + timelineDepth(groups, group) * 14 }}>
                      <span>{timelineDepth(groups, group) > 0 ? "◇" : "◆"}</span>
                      <span className="min-w-0 flex-1 truncate font-semibold">{group.name}</span>
                      <span className="text-[10px] opacity-60">{group.momentIds.length}</span>
                    </button>
                  ))}
                  {groups.length === 0 && <div className="px-2 py-3 text-[11px] text-slate-500">No custom timelines yet.</div>}
                </div>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={() => setBuilderGroup("new")}
            className={`rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 ${secondaryClass}`}
            title="Build a custom timeline around specific events or people"
          >
            + Timeline
          </button>
          <button
            type="button"
            onClick={() => setChaptersOpen(true)}
            className={`rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 ${secondaryClass}`}
            title="Group key events into narrative chapters for the Ribbon"
          >
            Chapters
          </button>
          <button
            type="button"
            onClick={() => setMoreOpen((open) => !open)}
            className={`rounded-xl border px-2.5 py-2 text-xs font-bold ${moreOpen ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 bg-white text-slate-700"}`}
            title="Show secondary timeline options"
          >
            More options
          </button>
          <button
            type="button"
            onClick={() => setShareOpen(true)}
            disabled={visibleMoments.length === 0}
            className="rounded-xl border border-blue-300 bg-blue-50 px-2.5 py-2 text-xs font-bold text-blue-700 hover:bg-blue-100 disabled:opacity-40"
            title="Export this filtered timeline section as a PDF with linked evidence"
          >
            ↗ Share section
          </button>
          {activeGroup && (
            <button
              type="button"
              onClick={() => setBuilderGroup(activeGroup)}
              className={`rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 ${secondaryClass}`}
              title="Edit the selected timeline"
            >
              Edit
            </button>
          )}
          <input
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setLimit(200);
            }}
            placeholder="Search title, date, witness or full text…"
            className="w-48 px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            title="Search titles, dates, witnesses, tags, file names and all extracted document text"
          />
          {filter.trim().length >= 2 && (
            <span className="rounded-lg bg-slate-100 px-2 py-1 text-[10px] font-semibold text-slate-500" title="Documents matched in extracted text">
              {textSearch.searching ? "Searching text…" : `${textSearch.hits.length} text hit${textSearch.hits.length === 1 ? "" : "s"}`}
            </span>
          )}
          <select
            value={yearFilter}
            onChange={(event) => { setYearFilter(event.target.value); setLimit(200); }}
            className={`rounded-xl border border-slate-300 bg-white px-2 py-2 text-xs font-semibold text-slate-700 ${secondaryClass}`}
            title="Filter by year"
          >
            <option value="all">All years</option>
            {years.map((year) => <option key={year} value={year}>{year}</option>)}
          </select>
          <label className={`flex items-center gap-1.5 px-2 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700 ${secondaryClass}`}>
            <input
              type="checkbox"
              checked={dateIssuesOnly}
              onChange={(event) => {
                setDateIssuesOnly(event.target.checked);
                setLimit(200);
              }}
            />
            ⚠ Date issues{redFlagCount > 0 ? ` (${redFlagCount})` : ""}
          </label>
          <label className={`flex items-center gap-1.5 px-2 py-2 rounded-xl border border-amber-300 bg-amber-50 text-xs font-semibold text-amber-800 ${secondaryClass}`}>
            <input
              type="checkbox"
              checked={keyOnly}
              onChange={(event) => {
                setKeyOnly(event.target.checked);
                setLimit(200);
              }}
            />
            ★ Key events{featuredCount > 0 ? ` (${featuredCount})` : ""}
          </label>

          <button
            type="button"
            onClick={() => setThemeOpen(true)}
            className={`rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 ${secondaryClass}`}
            title="Colour theme, accent and font for the timeline"
          >
            Style settings
          </button>
          <button
            type="button"
            onClick={() => setFiltersOpen(true)}
            className={`rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 ${secondaryClass}`}
            title="Tags, source and date period"
          >
            Filters &amp; sort
          </button>
          <button
            onClick={() => setImporting(true)}
            disabled={readOnly || !folderPath}
            className="px-4 py-3 rounded-2xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold shadow disabled:opacity-40 whitespace-nowrap"
            title="Scan the case folder, OCR documents, and draft timeline moments"
          >
            📄 Build from Documents
          </button>
          <button
            onClick={() => setAdding(true)}
            disabled={readOnly}
            className="px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold shadow disabled:opacity-40 whitespace-nowrap"
          >
            ➕ Add Moment
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-8 pt-2">
        {caseData.moments.length === 0 ? (
          <div className="text-center text-slate-500 py-24">
            <p className="mb-2">No moments yet.</p>
            <p>
              Use <strong>Build from Documents</strong> to OCR the case folder into draft moments, or{" "}
              <strong>Add Moment</strong> to enter one by hand.
            </p>
          </div>
        ) : layout === "vertical" ? (
          /* Vertical chronology: chronological top-to-bottom along a rail. */
          <div className="max-w-3xl mx-auto relative pl-10 pb-8">
            <div className="absolute left-[15px] top-2 bottom-2 w-0.5 bg-slate-200" aria-hidden="true" />
            {visibleMoments.map((m) => (
              <div key={m.id} className="relative mb-6 last:mb-0">
                <span
                  className={`absolute -left-[30px] top-5 w-5 h-5 rounded-full ring-4 ring-slate-50 ${STICKER_BG[m.sticker] ?? STICKER_BG.none}`}
                  aria-hidden="true"
                />
                <MomentCard
                  moment={m}
                  readOnly={readOnly}
                  annotationCount={(m.annotations ?? []).length}
                  onToggleFeatured={() => void toggleFeatured(m)}
                  onOpen={() => setPreviewing(m)}
                  onEdit={() => setEditing(m)}
                  onDelete={() => void removeMoment(m)}
                />
              </div>
            ))}
            {visibleMoments.length === 0 && (
              <div className="text-center text-slate-500 py-16">No moments match “{filter}”.</div>
            )}
            {filtered.length > visibleMoments.length && (
              <div className="text-center mt-4">
                <button
                  type="button"
                  onClick={() => setLimit((value) => value + 200)}
                  className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-sm font-semibold"
                >
                  Show more ({filtered.length - visibleMoments.length} remaining)
                </button>
              </div>
            )}
          </div>
        ) : layout === "horizontal" ? (
          /* Horizontal board: chronological left-to-right. */
          <div className="flex gap-4 items-stretch min-w-max pb-4">
            {visibleMoments.map((m) => (
              <div key={m.id} className="w-64 flex-shrink-0 flex flex-col">
                <div className="text-xs text-slate-500 mb-2 font-medium">{m.date}</div>
                <div className={`w-5 h-5 rounded-full self-start mb-3 ${STICKER_BG[m.sticker] ?? STICKER_BG.none}`} />
                <MomentCard
                  moment={m}
                  readOnly={readOnly}
                  annotationCount={(m.annotations ?? []).length}
                  onToggleFeatured={() => void toggleFeatured(m)}
                  onOpen={() => setPreviewing(m)}
                  onEdit={() => setEditing(m)}
                  onDelete={() => void removeMoment(m)}
                />
              </div>
            ))}
            {visibleMoments.length === 0 && <div className="text-center text-slate-500 py-16">No moments match “{filter}”.</div>}
            {filtered.length > visibleMoments.length && (
              <button type="button" onClick={() => setLimit((value) => value + 200)} className="self-center px-4 py-2 ml-4 rounded-xl bg-slate-200 hover:bg-slate-300 text-sm font-semibold">
                Show more ({filtered.length - visibleMoments.length})
              </button>
            )}
          </div>
        ) : layout === "log" ? (
          /* Log format: compact chronological audit rows. */
          <div className="tl-panel max-w-5xl mx-auto rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
            <div className="grid grid-cols-[126px_1fr] gap-4 border-b border-slate-200 bg-slate-50 px-4 py-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">
              <span>Date / Exhibit</span>
              <span>Event, evidence and details</span>
            </div>
            {visibleMoments.map((m) => (
              <LogRow
                key={m.id}
                moment={m}
                readOnly={readOnly}
                redFlag={issueFor(m)?.redFlag}
                annotationCount={(m.annotations ?? []).length}
                onToggleFeatured={() => void toggleFeatured(m)}
                onOpen={() => setPreviewing(m)}
                onEdit={() => setEditing(m)}
                onDelete={() => void removeMoment(m)}
              />
            ))}
            {visibleMoments.length === 0 && <div className="text-center text-slate-500 py-16">No moments match “{filter}”.</div>}
            {filtered.length > visibleMoments.length && <ShowMore remaining={filtered.length - visibleMoments.length} onClick={() => setLimit((value) => value + 200)} />}
          </div>
        ) : layout === "river" ? (
          <RiverReference
            moments={visibleMoments}
            settings={referenceSettings.river}
            folderPath={folderPath}
            readOnly={readOnly}
            onOpen={(moment) => setPreviewing(moment)}
            onToggleFeatured={(moment) => void toggleFeatured(moment)}
            annotationCount={(moment) => (moment.annotations ?? []).length}
            redFlag={(moment) => issueFor(moment)?.redFlag === true}
            remaining={filtered.length - visibleMoments.length}
            onShowMore={() => setLimit((value) => value + 200)}
          />
        ) : layout === "ribbon" ? (
          <RibbonReference
            moments={visibleMoments}
            chapters={caseData.chapters}
            timelines={caseData.timelines}
            activeTimelineId={activeTimelineId}
            onSelectTimeline={(id) => setActiveTimelineId(id)}
            onTagPeriod={tagPeriod}
            onCreateChild={createChildFromPeriod}
            settings={referenceSettings.ribbon}
            folderPath={folderPath}
            readOnly={readOnly}
            onOpen={(moment) => setPreviewing(moment)}
            onToggleFeatured={(moment) => void toggleFeatured(moment)}
            annotationCount={(moment) => (moment.annotations ?? []).length}
            redFlag={(moment) => issueFor(moment)?.redFlag === true}
            remaining={filtered.length - visibleMoments.length}
            onShowMore={() => setLimit((value) => value + 200)}
          />
        ) : null}

      </div>

      {themeOpen && (
        <TimelineStyleSettings
          layout={layout}
          settings={referenceSettings}
          onChange={updateReference}
          onClose={() => setThemeOpen(false)}
        />
      )}

      {filtersOpen && (
        <TimelineFilters
          tags={allTags}
          tagFilters={tagFilters}
          source={sourceFilter}
          from={periodFrom}
          to={periodTo}
          onTags={setTagFilters}
          onSource={setSourceFilter}
          onFrom={setPeriodFrom}
          onTo={setPeriodTo}
          onClear={() => {
            setTagFilters([]);
            setSourceFilter("all");
            setPeriodFrom("");
            setPeriodTo("");
            setYearFilter("all");
          }}
          onClose={() => setFiltersOpen(false)}
        />
      )}

      {builderGroup && (
        <TimelineGroupBuilder
          group={builderGroup === "new" ? null : builderGroup}
          groups={groups}
          moments={uniqueCaseMoments}
          onClose={() => setBuilderGroup(null)}
          onSave={async (name, description, momentIds, parentId) => {
            if (builderGroup === "new") {
              const id = await createCaseTimeline(name, momentIds, description, parentId);
              setActiveTimelineId(id);
            } else {
              await updateCaseTimeline(builderGroup.id, { name, description, momentIds, parentId });
              setActiveTimelineId(builderGroup.id);
            }
            setBuilderGroup(null);
          }}
          onDelete={builderGroup === "new" ? undefined : async () => {
            const group = builderGroup as CaseTimelineGroup;
            await deleteCaseTimeline(group.id);
            setActiveTimelineId(null);
            setBuilderGroup(null);
          }}
        />
      )}

      {chaptersOpen && (
        <ChapterManager
          chapters={caseData.chapters ?? []}
          moments={caseData.moments}
          onClose={() => setChaptersOpen(false)}
          onSave={async (chapters: CaseChapter[]) => {
            await patchCase((current) => ({ ...current, chapters }), { activity: { action: "chapters:save", detail: `${chapters.length} chapters` } });
          }}
        />
      )}
      {previewing && <TimelineEvidenceModal moment={previewing} onClose={() => setPreviewing(null)} />}
      {shareOpen && folderPath && (
        <ShareTimelineModal
          initialMoments={visibleMoments}
          allMoments={caseData.moments}
          viewLabel={layout}
          groupName={activeGroup?.name ?? implicitParent?.name}
          folderPath={folderPath}
          caseData={caseData}
          onClose={() => setShareOpen(false)}
        />
      )}
      {adding && <MomentEditor onClose={() => setAdding(false)} existing={null} />}
      {editing && <MomentEditor onClose={() => setEditing(null)} existing={editing} />}
      {importing && folderPath && (
        <ImportWizard
          folderPath={folderPath}
          existingPaths={caseData.moments.map((m) => m.filePath)}
          onAdd={async (drafts) => {
            await addMomentsBulk(drafts);
          }}
          onClose={() => setImporting(false)}
        />
      )}
    </div>
  );
}
