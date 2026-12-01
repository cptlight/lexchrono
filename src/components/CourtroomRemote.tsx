import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCaseStore } from "../store/useCaseStore";
import { DocumentStage } from "./DocumentStage";
import { AnnotationEditor } from "./AnnotationEditor";
import type { AnnotationEditorHandle } from "./AnnotationEditor";
import { PresentationLayoutPicker } from "./PresentationLayoutPicker";
import { PresenterTools, isAnnotationTool } from "./PresenterTools";
import type { PresenterTool } from "./PresenterTools";
import { TimelineBrowser } from "./TimelineBrowser";
import { ShareOnlinePanel } from "./ShareOnlinePanel";
import type { CourtroomLiveState, TranscriptDoc } from "../types/schema";

interface Props {
  /** Opens the monitor picker / launches the real jury stage. */
  onPresent: () => void;
}

type LiveTimer = NonNullable<CourtroomLiveState["timer"]>;

const TIMER_PRESETS = [1, 2, 5, 10, 15];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function layoutLabel(layout: CourtroomLiveState["layout"]): string {
  if (layout === "split") return "Split";
  if (layout === "transcript") return "Transcript";
  return "Single";
}

/** Normalise a relative evidence path so library metadata matches moments. */
function normalizeEvidencePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function formatAnalysisDate(value?: string): string {
  if (!value) return "";
  const numeric = Number(value);
  // Date-only values must be read in local time; parsing "2025-02-10" as UTC
  // shows the previous day in western time zones, which is unacceptable for a
  // chronology/date-audit tool.
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : /^\d+$/.test(value)
      ? new Date(numeric)
      : new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  try {
    return parsed.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return value;
  }
}

function StatusBadge({ onAir, rehearsal }: { onAir: boolean; rehearsal: boolean }) {
  if (onAir) {
    return (
      <span className="flex items-center gap-2 rounded-full border border-slate-700 bg-slate-100 px-3 py-1.5 text-xs font-black tracking-wider text-slate-900">
        <span className="h-2 w-2 animate-pulse rounded-full bg-red-600" />
        ON AIR
      </span>
    );
  }
  if (rehearsal) {
    return (
      <span className="flex items-center gap-2 rounded-full border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-black tracking-wider text-slate-200">
        <span className="h-2 w-2 rounded-full bg-slate-400" />
        REHEARSAL
      </span>
    );
  }
  return (
    <span className="flex items-center gap-2 rounded-full bg-slate-700 px-3 py-1.5 text-xs font-black tracking-wider text-slate-200">
      <span className="h-2 w-2 rounded-full bg-slate-400" />
      STAGE OFFLINE
    </span>
  );
}

function PaneLabel({ text }: { text: string }) {
  return (
    <div className="pointer-events-none absolute left-2 top-2 z-10 rounded bg-black/70 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-300">
      {text}
    </div>
  );
}

function FocusOverlay({
  spotlight,
  magnifier,
  laserTrail,
}: {
  spotlight?: { x: number; y: number; radius: number } | null;
  magnifier?: { x: number; y: number; scale: number } | null;
  laserTrail?: Array<{ x: number; y: number }>;
}) {
  return (
    <>
      {spotlight && (
        <div
          className="pointer-events-none absolute z-20 rounded-full border-4 border-yellow-300 shadow-[0_0_0_9999px_rgba(0,0,0,0.6)]"
          style={{
            left: `calc(${spotlight.x * 100}% - ${spotlight.radius * 100}%)`,
            top: `calc(${spotlight.y * 100}% - ${spotlight.radius * 100}%)`,
            width: `${spotlight.radius * 200}%`,
            aspectRatio: "1 / 1",
          }}
        />
      )}
      {magnifier && (
        <div
          className="pointer-events-none absolute z-20 flex h-[22%] w-[22%] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-4 border-white/80 bg-white/10"
          style={{ left: `${magnifier.x * 100}%`, top: `${magnifier.y * 100}%` }}
        >
          <span className="rounded bg-black/70 px-1 text-[10px] font-bold text-white">
            {magnifier.scale.toFixed(1)}×
          </span>
        </div>
      )}
      {laserTrail && laserTrail.length > 1 && (
        <svg
          className="pointer-events-none absolute inset-0 z-20 h-full w-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          <polyline
            points={laserTrail.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
            fill="none"
            stroke="#ef4444"
            strokeWidth={0.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={0.7}
          />
        </svg>
      )}
    </>
  );
}

function InkOverlay({
  strokes,
  draft,
  color,
}: {
  strokes: Array<{ color: string; points: Array<{ x: number; y: number }> }>;
  draft: Array<{ x: number; y: number }> | null;
  color: string;
}) {
  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
    >
      {strokes.map((stroke, index) => (
        <polyline
          key={index}
          points={stroke.points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
          fill="none"
          stroke={stroke.color}
          strokeWidth={0.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {draft && draft.length > 1 && (
        <polyline
          points={draft.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
          fill="none"
          stroke={color}
          strokeWidth={0.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

interface ClipRange {
  startMs: number | null;
  endMs: number | null;
  startPage: number | null;
  startLine: number | null;
  endPage: number | null;
  endLine: number | null;
}

/**
 * Accept both the current schema shape ({ startMs, endMs }) and the positional
 * designation shape ({ start: { page, line, timeMs }, end: ... }) so the
 * transcript pane keeps highlighting if the live-state contract is extended.
 */
function clipRangeOf(clip: CourtroomLiveState["activeClip"]): ClipRange | null {
  if (!clip) return null;
  const raw = clip as unknown as {
    startMs?: number;
    endMs?: number;
    start?: { page?: number; line?: number; timeMs?: number };
    end?: { page?: number; line?: number; timeMs?: number };
  };
  const pickMs = (direct: number | undefined, nested: number | undefined): number | null =>
    typeof direct === "number" ? direct : typeof nested === "number" ? nested : null;
  return {
    startMs: pickMs(raw.startMs, raw.start?.timeMs),
    endMs: pickMs(raw.endMs, raw.end?.timeMs),
    startPage: typeof raw.start?.page === "number" ? raw.start.page : null,
    startLine: typeof raw.start?.line === "number" ? raw.start.line : null,
    endPage: typeof raw.end?.page === "number" ? raw.end.page : null,
    endLine: typeof raw.end?.line === "number" ? raw.end.line : null,
  };
}

function isWithinPosition(
  page: number,
  line: number,
  startPage: number,
  startLine: number,
  endPage: number,
  endLine: number,
): boolean {
  if (page < startPage || page > endPage) return false;
  if (page === startPage && line < startLine) return false;
  if (page === endPage && line > endLine) return false;
  return true;
}

function TranscriptPane({
  doc,
  activeClip,
}: {
  doc: TranscriptDoc | null;
  activeClip: CourtroomLiveState["activeClip"];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const clip = clipRangeOf(activeClip);

  useEffect(() => {
    const element = scrollRef.current?.querySelector<HTMLElement>('[data-in-clip="true"]');
    if (element) element.scrollIntoView({ block: "center" });
  }, [doc?.id, clip?.startMs, clip?.endMs, clip?.startPage, clip?.startLine]);

  if (!doc) {
    return (
      <div className="flex h-full items-center justify-center bg-slate-950 p-6 text-center text-sm text-slate-400">
        No transcript selected. Open <span className="font-semibold text-slate-200">Layout</span> to pick one.
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto bg-slate-950 p-4 text-sm text-slate-200">
      <div className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">{doc.name}</div>
      {doc.pages.map((page) => (
        <div key={page.page} className="mb-3">
          <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Page {page.page}
          </div>
          {page.lines.map((line) => {
            const inClip =
              clip != null &&
              (clip.startMs != null && clip.endMs != null
                ? line.timeMs != null && line.timeMs >= clip.startMs && line.timeMs <= clip.endMs
                : clip.startPage != null && clip.endPage != null
                  ? isWithinPosition(
                      page.page,
                      line.line,
                      clip.startPage,
                      clip.startLine ?? 0,
                      clip.endPage,
                      clip.endLine ?? Number.MAX_SAFE_INTEGER,
                    )
                  : false);
            return (
              <div
                key={`${page.page}-${line.line}`}
                data-in-clip={inClip ? "true" : undefined}
                className={`flex gap-2 rounded px-2 py-0.5 ${
                  inClip ? "bg-slate-700 text-slate-100" : ""
                }`}
              >
                <span className="w-7 shrink-0 text-right font-mono text-[10px] text-slate-500">
                  {line.line}
                </span>
                {line.speaker && (
                  <span className="w-20 shrink-0 truncate font-semibold text-slate-300">{line.speaker}</span>
                )}
                <span className="min-w-0 flex-1">{line.text}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/**
 * The Simple Mode "Present" page: everything the operator needs during a
 * hearing. The jury stage renders the same live state; this window is the
 * control surface (and rehearsal preview).
 */
export function CourtroomRemote({ onPresent }: Props) {
  const {
    caseData,
    courtroom,
    stageConnected,
    previewConnected,
    openPreview,
    updateCourtroom,
    stepTimeline,
    jumpToExhibit,
    exitCourtroomMode,
    setPresentationTimeline,
    logPresentation,
    loadTranscript,
  } = useCaseStore();

  const [exInput, setExInput] = useState("");
  const [tool, setTool] = useState<PresenterTool>("pointer");
  const [color, setColor] = useState("#facc15");
  const [width, setWidth] = useState(4);
  const [spotlightRadius, setSpotlightRadius] = useState(0.12);
  const [magnifierScale, setMagnifierScale] = useState(2);
  const [showLayoutPicker, setShowLayoutPicker] = useState(false);
  const [showTimelineBrowser, setShowTimelineBrowser] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 1200,
  );
  const [evidenceInfoOpen, setEvidenceInfoOpen] = useState(true);
  const [transcriptDoc, setTranscriptDoc] = useState<TranscriptDoc | null>(null);
  const [inkPoints, setInkPoints] = useState<Array<{ x: number; y: number }> | null>(null);
  const [timerPresetMin, setTimerPresetMin] = useState(5);
  const [notesText, setNotesText] = useState("");
  const [notesSaved, setNotesSaved] = useState(true);
  const [shareOnlineOpen, setShareOnlineOpen] = useState(false);

  const surfaceRef = useRef<HTMLDivElement>(null);
  const annotationEditorRef = useRef<AnnotationEditorHandle>(null);
  const inkPointsRef = useRef<Array<{ x: number; y: number }> | null>(null);
  const notesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notesMomentRef = useRef<string | null>(null);
  const notesTextRef = useRef("");
  const notesDirtyRef = useRef(false);
  const prevMomentRef = useRef<string | null>(courtroom.activeMomentId);
  const transcriptDocRef = useRef<TranscriptDoc | null>(null);
  const preShowConfigRef = useRef<Partial<CourtroomLiveState> | null>(null);
  const prevStageConnectedRef = useRef(stageConnected);
  const timelineUserOverrideRef = useRef(false);
  const timelineLogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipNextMomentLogRef = useRef(false);

  transcriptDocRef.current = transcriptDoc;

  const active = caseData?.moments.find((m) => m.id === courtroom.activeMomentId);
  const secondary = caseData?.moments.find((m) => m.id === courtroom.secondaryMomentId);
  const layout = courtroom.layout ?? "single";
  const timer = courtroom.timer ?? null;
  const whiteboard = courtroom.whiteboard === true;
  const showAnnotations = courtroom.showAnnotations !== false;
  const overlayTitle = courtroom.overlayTitle !== false;
  const isPdf = active?.fileType === "pdf";
  const isVideo = active?.fileType === "video";
  const annotationMode = !whiteboard && (isAnnotationTool(tool) || tool === "eraser");
  const currentPage = courtroom.currentPage ?? 0;
  const activeAnnotations = (active?.annotations ?? []).filter(
    (annotation) => (annotation.page ?? 0) === currentPage,
  );

  const toggleActiveFeatured = () => {
    if (!active) return;
    void useCaseStore
      .getState()
      .patchCase(
        (current) => ({
          ...current,
          moments: current.moments.map((moment) =>
            moment.id === active.id ? { ...moment, featured: !moment.featured } : moment,
          ),
        }),
        {
          activity: {
            action: "timeline:feature",
            detail: active.title,
            target: active.id,
          },
        },
      )
      .catch(() => undefined);
  };

  /** Zoom the displayed page to the union of its saved highlights so the
   * annotated aspect is unmistakable on the jury display. */
  const focusActiveHighlights = () => {
    if (activeAnnotations.length === 0) return;
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (const annotation of activeAnnotations) {
      const xs = [annotation.x, annotation.x + (annotation.w ?? 0)];
      const ys = [annotation.y, annotation.y + (annotation.h ?? 0)];
      if (annotation.points) {
        for (const point of annotation.points) {
          xs.push(point.x);
          ys.push(point.y);
        }
      }
      minX = Math.min(minX, ...xs);
      maxX = Math.max(maxX, ...xs);
      minY = Math.min(minY, ...ys);
      maxY = Math.max(maxY, ...ys);
    }
    const pad = 0.045;
    const x = Math.max(0, minX - pad);
    const y = Math.max(0, minY - pad);
    const w = Math.min(1 - x, Math.max(0.12, maxX - minX + pad * 2));
    const h = Math.min(1 - y, Math.max(0.12, maxY - minY + pad * 2));
    updateCourtroom({
      popoutBox: {
        id: `focus-${active?.id ?? "exhibit"}-${currentPage}`,
        page: currentPage,
        x,
        y,
        w,
        h,
      },
    });
    logPresentation("focus-highlights", active?.title);
  };

  const activeAnalysis = useMemo(() => {
    if (!active) return null;
    const key = normalizeEvidencePath(active.filePath);
    const file = caseData?.library?.find(
      (candidate) => normalizeEvidencePath(candidate.relativePath) === key,
    );
    return file?.analysis ?? null;
  }, [active, caseData?.library]);

  // `elapsedMs` stores the value the stage should display: it counts up in
  // countup mode and counts down from durationMs in countdown mode.
  const timerDisplay = timer ? formatDuration(timer.elapsedMs) : "00:00";

  // Tick the live timer once per second while running.
  useEffect(() => {
    if (!courtroom.timer?.running) return;
    const interval = setInterval(() => {
      const state = useCaseStore.getState();
      const current = state.courtroom.timer;
      if (!current?.running) return;
      if (current.mode === "countdown") {
        const remaining = Math.max(0, current.elapsedMs - 1000);
        state.updateCourtroom({
          timer: { ...current, elapsedMs: remaining, running: remaining > 0 },
        });
      } else {
        state.updateCourtroom({ timer: { ...current, elapsedMs: current.elapsedMs + 1000 } });
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [courtroom.timer?.running]);

  // `startCourtroomMode` resets the live state, so re-apply the layout / timer /
  // selection the operator configured on the Present page before going on air.
  useEffect(() => {
    const wasConnected = prevStageConnectedRef.current;
    prevStageConnectedRef.current = stageConnected;
    if (wasConnected || !stageConnected) return;
    const patch = preShowConfigRef.current;
    if (!patch) return;
    preShowConfigRef.current = null;
    updateCourtroom(patch);
  }, [stageConnected, updateCourtroom]);

  // Collapse the chronology panel automatically on narrow windows unless the
  // operator has explicitly toggled it.
  useEffect(() => {
    const handleResize = () => {
      if (timelineUserOverrideRef.current) return;
      setShowTimelineBrowser(window.innerWidth >= 1200);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Flush/cancel the debounced timeline-select presentation log on unmount.
  useEffect(
    () => () => {
      if (timelineLogTimerRef.current) clearTimeout(timelineLogTimerRef.current);
    },
    [],
  );

  const requestPresent = (): void => {
    const current = useCaseStore.getState().courtroom;
    const patch: Partial<CourtroomLiveState> = {
      layout: current.layout,
      secondaryMomentId: current.secondaryMomentId ?? null,
      secondaryPage: current.secondaryPage ?? 0,
      transcriptId: current.transcriptId ?? null,
      showAnnotations: current.showAnnotations,
      overlayTitle: current.overlayTitle,
      overlayTitleText: current.overlayTitleText,
      timer: current.timer ?? null,
    };
    if (current.activeMomentId) patch.activeMomentId = current.activeMomentId;
    if (current.currentPage > 0) patch.currentPage = current.currentPage;
    preShowConfigRef.current = patch;
    onPresent();
  };

  const toggleTimelineBrowser = (): void => {
    timelineUserOverrideRef.current = true;
    setShowTimelineBrowser((visible) => !visible);
  };

  /**
   * PowerPoint-style selection: switch the enlarged exhibit from the chronology
   * panel without touching the tool/layout state. Scrolling the panel never
   * calls this — only clicks do.
   */
  const selectFromTimeline = (momentId: string): void => {
    const moment = useCaseStore.getState().caseData?.moments.find((item) => item.id === momentId);
    if (!moment) return;
    if (momentId === useCaseStore.getState().courtroom.activeMomentId) return;
    skipNextMomentLogRef.current = true;
    updateCourtroom({ activeMomentId: momentId, currentPage: 0, isBlackout: false });
    // Debounced so rapid browsing writes at most one presentation-log entry.
    if (timelineLogTimerRef.current) clearTimeout(timelineLogTimerRef.current);
    const exhibitNumber = moment.exhibitNumber;
    timelineLogTimerRef.current = setTimeout(() => {
      timelineLogTimerRef.current = null;
      void useCaseStore
        .getState()
        .logPresentation("timeline-select", exhibitNumber)
        .catch((err) => console.error("Presentation log:", err));
    }, 400);
  };

  // Log the start of the presentation.
  useEffect(() => {
    void useCaseStore
      .getState()
      .logPresentation("start", layout)
      .catch((err) => console.error("Presentation log:", err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Log exhibit changes (not mouse movement).
  useEffect(() => {
    const id = courtroom.activeMomentId;
    if (prevMomentRef.current === id) return;
    prevMomentRef.current = id;
    if (skipNextMomentLogRef.current) {
      skipNextMomentLogRef.current = false;
      return;
    }
    const moment = useCaseStore.getState().caseData?.moments.find((m) => m.id === id);
    void useCaseStore
      .getState()
      .logPresentation("moment", moment?.exhibitNumber)
      .catch((err) => console.error("Presentation log:", err));
  }, [courtroom.activeMomentId]);

  // Load the selected transcript for the transcript layout.
  useEffect(() => {
    let cancelled = false;
    setTranscriptDoc(null);
    if (layout !== "transcript" || !courtroom.transcriptId) return;
    void loadTranscript(courtroom.transcriptId)
      .then((doc) => {
        if (!cancelled) setTranscriptDoc(doc);
      })
      .catch((err) => console.error("Load transcript:", err));
    return () => {
      cancelled = true;
    };
  }, [layout, courtroom.transcriptId, loadTranscript]);

  function broadcastTranscript(doc: TranscriptDoc): void {
    void invoke("emit_transcript_to_stage", { transcriptJson: JSON.stringify(doc) }).catch((err) =>
      console.error("Send transcript to stage:", err),
    );
  }

  // The jury stage keeps its own copy of the selected transcript.
  useEffect(() => {
    if (layout !== "transcript" || !transcriptDoc) return;
    broadcastTranscript(transcriptDoc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, transcriptDoc]);

  // Re-send after a stage/preview reload (the new window starts with no transcript).
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const resend = () => {
      const doc = transcriptDocRef.current;
      const state = useCaseStore.getState();
      if (!doc || (state.courtroom.layout ?? "single") !== "transcript") return;
      broadcastTranscript(doc);
    };
    for (const event of ["stage-ready", "preview-ready"]) {
      listen<null>(event, resend)
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function persistNotes(text: string, momentId: string): Promise<void> {
    return useCaseStore
      .getState()
      .patchCase((current) => ({
        ...current,
        moments: current.moments.map((m) =>
          m.id === momentId ? { ...m, presenterNotes: text } : m,
        ),
      }))
      .then(() => setNotesSaved(true))
      .catch((err) => {
        console.error("Save presenter notes:", err);
      });
  }

  function flushNotes(): Promise<void> {
    if (notesTimerRef.current) {
      clearTimeout(notesTimerRef.current);
      notesTimerRef.current = null;
    }
    if (!notesDirtyRef.current || !notesMomentRef.current) return Promise.resolve();
    notesDirtyRef.current = false;
    return persistNotes(notesTextRef.current, notesMomentRef.current);
  }

  function changeNotes(value: string): void {
    setNotesText(value);
    notesTextRef.current = value;
    notesDirtyRef.current = true;
    setNotesSaved(false);
    if (notesTimerRef.current) clearTimeout(notesTimerRef.current);
    const momentId = notesMomentRef.current;
    if (!momentId) return;
    notesTimerRef.current = setTimeout(() => {
      notesTimerRef.current = null;
      if (!notesDirtyRef.current) return;
      notesDirtyRef.current = false;
      void persistNotes(notesTextRef.current, momentId);
    }, 600);
  }

  // Reset the notes editor when the active exhibit changes (flushing first).
  useEffect(() => {
    const id = active?.id ?? null;
    if (notesMomentRef.current === id) return;
    void flushNotes();
    notesMomentRef.current = id;
    const text = active?.presenterNotes ?? "";
    setNotesText(text);
    notesTextRef.current = text;
    notesDirtyRef.current = false;
    setNotesSaved(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  // Save any pending notes when leaving the Present page.
  useEffect(
    () => () => {
      void flushNotes();
    },
    [],
  );

  const selectTool = (next: PresenterTool): void => {
    setTool(next);
    const patch: Partial<CourtroomLiveState> = {};
    if (next !== "spotlight" && courtroom.spotlight) patch.spotlight = null;
    if (next !== "magnifier" && courtroom.magnifier) patch.magnifier = null;
    if (next !== "laser") {
      if (courtroom.laserPoint) patch.laserPoint = null;
      if (courtroom.laserTrail && courtroom.laserTrail.length > 0) patch.laserTrail = [];
    }
    if (Object.keys(patch).length > 0) updateCourtroom(patch);
  };

  const toggleBlackout = (): void => {
    const next = !courtroom.isBlackout;
    updateCourtroom({ isBlackout: next });
    void logPresentation("blackout", next ? "on" : "off").catch((err) =>
      console.error("Presentation log:", err),
    );
  };

  const changePage = (delta: number): void => {
    const next = Math.max(0, courtroom.currentPage + delta);
    if (next === courtroom.currentPage) return;
    updateCourtroom({ currentPage: next });
    void logPresentation("page", String(next + 1)).catch((err) =>
      console.error("Presentation log:", err),
    );
  };

  const changeOverlayTitleText = (value: string): void => {
    updateCourtroom({ overlayTitleText: value });
  };

  const toggleWhiteboard = (): void => {
    const next = !whiteboard;
    updateCourtroom({ whiteboard: next, liveInkStrokes: [] });
    inkPointsRef.current = null;
    setInkPoints(null);
    setTool("pen");
  };

  const clearOverlays = (): void => {
    updateCourtroom({
      popoutBox: null,
      liveInkStrokes: [],
      laserPoint: null,
      laserTrail: [],
      spotlight: null,
      magnifier: null,
    });
    inkPointsRef.current = null;
    setInkPoints(null);
  };

  const exit = async (): Promise<void> => {
    await flushNotes();
    try {
      await useCaseStore.getState().logPresentation("exit");
    } catch (err) {
      console.error("Log exit:", err);
    }
    try {
      await exitCourtroomMode();
    } catch (err) {
      console.error("Exit courtroom mode:", err);
    }
  };

  const ensureTimer = (): LiveTimer =>
    useCaseStore.getState().courtroom.timer ?? {
      visible: true,
      running: false,
      elapsedMs: 0,
      mode: "countup",
    };

  const patchTimer = (patch: Partial<LiveTimer>): void => {
    updateCourtroom({ timer: { ...ensureTimer(), ...patch } });
  };

  const startPauseTimer = (): void => {
    const current = ensureTimer();
    const patch: Partial<LiveTimer> = { running: !current.running, visible: true };
    // Restart a finished countdown instead of sitting at zero.
    if (!current.running && current.mode === "countdown" && current.elapsedMs <= 0) {
      patch.elapsedMs = current.durationMs ?? timerPresetMin * 60_000;
    }
    patchTimer(patch);
  };

  const resetTimer = (): void => {
    const current = ensureTimer();
    patchTimer({
      running: false,
      elapsedMs:
        current.mode === "countdown"
          ? current.durationMs ?? timerPresetMin * 60_000
          : 0,
    });
  };

  const toggleTimerVisible = (): void => {
    const current = ensureTimer();
    patchTimer({ visible: !current.visible });
  };

  const setTimerMode = (mode: LiveTimer["mode"]): void => {
    const durationMs = timerPresetMin * 60_000;
    patchTimer({
      mode,
      running: false,
      durationMs: mode === "countdown" ? durationMs : undefined,
      elapsedMs: mode === "countdown" ? durationMs : 0,
    });
  };

  const setTimerDuration = (minutes: number): void => {
    setTimerPresetMin(minutes);
    patchTimer({
      mode: "countdown",
      durationMs: minutes * 60_000,
      elapsedMs: minutes * 60_000,
      running: false,
    });
  };

  const surfacePoint = (event: ReactMouseEvent): { x: number; y: number } | null => {
    const element = surfaceRef.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const onSurfaceMouseDown = (event: ReactMouseEvent): void => {
    if (!whiteboard || (tool !== "pen" && tool !== "highlight")) return;
    const point = surfacePoint(event);
    if (!point) return;
    inkPointsRef.current = [point];
    setInkPoints([point]);
    event.preventDefault();
  };

  const onSurfaceMouseMove = (event: ReactMouseEvent): void => {
    const point = surfacePoint(event);
    if (!point) return;

    if (whiteboard && inkPointsRef.current) {
      const points = [...inkPointsRef.current, point];
      inkPointsRef.current = points;
      setInkPoints(points);
      return;
    }

    if (tool === "spotlight") {
      updateCourtroom({ spotlight: { x: point.x, y: point.y, radius: spotlightRadius } });
    } else if (tool === "magnifier") {
      updateCourtroom({ magnifier: { x: point.x, y: point.y, scale: magnifierScale } });
    } else if (tool === "laser") {
      const state = useCaseStore.getState().courtroom;
      const trail = [...(state.laserTrail ?? []), { x: point.x, y: point.y }].slice(-20);
      updateCourtroom({ laserPoint: { x: point.x, y: point.y }, laserTrail: trail });
    }
  };

  const onSurfaceMouseUp = (): void => {
    const points = inkPointsRef.current;
    inkPointsRef.current = null;
    setInkPoints(null);
    if (whiteboard && points && points.length > 1) {
      const state = useCaseStore.getState().courtroom;
      updateCourtroom({
        liveInkStrokes: [...state.liveInkStrokes, { color, points }],
      });
    }
  };

  const onSurfaceMouseLeave = (): void => {
    if (inkPointsRef.current) {
      inkPointsRef.current = null;
      setInkPoints(null);
    }
    if (courtroom.spotlight || courtroom.magnifier || courtroom.laserPoint) {
      updateCourtroom({ spotlight: null, magnifier: null, laserPoint: null, laserTrail: [] });
    }
  };

  // Keyboard + barcode-wedge shortcuts. No stale closures: all state is read
  // from the store at event time.
  useEffect(() => {
    let barcodeBuffer = "";
    let lastDigitAt = 0;

    const handler = (event: KeyboardEvent) => {
      // Do not steal keys (Escape/arrows/space/digits) from an open dialog.
      if (document.querySelector("[data-lex-modal-open]")) return;
      const target = event.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable
      ) {
        return;
      }
      const state = useCaseStore.getState();
      const key = event.key;

      if (key === "ArrowRight") {
        event.preventDefault();
        state.stepTimeline(1);
        return;
      }
      if (key === "ArrowLeft") {
        event.preventDefault();
        state.stepTimeline(-1);
        return;
      }
      if (key === " " || key === "b" || key === "B") {
        // Inside the chronology panel, Space must activate the focused row or
        // filter button for keyboard users; elsewhere Space stays the blackout.
        if (
          key === " " &&
          target instanceof HTMLElement &&
          target.closest('[data-timeline-panel="true"]')
        ) {
          return;
        }
        event.preventDefault();
        const next = !state.courtroom.isBlackout;
        state.updateCourtroom({ isBlackout: next });
        void state
          .logPresentation("blackout", next ? "on" : "off")
          .catch((err) => console.error("Presentation log:", err));
        return;
      }
      if (key === "Escape") {
        event.preventDefault();
        void (async () => {
          try {
            await state.logPresentation("exit");
          } catch (err) {
            console.error("Log exit:", err);
          }
          try {
            await state.exitCourtroomMode();
          } catch (err) {
            console.error("Exit courtroom mode:", err);
          }
        })();
        return;
      }

      // Barcode scanner wedge: rapid digits, then Enter.
      if (/^[0-9]$/.test(key)) {
        const now = Date.now();
        if (now - lastDigitAt > 1500) barcodeBuffer = "";
        lastDigitAt = now;
        barcodeBuffer += key;
        event.preventDefault();
        return;
      }
      if (key === "Enter" && barcodeBuffer) {
        const value = barcodeBuffer;
        barcodeBuffer = "";
        lastDigitAt = 0;
        event.preventDefault();
        state.jumpToExhibit(value);
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const secondaryState: CourtroomLiveState = {
    ...courtroom,
    currentPage: courtroom.secondaryPage ?? 0,
    popoutBox: null,
    laserPoint: null,
    liveInkStrokes: [],
    spotlight: null,
    magnifier: null,
    laserTrail: [],
    videoTimestampMs: 0,
    isVideoPlaying: false,
  };

  return (
    <div className="flex min-h-0 flex-1 select-none flex-col bg-slate-900 text-white">
      {/* Status bar */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-800 bg-slate-950 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <StatusBadge onAir={stageConnected} rehearsal={previewConnected && !stageConnected} />
          <span className="max-w-[240px] truncate text-xs font-semibold text-slate-400">
            {caseData?.caseTitle ?? "LexChrono"}
          </span>
          <span className="rounded-lg bg-slate-800 px-2 py-1 text-[11px] font-bold text-slate-300">
            {layoutLabel(layout)}
          </span>
          {timer && (
            <button
              type="button"
              onClick={toggleTimerVisible}
              title={timer.visible ? "Timer is visible on the jury display" : "Timer is hidden on the jury display"}
              className={`rounded-lg px-2 py-1 font-mono text-[11px] font-bold ${
                timer.visible ? "bg-slate-800 text-slate-100" : "bg-slate-900 text-slate-500"
              }`}
            >
              {timerDisplay}
              {timer.running ? " ●" : ""}
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShareOnlineOpen(true)}
            className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm font-bold text-slate-100 hover:bg-slate-700"
            title="Present through Zoom, Teams or Webex by sharing a clean audience window"
          >
            Share online
          </button>
          {!stageConnected && (
            <button
              type="button"
              onClick={requestPresent}
              title="Choose the jury display and start (or relaunch) the presentation"
              className="rounded-xl bg-slate-100 px-4 py-2 text-sm font-black tracking-wide text-slate-900 hover:bg-white"
            >
              {courtroom.isPresenting ? "Relaunch Stage" : "Go On Air"}
            </button>
          )}
          <button
            type="button"
            onClick={toggleTimelineBrowser}
            aria-pressed={showTimelineBrowser}
            title="Show or hide the full chronology beside the enlarged exhibit"
            className={`rounded-xl px-3 py-2 text-sm font-bold ${
              showTimelineBrowser
                ? "bg-slate-100 text-slate-900 hover:bg-white"
                : "bg-slate-800 text-slate-100 hover:bg-slate-700"
            }`}
          >
            Exhibits
          </button>
          <button
            type="button"
            onClick={() => setShowLayoutPicker(true)}
            className="rounded-xl bg-slate-800 px-3 py-2 text-sm font-bold text-slate-100 hover:bg-slate-700"
          >
            Layout
          </button>
          <button
            type="button"
            onClick={() => void exit()}
            title="Exit the presentation (Escape)"
            className="ml-1 rounded-xl border border-red-500/60 bg-red-700 px-6 py-3 text-base font-black uppercase tracking-wider text-white hover:bg-red-600 active:scale-[0.98]"
          >
            EXIT
          </button>
        </div>
      </div>

      {/* Transport bar */}
      <div className="flex min-h-16 shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-950/80 px-3 py-2">
        <button
          type="button"
          onClick={toggleBlackout}
          title="Blank the jury display (Space or B)"
          className={`rounded-xl px-4 py-3 text-sm font-black tracking-wide transition ${
            courtroom.isBlackout
              ? "bg-red-700 ring-2 ring-red-400/60"
              : "border border-red-500/35 bg-slate-800 hover:bg-slate-700"
          }`}
        >
          {courtroom.isBlackout ? "SCREEN BLANK" : "BLANK SCREEN"}
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => stepTimeline(-1)}
            title="Previous exhibit (←)"
            className="rounded-xl bg-slate-800 px-4 py-3 text-lg font-bold hover:bg-slate-700"
          >
            ◀
          </button>
          <button
            type="button"
            onClick={() => stepTimeline(1)}
            title="Next exhibit (→)"
            className="rounded-xl bg-slate-800 px-4 py-3 text-lg font-bold hover:bg-slate-700"
          >
            ▶
          </button>
        </div>

        <div className="min-w-[160px] flex-1 px-2">
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Now showing</div>
          <div className="truncate text-sm font-bold">
            {active ? `Exhibit ${active.exhibitNumber || "—"} · ${active.title || active.filePath}` : "No exhibit selected"}
          </div>
          <div className="truncate text-[11px] text-slate-400">
            {active ? active.date : ""}
            {isPdf ? ` · page ${courtroom.currentPage + 1}` : ""}
          </div>
        </div>

        <label
          className="flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] font-semibold text-slate-300"
          title="Choose which named timeline is being presented"
        >
          <span className="uppercase tracking-wide text-slate-500">Timeline</span>
          <select
            value={courtroom.timelineId ?? ""}
            onChange={(event) => setPresentationTimeline(event.target.value || null)}
            className="max-w-[190px] rounded-lg bg-slate-800 px-2 py-1.5 text-xs font-bold text-slate-100 outline-none"
          >
            <option value="">All evidence</option>
            {(caseData?.timelines ?? []).map((group) => (
              <option key={group.id} value={group.id}>{group.name} ({group.momentIds.length})</option>
            ))}
          </select>
        </label>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            jumpToExhibit(exInput.trim());
            setExInput("");
          }}
          className="flex"
          title="Jump to exhibit number (scanner digits + Enter also work)"
        >
          <input
            value={exInput}
            onChange={(event) => setExInput(event.target.value)}
            placeholder="Ex #"
            className="w-20 rounded-l-xl bg-slate-800 px-3 py-3 text-center font-bold focus:outline-none focus:ring-2 focus:ring-slate-500"
          />
          <button className="rounded-r-xl bg-slate-700 px-3 py-3 text-sm font-bold text-slate-100 hover:bg-slate-600">
            Go
          </button>
        </form>

        {isPdf && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => changePage(-1)}
              disabled={courtroom.currentPage <= 0}
              title="Previous page"
              className="rounded-xl bg-slate-800 px-3 py-3 text-sm font-bold hover:bg-slate-700 disabled:opacity-40"
            >
              ◀ Page
            </button>
            <span className="w-14 text-center font-mono text-sm font-bold">
              {courtroom.currentPage + 1}
            </span>
            <button
              type="button"
              onClick={() => changePage(1)}
              title="Next page"
              className="rounded-xl bg-slate-800 px-3 py-3 text-sm font-bold hover:bg-slate-700"
            >
              Page ▶
            </button>
          </div>
        )}

        {isVideo && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => updateCourtroom({ isVideoPlaying: !courtroom.isVideoPlaying })}
              title="Play / pause the video exhibit"
              className="rounded-xl bg-slate-800 px-4 py-3 text-sm font-bold hover:bg-slate-700"
            >
              {courtroom.isVideoPlaying ? "⏸ Pause" : "▶ Play"}
            </button>
            <span className="font-mono text-xs text-slate-400">
              {formatDuration(courtroom.videoTimestampMs)}
            </span>
          </div>
        )}
      </div>

      {/* Tools + preview + notes/remote */}
      <div className="flex min-h-0 flex-1">
        <PresenterTools
          tool={tool}
          onToolChange={selectTool}
          color={color}
          onColorChange={setColor}
          width={width}
          onWidthChange={setWidth}
          showAnnotations={showAnnotations}
          onToggleAnnotations={() => updateCourtroom({ showAnnotations: !showAnnotations })}
          whiteboard={whiteboard}
          onToggleWhiteboard={toggleWhiteboard}
          overlayTitle={overlayTitle}
          onToggleOverlayTitle={() => updateCourtroom({ overlayTitle: !overlayTitle })}
          overlayTitleText={courtroom.overlayTitleText ?? ""}
          onOverlayTitleTextChange={changeOverlayTitleText}
          spotlightRadius={spotlightRadius}
          onSpotlightRadiusChange={setSpotlightRadius}
          magnifierScale={magnifierScale}
          onMagnifierScaleChange={setMagnifierScale}
          onUndoAnnotation={() => annotationEditorRef.current?.undoLast()}
          onClearPageAnnotations={() => annotationEditorRef.current?.clearPage()}
          onClearOverlays={clearOverlays}
        />

        {showTimelineBrowser && (
          <TimelineBrowser
            activeMomentId={courtroom.activeMomentId}
            onSelect={selectFromTimeline}
            className="w-[280px] shrink-0"
          />
        )}

        <div className="relative min-w-0 flex-1 bg-slate-800">
          {whiteboard ? (
            <div
              ref={surfaceRef}
              className="absolute inset-0 cursor-crosshair bg-white"
              onMouseDown={onSurfaceMouseDown}
              onMouseMove={onSurfaceMouseMove}
              onMouseUp={onSurfaceMouseUp}
              onMouseLeave={onSurfaceMouseLeave}
            >
              <InkOverlay
                strokes={courtroom.liveInkStrokes}
                draft={inkPoints}
                color={color}
              />
              <FocusOverlay
                spotlight={courtroom.spotlight}
                magnifier={courtroom.magnifier}
                laserTrail={courtroom.laserTrail ?? []}
              />
              <div className="pointer-events-none absolute left-3 top-3 z-10 rounded bg-slate-900/80 px-3 py-1.5 text-xs font-semibold text-white">
                Whiteboard — draw with Pen / Highlight. Clear overlays to wipe.
              </div>
            </div>
          ) : (
            <div className="absolute inset-0 flex gap-2 p-2">
              <div
                ref={surfaceRef}
                className="relative min-w-0 flex-1 overflow-hidden rounded-lg border border-slate-700 bg-black"
                onMouseDown={onSurfaceMouseDown}
                onMouseMove={onSurfaceMouseMove}
                onMouseUp={onSurfaceMouseUp}
                onMouseLeave={onSurfaceMouseLeave}
              >
                {active ? (
                  <DocumentStage moment={active} isPresenter showAnnotations={false} />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-slate-400">
                    <div className="text-lg font-semibold text-slate-300">No exhibit selected</div>
                    <div className="max-w-xs text-sm">
                      Use the arrows or type an exhibit number above to put a document on the jury display.
                    </div>
                  </div>
                )}

                <PaneLabel text="Primary" />

                {active && (
                  <AnnotationEditor
                    ref={annotationEditorRef}
                    moment={active}
                    page={courtroom.currentPage}
                    tool={tool}
                    color={color}
                    width={width}
                    showAnnotations={showAnnotations}
                    enabled={annotationMode}
                  />
                )}

                <FocusOverlay
                  spotlight={courtroom.spotlight}
                  magnifier={courtroom.magnifier}
                  laserTrail={courtroom.laserTrail}
                />
              </div>

              {layout === "split" && (
                <div className="relative min-w-0 flex-1 overflow-hidden rounded-lg border border-slate-700 bg-black">
                  {secondary ? (
                    <DocumentStage
                      key={secondary.id}
                      moment={secondary}
                      isPresenter={false}
                      overrideState={secondaryState}
                      showAnnotations={showAnnotations}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center p-6 text-center text-sm text-slate-400">
                      Pick a secondary exhibit in <span className="px-1 font-semibold text-slate-200">Layout</span>.
                    </div>
                  )}
                  <PaneLabel text="Secondary" />
                </div>
              )}

              {layout === "transcript" && (
                <div className="relative w-[42%] min-w-[260px] overflow-hidden rounded-lg border border-slate-700">
                  <TranscriptPane doc={transcriptDoc} activeClip={courtroom.activeClip ?? null} />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right rail: timer, notes, remote */}
        <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-l border-slate-800 bg-slate-950 p-3">
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Timer</h3>
              <button
                type="button"
                onClick={toggleTimerVisible}
                className={`rounded-lg px-2 py-1 text-[10px] font-bold ${
                  timer?.visible ? "bg-slate-100 text-slate-900" : "bg-slate-800 text-slate-300"
                }`}
                title="Show or hide the timer on the jury display"
              >
                {timer?.visible ? "ON STAGE" : "HIDDEN"}
              </button>
            </div>
            <div
              className={`mb-2 text-center font-mono text-3xl font-bold ${
                timer?.mode === "countdown" && timer.elapsedMs <= 0
                  ? "text-red-300"
                  : "text-white"
              }`}
            >
              {timerDisplay}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={startPauseTimer}
                className="rounded-xl bg-slate-100 px-2 py-2 text-sm font-bold text-slate-900 hover:bg-white"
              >
                {timer?.running ? "⏸ Pause" : "▶ Start"}
              </button>
              <button
                type="button"
                onClick={resetTimer}
                className="rounded-xl bg-slate-800 px-2 py-2 text-sm font-bold hover:bg-slate-700"
              >
                ↺ Reset
              </button>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setTimerMode("countup")}
                className={`rounded-lg px-2 py-1.5 text-xs font-bold ${
                  timer?.mode !== "countdown"
                    ? "bg-slate-100 text-slate-900"
                    : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                Count up
              </button>
              <button
                type="button"
                onClick={() => setTimerMode("countdown")}
                className={`rounded-lg px-2 py-1.5 text-xs font-bold ${
                  timer?.mode === "countdown"
                    ? "bg-slate-100 text-slate-900"
                    : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                Countdown
              </button>
            </div>
            {timer?.mode === "countdown" && (
              <div className="mt-2 flex gap-1">
                {TIMER_PRESETS.map((minutes) => (
                  <button
                    key={minutes}
                    type="button"
                    onClick={() => setTimerDuration(minutes)}
                    className={`flex-1 rounded-lg py-1 text-[11px] font-bold ${
                      timerPresetMin === minutes
                        ? "bg-slate-100 text-slate-900"
                        : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                    }`}
                  >
                    {minutes}m
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                Presenter notes
              </h3>
              <span className="text-[10px] text-slate-500">
                {notesSaved ? "Saved" : "Saving…"}
              </span>
            </div>
            <textarea
              value={notesText}
              onChange={(event) => changeNotes(event.target.value)}
              onBlur={() => void flushNotes()}
              rows={6}
              placeholder="Talking points, anticipated objections, page references — only on this screen."
              className="w-full resize-y rounded-lg border border-slate-700 bg-slate-950 px-2 py-2 text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:border-slate-400 focus:outline-none"
            />
            <div className="mt-2 rounded-lg bg-slate-950 px-2 py-1.5 text-[11px] text-slate-400">
              {active?.privateNotesEnc
                ? "Encrypted private notes — unlock from the Timeline to view."
                : "No encrypted private notes for this exhibit."}
            </div>
          </section>

          <section className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <button
              type="button"
              onClick={() => setEvidenceInfoOpen((open) => !open)}
              aria-expanded={evidenceInfoOpen}
              title="Document date vs file metadata for the active exhibit"
              className="flex w-full items-center justify-between"
            >
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                Evidence info
              </h3>
              <span className="text-[10px] text-slate-500">{evidenceInfoOpen ? "▾" : "▸"}</span>
            </button>
            {evidenceInfoOpen && (
              <div className="mt-2 space-y-1.5 text-[11px] leading-snug text-slate-300">
                {active ? (
                  <>
                    <div className="font-semibold text-white">
                      Exhibit {active.exhibitNumber || "—"} · {active.date || "no date"}
                    </div>
                    <div className="line-clamp-2 text-slate-300">{active.title || active.filePath}</div>
                    <div className="flex flex-wrap items-center gap-1 py-0.5">
                      <button
                        type="button"
                        onClick={toggleActiveFeatured}
                        title="Star this event as a key event (shown in the starred filters)"
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          active.featured
                            ? "bg-slate-100 text-slate-900"
                            : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                        }`}
                      >
                        {active.featured ? "★ Key event" : "☆ Mark key event"}
                      </button>
                      {activeAnnotations.length > 0 && (
                        <button
                          type="button"
                          onClick={focusActiveHighlights}
                          title="Zoom the jury display to the highlighted area on this page"
                          className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-200 hover:bg-slate-700"
                        >
                          Focus {activeAnnotations.length} highlight{activeAnnotations.length === 1 ? "" : "s"}
                        </button>
                      )}
                      {courtroom.popoutBox && (
                        <button
                          type="button"
                          onClick={() => updateCourtroom({ popoutBox: null })}
                          className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-300 hover:bg-slate-700"
                        >
                          Reset zoom
                        </button>
                      )}
                    </div>
                    {activeAnalysis ? (
                      <>
                        <dl className="grid grid-cols-[86px_1fr] gap-x-2 gap-y-0.5">
                          <dt className="text-slate-500">Document</dt>
                          <dd>{formatAnalysisDate(activeAnalysis.documentDate) || "—"}</dd>
                          <dt className="text-slate-500">File modified</dt>
                          <dd>{formatAnalysisDate(activeAnalysis.fileModified) || "—"}</dd>
                        </dl>
                        <div
                          className={`font-semibold ${
                            activeAnalysis.aligned === true
                              ? "text-slate-300"
                              : activeAnalysis.aligned === false
                                ? "text-red-300"
                                : "text-slate-400"
                          }`}
                        >
                          {activeAnalysis.aligned === true
                            ? "✓ Dates aligned"
                            : activeAnalysis.aligned === false
                              ? "⚠ Dates not aligned"
                              : "Date alignment unknown"}
                        </div>
                        {activeAnalysis.redFlag ? (
                          <ul className="space-y-0.5">
                            {((activeAnalysis.flags ?? []).length > 0
                              ? activeAnalysis.flags ?? []
                              : ["Flagged as a date issue"]
                            )
                              .slice(0, 4)
                              .map((flag, index) => (
                                <li key={index} className="text-slate-300">
                                  ⚠ {flag}
                                </li>
                              ))}
                          </ul>
                        ) : (
                          <div className="text-slate-300">✓ No date issues detected</div>
                        )}
                        {activeAnalysis.error && (
                          <div className="break-words text-red-300">
                            Analysis error: {activeAnalysis.error}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="rounded-lg bg-slate-950 px-2 py-1.5 text-slate-400">
                        Analyze dates &amp; metadata in Documents
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-slate-500">No exhibit selected.</div>
                )}
              </div>
            )}
          </section>

        </aside>
      </div>

      {showLayoutPicker && <PresentationLayoutPicker onClose={() => setShowLayoutPicker(false)} />}
      <ShareOnlinePanel
        open={shareOnlineOpen}
        previewConnected={previewConnected}
        onOpenAudience={() => { void openPreview(); }}
        onClose={() => setShareOnlineOpen(false)}
      />
    </div>
  );
}
