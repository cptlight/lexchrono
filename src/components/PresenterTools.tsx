import type { ReactNode } from "react";
import type { AnnotationKind } from "../types/schema";

/** Every tool available on the presenter surface. */
export type PresenterTool =
  | "pointer"
  | "spotlight"
  | "magnifier"
  | "laser"
  | "pen"
  | "highlight"
  | "underline"
  | "arrow"
  | "box"
  | "text"
  | "redact"
  | "eraser";

export const ANNOTATION_KINDS: AnnotationKind[] = [
  "pen",
  "highlight",
  "underline",
  "arrow",
  "box",
  "text",
  "redact",
];

export function isAnnotationTool(tool: PresenterTool): tool is AnnotationKind {
  return (ANNOTATION_KINDS as string[]).includes(tool);
}

/** Annotation colours are static so Tailwind is not involved (inline styles). */
export const ANNOTATION_COLORS = [
  "#facc15", // yellow
  "#f87171", // red
  "#4ade80", // green
  "#60a5fa", // blue
  "#f472b6", // pink
  "#ffffff", // white
];

export const ANNOTATION_WIDTHS = [2, 4, 6, 10];

interface Props {
  tool: PresenterTool;
  onToolChange: (tool: PresenterTool) => void;
  color: string;
  onColorChange: (color: string) => void;
  width: number;
  onWidthChange: (width: number) => void;
  showAnnotations: boolean;
  onToggleAnnotations: () => void;
  whiteboard: boolean;
  onToggleWhiteboard: () => void;
  overlayTitle: boolean;
  onToggleOverlayTitle: () => void;
  overlayTitleText: string;
  onOverlayTitleTextChange: (text: string) => void;
  spotlightRadius: number;
  onSpotlightRadiusChange: (radius: number) => void;
  magnifierScale: number;
  onMagnifierScaleChange: (scale: number) => void;
  onUndoAnnotation: () => void;
  onClearPageAnnotations: () => void;
  onClearOverlays: () => void;
}

interface ToolButtonProps {
  tool: PresenterTool;
  icon: string;
  label: string;
  hint: string;
  active: boolean;
  onSelect: (tool: PresenterTool) => void;
}

function ToolButton({ tool, icon, label, hint, active, onSelect }: ToolButtonProps) {
  return (
    <button
      type="button"
      title={hint}
      onClick={() => onSelect(tool)}
      className={`flex items-center gap-1.5 rounded-xl px-2 py-2 text-left text-xs font-bold transition ${
        active
          ? "bg-yellow-400 text-slate-900 ring-2 ring-yellow-200"
          : "bg-slate-800 text-slate-100 hover:bg-slate-700"
      }`}
    >
      <span className="text-base leading-none">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">{children}</h3>
  );
}

function ToggleRow({
  label,
  active,
  hint,
  onClick,
}: {
  label: string;
  active: boolean;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={hint}
      onClick={onClick}
      className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-bold transition ${
        active ? "bg-slate-100 text-slate-900" : "bg-slate-800 text-slate-200 hover:bg-slate-700"
      }`}
    >
      <span className="truncate">{label}</span>
      <span className={`ml-2 rounded-full px-2 py-0.5 text-[10px] ${active ? "bg-slate-700 text-slate-100" : "bg-slate-700 text-slate-400"}`}>
        {active ? "ON" : "OFF"}
      </span>
    </button>
  );
}

export function PresenterTools(props: Props) {
  const {
    tool,
    onToolChange,
    color,
    onColorChange,
    width,
    onWidthChange,
    showAnnotations,
    onToggleAnnotations,
    whiteboard,
    onToggleWhiteboard,
    overlayTitle,
    onToggleOverlayTitle,
    overlayTitleText,
    onOverlayTitleTextChange,
    spotlightRadius,
    onSpotlightRadiusChange,
    magnifierScale,
    onMagnifierScaleChange,
    onUndoAnnotation,
    onClearPageAnnotations,
    onClearOverlays,
  } = props;

  const select = (next: PresenterTool) => onToolChange(tool === next ? "pointer" : next);

  return (
    <aside className="flex w-64 shrink-0 flex-col gap-4 overflow-y-auto border-r border-slate-800 bg-slate-950 p-3 text-slate-100">
      <section>
        <SectionTitle>Pointer &amp; focus</SectionTitle>
        <div className="grid grid-cols-2 gap-2">
          <ToolButton tool="pointer" icon="👆" label="Pointer" hint="Normal cursor — no overlay" active={tool === "pointer"} onSelect={select} />
          <ToolButton tool="spotlight" icon="🔦" label="Spotlight" hint="Dim everything except a circle around the cursor" active={tool === "spotlight"} onSelect={select} />
          <ToolButton tool="magnifier" icon="🔍" label="Magnifier" hint="Zoomed lens that follows the cursor" active={tool === "magnifier"} onSelect={select} />
          <ToolButton tool="laser" icon="🔴" label="Laser" hint="Laser dot with a short fading trail" active={tool === "laser"} onSelect={select} />
        </div>
        {tool === "spotlight" && (
          <label className="mt-2 block text-[11px] text-slate-400">
            Spotlight size
            <input
              type="range"
              min={0.05}
              max={0.35}
              step={0.01}
              value={spotlightRadius}
              onChange={(e) => onSpotlightRadiusChange(Number(e.target.value))}
              className="mt-1 w-full accent-yellow-400"
            />
          </label>
        )}
        {tool === "magnifier" && (
          <label className="mt-2 block text-[11px] text-slate-400">
            Magnifier zoom ×{magnifierScale.toFixed(1)}
            <input
              type="range"
              min={1.5}
              max={4}
              step={0.25}
              value={magnifierScale}
              onChange={(e) => onMagnifierScaleChange(Number(e.target.value))}
              className="mt-1 w-full accent-yellow-400"
            />
          </label>
        )}
      </section>

      <section>
        <SectionTitle>Annotate</SectionTitle>
        <div className="grid grid-cols-2 gap-2">
          <ToolButton tool="pen" icon="✏️" label="Pen" hint="Freehand pen" active={tool === "pen"} onSelect={select} />
          <ToolButton tool="highlight" icon="🖍️" label="Highlight" hint="Translucent highlight box" active={tool === "highlight"} onSelect={select} />
          <ToolButton tool="underline" icon="➖" label="Underline" hint="Underline a passage" active={tool === "underline"} onSelect={select} />
          <ToolButton tool="arrow" icon="➡️" label="Arrow" hint="Point at something with an arrow" active={tool === "arrow"} onSelect={select} />
          <ToolButton tool="box" icon="⬜" label="Box" hint="Outline a region" active={tool === "box"} onSelect={select} />
          <ToolButton tool="text" icon="🅣" label="Text" hint="Drop a text label" active={tool === "text"} onSelect={select} />
          <ToolButton tool="redact" icon="⬛" label="Redact" hint="Cover text with a solid block" active={tool === "redact"} onSelect={select} />
          <ToolButton tool="eraser" icon="🧽" label="Eraser" hint="Click an annotation to remove it" active={tool === "eraser"} onSelect={select} />
        </div>

        <div className="mt-3 flex items-center gap-2">
          {ANNOTATION_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              title={`Colour ${swatch}`}
              onClick={() => onColorChange(swatch)}
              style={{ backgroundColor: swatch }}
              className={`h-7 w-7 rounded-full border-2 transition ${
                color === swatch ? "border-white ring-2 ring-yellow-300" : "border-slate-600 hover:border-slate-300"
              }`}
            />
          ))}
        </div>

        <div className="mt-2 flex items-center gap-1">
          <span className="mr-1 text-[10px] uppercase text-slate-500">Width</span>
          {ANNOTATION_WIDTHS.map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => onWidthChange(w)}
              className={`h-7 flex-1 rounded-lg text-[11px] font-bold ${
                width === w ? "bg-yellow-400 text-slate-900" : "bg-slate-800 text-slate-300 hover:bg-slate-700"
              }`}
            >
              {w}
            </button>
          ))}
        </div>

        <div className="mt-2 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onUndoAnnotation}
            title="Remove the most recent annotation on this page"
            className="rounded-xl bg-slate-800 px-2 py-2 text-xs font-bold hover:bg-slate-700"
          >
            ↩️ Undo last
          </button>
          <button
            type="button"
            onClick={onClearPageAnnotations}
            title="Remove every annotation on this page"
            className="rounded-xl bg-slate-800 px-2 py-2 text-xs font-bold hover:bg-slate-700"
          >
            🗑 Clear page
          </button>
        </div>
      </section>

      <section>
        <SectionTitle>Display</SectionTitle>
        <div className="flex flex-col gap-2">
          <ToggleRow
            label="Show annotations"
            active={showAnnotations}
            hint="Show saved annotations on the jury display"
            onClick={onToggleAnnotations}
          />
          <ToggleRow
            label="Whiteboard"
            active={whiteboard}
            hint="Blank writing surface on the jury display (pen/highlight draw live ink)"
            onClick={onToggleWhiteboard}
          />
          <ToggleRow
            label="Lower third"
            active={overlayTitle}
            hint="Show a title bar at the bottom of the jury display (blank text shows the exhibit title)"
            onClick={onToggleOverlayTitle}
          />
          {overlayTitle && (
            <input
              value={overlayTitleText}
              onChange={(e) => onOverlayTitleTextChange(e.target.value)}
              placeholder="Lower-third text (blank = exhibit title)"
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-yellow-400 focus:outline-none"
            />
          )}
          <button
            type="button"
            onClick={onClearOverlays}
            title="Clear laser trail, spotlight, magnifier, ink and pop-out crop"
            className="w-full rounded-xl bg-slate-800 px-3 py-2 text-xs font-bold text-slate-200 hover:bg-slate-700"
          >
            🧹 Clear overlays
          </button>
        </div>
      </section>

      <p className="mt-auto text-[10px] leading-relaxed text-slate-500">
        Click an active tool again to return to the pointer. Annotations save to the exhibit after a short pause.
      </p>
    </aside>
  );
}
