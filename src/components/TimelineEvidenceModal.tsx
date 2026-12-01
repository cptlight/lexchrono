import { useEffect, useRef, useState } from "react";
import { useCaseStore } from "../store/useCaseStore";
import { DocumentStage } from "./DocumentStage";
import { AnnotationEditor } from "./AnnotationEditor";
import type { AnnotationEditorHandle } from "./AnnotationEditor";
import type { PresenterTool } from "./PresenterTools";
import type { TimelineMoment } from "../types/schema";
import { bestEvidenceDate } from "../utils/evidenceDate";

interface Props {
  moment: TimelineMoment;
  onClose: () => void;
}

const TOOLS: Array<{ id: PresenterTool; label: string; icon: string }> = [
  { id: "pointer", label: "Pointer", icon: "🖱️" },
  { id: "highlight", label: "Highlight", icon: "🖍️" },
  { id: "underline", label: "Underline", icon: "〰️" },
  { id: "pen", label: "Pen", icon: "✒️" },
  { id: "box", label: "Box", icon: "▭" },
  { id: "text", label: "Text", icon: "T" },
  { id: "redact", label: "Redact", icon: "■" },
  { id: "eraser", label: "Eraser", icon: "🧽" },
];

const COLORS = ["#facc15", "#ef4444", "#22c55e", "#3b82f6", "#111827", "#f472b6"];

/**
 * Expand one timeline exhibit without leaving the timeline: view the evidence,
 * turn pages, zoom to a box, and annotate it in place. Annotations are the same
 * persistent, page-scoped annotations used on the jury display.
 */
export function TimelineEvidenceModal({ moment, onClose }: Props) {
  const courtroom = useCaseStore((state) => state.courtroom);
  const folderPath = useCaseStore((state) => state.folderPath);
  const library = useCaseStore((state) => state.caseData?.library);
  const patchCase = useCaseStore((state) => state.patchCase);
  const libraryFile = (library ?? []).find(
    (file) => file.relativePath.replace(/\\/g, "/").toLowerCase() === moment.filePath.replace(/\\/g, "/").toLowerCase(),
  );
  const [timelineDate, setTimelineDate] = useState(moment.date ?? "");
  const [dateSaved, setDateSaved] = useState(false);
  const manualDate = Boolean(libraryFile?.dateOverride || moment.dateManual);
  const saveTimelineDate = async (value: string | null) => {
    const resolved = value ?? bestEvidenceDate(libraryFile?.analysis)?.date ?? moment.date;
    if (!resolved) return;
    await patchCase((current) => ({
      ...current,
      library: (current.library ?? []).map((file) =>
        file.relativePath.replace(/\\/g, "/").toLowerCase() === moment.filePath.replace(/\\/g, "/").toLowerCase()
          ? { ...file, dateOverride: value ?? undefined }
          : file,
      ),
      moments: current.moments
        .map((item) =>
          item.id === moment.id
            ? { ...item, date: resolved, dateManual: value !== null }
            : item,
        )
        .sort((a, b) => a.date.localeCompare(b.date)),
    }));
    setTimelineDate(resolved);
    setDateSaved(true);
    window.setTimeout(() => setDateSaved(false), 1600);
  };
  const [page, setPage] = useState(0);
  const [tool, setTool] = useState<PresenterTool>("pointer");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(4);
  const editorRef = useRef<AnnotationEditorHandle>(null);
  const [showAnnotations, setShowAnnotations] = useState(true);

  const isPdf = moment.fileType === "pdf";

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (isPdf && event.key === "ArrowRight") setPage((value) => value + 1);
      if (isPdf && event.key === "ArrowLeft") setPage((value) => Math.max(0, value - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isPdf, onClose]);

  const overrideState = {
    ...courtroom,
    isPresenting: true,
    isBlackout: false,
    activeMomentId: moment.id,
    currentPage: page,
    showAnnotations: false,
    popoutBox: null,
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4">
      <div className="flex h-[94vh] w-[94vw] max-w-[1500px] flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <header className="flex items-center gap-4 border-b border-slate-700 px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-amber-300">
              <span>{moment.exhibitNumber ? `Exhibit ${moment.exhibitNumber}` : "Exhibit"}</span>
              <span className="text-slate-500">·</span>
              <span>{moment.date || "No date"}</span>
              {moment.featured && <span className="rounded bg-amber-400 px-1.5 py-0.5 text-slate-950">★ KEY EVENT</span>}
            </div>
            <h2 className="truncate text-lg font-semibold text-white">{moment.title || moment.filePath}</h2>
            <div className="truncate text-[11px] text-slate-400">{moment.filePath}</div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Timeline date</span>
              <input
                type="date"
                value={timelineDate}
                onChange={(event) => setTimelineDate(event.target.value)}
                className="rounded-lg border border-slate-600 bg-slate-800 px-2 py-1 text-xs font-semibold text-white"
                aria-label="Manual timeline date"
              />
              <button
                type="button"
                onClick={() => void saveTimelineDate(timelineDate)}
                className="rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-blue-500"
              >
                {dateSaved ? "Saved" : "Save date"}
              </button>
              {manualDate && (
                <button
                  type="button"
                  onClick={() => void saveTimelineDate(null)}
                  className="rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:bg-slate-700"
                  title="Clear the manual override and restore the earliest metadata/OCR date"
                >
                  Use metadata/OCR
                </button>
              )}
              {manualDate && <span className="text-[10px] font-bold text-amber-300">manual</span>}
            </div>
          </div>
          {isPdf && (
            <div className="flex items-center gap-1 rounded-lg bg-slate-800 p-1">
              <button type="button" onClick={() => setPage((value) => Math.max(0, value - 1))} disabled={page === 0} className="rounded px-2 py-1 text-sm text-white disabled:opacity-30">◀</button>
              <span className="px-2 text-xs font-semibold text-slate-300">Page {page + 1}</span>
              <button type="button" onClick={() => setPage((value) => value + 1)} className="rounded px-2 py-1 text-sm text-white">▶</button>
            </div>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-600 px-3 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-800"
          >
            Close
          </button>
        </header>

        <div className="flex min-h-0 flex-1">
          <aside className="w-56 shrink-0 space-y-4 overflow-y-auto border-r border-slate-700 p-3">
            <div>
              <div className="mb-2 text-[10px] font-black uppercase tracking-wider text-slate-500">Annotate</div>
              <div className="grid grid-cols-2 gap-1.5">
                {TOOLS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTool(item.id)}
                    className={`rounded-lg px-2 py-1.5 text-left text-[11px] font-semibold transition ${
                      tool === item.id ? "bg-amber-400 text-slate-950" : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                    }`}
                  >
                    {item.icon} {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-2 text-[10px] font-black uppercase tracking-wider text-slate-500">Colour</div>
              <div className="flex flex-wrap gap-1.5">
                {COLORS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setColor(value)}
                    className={`h-6 w-6 rounded-full ring-2 ${color === value ? "ring-white" : "ring-transparent"}`}
                    style={{ backgroundColor: value }}
                    aria-label={`Colour ${value}`}
                  />
                ))}
              </div>
              <div className="mt-2 flex gap-1">
                {[2, 4, 6, 10].map((value) => (
                  <button key={value} type="button" onClick={() => setWidth(value)} className={`flex-1 rounded px-1 py-1 text-[10px] font-bold ${width === value ? "bg-slate-100 text-slate-900" : "bg-slate-800 text-slate-400"}`}>
                    {value}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <button type="button" onClick={() => editorRef.current?.undoLast()} className="w-full rounded-lg bg-slate-800 px-2 py-1.5 text-left text-[11px] font-semibold text-slate-300 hover:bg-slate-700">↶ Undo last</button>
              <button type="button" onClick={() => editorRef.current?.clearPage()} className="w-full rounded-lg bg-slate-800 px-2 py-1.5 text-left text-[11px] font-semibold text-slate-300 hover:bg-slate-700">Clear page</button>
              <label className="flex items-center gap-2 rounded-lg bg-slate-800 px-2 py-1.5 text-[11px] font-semibold text-slate-300">
                <input type="checkbox" checked={showAnnotations} onChange={(event) => setShowAnnotations(event.target.checked)} />
                Show annotations
              </label>
            </div>
            <p className="rounded-lg bg-slate-800/70 p-2 text-[10px] leading-relaxed text-slate-400">
              {tool === "pointer"
                ? "Choose a highlight or pen tool, then draw over the evidence. Annotations save automatically and appear on the jury display."
                : "Drag over the document to annotate. Saved highlights are available in the Presenter (Focus highlights)."}
            </p>
          </aside>

          <div className="relative min-h-0 flex-1 bg-black">
            <DocumentStage
              moment={moment}
              isPresenter={false}
              overrideState={overrideState}
              transparent
              showAnnotations={showAnnotations && false}
            />
            <div className="absolute inset-0">
              <AnnotationEditor
                ref={editorRef}
                moment={moment}
                page={page}
                tool={tool}
                color={color}
                width={width}
                showAnnotations={showAnnotations}
                enabled={tool !== "pointer"}
              />
            </div>
          </div>
        </div>
        <footer className="flex items-center gap-3 border-t border-slate-700 px-5 py-2 text-[11px] text-slate-400">
          <span>{folderPath ? "Saved in the case folder" : "No case folder"}</span>
          <span>·</span>
          <span>Esc closes · ←/→ changes PDF pages</span>
        </footer>
      </div>
    </div>
  );
}
