import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { DocumentStage } from "./DocumentStage";
import { useCaseStore } from "../store/useCaseStore";
import type { CaseTimeline, CourtroomLiveState, TimelineMoment, TranscriptDoc } from "../types/schema";
import { effectiveTimelineMomentIds } from "../utils/timelines";

function safeParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error("JuryStage: bad event payload:", err);
    return null;
  }
}

function joinCasePath(folderPath: string, relativePath: string): string {
  const folder = folderPath.replace(/[\\/]+$/, "");
  const relative = relativePath.replace(/^[\\/]+/, "");
  return `${folder}/${relative}`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

interface RailEntryProps {
  moment: TimelineMoment;
  active: boolean;
  interactive: boolean;
  onSelect: () => void;
}

function RailEntry({ moment, active, interactive, onSelect }: RailEntryProps) {
  const content = (
    <>
      <span
        className={`absolute left-0 top-1 h-3 w-3 rounded-full ring-2 ${
          active ? "bg-white ring-white/60" : "bg-white/40 ring-white/20"
        }`}
        aria-hidden="true"
      />
      <span className="block text-[11px] font-semibold uppercase tracking-wider">
        {moment.exhibitNumber ? `Exhibit ${moment.exhibitNumber}` : "Exhibit"} · {moment.date}
      </span>
      <span className={`block truncate text-sm ${active ? "font-semibold" : ""}`}>
        {moment.title || moment.filePath}
      </span>
    </>
  );
  const className = `relative pl-7 text-left w-full transition-colors ${
    active ? "text-white" : "text-white/70"
  } ${interactive ? "cursor-pointer hover:text-white" : ""}`;
  return interactive ? (
    <button type="button" onClick={onSelect} className={className} title="Expand this moment">
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
}

function TranscriptView({ live, transcript, folderPath }: { live: CourtroomLiveState; transcript: TranscriptDoc; folderPath: string | null }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  const clip = live.activeClip;
  const startMs = clip?.startMs ?? 0;
  const endMs = clip?.endMs ?? 0;

  // Find the page containing the clip start (or use the control window's page).
  let derivedPage = Math.max(0, live.currentPage);
  if (startMs > 0) {
    const containing = transcript.pages.findIndex((candidate) =>
      candidate.lines.some((line) => line.timeMs !== undefined && line.timeMs >= startMs),
    );
    if (containing >= 0) derivedPage = containing;
  }
  const pageIndex = Math.min(Math.max(0, derivedPage), Math.max(0, transcript.pages.length - 1));
  const page = transcript.pages[pageIndex] ?? transcript.pages[0];

  const timeMs = live.videoTimestampMs;
  let activeLine = 0;
  if (page) {
    page.lines.forEach((line, index) => {
      if (line.timeMs !== undefined && line.timeMs <= timeMs) activeLine = index;
    });
  }

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (clip && timeMs > 0) video.currentTime = Math.max(startMs, timeMs) / 1000;
    if (live.isVideoPlaying && video.paused) video.play().catch(() => undefined);
    if (!live.isVideoPlaying && !video.paused) video.pause();
  }, [clip, timeMs, live.isVideoPlaying]);

  const videoSrc =
    transcript.videoPath && folderPath
      ? convertFileSrc(joinCasePath(folderPath, transcript.videoPath))
      : null;

  if (!page) {
    return <div className="h-full w-full flex items-center justify-center text-white/70">{transcript.name} — no lines</div>;
  }

  return (
    <div className="h-full w-full flex gap-6 p-6 pt-16">
      <div className="flex-1 min-w-0 overflow-hidden bg-slate-950/95 border border-slate-700 rounded-2xl flex flex-col">
        <div className="px-5 py-3 border-b border-slate-800 flex items-center justify-between">
          <div>
            <div className="text-xs uppercase tracking-wider text-slate-400">{transcript.name}</div>
            <div className="text-sm font-semibold text-white">
              Page {page.page}
              {clip ? ` · clip ${formatElapsed(startMs)}–${formatElapsed(endMs)}` : ""}
            </div>
          </div>
          {videoSrc && (
            <button
              type="button"
              className="px-3 py-2 rounded-lg bg-slate-800 text-white text-xs"
              onClick={() => {
                const video = videoRef.current;
                if (!video) return;
                if (clip) video.currentTime = startMs / 1000;
                video.play().catch(() => undefined);
              }}
            >
              ▶ Play
            </button>
          )}
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-1">
          {page.lines.map((line, index) => {
            const isActive = index === activeLine;
            return (
              <div
                key={`${page.page}-${line.line}`}
                className={`flex gap-4 rounded-lg px-2 py-1.5 ${
                  isActive ? "bg-amber-300 text-slate-950 font-semibold" : "text-slate-200"
                }`}
              >
                <span className="w-16 shrink-0 text-xs opacity-70 tabular-nums">
                  {line.line}
                </span>
                <span className="w-16 shrink-0 text-xs opacity-70 tabular-nums">
                  {line.timeMs !== undefined ? formatElapsed(line.timeMs) : ""}
                </span>
                <span className="text-sm leading-relaxed">
                  {line.speaker && <span className="font-bold">{line.speaker}: </span>}
                  {line.text}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="w-[42%] shrink-0 bg-black border border-slate-700 rounded-2xl overflow-hidden flex items-center justify-center">
        {videoSrc ? (
          <video
            ref={videoRef}
            src={videoSrc}
            className="h-full w-full object-contain"
            playsInline
          />
        ) : (
          <div className="p-6 text-center text-sm text-slate-400">
            No video linked to this transcript.
            <br />
            Link one in the transcript panel.
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Rendered by stage.html / preview.html. Driven by events from the control window.
 */
export function JuryStage({ mode = "stage" }: { mode?: "stage" | "preview" }) {
  const [live, setLive] = useState<CourtroomLiveState | null>(null);
  const [data, setData] = useState<CaseTimeline | null>(null);
  const [transcript, setTranscript] = useState<TranscriptDoc | null>(null);
  const [folderPath, setFolderPath] = useState<string | null>(null);

  useEffect(() => {
    try {
      const folder = localStorage.getItem("lex_last_folder");
      if (folder) {
        setFolderPath(folder);
        useCaseStore.setState({ folderPath: folder });
      }
    } catch {
      /* localStorage unavailable */
    }

    let disposed = false;
    let unlisteners: Array<() => void> = [];

    const attach = async () => {
      const registered = await Promise.all([
        listen<string>("courtroom-state-sync", (event) => {
          const next = safeParse<CourtroomLiveState>(event.payload);
          if (next && !disposed) setLive(next);
        }),
        listen<string>("case-data-sync", (event) => {
          const next = safeParse<CaseTimeline>(event.payload);
          if (next && !disposed) setData(next);
        }),
        listen<string>("transcript-sync", (event) => {
          const next = safeParse<TranscriptDoc>(event.payload);
          if (next && !disposed) setTranscript(next);
        }),
        listen<string>("stage-folder-sync", (event) => {
          const folder = event.payload;
          if (typeof folder === "string" && folder && !disposed) {
            setFolderPath(folder);
            useCaseStore.setState({ folderPath: folder });
          }
        }),
      ]);

      if (disposed) {
        for (const unlisten of registered) unlisten();
        return;
      }
      unlisteners = registered;
      const readyEvent = mode === "preview" ? "preview-ready" : "stage-ready";
      await emit(readyEvent).catch(() => undefined);
    };

    void attach();

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [mode]);

  const timelineGroup = data?.timelines?.find((group) => group.id === live?.timelineId);
  const timelineIds = timelineGroup ? new Set(effectiveTimelineMomentIds(data?.timelines, timelineGroup)) : null;
  const moments = timelineIds
    ? (data?.moments ?? []).filter((moment) => timelineIds.has(moment.id))
    : data?.moments ?? [];
  const active = moments.find((m) => m.id === live?.activeMomentId);
  const secondary = moments.find((m) => m.id === live?.secondaryMomentId);
  const interactive = mode === "preview";
  const layout = live?.layout ?? "single";
  const overlayText =
    live?.overlayTitleText ||
    (active ? `Exhibit ${active.exhibitNumber || "—"} — ${active.date} — ${active.title}` : data?.caseTitle ?? "");

  const laserTrail = useMemo(() => live?.laserTrail ?? [], [live?.laserTrail]);

  if (!live || live.isBlackout) {
    return <div className="h-screen w-screen bg-black" />;
  }

  const selectMoment = (id: string) => {
    if (!interactive) return;
    void emit("preview-select-moment", id).catch(() => undefined);
  };

  const annotationsOn = live.showAnnotations !== false;

  return (
    <div className="h-screen w-screen bg-black relative overflow-hidden">
      {/* Ghost vertical chronology as context (single layout). */}
      {layout === "single" && moments.length > 0 && (
        <div
          className={`absolute inset-y-0 left-0 z-0 w-[38%] min-w-[380px] transition-opacity duration-500 ${
            active ? "opacity-[0.22]" : "opacity-50"
          }`}
          aria-hidden={!interactive}
        >
          <div className="relative h-full px-10 py-8">
            <div className="absolute left-[49px] top-10 bottom-10 w-px bg-white/40" aria-hidden="true" />
            <div className="relative flex h-full flex-col justify-around gap-1">
              {moments.map((moment) => (
                <RailEntry
                  key={moment.id}
                  moment={moment}
                  active={moment.id === live.activeMomentId}
                  interactive={interactive}
                  onSelect={() => selectMoment(moment.id)}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Main exhibit content */}
      {layout === "transcript" ? (
        transcript ? (
          <TranscriptView live={live} transcript={transcript} folderPath={folderPath} />
        ) : (
          <div className="h-full w-full flex items-center justify-center text-slate-400">
            Select a transcript in the Present panel.
          </div>
        )
      ) : live.whiteboard ? (
        <div className="relative z-10 h-full w-full bg-white">
          <svg className="absolute inset-0 h-full w-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
            {live.liveInkStrokes.map((stroke, index) => (
              <polyline
                key={index}
                fill="none"
                stroke={stroke.color}
                strokeWidth="0.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={stroke.points.map((point) => `${point.x * 100},${point.y * 100}`).join(" ")}
              />
            ))}
          </svg>
        </div>
      ) : layout === "split" && active && secondary ? (
        <div className="relative z-10 h-full w-full flex gap-2 p-2 pt-12">
          <div className="flex-1 min-w-0 flex flex-col bg-black rounded-lg overflow-hidden">
            <div className="px-3 py-1.5 text-xs text-white/80 bg-slate-900 border-b border-slate-700 truncate">
              Exhibit {active.exhibitNumber || "—"} — {active.title}
            </div>
            <div className="flex-1 min-h-0">
              <DocumentStage
                moment={active}
                isPresenter={false}
                overrideState={live}
                transparent
                showAnnotations={annotationsOn}
              />
            </div>
          </div>
          <div className="flex-1 min-w-0 flex flex-col bg-black rounded-lg overflow-hidden">
            <div className="px-3 py-1.5 text-xs text-white/80 bg-slate-900 border-b border-slate-700 truncate">
              Exhibit {secondary.exhibitNumber || "—"} — {secondary.title}
            </div>
            <div className="flex-1 min-h-0">
              <DocumentStage
                moment={secondary}
                isPresenter={false}
                overrideState={live}
                transparent
                showAnnotations={annotationsOn}
                pageOverride={live.secondaryPage ?? 0}
              />
            </div>
          </div>
        </div>
      ) : active ? (
        <div
          key={`${active.id}-${live.currentPage}`}
          className="stage-expand relative z-10 h-full w-full flex items-center justify-center pointer-events-none"
        >
          <DocumentStage
            moment={active}
            isPresenter={false}
            overrideState={live}
            transparent
            showAnnotations={annotationsOn}
          />
        </div>
      ) : (
        <div className="relative z-10 h-full w-full flex items-center justify-center">
          <div className="text-white text-3xl font-light tracking-wide">{data?.caseTitle}</div>
        </div>
      )}

      {/* Lower third exhibit title */}
      {live.overlayTitle !== false && layout !== "transcript" && !live.whiteboard && (
        <div className="absolute bottom-6 left-6 z-30 max-w-[70%] rounded-lg bg-black/80 px-5 py-3 text-white shadow-2xl border-l-4 border-amber-400">
          <div className="text-xs uppercase tracking-widest text-amber-300">Now showing</div>
          <div className="text-lg font-semibold truncate">{overlayText}</div>
        </div>
      )}

      {/* Timer */}
      {live.timer?.visible && (
        <div className="absolute top-4 right-6 z-30 rounded-lg bg-black/80 px-4 py-2 text-white font-mono text-2xl tabular-nums">
          {formatElapsed(live.timer.elapsedMs)}
        </div>
      )}

      {/* Spotlight */}
      {live.spotlight && !live.whiteboard && (
        <div
          className="absolute inset-0 z-20 pointer-events-none"
          style={{
            background: `radial-gradient(circle at ${live.spotlight.x * 100}% ${live.spotlight.y * 100}%, transparent 0, transparent ${
              live.spotlight.radius * 100
            }%, rgba(0,0,0,0.86) ${live.spotlight.radius * 100 + 2}%)`,
          }}
        />
      )}

      {/* Magnifier lens */}
      {live.magnifier && !live.whiteboard && (
        <div
          className="absolute z-30 pointer-events-none rounded-full border-4 border-white/80 shadow-2xl bg-white/10 backdrop-blur-[1px]"
          style={{
            width: 220,
            height: 220,
            left: `calc(${live.magnifier.x * 100}% - 110px)`,
            top: `calc(${live.magnifier.y * 100}% - 110px)`,
          }}
        >
          <div className="absolute inset-0 flex items-center justify-center text-white/80 text-sm font-semibold">
            {live.magnifier.scale.toFixed(1)}× lens
          </div>
        </div>
      )}

      {/* Laser trail + point */}
      {laserTrail.map((point, index) => (
        <div
          key={`${point.x}-${point.y}-${index}`}
          className="absolute z-30 h-3 w-3 rounded-full bg-red-500 shadow-lg shadow-red-500/60 pointer-events-none"
          style={{
            left: `calc(${point.x * 100}% - 6px)`,
            top: `calc(${point.y * 100}% - 6px)`,
            opacity: 0.25 + (index / Math.max(1, laserTrail.length)) * 0.7,
          }}
        />
      ))}
      {live.laserPoint && (
        <div
          className="absolute z-30 h-5 w-5 rounded-full bg-red-500 shadow-lg shadow-red-500/70 pointer-events-none"
          style={{
            left: `calc(${live.laserPoint.x * 100}% - 10px)`,
            top: `calc(${live.laserPoint.y * 100}% - 10px)`,
          }}
        />
      )}

      {interactive && (
        <div className="absolute bottom-4 right-6 z-30 bg-black/70 text-white/80 px-3 py-1.5 rounded-lg text-sm">
          Preview — click a chronology entry to expand it
        </div>
      )}
    </div>
  );
}
