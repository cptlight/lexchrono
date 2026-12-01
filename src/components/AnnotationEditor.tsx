import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useCaseStore } from "../store/useCaseStore";
import { newId } from "../utils/uuid";
import { isAnnotationTool } from "./PresenterTools";
import { useAnnotationContentBox } from "../hooks/useAnnotationContentBox";
import type { PresenterTool } from "./PresenterTools";
import type { Annotation, AnnotationKind, TimelineMoment } from "../types/schema";

export interface AnnotationEditorHandle {
  /** Remove the most recent annotation on the current page. */
  undoLast: () => void;
  /** Remove every annotation on the current page. */
  clearPage: () => void;
}

interface Pt {
  x: number;
  y: number;
}

interface Draft {
  kind: AnnotationKind;
  start: Pt;
  end: Pt;
  points: Pt[];
}

interface TextDraft {
  x: number;
  y: number;
  value: string;
}

interface Props {
  moment: TimelineMoment;
  page: number;
  tool: PresenterTool;
  color: string;
  width: number;
  showAnnotations: boolean;
  /** False while the whiteboard is up (annotations are unavailable). */
  enabled: boolean;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const strokeFor = (width: number): number => Math.max(0.18, width / 6);

/** Optional persisted stroke width (Annotation itself has no width field). */
type AnnotatedWithWidth = Annotation & { width?: number };

function widthOf(annotation: Annotation, fallback: number): number {
  const raw = (annotation as AnnotatedWithWidth).width;
  return typeof raw === "number" ? raw : fallback;
}

function bboxOf(points: Pt[]): { x: number; y: number; w: number; h: number } {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function annotationDistance(a: Annotation, p: Pt): number {
  const dx = Math.max(a.x - p.x, 0, p.x - (a.x + a.w));
  const dy = Math.max(a.y - p.y, 0, p.y - (a.y + a.h));
  let distance = Math.hypot(dx, dy);
  if (a.points) {
    for (const q of a.points) {
      distance = Math.min(distance, Math.hypot(q.x - p.x, q.y - p.y));
    }
  }
  return distance;
}

function hitAnnotation(a: Annotation, p: Pt): boolean {
  const pad = 0.025;
  if (
    p.x >= a.x - pad &&
    p.x <= a.x + a.w + pad &&
    p.y >= a.y - pad &&
    p.y <= a.y + a.h + pad
  ) {
    return true;
  }
  if (a.points && a.points.length > 0) {
    return a.points.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 0.02);
  }
  return false;
}

function ArrowHead({ from, to, color }: { from: Pt; to: Pt; color: string }) {
  const sx = from.x * 100;
  const sy = from.y * 100;
  const ex = to.x * 100;
  const ey = to.y * 100;
  const angle = Math.atan2(ey - sy, ex - sx);
  const size = 2.2;
  const p1 = `${ex - size * Math.cos(angle - Math.PI / 7)},${ey - size * Math.sin(angle - Math.PI / 7)}`;
  const p2 = `${ex - size * Math.cos(angle + Math.PI / 7)},${ey - size * Math.sin(angle + Math.PI / 7)}`;
  return <polygon points={`${ex},${ey} ${p1} ${p2}`} fill={color} />;
}

function AnnotationShape({ annotation: a, width }: { annotation: Annotation; width: number }) {
  const sw = strokeFor(widthOf(a, width));
  const x = a.x * 100;
  const y = a.y * 100;
  const w = a.w * 100;
  const h = a.h * 100;

  switch (a.kind) {
    case "highlight":
      return <rect x={x} y={y} width={w} height={h} fill={a.color} opacity={0.35} />;
    case "underline":
      return (
        <line
          x1={x}
          y1={y + h}
          x2={x + w}
          y2={y + h}
          stroke={a.color}
          strokeWidth={Math.max(sw, 0.8)}
          strokeLinecap="round"
        />
      );
    case "box":
      return <rect x={x} y={y} width={w} height={h} fill="none" stroke={a.color} strokeWidth={sw} />;
    case "redact":
      return <rect x={x} y={y} width={w} height={h} fill="#000000" />;
    case "arrow": {
      const pts =
        a.points && a.points.length >= 2
          ? a.points
          : [
              { x: a.x, y: a.y },
              { x: a.x + a.w, y: a.y + a.h },
            ];
      const from = pts[0];
      const to = pts[pts.length - 1];
      return (
        <g>
          <line
            x1={from.x * 100}
            y1={from.y * 100}
            x2={to.x * 100}
            y2={to.y * 100}
            stroke={a.color}
            strokeWidth={sw}
            strokeLinecap="round"
          />
          <ArrowHead from={from} to={to} color={a.color} />
        </g>
      );
    }
    case "text":
      return (
        <text
          x={x}
          y={y}
          fill={a.color}
          fontSize={2.6}
          dominantBaseline="hanging"
          style={{ fontWeight: 700, paintOrder: "stroke", stroke: "rgba(0,0,0,0.7)", strokeWidth: 0.22 }}
        >
          {a.text ?? ""}
        </text>
      );
    case "pen":
    default:
      return (
        <polyline
          points={(a.points ?? []).map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
          fill="none"
          stroke={a.color}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
  }
}

function DraftShape({ draft, color, width }: { draft: Draft; color: string; width: number }) {
  const sw = strokeFor(width);
  if (draft.kind === "pen") {
    return (
      <polyline
        points={draft.points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
        fill="none"
        stroke={color}
        strokeWidth={sw}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={0.85}
      />
    );
  }

  const x = Math.min(draft.start.x, draft.end.x) * 100;
  const y = Math.min(draft.start.y, draft.end.y) * 100;
  const w = Math.abs(draft.end.x - draft.start.x) * 100;
  const h = Math.abs(draft.end.y - draft.start.y) * 100;

  if (draft.kind === "arrow") {
    return (
      <g opacity={0.85}>
        <line
          x1={draft.start.x * 100}
          y1={draft.start.y * 100}
          x2={draft.end.x * 100}
          y2={draft.end.y * 100}
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
        />
        <ArrowHead from={draft.start} to={draft.end} color={color} />
      </g>
    );
  }
  if (draft.kind === "highlight") {
    return <rect x={x} y={y} width={w} height={h} fill={color} opacity={0.28} />;
  }
  if (draft.kind === "redact") {
    return <rect x={x} y={y} width={w} height={h} fill="#000" opacity={0.85} />;
  }
  return (
    <rect
      x={x}
      y={y}
      width={w}
      height={h}
      fill="none"
      stroke={color}
      strokeWidth={sw}
      strokeDasharray="1.2 0.8"
      opacity={0.9}
    />
  );
}

/**
 * Transparent overlay above the primary exhibit preview. Creates normalized
 * annotations (0..1 of the exhibit area) and saves them to the moment with a
 * short debounce. Rendered on the jury stage by the stage-side components.
 */
export const AnnotationEditor = forwardRef<AnnotationEditorHandle, Props>(function AnnotationEditor(
  { moment, page, tool, color, width, showAnnotations, enabled },
  ref,
) {
  const saveMomentAnnotations = useCaseStore((state) => state.saveMomentAnnotations);

  const [annotations, setAnnotations] = useState<Annotation[]>(() => moment.annotations ?? []);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);

  const overlayRef = useRef<HTMLDivElement>(null);
  const annotationsRef = useRef<Annotation[]>(annotations);
  const draftRef = useRef<Draft | null>(null);
  const textDraftRef = useRef<TextDraft | null>(null);
  const momentIdRef = useRef(moment.id);
  const dirtyRef = useRef(false);
  const pendingRef = useRef<{ momentId: string; annotations: Annotation[] } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  momentIdRef.current = moment.id;

  const applyAnnotations = (next: Annotation[]): void => {
    annotationsRef.current = next;
    setAnnotations(next);
  };

  const setDraftBoth = (next: Draft | null): void => {
    draftRef.current = next;
    setDraft(next);
  };

  const setTextDraftBoth = (next: TextDraft | null): void => {
    textDraftRef.current = next;
    setTextDraft(next);
  };

  function flushPending(): void {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    dirtyRef.current = false;
    void saveMomentAnnotations(pending.momentId, pending.annotations).catch((err) =>
      console.error("Save annotations:", err),
    );
  }

  function scheduleSave(next: Annotation[]): void {
    pendingRef.current = { momentId: momentIdRef.current, annotations: next };
    dirtyRef.current = true;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(flushPending, 600);
  }

  function addAnnotation(annotation: Annotation): void {
    const next = [...annotationsRef.current, annotation];
    applyAnnotations(next);
    scheduleSave(next);
  }

  // Exhibit change: flush the previous exhibit's pending edits, then reseed.
  useEffect(() => {
    flushPending();
    applyAnnotations(moment.annotations ?? []);
    setDraftBoth(null);
    setTextDraftBoth(null);
    dirtyRef.current = false;
    return () => flushPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moment.id]);

  // Pick up external changes (e.g. a merged edit) when we have nothing pending.
  useEffect(() => {
    if (!dirtyRef.current) applyAnnotations(moment.annotations ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moment.annotations]);

  // Flush on unmount so a fast "Exit" never loses the last stroke.
  useEffect(() => () => flushPending(), []); // eslint-disable-line react-hooks/exhaustive-deps

  // Cancel in-progress gestures when the tool/whiteboard changes.
  useEffect(() => {
    setDraftBoth(null);
    setTextDraftBoth(null);
  }, [tool, enabled]);

  useImperativeHandle(
    ref,
    () => ({
      undoLast(): void {
        const list = annotationsRef.current;
        for (let i = list.length - 1; i >= 0; i--) {
          if ((list[i].page ?? 0) === page) {
            const next = list.filter((_, index) => index !== i);
            applyAnnotations(next);
            scheduleSave(next);
            return;
          }
        }
      },
      clearPage(): void {
        const before = annotationsRef.current;
        const next = before.filter((a) => (a.page ?? 0) !== page);
        if (next.length === before.length) return;
        applyAnnotations(next);
        scheduleSave(next);
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page],
  );

  // Resolve the actual image/PDF rectangle; see useAnnotationContentBox.
  const hostRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    hostRef.current = overlayRef.current?.parentElement ?? null;
  }, []);
  const contentBox = useAnnotationContentBox(hostRef, [page, moment.id]);

  const toPoint = (e: ReactMouseEvent): Pt | null => {
    const element = overlayRef.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
  };

  const eraseAt = (p: Pt): void => {
    const list = annotationsRef.current;
    let target = -1;
    let nearest = Number.POSITIVE_INFINITY;
    for (let i = list.length - 1; i >= 0; i--) {
      const annotation = list[i];
      if ((annotation.page ?? 0) !== page) continue;
      if (hitAnnotation(annotation, p)) {
        target = i;
        break;
      }
      // A near-miss still erases the nearest annotation; this makes the eraser
      // forgiving on touchpads and avoids "nothing happens" clicks.
      const distance = annotationDistance(annotation, p);
      if (distance < nearest && distance <= 0.09) {
        nearest = distance;
        target = i;
      }
    }
    if (target < 0) return;
    const next = list.filter((_, index) => index !== target);
    applyAnnotations(next);
    scheduleSave(next);
  };

  const commitDraft = (shape: Draft): void => {
    if (shape.kind === "pen") {
      if (shape.points.length < 2) return;
      const box = bboxOf(shape.points);
      addAnnotation({
        id: newId(),
        page,
        kind: "pen",
        color,
        x: box.x,
        y: box.y,
        w: Math.max(box.w, 0.005),
        h: Math.max(box.h, 0.005),
        points: shape.points,
        width,
      } as AnnotatedWithWidth);
      return;
    }

    const x = Math.min(shape.start.x, shape.end.x);
    const y = Math.min(shape.start.y, shape.end.y);
    const w = Math.abs(shape.end.x - shape.start.x);
    const h = Math.abs(shape.end.y - shape.start.y);
    if (w < 0.004 && h < 0.004) return;

    const annotation: AnnotatedWithWidth = {
      id: newId(),
      page,
      kind: shape.kind,
      color,
      x,
      y,
      w: Math.max(w, 0.005),
      h: Math.max(h, 0.005),
      width,
    };
    if (shape.kind === "arrow") annotation.points = [shape.start, shape.end];
    addAnnotation(annotation);
  };

  const onMouseDown = (e: ReactMouseEvent): void => {
    if (!enabled) return;
    const p = toPoint(e);
    if (!p) return;
    if (tool === "eraser") {
      eraseAt(p);
      return;
    }
    if (tool === "text") {
      // Commit any in-progress label before starting a new one.
      if (textDraftRef.current) commitText();
      setTextDraftBoth({ x: Math.min(p.x, 0.62), y: Math.min(p.y, 0.9), value: "" });
      return;
    }
    if (!isAnnotationTool(tool)) return;
    if (tool === "pen") {
      setDraftBoth({ kind: "pen", start: p, end: p, points: [p] });
    } else {
      setDraftBoth({ kind: tool, start: p, end: p, points: [] });
    }
    e.preventDefault();
  };

  const onMouseMove = (e: ReactMouseEvent): void => {
    if (!enabled) return;
    const current = draftRef.current;
    if (!current) return;
    const p = toPoint(e);
    if (!p) return;
    if (current.kind === "pen") {
      const points = current.points.length > 500 ? current.points : [...current.points, p];
      setDraftBoth({ ...current, points, end: p });
    } else {
      setDraftBoth({ ...current, end: p });
    }
    e.preventDefault();
  };

  const onMouseUp = (): void => {
    const current = draftRef.current;
    if (!current) return;
    setDraftBoth(null);
    commitDraft(current);
  };

  const onMouseLeave = (): void => {
    if (draftRef.current) setDraftBoth(null);
  };

  const commitText = (): void => {
    const current = textDraftRef.current;
    if (!current) return;
    setTextDraftBoth(null);
    const value = current.value.trim();
    if (!value) return;
    addAnnotation({
      id: newId(),
      page,
      kind: "text",
      color,
      x: current.x,
      y: current.y,
      w: 0.3,
      h: 0.06,
      text: value,
      width,
    } as AnnotatedWithWidth);
  };

  const cancelText = (): void => setTextDraftBoth(null);

  const visible = annotations.filter((a) => (a.page ?? 0) === page);

  return (
    <div
      ref={overlayRef}
      className={`absolute inset-0 z-30 ${
        enabled ? (tool === "eraser" ? "cursor-not-allowed" : "cursor-crosshair") : "pointer-events-none"
      }`}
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
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onMouseLeave}
      onContextMenu={(e) => e.preventDefault()}
    >
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
      >
        {showAnnotations &&
          visible.map((annotation) => (
            <AnnotationShape key={annotation.id} annotation={annotation} width={width} />
          ))}
        {draft && <DraftShape draft={draft} color={color} width={width} />}
      </svg>

      {textDraft && (
        <div
          className="absolute z-40"
          style={{ left: `${textDraft.x * 100}%`, top: `${textDraft.y * 100}%` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            autoFocus
            value={textDraft.value}
            onChange={(e) => setTextDraftBoth({ ...textDraft, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitText();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelText();
              }
            }}
            onBlur={commitText}
            placeholder="Annotation text…"
            className="w-56 rounded border border-yellow-400 bg-slate-900/95 px-2 py-1 text-sm text-white shadow-lg focus:outline-none"
          />
        </div>
      )}

      {enabled && (
        <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/60 px-2 py-1 text-[11px] text-yellow-200">
          {tool === "eraser"
            ? "Eraser — click an annotation to remove it"
            : `${tool} — drag to draw · Esc to cancel`}
        </div>
      )}
    </div>
  );
});
