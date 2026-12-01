import { useEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { pdfjs } from "../utils/pdfWorker";
import { useCaseStore } from "../store/useCaseStore";
import { useAnnotationContentBox } from "../hooks/useAnnotationContentBox";
import {
  assetUrlFor,
  baseNameOf,
  extensionOf,
  FileTooLargeError,
  isLegacyWordExt,
  isRichRenderKind,
  loadRichContent,
  resolveRenderKind,
} from "../utils/documentRender";
import type { EmailView, LoadedContent, RenderKind } from "../utils/documentRender";
import type { Annotation, CourtroomLiveState, TimelineMoment } from "../types/schema";

interface Props {
  moment: TimelineMoment;
  interactiveTool?: "zoom" | "pen" | "laser";
  isPresenter: boolean;
  overrideState?: CourtroomLiveState;
  /** Transparent letterbox so a background chronology can show through. */
  transparent?: boolean;
  /** Render saved annotations for the current page. */
  showAnnotations?: boolean;
  /** Override the live page (used by the secondary exhibit in split layout). */
  pageOverride?: number;
}

/** Tailwind child selectors that give injected document HTML readable typography. */
const RICH_DOC_CLASSES = [
  "text-[15px] leading-relaxed text-slate-900",
  "[&_h1]:mb-4 [&_h1]:text-2xl [&_h1]:font-bold",
  "[&_h2]:mb-3 [&_h2]:text-xl [&_h2]:font-bold",
  "[&_h3]:mb-2 [&_h3]:text-lg [&_h3]:font-semibold",
  "[&_h4]:mb-2 [&_h4]:text-base [&_h4]:font-semibold",
  "[&_p]:mb-3",
  "[&_ul]:mb-3 [&_ul]:list-disc [&_ul]:pl-6",
  "[&_ol]:mb-3 [&_ol]:list-decimal [&_ol]:pl-6",
  "[&_li]:mb-1",
  "[&_table]:mb-4 [&_table]:w-full [&_table]:border-collapse",
  "[&_td]:border [&_td]:border-slate-300 [&_td]:px-2 [&_td]:py-1 [&_td]:align-top [&_td]:break-words",
  "[&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-100 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left",
  "[&_img]:h-auto [&_img]:max-w-full",
  "[&_blockquote]:mb-3 [&_blockquote]:border-l-4 [&_blockquote]:border-slate-300 [&_blockquote]:pl-4 [&_blockquote]:text-slate-600",
  "[&_a]:text-blue-700 [&_a]:underline",
  "[&_pre]:mb-3 [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:rounded [&_pre]:bg-slate-100 [&_pre]:p-3",
  "[&_hr]:my-4 [&_hr]:border-slate-200",
].join(" ");

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function richLoadingLabel(kind: RenderKind, filePath: string): string {
  const ext = extensionOf(filePath);
  if (kind === "spreadsheet") return "Loading spreadsheet…";
  if (kind === "email") return "Loading email…";
  if (kind === "html") return "Loading HTML document…";
  if (kind === "text") return "Loading text file…";
  if (kind === "document") {
    return isLegacyWordExt(ext) ? "Preparing document…" : "Loading Word document…";
  }
  return "Loading exhibit…";
}

function imageFallbackMessage(ext: string): string {
  if (ext === "heic" || ext === "heif") {
    return "HEIC/HEIF photos are not supported by this display. Export the photo as JPG/PNG (or print it to PDF), then re-add the exhibit.";
  }
  if (ext === "avif") {
    return "This AVIF image could not be decoded by this display. Convert it to JPG/PNG (or PDF) to present it.";
  }
  if (ext === "tif" || ext === "tiff") {
    return "TIFF images are not supported by this display. Convert it to JPG/PNG or PDF to present it.";
  }
  return "This image could not be decoded. Convert it to JPG/PNG or PDF, then re-add the exhibit.";
}

function audioFallbackMessage(ext: string): string {
  if (ext === "wma") {
    return "WMA audio is not supported by this display. Convert the recording to MP3 or M4A to present it.";
  }
  return "This audio file could not be played. Convert it to MP3 or M4A to present it.";
}

function AnnotationView({ annotation }: { annotation: Annotation }) {
  const { kind, color, x, y, w, h, points, text } = annotation;
  const box = { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` };

  if ((kind === "pen" || kind === "arrow") && points && points.length > 1) {
    const pts = points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ");
    const end = points[points.length - 1];
    return (
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline
          fill="none"
          stroke={color}
          strokeWidth={kind === "arrow" ? 0.5 : Math.max(0.3, (annotation.width ?? 4) / 6)}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={pts}
        />
        {kind === "arrow" && <circle cx={end.x * 100} cy={end.y * 100} r={0.9} fill={color} />}
      </svg>
    );
  }

  if (kind === "highlight") {
    return <div className="absolute rounded-sm" style={{ ...box, backgroundColor: color, opacity: 0.35 }} />;
  }
  if (kind === "redact") {
    return <div className="absolute bg-black" style={box} />;
  }
  if (kind === "underline") {
    return (
      <div
        className="absolute"
        style={{
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
          borderBottom: `${Math.max(2, (annotation.width ?? 4) * 0.7)}px solid ${color}`,
        }}
      />
    );
  }
  if (kind === "box") {
    return <div className="absolute rounded-sm" style={{ ...box, border: `3px solid ${color}` }} />;
  }
  if (kind === "text") {
    return (
      <div
        className="absolute rounded px-1 py-0.5 font-semibold"
        style={{
          ...box,
          color,
          backgroundColor: "rgba(0,0,0,0.55)",
          fontSize: "clamp(11px, 1.1vw, 22px)",
          whiteSpace: "pre-wrap",
          overflow: "hidden",
        }}
      >
        {text}
      </div>
    );
  }
  return null;
}

function AnnotationLayer({
  page,
  annotations,
  containerRef,
}: {
  page: number;
  annotations: Annotation[];
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const contentBox = useAnnotationContentBox(containerRef, [page]);
  const visible = annotations.filter((annotation) => (annotation.page ?? 0) === page);
  if (visible.length === 0) return null;
  return (
    <div
      className="absolute inset-0 pointer-events-none z-10"
      style={
        contentBox
          ? {
              left: contentBox.left,
              top: contentBox.top,
              width: contentBox.width,
              height: contentBox.height,
              right: "auto",
              bottom: "auto",
            }
          : undefined
      }
    >
      {visible.map((annotation) => (
        <AnnotationView key={annotation.id} annotation={annotation} />
      ))}
    </div>
  );
}

function InfoCard({
  icon,
  title,
  message,
  detail,
}: {
  icon: string;
  title: string;
  message: string;
  detail?: string;
}) {
  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="w-full max-w-xl rounded-2xl border border-slate-700 bg-slate-900/90 p-8 text-center text-slate-200 shadow-2xl">
        <div className="mb-3 text-4xl">{icon}</div>
        <div className="text-lg font-bold text-white">{title}</div>
        <p className="mt-2 text-sm leading-relaxed text-slate-300">{message}</p>
        {detail && (
          <div className="mt-4 break-all rounded-lg bg-black/40 px-3 py-2 font-mono text-[11px] text-slate-400">
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}

function LoadingCard({ label, detail }: { label: string; detail?: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-slate-600 border-t-slate-200" />
        <div className="text-sm font-semibold text-slate-300">{label}</div>
        {detail && <div className="max-w-md break-all font-mono text-[11px] text-slate-500">{detail}</div>}
      </div>
    </div>
  );
}

function EmailHeader({ email }: { email: EmailView }) {
  return (
    <div className="mb-6 rounded-xl border border-slate-300 bg-slate-50 p-5 text-slate-800">
      <div className="text-lg font-bold text-slate-900">{email.subject}</div>
      <dl className="mt-3 grid grid-cols-[64px_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="font-semibold text-slate-500">From</dt>
        <dd className="break-words">{email.from || "—"}</dd>
        <dt className="font-semibold text-slate-500">To</dt>
        <dd className="break-words">{email.to || "—"}</dd>
        {email.cc && (
          <>
            <dt className="font-semibold text-slate-500">CC</dt>
            <dd className="break-words">{email.cc}</dd>
          </>
        )}
        <dt className="font-semibold text-slate-500">Date</dt>
        <dd>{email.date || "—"}</dd>
      </dl>
    </div>
  );
}

export function DocumentStage({
  moment,
  interactiveTool,
  isPresenter,
  overrideState,
  transparent = false,
  showAnnotations = true,
  pageOverride,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const richScrollRef = useRef<HTMLDivElement>(null);
  const lastScrollEmitRef = useRef(0);

  const [pdf, setPdf] = useState<any>(null);
  const [pageCount, setPageCount] = useState(0);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  // Snapshot of the rendered PDF canvas as a data URL, captured after each
  // render. Reading canvasRef.current.toDataURL() during render is not reactive
  // (and blanks on re-renders), so the popout crop uses this state instead.
  const [renderedUrl, setRenderedUrl] = useState<string | null>(null);
  // Parsed content for document / spreadsheet / email / text / html exhibits.
  const [rich, setRich] = useState<LoadedContent | null>(null);
  const [richLoading, setRichLoading] = useState(false);
  const [richError, setRichError] = useState<string | null>(null);

  const { folderPath, courtroom, updateCourtroom } = useCaseStore();
  const live = overrideState ?? courtroom;
  const pageIndex = pageOverride ?? live.currentPage;

  const kind = resolveRenderKind(moment);
  const richKind = isRichRenderKind(kind);
  const ext = extensionOf(moment.filePath);
  const fileName = baseNameOf(moment.filePath);
  const pageNum = Math.min(Math.max(1, pageIndex + 1), pageCount || 1);
  const annotationPage = kind === "pdf" ? pageIndex : 0;

  // Reset + load the source asset whenever the exhibit or case folder changes.
  useEffect(() => {
    setPdf(null);
    setPageCount(0);
    setImgUrl(null);
    setImageError(false);
    setMediaError(false);
    setRenderedUrl(null);
    if (!folderPath) return;

    if (kind === "pdf") {
      let cancelled = false;
      const url = assetUrlFor(folderPath, moment.filePath);
      pdfjs
        .getDocument(url)
        .promise.then((doc: any) => {
          if (cancelled) return;
          setPdf(doc);
          setPageCount(doc.numPages);
        })
        .catch((err: unknown) => console.error("PDF load:", err));
      return () => {
        cancelled = true;
      };
    }

    if (kind === "image") {
      setImgUrl(assetUrlFor(folderPath, moment.filePath));
    }
    return undefined;
  }, [folderPath, moment.id, moment.filePath, moment.fileType, kind]);

  // Render the current PDF page (clamped) and capture it for the popout crop.
  useEffect(() => {
    if (!pdf) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    setRenderedUrl(null);

    (async () => {
      try {
        const safePage = Math.min(Math.max(1, pageIndex + 1), pageCount || 1);
        const page: any = await pdf.getPage(safePage);
        if (cancelled) return;

        const dpr = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale: 1.5 * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        // pdf.js 4.x render parameters.
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        if (cancelled) return;

        try {
          setRenderedUrl(canvas.toDataURL("image/png"));
        } catch (err) {
          console.error("PDF popout capture failed:", err);
        }
      } catch (err) {
        if (!cancelled) console.error("PDF render:", err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdf, pageNum, pageCount, pageIndex]);

  // Parse rich documents (docx / xlsx / eml / txt / html) lazily.
  useEffect(() => {
    setRich(null);
    setRichError(null);
    setRichLoading(false);
    if (!folderPath || !richKind) return;

    let cancelled = false;
    setRichLoading(true);
    loadRichContent(folderPath, moment.filePath, kind)
      .then((content) => {
        if (!cancelled) setRich(content);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRichError(
          err instanceof FileTooLargeError
            ? err.message
            : `Could not open this file. ${describeError(err)}`,
        );
      })
      .finally(() => {
        if (!cancelled) setRichLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [folderPath, moment.id, moment.filePath, moment.fileType, kind, richKind]);

  // Video/audio playback state comes from the presenter (control window).
  useEffect(() => {
    if (isPresenter) return;
    const element = videoRef.current ?? audioRef.current;
    if (!element) return;
    const target = live.videoTimestampMs / 1000;
    if (Number.isFinite(target) && Math.abs(element.currentTime - target) > 0.25) {
      try {
        element.currentTime = target;
      } catch {
        /* seeking before metadata is ready — next update will resync */
      }
    }
    if (live.isVideoPlaying && element.paused) {
      element.play().catch(() => {});
    } else if (!live.isVideoPlaying && !element.paused) {
      element.pause();
    }
  }, [isPresenter, live.videoTimestampMs, live.isVideoPlaying, moment.id]);

  // Presenter scrolls a long document → mirror the relative position on stage.
  useEffect(() => {
    if (isPresenter) return;
    if (!richKind) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<string>("stage-doc-scroll", (event) => {
      try {
        const payload = JSON.parse(event.payload) as { momentId?: string; ratio?: number };
        if (payload.momentId !== moment.id || typeof payload.ratio !== "number") return;
        const element = richScrollRef.current;
        if (!element) return;
        const max = element.scrollHeight - element.clientHeight;
        if (max <= 0) return;
        const ratio = Math.max(0, Math.min(1, payload.ratio));
        element.scrollTop = ratio * max;
      } catch {
        /* ignore malformed scroll payloads */
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isPresenter, richKind, moment.id]);

  // Start each exhibit at the top of the page.
  useEffect(() => {
    if (richScrollRef.current) richScrollRef.current.scrollTop = 0;
  }, [moment.id, richKind]);

  const onRichScroll = (): void => {
    if (!isPresenter) return;
    const element = richScrollRef.current;
    if (!element) return;
    const now = performance.now();
    if (now - lastScrollEmitRef.current < 80) return;
    lastScrollEmitRef.current = now;
    const max = element.scrollHeight - element.clientHeight;
    if (max <= 0) return;
    const ratio = Math.max(0, Math.min(1, element.scrollTop / max));
    void emit("stage-doc-scroll", JSON.stringify({ momentId: moment.id, ratio })).catch(() => {});
  };

  const onTimeUpdate = (e: SyntheticEvent<HTMLMediaElement>) => {
    const element = e.currentTarget;
    updateCourtroom({
      videoTimestampMs: Math.floor(element.currentTime * 1000),
      isVideoPlaying: !element.paused,
    });
  };
  const onPlay = () => updateCourtroom({ isVideoPlaying: true });
  const onPause = () => updateCourtroom({ isVideoPlaying: false });

  const videoSrc =
    kind === "video" && folderPath ? assetUrlFor(folderPath, moment.filePath) : null;
  const audioSrc =
    kind === "audio" && folderPath ? assetUrlFor(folderPath, moment.filePath) : null;

  const popout = live.popoutBox;
  const popoutSrc = kind === "image" ? imgUrl : kind === "pdf" ? renderedUrl : null;

  return (
    <div
      ref={containerRef}
      className={`w-full h-full flex items-center justify-center relative overflow-hidden ${
        transparent ? "" : "bg-black"
      } ${
        interactiveTool === "pen" ? "cursor-pencil" : interactiveTool === "laser" ? "cursor-none" : ""
      }`}
    >
      {kind === "image" && imgUrl && !imageError && (
        <img
          key={moment.id}
          src={imgUrl}
          data-annotation-surface="true"
          className="max-w-full max-h-full object-contain"
          draggable={false}
          onError={() => setImageError(true)}
        />
      )}

      {kind === "image" && imageError && (
        <InfoCard
          icon="🖼️"
          title="This image can't be displayed"
          message={imageFallbackMessage(ext)}
          detail={fileName}
        />
      )}

      {kind === "video" && videoSrc && !mediaError && (
        <video
          key={moment.id}
          ref={videoRef}
          src={videoSrc}
          className="max-w-full max-h-full"
          controls={isPresenter}
          playsInline
          onTimeUpdate={isPresenter ? onTimeUpdate : undefined}
          onPlay={isPresenter ? onPlay : undefined}
          onPause={isPresenter ? onPause : undefined}
          onEnded={isPresenter ? onPause : undefined}
          onError={() => setMediaError(true)}
        />
      )}

      {kind === "video" && mediaError && (
        <InfoCard
          icon="🎬"
          title="This video can't be played"
          message="The video format is not supported by this display. Convert it to MP4 (H.264) and re-add the exhibit."
          detail={fileName}
        />
      )}

      {kind === "audio" && (
        <div className="flex w-full max-w-xl flex-col items-center gap-4 px-6 text-center">
          <div className="text-6xl">🎧</div>
          <div className="text-xl font-semibold text-white">Audio exhibit</div>
          <div className="w-full truncate text-sm text-slate-400">{fileName}</div>
          {mediaError ? (
            <InfoCard
              icon="🔊"
              title="This audio can't be played"
              message={audioFallbackMessage(ext)}
              detail={fileName}
            />
          ) : audioSrc ? (
            <audio
              key={moment.id}
              ref={audioRef}
              src={audioSrc}
              controls={isPresenter}
              className="w-full"
              onTimeUpdate={isPresenter ? onTimeUpdate : undefined}
              onPlay={isPresenter ? onPlay : undefined}
              onPause={isPresenter ? onPause : undefined}
              onEnded={isPresenter ? onPause : undefined}
              onError={() => setMediaError(true)}
            />
          ) : null}
          <div className="flex items-center gap-3 font-mono text-sm text-slate-400">
            <span>{formatClock(live.videoTimestampMs)}</span>
            <span className="text-slate-600">·</span>
            <span>{live.isVideoPlaying ? "Playing" : "Paused"}</span>
          </div>
        </div>
      )}

      {kind === "pdf" && (
        <canvas ref={canvasRef} data-annotation-surface="true" className="max-w-full max-h-full object-contain" />
      )}

      {richKind && richLoading && (
        <LoadingCard label={richLoadingLabel(kind, moment.filePath)} detail={fileName} />
      )}

      {richKind && !richLoading && richError && (
        <InfoCard
          icon="⚠️"
          title="Could not open this file"
          message={richError}
          detail={fileName}
        />
      )}

      {richKind && !richLoading && !richError && rich?.kind === "unsupported" && (
        <InfoCard icon={rich.icon} title={rich.title} message={rich.message} detail={rich.detail} />
      )}

      {richKind &&
        !richLoading &&
        !richError &&
        rich &&
        (rich.kind === "html" || rich.kind === "text" || rich.kind === "email") && (
          <div
            ref={richScrollRef}
            onScroll={onRichScroll}
            className="h-full w-full overflow-auto overscroll-contain bg-slate-200 text-slate-900"
          >
            {rich.kind === "email" ? (
              <div className="mx-auto min-h-full w-full max-w-5xl bg-white px-10 py-8 shadow-xl">
                <EmailHeader email={rich.email} />
                {rich.email.html ? (
                  <div
                    className={RICH_DOC_CLASSES}
                    dangerouslySetInnerHTML={{ __html: rich.email.html }}
                  />
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-sans text-[15px] leading-relaxed text-slate-800">
                    {rich.email.text || "(This email has no displayable body.)"}
                  </pre>
                )}
              </div>
            ) : rich.kind === "text" ? (
              <div className="mx-auto min-h-full w-full max-w-5xl bg-white px-10 py-8 shadow-xl">
                <pre className="whitespace-pre-wrap break-words font-mono text-[13px] leading-relaxed text-slate-800">
                  {rich.text}
                </pre>
                {rich.truncated && (
                  <div className="mt-4 border-t border-slate-200 pt-3 text-xs text-slate-500">
                    This file is very large — only the first portion is shown.
                  </div>
                )}
              </div>
            ) : (
              <div className="mx-auto min-h-full w-full max-w-5xl bg-white px-10 py-8 shadow-xl">
                {rich.meta && (
                  <div className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-500">
                    {rich.meta}
                  </div>
                )}
                <div
                  className={RICH_DOC_CLASSES}
                  dangerouslySetInnerHTML={{ __html: rich.html }}
                />
              </div>
            )}
          </div>
        )}

      {kind === "other" && (
        <InfoCard
          icon="📎"
          title="Unsupported exhibit format"
          message="This file type cannot be shown on the jury display. Convert it to PDF, an image or a video to present it."
          detail={`${fileName}${ext ? ` · .${ext.toUpperCase()}` : ""}`}
        />
      )}

      {showAnnotations && (
        <AnnotationLayer page={annotationPage} annotations={moment.annotations ?? []} containerRef={containerRef} />
      )}

      {/* Popout zoom region — overlay indicator on the main view */}
      {popout && (
        <div
          className="absolute border-4 border-yellow-400 pointer-events-none rounded"
          style={{
            left: `${popout.x * 100}%`,
            top: `${popout.y * 100}%`,
            width: `${popout.w * 100}%`,
            height: `${popout.h * 100}%`,
          }}
        />
      )}

      {/* Enlarged crop in the bottom-right corner (skipped until source is ready) */}
      {popout && popoutSrc && (
        <div
          className="absolute bottom-6 right-6 w-[45%] h-[45%] border-4 border-yellow-400 rounded-lg shadow-2xl overflow-hidden bg-black"
          style={{
            backgroundImage: `url("${popoutSrc}")`,
            backgroundSize: `${(100 / Math.max(0.0001, popout.w)).toFixed(2)}% ${(
              100 / Math.max(0.0001, popout.h)
            ).toFixed(2)}%`,
            backgroundPosition: `${(
              (popout.x / Math.max(0.0001, 1 - popout.w)) *
              100
            ).toFixed(2)}% ${((popout.y / Math.max(0.0001, 1 - popout.h)) * 100).toFixed(2)}%`,
            backgroundRepeat: "no-repeat",
          }}
        />
      )}

      {/* Ink strokes */}
      {live.liveInkStrokes.map((s, i) => (
        <svg
          key={i}
          className="absolute inset-0 pointer-events-none w-full h-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          <polyline
            fill="none"
            stroke={s.color}
            strokeWidth="0.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={s.points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
          />
        </svg>
      ))}

      {/* Laser */}
      {live.laserPoint && (
        <div
          className="absolute w-5 h-5 rounded-full bg-red-500 shadow-lg shadow-red-500/60 pointer-events-none"
          style={{
            left: `calc(${live.laserPoint.x * 100}% - 10px)`,
            top: `calc(${live.laserPoint.y * 100}% - 10px)`,
          }}
        />
      )}

      {/* Page counter for PDFs (presenter side) */}
      {isPresenter && kind === "pdf" && pageCount > 1 && (
        <div className="absolute bottom-3 left-3 bg-black/70 text-white px-3 py-1 rounded text-sm">
          Page {pageNum} / {pageCount}
        </div>
      )}
    </div>
  );
}
