import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ReactNode, RefObject } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useDocumentTextSearch, normalizeSearchPath } from "../hooks/useDocumentTextSearch";
import { confirm as showConfirm, message as showMessage, open } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { pdfjs } from "../utils/pdfWorker";
import { joinCasePath, rasterizePdfFirstPages } from "../utils/rasterize";
import { newId } from "../utils/uuid";
import { bestEvidenceDate } from "../utils/evidenceDate";
import type {
  EvidenceAnalysis,
  ExhibitStatus,
  LibraryFile,
  SearchHit,
  TimelineMoment,
  TranscriptDoc,
} from "../types/schema";
import type { PageId } from "../types/navigation";
import { TranscriptPanel } from "./TranscriptPanel";

interface Props {
  onNavigate: (p: PageId) => void;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const STATUS_OPTIONS: ExhibitStatus[] = ["none", "offered", "admitted", "objected", "withdrawn"];

const STATUS_LABELS: Record<ExhibitStatus, string> = {
  none: "No status",
  offered: "Offered",
  admitted: "Admitted",
  objected: "Objected",
  withdrawn: "Withdrawn",
};

type Tone = "green" | "amber" | "red" | "blue" | "slate";

const TONE_CLASSES: Record<Tone, string> = {
  green: "bg-green-100 text-green-800",
  amber: "bg-amber-100 text-amber-800",
  red: "bg-red-100 text-red-800",
  blue: "bg-blue-100 text-blue-800",
  slate: "bg-slate-100 text-slate-600",
};

/** File types that can become timeline evidence (matches TimelineMoment.fileType). */
const TIMELINE_FILE_TYPES: ReadonlySet<TimelineMoment["fileType"]> = new Set([
  "pdf",
  "image",
  "video",
  "audio",
  "document",
  "spreadsheet",
  "email",
  "text",
  "html",
  "other",
]);

/** Library types whose text can be extracted (or OCR'd) for search. */
const TEXT_BEARING_TYPES: ReadonlySet<string> = new Set([
  "pdf",
  "document",
  "spreadsheet",
  "email",
  "html",
  "text",
  "transcript",
]);

/** One draft returned by the Rust `build_timeline_drafts` command. */
interface TimelineSeed {
  relativePath: string;
  fileName?: string;
  fileType?: string;
  date?: string;
  title?: string;
  exhibitNumber?: string | number;
  modifiedMs?: number;
  summary?: string;
}

/** One file result returned by `extract_texts_batch` / `ocr_images_batch`. *//** One file result returned by `extract_texts_batch` / `ocr_images_batch`. */
interface TextExtractResult {
  relativePath?: string;
  chars?: number;
  error?: string | null;
}

/** Progress shown while a bulk scan / build / extract run is in flight. */
interface BulkProgress {
  kind: "scan" | "build" | "extract" | "analyze";
  label: string;
  current: number;
  total: number;
}

/** Map a library type (or seed type) onto the timeline moment file-type union. */
function timelineFileType(fileType: string | undefined): TimelineMoment["fileType"] {
  if (fileType === "transcript") return "text";
  return fileType && TIMELINE_FILE_TYPES.has(fileType as TimelineMoment["fileType"])
    ? (fileType as TimelineMoment["fileType"])
    : "other";
}

/** True for file types the index buttons / batch extraction can process. */
function isTextIndexableType(fileType: string): boolean {
  return fileType === "image" || TEXT_BEARING_TYPES.has(fileType);
}

function sortMomentsByDate(a: TimelineMoment, b: TimelineMoment): number {
  return a.date.localeCompare(b.date);
}

function Badge({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}

function statusTone(status: ExhibitStatus | undefined): Tone {
  switch (status) {
    case "admitted":
      return "green";
    case "offered":
      return "amber";
    case "objected":
      return "red";
    case "withdrawn":
      return "slate";
    default:
      return "slate";
  }
}

/** Badge tone for a forensic anomaly severity. */
function severityTone(severity: string | undefined): Tone {
  switch (severity) {
    case "high":
      return "red";
    case "medium":
      return "amber";
    case "low":
      return "slate";
    default:
      return "slate";
  }
}

function formatMediaBoxPt(widthPt?: number, heightPt?: number): string {
  if (widthPt === undefined || heightPt === undefined) return "\u2014";
  const round = (value: number): string =>
    Number.isInteger(value) ? String(value) : (Math.round(value * 10) / 10).toString();
  return `${round(widthPt)} \u00d7 ${round(heightPt)} pt`;
}

function formatImagePx(imageWidth?: number, imageHeight?: number): string {
  if (imageWidth === undefined || imageHeight === undefined) return "\u2014";
  return `${imageWidth.toLocaleString()} \u00d7 ${imageHeight.toLocaleString()} px`;
}

function formatDpi(dpi?: number): string {
  if (dpi === undefined || !Number.isFinite(dpi)) return "\u2014";
  return `${Math.round(dpi).toLocaleString()} dpi`;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function baseName(path: string): string {
  return normalizeRelPath(path).replace(/^.*\//, "");
}

function stemOf(fileName: string): string {
  return baseName(fileName).replace(/\.[^.]+$/, "");
}

/** Lowercased file name used for exhibit-list matching. */
function normalizeFileName(name: string): string {
  return baseName(name).trim().toLowerCase();
}

/** Human title from a file name: "IMG_2031_report.pdf" -> "IMG 2031 report". */
function prettifyFileName(fileName: string): string {
  const stem = stemOf(fileName).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return stem || fileName;
}

/** Strip the case-folder prefix from an absolute path, keeping "/" separators. */
function toRelativePath(absolutePath: string, folderPath: string | null): string {
  let rel = absolutePath;
  if (folderPath) {
    const base = folderPath.replace(/[\\/]+$/, "");
    if (rel === base) rel = "";
    else if (rel.startsWith(base + "/") || rel.startsWith(base + "\\")) rel = rel.slice(base.length + 1);
    else if (rel.startsWith(base)) rel = rel.slice(base.length);
  }
  return normalizeRelPath(rel);
}

/** Read a local file as text (File.text is missing on some older WKWebViews). */
function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsText(file);
  });
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function iconFor(fileType: string): string {
  switch (fileType) {
    case "pdf":
      return "\u{1F4C4}";
    case "image":
      return "\u{1F5BC}\u{FE0F}";
    case "video":
      return "\u{1F3AC}";
    case "audio":
      return "\u{1F3B5}";
    case "document":
      return "\u{1F4DD}";
    case "spreadsheet":
      return "\u{1F4CA}";
    case "email":
      return "\u2709\u{FE0F}";
    case "text":
      return "\u{1F4C3}";
    case "html":
      return "\u{1F310}";
    case "transcript":
      return "\u{1F4DD}";
    default:
      return "\u{1F4CE}";
  }
}

function typeLabel(fileType: string): string {
  switch (fileType) {
    case "pdf":
      return "PDF";
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "document":
      return "Document";
    case "spreadsheet":
      return "Spreadsheet";
    case "email":
      return "Email";
    case "text":
      return "Text";
    case "html":
      return "HTML";
    case "transcript":
      return "Transcript";
    default:
      return "File";
  }
}

/** OCR language from Settings (may be undefined -> OS default). */
function ocrLanguage(): string | undefined {
  try {
    const value = localStorage.getItem("lex_ocr_language");
    return value && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function parseTags(text: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of text.split(",")) {
    const tag = raw.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/* ------------------------------------------------------------------ */
/* Exhibit-list import parsing                                         */
/* ------------------------------------------------------------------ */

interface ExhibitRow {
  number: string;
  fileName: string;
  description: string;
}

/** Split one delimited line, honouring double-quoted cells. */
function splitDelimited(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

/**
 * Parse an exhibit list: CSV (number, filename, description), TSV, or a plain
 * text list such as "14 photo.jpg Description" / "14 — photo.jpg — Description".
 * Header rows are skipped.
 */
function parseExhibitList(text: string): ExhibitRow[] {
  const rows: ExhibitRow[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let cells: string[];
    if (line.includes("\t")) {
      cells = splitDelimited(line, "\t");
    } else if (line.includes(",")) {
      cells = splitDelimited(line, ",");
    } else {
      const dashed = line.split(/\s+[-\u2013\u2014]\s+/);
      if (dashed.length >= 2) {
        cells = dashed;
      } else {
        const tokens = line.split(/\s+/);
        if (tokens.length >= 2 && /^[^\s/\\]+\.[A-Za-z0-9]{1,6}$/.test(tokens[1])) {
          cells = [tokens[0], tokens[1], tokens.slice(2).join(" ")];
        } else if (tokens.length >= 3) {
          cells = [tokens[0], tokens[1], tokens.slice(2).join(" ")];
        } else {
          continue;
        }
      }
    }

    if (cells.length < 2) continue;
    const rawNumber = cells[0] ?? "";
    const rawFile = cells[1] ?? "";
    if (!rawNumber || !rawFile) continue;

    // Header row detection ("Exhibit #", "Number", "File name", ...).
    if (/^(ex(hibit)?\.?\s*(no\.?|number|#)?|number|no\.?|#)$/i.test(rawNumber)) continue;
    if (/^(file(name)?|document|filename)$/i.test(rawFile)) continue;

    const number = rawNumber.replace(/^ex(hibit)?\.?\s*#?\s*/i, "").trim();
    const fileName = rawFile.trim();
    if (!number || !fileName) continue;
    rows.push({ number, fileName, description: (cells.slice(2).join(", ") ?? "").trim() });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* Thumbnails                                                          */
/* ------------------------------------------------------------------ */

const pdfThumbCache = new Map<string, string>();
const pdfThumbFailed = new Set<string>();

function useInView<T extends Element>(): [RefObject<T>, boolean] {
  const ref = useRef<T | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  return [ref, visible];
}

function FileThumbnail({ file, folderPath }: { file: LibraryFile; folderPath: string }) {
  const [containerRef, visible] = useInView<HTMLDivElement>();
  const cacheKey = normalizeRelPath(file.relativePath);
  const [src, setSrc] = useState<string | null>(() => pdfThumbCache.get(cacheKey) ?? null);
  const [failed, setFailed] = useState(() => pdfThumbFailed.has(cacheKey));

  useEffect(() => {
    if (!visible || src || failed || file.missing) return;
    if (file.fileType === "image") {
      setSrc(convertFileSrc(joinCasePath(folderPath, cacheKey)));
      return;
    }
    if (file.fileType !== "pdf") return;

    const cached = pdfThumbCache.get(cacheKey);
    if (cached) {
      setSrc(cached);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const url = convertFileSrc(joinCasePath(folderPath, cacheKey));
        const doc: any = await pdfjs.getDocument(url).promise;
        try {
          const page: any = await doc.getPage(1);
          const base = page.getViewport({ scale: 1 });
          const scale = Math.min(1, 360 / Math.max(1, Number(base.width) || 1));
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(Number(viewport.width) || 1));
          canvas.height = Math.max(1, Math.floor(Number(viewport.height) || 1));
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("Canvas 2D context unavailable");
          await page.render({ canvasContext: ctx, viewport, canvas }).promise;
          const dataUrl = canvas.toDataURL("image/jpeg", 0.75);
          pdfThumbCache.set(cacheKey, dataUrl);
          // Keep memory bounded on 1,000+ PDF folders (first-in, first-out).
          if (pdfThumbCache.size > 300) {
            const oldest = pdfThumbCache.keys().next().value;
            if (oldest) pdfThumbCache.delete(oldest);
          }
          if (!cancelled) setSrc(dataUrl);
        } finally {
          await doc.destroy().catch(() => undefined);
        }
      } catch {
        pdfThumbFailed.add(cacheKey);
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [visible, cacheKey, file.missing, file.fileType, folderPath, src, failed]);

  return (
    <div
      ref={containerRef}
      className="h-36 w-full bg-slate-100 flex items-center justify-center overflow-hidden"
    >
      {src && !failed ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-cover"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="text-5xl opacity-80" aria-hidden="true">
          {iconFor(file.fileType)}
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* File card                                                           */
/* ------------------------------------------------------------------ */

interface FileCardProps {
  file: LibraryFile;
  folderPath: string;
  inTimeline: boolean;
  readOnly: boolean;
  /** True while a bulk scan/build/extract/analyze run owns the case file. */
  actionsDisabled: boolean;
  indexing: boolean;
  analyzing: boolean;
  onEdit: (file: LibraryFile) => void;
  onAddToTimeline: (file: LibraryFile) => void;
  onIndex: (file: LibraryFile) => void;
  onAnalyze: (file: LibraryFile) => void;
}

function FileCard({
  file,
  folderPath,
  inTimeline,
  readOnly,
  actionsDisabled,
  indexing,
  analyzing,
  onEdit,
  onAddToTimeline,
  onIndex,
  onAnalyze,
}: FileCardProps) {
  const status = file.exhibitStatus ?? "none";
  const analysis = file.analysis;
  const redFlag = analysis?.redFlag === true;
  const pdfAnalysis = analysis?.pdf;
  const forensicAnomalies = pdfAnalysis?.anomalies ?? [];
  const forensicCount = forensicAnomalies.length;
  const forensicHigh = forensicAnomalies.some((anomaly) => anomaly.severity === "high");
  // Older analyses have no forensic fields at all; serde may omit empty arrays,
  // so treat any structural field as evidence that the audit ran.
  const forensicAvailable =
    pdfAnalysis?.anomalies !== undefined ||
    pdfAnalysis?.pages !== undefined ||
    pdfAnalysis?.objectCount !== undefined ||
    pdfAnalysis?.eofCount !== undefined ||
    pdfAnalysis?.rawCreationDate !== undefined;
  return (
    <article className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col">
      <FileThumbnail file={file} folderPath={folderPath} />
      <div className="p-4 flex-1 flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="font-bold text-slate-900 truncate" title={file.fileName}>
              {file.fileName}
            </h3>
            <p className="text-[11px] font-mono text-slate-400 truncate" title={file.relativePath}>
              {file.relativePath}
            </p>
          </div>
          <span className="text-xl leading-none shrink-0" aria-hidden="true">
            {iconFor(file.fileType)}
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <Badge tone="slate">{typeLabel(file.fileType)}</Badge>
          {file.exhibitNumber && <Badge tone="blue">Ex. {file.exhibitNumber}</Badge>}
          {status !== "none" && <Badge tone={statusTone(status)}>{STATUS_LABELS[status]}</Badge>}
          {file.indexed && <Badge tone="green">Indexed</Badge>}
          {file.missing && <Badge tone="red">Missing</Badge>}
          {redFlag && (
            <Badge tone="red" title={(analysis?.flags ?? []).join(" \u2022 ") || "Date mismatch"}>
              {"\u26A0 Date mismatch"}
            </Badge>
          )}
          {analysis && !redFlag && <Badge tone="green">Date checked</Badge>}
          {file.fileType === "pdf" && forensicAvailable && (
            forensicCount > 0 ? (
              <Badge
                tone={forensicHigh ? "red" : "amber"}
                title={forensicAnomalies
                  .map((anomaly) => `${anomaly.id}: ${anomaly.title}`)
                  .join(" \u2022 ")}
              >
                {"\u{1F50E} Forensic"} ({forensicCount})
              </Badge>
            ) : (
              <Badge tone="green" title="No forensic anomalies detected">
                {"\u{1F50E} Forensic checked"}
              </Badge>
            )
          )}
          {file.duplicateOf && (
            <Badge tone="amber" title={`Same contents as ${file.duplicateOf}`}>
              Duplicate
            </Badge>
          )}
          {inTimeline && <Badge tone="blue">On timeline</Badge>}
        </div>

        {analysis && (
          <p className={`text-xs ${redFlag ? "text-red-700 font-semibold" : "text-slate-600"}`}>
            {redFlag ? "\u26A0 " : ""}
            Doc date: {analysis.documentDate ?? analysis.filenameDate ?? "unknown"} &middot; File modified:{" "}
            {formatDateOnly(analysis.fileModified) || "unknown"}
          </p>
        )}
        {analysis?.error && (
          <p className="text-xs text-red-600 line-clamp-2" title={analysis.error}>
            Analysis error: {analysis.error}
          </p>
        )}

        {file.witness && (
          <p className="text-xs text-slate-600 truncate">
            <span className="font-semibold">Witness:</span> {file.witness}
          </p>
        )}
        {(file.tags ?? []).length > 0 && (
          <p className="text-xs text-slate-500 truncate" title={(file.tags ?? []).join(", ")}>
            <span className="font-semibold">Tags:</span> {(file.tags ?? []).join(", ")}
          </p>
        )}
        {file.notes && (
          <p className="text-xs text-slate-500 line-clamp-2" title={file.notes}>
            {file.notes}
          </p>
        )}
        <p className="text-[11px] text-slate-400 mt-auto pt-1">{formatSize(file.sizeBytes)}</p>

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={() => onAddToTimeline(file)}
            disabled={readOnly || actionsDisabled || inTimeline}
            title={inTimeline ? "Already on the timeline" : `Add ${typeLabel(file.fileType)} to the timeline`}
            className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {inTimeline ? "On timeline" : "Add to timeline"}
          </button>
          <button
            type="button"
            onClick={() => onEdit(file)}
            disabled={readOnly || actionsDisabled}
            className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold disabled:opacity-40"
          >
            Details
          </button>
          {isTextIndexableType(file.fileType) && (
            <button
              type="button"
              onClick={() => onIndex(file)}
              disabled={readOnly || actionsDisabled || indexing}
              className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold disabled:opacity-40"
            >
              {indexing ? "Indexing\u2026" : file.indexed ? "Re-index" : "Index text"}
            </button>
          )}
          <button
            type="button"
            onClick={() => onAnalyze(file)}
            disabled={readOnly || actionsDisabled || analyzing || file.missing}
            title="Extract PDF/EXIF/file metadata and audit this document's date"
            className="px-3 py-2 rounded-lg bg-violet-100 hover:bg-violet-200 text-violet-900 text-xs font-bold disabled:opacity-40"
          >
            {analyzing ? "Analyzing\u2026" : analysis ? "Re-analyze" : "Analyze"}
          </button>
        </div>
      </div>
    </article>
  );
}

/* ------------------------------------------------------------------ */
/* Metadata editor                                                     */
/* ------------------------------------------------------------------ */

function formatDateOnly(value: string | undefined): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

/** Turn a metadata record into table rows, dropping empties. */
function analysisInfoRows(record: Record<string, string> | undefined): Array<[string, string]> {
  if (!record) return [];
  return Object.entries(record)
    .filter(([key, value]) => Boolean(key) && value !== undefined && value !== null && String(value) !== "")
    .map(([key, value]) => [key, String(value)]);
}

function DetailSection({
  title,
  subtitle,
  accent,
  children,
}: {
  title: string;
  subtitle?: string;
  /** "violet" marks the prominent forensic section. */
  accent?: "default" | "violet";
  children: ReactNode;
}) {
  return (
    <section
      className={`rounded-2xl border p-5 ${
        accent === "violet" ? "border-violet-200 bg-violet-50/40" : "border-slate-200 bg-white"
      }`}
    >
      <div className="mb-3">
        <h3 className="text-sm font-black uppercase tracking-wider text-slate-500">{title}</h3>
        {subtitle && <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: ReactNode | null | undefined }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="flex gap-3 py-1 text-sm">
      <span className="w-44 shrink-0 font-semibold text-slate-500">{label}</span>
      <span className="min-w-0 flex-1 text-slate-800 break-words">{value}</span>
    </div>
  );
}

function TimestampRow({ label, value }: { label: string; value?: string }) {
  const parsed = value ? new Date(value) : null;
  const formatted = value && parsed && !Number.isNaN(parsed.getTime()) ? parsed.toLocaleString() : value ?? null;
  return (
    <div className="flex gap-3 py-1 text-sm">
      <span className="w-44 shrink-0 font-semibold text-slate-500">{label}</span>
      <span className="min-w-0 flex-1 text-slate-800">
        {formatted ?? <span className="text-slate-400">&mdash;</span>}
        {value && formatted !== value && (
          <span className="block font-mono text-[11px] text-slate-400 break-all">{value}</span>
        )}
      </span>
    </div>
  );
}

function KeyValueTable({ rows, empty }: { rows: Array<[string, string]>; empty: string }) {
  if (rows.length === 0) return <p className="text-xs text-slate-400">{empty}</p>;
  return (
    <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-100">
      <table className="w-full text-xs">
        <tbody className="divide-y divide-slate-100">
          {rows.map(([key, value]) => (
            <tr key={key} className="align-top">
              <td className="w-1/3 px-2 py-1.5 font-semibold text-slate-500 break-all">{key}</td>
              <td className="px-2 py-1.5 text-slate-800 break-all">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface LibraryPatch {
  exhibitNumber: string;
  exhibitStatus: ExhibitStatus;
  witness?: string;
  tags: string[];
  notes?: string;
}

function MetadataEditor({
  file,
  readOnly,
  analyzing,
  onAnalyze,
  onSave,
  onClose,
  inline = false,
}: {
  file: LibraryFile;
  readOnly: boolean;
  analyzing: boolean;
  onAnalyze: (file: LibraryFile) => void;
  onSave: (patch: LibraryPatch) => Promise<void>;
  onClose: () => void;
  /** Render as the right-hand detail pane instead of a modal. */
  inline?: boolean;
}) {
  const [exhibitNumber, setExhibitNumber] = useState(file.exhibitNumber ?? "");
  const [exhibitStatus, setExhibitStatus] = useState<ExhibitStatus>(file.exhibitStatus ?? "none");
  const [witness, setWitness] = useState(file.witness ?? "");
  const [tagsText, setTagsText] = useState((file.tags ?? []).join(", "));
  const [notes, setNotes] = useState(file.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAllPages, setShowAllPages] = useState(false);

  const analysis = file.analysis;
  const pdf = analysis?.pdf;
  const image = analysis?.image;
  const flags = analysis?.flags ?? [];
  const candidates = analysis?.documentDateCandidates ?? [];
  const metadataDates = analysis?.metadataDates ?? [];
  const pdfInfoRows = analysisInfoRows(pdf?.info);
  const exifTagRows = analysisInfoRows(image?.exif);
  const redFlag = analysis?.redFlag === true;
  const documentDate = analysis?.documentDate ?? analysis?.filenameDate;
  const pdfPages = pdf?.pages ?? [];
  const visiblePdfPages = showAllPages ? pdfPages : pdfPages.slice(0, 40);
  const forensicAnomalies = pdf?.anomalies ?? [];
  const hasForensicData =
    pdf?.anomalies !== undefined ||
    pdf?.pages !== undefined ||
    pdf?.objectCount !== undefined ||
    pdf?.eofCount !== undefined ||
    pdf?.rawCreationDate !== undefined ||
    pdf?.rawModDate !== undefined ||
    pdf?.offsetMalformed !== undefined;

  const save = async () => {
    if (readOnly || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({
        exhibitNumber: exhibitNumber.trim(),
        exhibitStatus,
        witness: witness.trim() || undefined,
        tags: parseTags(tagsText),
        notes: notes.trim() || undefined,
      });
      onClose();
    } catch (err) {
      setError(`Could not save details: ${describeError(err)}`);
      setSaving(false);
    }
  };

  return (
    <div className={inline ? "flex h-full min-h-0 flex-col" : "fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-6"}>
      <div
        role="dialog"
        aria-modal={inline ? undefined : true}
        aria-labelledby="document-details-title"
        className={
          inline
            ? "bg-slate-50 flex h-full min-h-0 w-full flex-col overflow-hidden border border-slate-200"
            : "bg-slate-50 rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden"
        }
      >
        <header className="px-8 py-5 bg-white border-b border-slate-200 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="document-details-title" className="text-2xl font-black text-slate-900">
              Document details
            </h2>
            <p className="text-sm text-slate-500 mt-1 break-all">{file.relativePath}</p>
            {analysis && (
              <p className="text-xs font-semibold mt-1.5">
                <span className={redFlag ? "text-red-700" : "text-slate-700"}>
                  Document date: <span className="font-mono">{documentDate ?? "unknown"}</span>
                </span>
                <span className="text-slate-400"> &middot; </span>
                <span className="text-slate-700">
                  File modified:{" "}
                  <span className="font-mono">{formatDateOnly(analysis.fileModified) || "unknown"}</span>
                </span>
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge tone="slate">{typeLabel(file.fileType)}</Badge>
              {file.indexed && <Badge tone="green">Indexed</Badge>}
              {analysis && !redFlag && <Badge tone="green">Date checked</Badge>}
              {redFlag && <Badge tone="red">{"\u26A0 Date mismatch"}</Badge>}
              {file.missing && <Badge tone="red">Missing</Badge>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="shrink-0 w-9 h-9 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xl font-bold leading-none"
          >
            &times;
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-8 py-5 space-y-5">
          {/* Prominent date audit banner */}
          {analysis ? (
            <div
              className={`rounded-2xl border p-4 ${
                redFlag ? "border-red-300 bg-red-50" : "border-emerald-200 bg-emerald-50"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  className={`text-sm font-black uppercase tracking-wider ${
                    redFlag ? "text-red-800" : "text-emerald-800"
                  }`}
                >
                  {redFlag ? "\u26A0 Date red flag" : "\u2713 Date audit"}
                </div>
                <div className="text-xs font-semibold text-slate-700">
                  Document date:{" "}
                  <span className="font-mono text-slate-900">{documentDate ?? "unknown"}</span> &middot; File
                  modified:{" "}
                  <span className="font-mono text-slate-900">
                    {formatDateOnly(analysis.fileModified) || "unknown"}
                  </span>
                </div>
              </div>
              {flags.length > 0 ? (
                <ul
                  className={`mt-2 list-disc pl-5 text-sm space-y-0.5 ${
                    redFlag ? "text-red-800" : "text-slate-700"
                  }`}
                >
                  {flags.map((flag, index) => (
                    <li key={`${flag}-${index}`}>{flag}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-emerald-800">No date conflicts detected.</p>
              )}
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-violet-300 bg-violet-50 p-5 text-center">
              <p className="text-sm font-bold text-violet-900">No metadata analysis yet</p>
              <p className="text-xs text-violet-700 mt-1">
                Analyze this file to read PDF Info / image EXIF / file timestamps and audit its document
                date against the filename and metadata.
              </p>
              <button
                type="button"
                onClick={() => onAnalyze(file)}
                disabled={readOnly || analyzing || file.missing}
                className="mt-3 px-5 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white font-bold disabled:opacity-50"
              >
                {analyzing ? "Analyzing\u2026" : "Analyze dates & metadata"}
              </button>
              {file.missing && (
                <p className="text-xs text-red-700 mt-2">This file is missing from the case folder — restore it, then rescan.</p>
              )}
            </div>
          )}

          <DetailSection title="Library metadata" subtitle="Saved with the case file">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-sm font-semibold mb-1 text-slate-700">Exhibit number</label>
                <input
                  value={exhibitNumber}
                  onChange={(e) => setExhibitNumber(e.target.value)}
                  disabled={readOnly || saving}
                  placeholder="14 or A"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                />
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1 text-slate-700">Exhibit status</label>
                <select
                  value={exhibitStatus}
                  onChange={(e) => setExhibitStatus(e.target.value as ExhibitStatus)}
                  disabled={readOnly || saving}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                >
                  {STATUS_OPTIONS.map((status) => (
                    <option key={status} value={status}>
                      {STATUS_LABELS[status]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1 text-slate-700">Witness / author</label>
                <input
                  value={witness}
                  onChange={(e) => setWitness(e.target.value)}
                  disabled={readOnly || saving}
                  placeholder="Officer, witness, or author"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                />
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1 text-slate-700">
                  Tags (comma separated)
                </label>
                <input
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  disabled={readOnly || saving}
                  placeholder="timeline, use-of-force, medical"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-sm font-semibold mb-1 text-slate-700">Notes</label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  disabled={readOnly || saving}
                  rows={3}
                  placeholder="What this document shows, and why it matters."
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
                />
              </div>
            </div>
          </DetailSection>

          {analysis && (
            <>
              <DetailSection title="File" subtitle="Filesystem timestamps and hash">
                <TimestampRow label="Created" value={analysis.fileCreated} />
                <TimestampRow label="Modified" value={analysis.fileModified} />
                <TimestampRow label="Accessed" value={analysis.fileAccessed} />
                <DetailRow label="Size" value={formatSize(analysis.sizeBytes ?? file.sizeBytes)} />
                <DetailRow
                  label="Type"
                  value={`${analysis.fileType || file.fileType} \u00b7 ${typeLabel(
                    analysis.fileType || file.fileType,
                  )}`}
                />
                {file.missing && <DetailRow label="On disk" value="Missing from the case folder" />}
                <DetailRow
                  label="SHA-256"
                  value={<span className="font-mono text-xs break-all">{file.sha256}</span>}
                />
              </DetailSection>

              {pdf && (
                <DetailSection
                  title="Forensic audit (PDF)"
                  subtitle="Structural integrity and provenance signals"
                  accent="violet"
                >
                  {!hasForensicData && (
                    <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
                      This analysis predates the forensic audit. Click &ldquo;Re-analyze metadata&rdquo; to run
                      it.
                    </p>
                  )}

                  <div className="grid gap-x-8 md:grid-cols-2">
                    <div>
                      <DetailRow
                        label="SHA-256"
                        value={
                          <span className="font-mono text-xs break-all">
                            {analysis.sha256 ?? file.sha256}
                          </span>
                        }
                      />
                      <DetailRow label="Size" value={formatSize(analysis.sizeBytes ?? file.sizeBytes)} />
                      <DetailRow label="Page count" value={pdf.pageCount} />
                      <DetailRow label="PDF version" value={pdf.pdfVersion} />
                      <DetailRow label="Producer" value={pdf.producer} />
                      <DetailRow label="Creator" value={pdf.creator} />
                      <DetailRow
                        label="Linearized"
                        value={
                          pdf.linearized === undefined ? undefined : pdf.linearized ? (
                            "Yes"
                          ) : (
                            <span className="font-semibold text-amber-700">No</span>
                          )
                        }
                      />
                      <DetailRow label="Object count" value={pdf.objectCount} />
                    </div>
                    <div>
                      <DetailRow
                        label="Raw CreationDate"
                        value={
                          pdf.rawCreationDate ? (
                            <span className="font-mono text-xs break-all">{pdf.rawCreationDate}</span>
                          ) : (
                            pdf.creationDate
                          )
                        }
                      />
                      <DetailRow
                        label="Raw ModDate"
                        value={
                          pdf.rawModDate ? (
                            <span className="font-mono text-xs break-all">{pdf.rawModDate}</span>
                          ) : (
                            pdf.modDate
                          )
                        }
                      />
                      <DetailRow
                        label="Date offset"
                        value={
                          pdf.offsetMalformed === undefined ? undefined : pdf.offsetMalformed ? (
                            <span className="font-semibold text-red-700">Malformed raw date offset</span>
                          ) : (
                            <span className="font-semibold text-emerald-700">Well-formed</span>
                          )
                        }
                      />
                      <DetailRow
                        label="EOF markers / revisions"
                        value={pdf.eofCount ?? pdf.revisionCount}
                      />
                      <DetailRow label="XMP create date" value={pdf.xmp?.createDate} />
                      <DetailRow label="XMP modify date" value={pdf.xmp?.modDate} />
                      <DetailRow
                        label="XMP DocumentID"
                        value={
                          pdf.xmp?.documentId ? (
                            <span className="font-mono text-xs break-all">{pdf.xmp.documentId}</span>
                          ) : undefined
                        }
                      />
                      <DetailRow
                        label="XMP InstanceID"
                        value={
                          pdf.xmp?.instanceId ? (
                            <span className="font-mono text-xs break-all">{pdf.xmp.instanceId}</span>
                          ) : undefined
                        }
                      />
                      <DetailRow
                        label="XMP metadata size"
                        value={
                          pdf.xmp?.bytes !== undefined
                            ? `${pdf.xmp.bytes.toLocaleString()} bytes`
                            : undefined
                        }
                      />
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                      <h4 className="text-xs font-black uppercase tracking-wider text-slate-400">
                        Pages ({pdfPages.length})
                      </h4>
                      {pdfPages.length > 40 && (
                        <button
                          type="button"
                          onClick={() => setShowAllPages((value) => !value)}
                          className="text-xs font-bold text-violet-700 hover:underline"
                        >
                          {showAllPages ? "Show first 40" : `Show all ${pdfPages.length} pages`}
                        </button>
                      )}
                    </div>
                    {pdfPages.length === 0 ? (
                      <p className="text-xs text-slate-400">No page-level forensics recorded.</p>
                    ) : (
                      <>
                        <div className="max-h-80 overflow-auto rounded-xl border border-slate-200">
                          <table className="w-full text-xs">
                            <thead className="sticky top-0 bg-slate-50 text-left text-[10px] uppercase tracking-wide text-slate-500">
                              <tr>
                                <th className="px-2 py-1.5">Page</th>
                                <th className="px-2 py-1.5">MediaBox (pt)</th>
                                <th className="px-2 py-1.5">Image (px)</th>
                                <th className="px-2 py-1.5">Filter</th>
                                <th className="px-2 py-1.5">Colour</th>
                                <th className="px-2 py-1.5">BPC</th>
                                <th className="px-2 py-1.5">DPI</th>
                                <th className="px-2 py-1.5">Text chars</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {visiblePdfPages.map((pageAudit) => (
                                <tr key={pageAudit.page}>
                                  <td className="px-2 py-1.5 font-semibold text-slate-800">
                                    {pageAudit.page}
                                  </td>
                                  <td className="px-2 py-1.5 font-mono">
                                    {formatMediaBoxPt(pageAudit.widthPt, pageAudit.heightPt)}
                                  </td>
                                  <td className="px-2 py-1.5 font-mono">
                                    {formatImagePx(pageAudit.imageWidth, pageAudit.imageHeight)}
                                  </td>
                                  <td className="px-2 py-1.5">{pageAudit.filter ?? "\u2014"}</td>
                                  <td className="px-2 py-1.5">{pageAudit.colorSpace ?? "\u2014"}</td>
                                  <td className="px-2 py-1.5">{pageAudit.bitsPerComponent ?? "\u2014"}</td>
                                  <td className="px-2 py-1.5 font-mono">{formatDpi(pageAudit.dpi)}</td>
                                  <td className="px-2 py-1.5 font-mono">
                                    {pageAudit.textChars?.toLocaleString() ?? "\u2014"}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {pdfPages.length > 40 && (
                          <p className="mt-1 text-[11px] text-slate-400">
                            Showing {visiblePdfPages.length} of {pdfPages.length} pages.
                          </p>
                        )}
                      </>
                    )}
                  </div>

                  <div className="mt-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                      <h4 className="text-xs font-black uppercase tracking-wider text-slate-400">
                        Anomaly register
                      </h4>
                      <span
                        className={`text-xs font-bold ${
                          forensicAnomalies.length > 0 ? "text-red-700" : "text-emerald-700"
                        }`}
                      >
                        {forensicAnomalies.length > 0
                          ? `${forensicAnomalies.length} anomal${
                              forensicAnomalies.length === 1 ? "y" : "ies"
                            }`
                          : "No anomalies"}
                      </span>
                    </div>
                    {forensicAnomalies.length === 0 ? (
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">
                        No forensic anomalies detected.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {forensicAnomalies.map((anomaly, index) => (
                          <div
                            key={`${anomaly.id}-${index}`}
                            className="rounded-xl border border-slate-200 bg-white p-3"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={severityTone(anomaly.severity)}>
                                {String(anomaly.severity).toUpperCase()}
                              </Badge>
                              <span className="font-mono text-xs font-black text-slate-500">
                                {anomaly.id}
                              </span>
                              <span className="text-sm font-bold text-slate-900">{anomaly.title}</span>
                            </div>
                            <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
                              <span className="font-semibold text-slate-500">Evidence:</span>{" "}
                              {anomaly.evidence}
                            </p>
                            {anomaly.why && (
                              <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                                <span className="font-semibold text-slate-500">Why it matters:</span>{" "}
                                {anomaly.why}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </DetailSection>
              )}

              {pdf && (
                <DetailSection
                  title="PDF metadata"
                  subtitle={`${pdf.pageCount ?? "?"} page(s)${
                    pdf.pdfVersion ? ` \u00b7 PDF ${pdf.pdfVersion}` : ""
                  }`}
                >
                  <DetailRow label="Title" value={pdf.title} />
                  <DetailRow label="Author" value={pdf.author} />
                  <DetailRow label="Subject" value={pdf.subject} />
                  <DetailRow label="Keywords" value={pdf.keywords} />
                  <DetailRow label="Creator" value={pdf.creator} />
                  <DetailRow label="Producer" value={pdf.producer} />
                  <DetailRow label="PDF version" value={pdf.pdfVersion} />
                  <DetailRow label="Pages" value={pdf.pageCount} />
                  <DetailRow label="Encrypted" value={pdf.encrypted ? "Yes" : "No"} />
                  <DetailRow label="Creation date" value={pdf.creationDate} />
                  <DetailRow label="Modification date" value={pdf.modDate} />
                  <div className="mt-3">
                    <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 mb-1.5">
                      All PDF Info keys
                    </h4>
                    <KeyValueTable rows={pdfInfoRows} empty="No PDF Info dictionary entries found." />
                  </div>
                </DetailSection>
              )}

              {image && (
                <DetailSection
                  title="Image metadata"
                  subtitle={image.format ? `Format: ${image.format}` : "EXIF / dimensions"}
                >
                  <DetailRow
                    label="Dimensions"
                    value={
                      image.width && image.height ? `${image.width} \u00d7 ${image.height} px` : undefined
                    }
                  />
                  <DetailRow label="Format" value={image.format} />
                  <DetailRow label="EXIF date/time" value={image.dateTime} />
                  <DetailRow label="EXIF date original" value={image.dateTimeOriginal} />
                  <DetailRow label="Camera make" value={image.make} />
                  <DetailRow label="Camera model" value={image.model} />
                  <DetailRow label="Software" value={image.software} />
                  <DetailRow label="GPS" value={image.gps} />
                  <div className="mt-3">
                    <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 mb-1.5">
                      All EXIF tags
                    </h4>
                    <KeyValueTable rows={exifTagRows} empty="No EXIF tags found." />
                  </div>
                </DetailSection>
              )}

              <DetailSection title="Date audit" subtitle="Filename vs document text vs metadata">
                <DetailRow label="Filename date" value={analysis.filenameDate} />
                <DetailRow label="Document / OCR date" value={analysis.documentDate} />
                <DetailRow label="File modified date" value={formatDateOnly(analysis.fileModified)} />
                <DetailRow
                  label="Aligned"
                  value={
                    analysis.aligned === undefined ? (
                      <span className="text-slate-400">&mdash;</span>
                    ) : analysis.aligned ? (
                      <span className="font-semibold text-emerald-700">Yes</span>
                    ) : (
                      <span className="font-semibold text-red-700">No</span>
                    )
                  }
                />
                <DetailRow
                  label="Red flag"
                  value={
                    redFlag ? (
                      <span className="font-semibold text-red-700">
                        Yes &mdash; {flags.join("; ") || "date mismatch"}
                      </span>
                    ) : (
                      <span className="font-semibold text-emerald-700">No</span>
                    )
                  }
                />

                <div className="mt-4">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 mb-1.5">
                    Date candidates
                  </h4>
                  {candidates.length === 0 ? (
                    <p className="text-xs text-slate-400">No date candidates found in the document text.</p>
                  ) : (
                    <div className="overflow-x-auto rounded-xl border border-slate-100">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 text-left text-[10px] uppercase tracking-wide text-slate-500">
                          <tr>
                            <th className="px-2 py-1.5">Date</th>
                            <th className="px-2 py-1.5">Source</th>
                            <th className="px-2 py-1.5">Context</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {candidates.map((candidate, index) => (
                            <tr key={`${candidate.source}-${candidate.date}-${index}`} className="align-top">
                              <td className="px-2 py-1.5 font-mono whitespace-nowrap">{candidate.date}</td>
                              <td className="px-2 py-1.5 font-semibold text-slate-600">
                                {candidate.source}
                              </td>
                              <td className="px-2 py-1.5 text-slate-600">{candidate.context ?? "\u2014"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="mt-4">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 mb-1.5">
                    Metadata dates
                  </h4>
                  {metadataDates.length === 0 ? (
                    <p className="text-xs text-slate-400">No metadata dates extracted.</p>
                  ) : (
                    <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100">
                      {metadataDates.map((entry, index) => (
                        <li
                          key={`${entry.label}-${entry.date}-${index}`}
                          className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm"
                        >
                          <span className="font-semibold text-slate-500">{entry.label}</span>
                          <span className="font-mono text-slate-800">{entry.date}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </DetailSection>

              <DetailSection title="Text extraction" subtitle="Search index / OCR status">
                <DetailRow
                  label="Extracted characters"
                  value={Number(analysis.extractedChars ?? 0).toLocaleString()}
                />
                <DetailRow label="OCR used" value={analysis.ocrUsed ? "Yes" : "No"} />
                <DetailRow label="Indexed" value={file.indexed ? "Yes" : "No"} />
                {analysis.error && (
                  <div className="mt-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                    {analysis.error}
                  </div>
                )}
              </DetailSection>
            </>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </div>
          )}
        </div>

        <footer className="px-8 py-4 bg-white border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onAnalyze(file)}
            disabled={readOnly || analyzing || file.missing}
            className="px-4 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white font-bold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {analyzing ? "Analyzing\u2026" : analysis ? "Re-analyze metadata" : "Analyze dates & metadata"}
          </button>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-slate-400">
              {readOnly ? "Viewer role — details are read-only." : "Library metadata is saved in the case file."}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-3 rounded-xl bg-slate-200 font-semibold text-slate-800"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={readOnly || saving}
              className="px-6 py-3 rounded-xl bg-blue-600 text-white font-bold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? "Saving\u2026" : "Save details"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

interface TreeNode {
  name: string;
  path: string;
  folders: Map<string, TreeNode>;
  files: LibraryFile[];
}

function buildFileTree(files: LibraryFile[]): TreeNode {
  const root: TreeNode = { name: "", path: "", folders: new Map(), files: [] };
  for (const file of files) {
    const parts = normalizeRelPath(file.relativePath).split("/").filter(Boolean);
    let node = root;
    for (let index = 0; index < parts.length - 1; index++) {
      const part = parts[index];
      if (!node.folders.has(part)) {
        node.folders.set(part, { name: part, path: parts.slice(0, index + 1).join("/"), folders: new Map(), files: [] });
      }
      node = node.folders.get(part)!;
    }
    node.files.push(file);
  }
  return root;
}

function FileTree({
  files,
  selectedPath,
  onSelect,
  expanded,
  onToggle,
}: {
  files: LibraryFile[];
  selectedPath: string | null;
  onSelect: (file: LibraryFile) => void;
  expanded: Set<string>;
  onToggle: (path: string) => void;
}) {
  const root = useMemo(() => buildFileTree(files), [files]);
  const renderNode = (node: TreeNode, depth: number): ReactNode => {
    const folders = Array.from(node.folders.values()).sort((a, b) => a.name.localeCompare(b.name));
    const filesByName = [...node.files].sort((a, b) => a.fileName.localeCompare(b.fileName));
    return (
      <>
        {folders.map((folder) => {
          const open = expanded.has(folder.path);
          const count = countTreeFiles(folder);
          return (
            <div key={folder.path}>
              <button
                type="button"
                onClick={() => onToggle(folder.path)}
                className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-100"
                style={{ paddingLeft: 8 + depth * 14 }}
              >
                <span className="w-3 text-slate-400">{open ? "▾" : "▸"}</span>
                <span>{open ? "📂" : "📁"}</span>
                <span className="truncate">{folder.name}</span>
                <span className="ml-auto rounded-full bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold text-slate-500">{count}</span>
              </button>
              {open && <div>{renderNode(folder, depth + 1)}</div>}
            </div>
          );
        })}
        {filesByName.map((file) => {
          const key = normalizeRelPath(file.relativePath);
          const active = selectedPath === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => onSelect(file)}
              className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs ${active ? "bg-blue-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}
              style={{ paddingLeft: 26 + depth * 14 }}
              title={file.relativePath}
            >
              <span>{iconFor(file.fileType)}</span>
              <span className="truncate">{file.fileName}</span>
              {file.analysis?.redFlag && <span className="ml-auto text-[10px] text-amber-300">⚠</span>}
              {file.missing && <span className="ml-auto text-[10px] text-red-400">missing</span>}
            </button>
          );
        })}
      </>
    );
  };
  return <>{renderNode(root, 0)}</>;
}

function countTreeFiles(node: TreeNode): number {
  let count = node.files.length;
  for (const folder of node.folders.values()) count += countTreeFiles(folder);
  return count;
}

function TimelineDateEditor({
  file,
  moment,
  readOnly,
  onSave,
}: {
  file: LibraryFile;
  moment: TimelineMoment | undefined;
  readOnly: boolean;
  onSave: (date: string | null) => Promise<void>;
}) {
  const detected = bestEvidenceDate(file.analysis)?.date;
  const detectedRank = bestEvidenceDate(file.analysis);
  const current = file.dateOverride ?? moment?.date ?? detected ?? "";
  const [value, setValue] = useState(current);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setValue(file.dateOverride ?? moment?.date ?? detected ?? "");
  }, [file.relativePath, file.dateOverride, moment?.date, detected]);
  const manual = Boolean(file.dateOverride || moment?.dateManual);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5">
      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Timeline date</span>
      <input
        type="date"
        value={value}
        disabled={readOnly}
        onChange={(event) => setValue(event.target.value)}
        className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-800"
        aria-label="Manual timeline date"
      />
      <button
        type="button"
        disabled={readOnly || saving || !value}
        onClick={() => {
          setSaving(true);
          void onSave(value).finally(() => setSaving(false));
        }}
        className="rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-bold text-white disabled:opacity-40"
      >
        {saving ? "Saving…" : "Save date"}
      </button>
      {manual && (
        <button
          type="button"
          disabled={readOnly || saving}
          onClick={() => {
            setSaving(true);
            void onSave(null).finally(() => setSaving(false));
          }}
          className="rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-700 disabled:opacity-40"
          title="Remove the manual date and use the earliest metadata/OCR date again"
        >
          Use metadata/OCR
        </button>
      )}
      <span className={`text-[10px] font-semibold ${manual ? "text-amber-700" : "text-slate-400"}`}>
        {manual
          ? "manual override (highest)"
          : detected
            ? `${detected} · ${detectedRank?.source ?? "detected"} · ${detectedRank?.confidence ?? ""}`
            : "no detected date"}
      </span>
    </div>
  );
}

export function DocumentsPage({ onNavigate }: Props) {
  const {
    folderPath,
    caseData,
    myRole,
    patchCase,
    appendActivity,
    refreshTranscripts,
    deleteTranscript,
    saveTranscriptDoc,
  } = useCaseStore();

  const readOnly = myRole === "viewer";
  const library = useMemo(() => caseData?.library ?? [], [caseData?.library]);
  const moments = useMemo(() => caseData?.moments ?? [], [caseData?.moments]);
  const transcriptIndex = useMemo(() => caseData?.transcriptIndex ?? [], [caseData?.transcriptIndex]);

  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [indexingAll, setIndexingAll] = useState(false);
  const [indexingPath, setIndexingPath] = useState<string | null>(null);
  const [importingTranscript, setImportingTranscript] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [includeAll, setIncludeAll] = useState(false);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [sortBy, setSortBy] = useState<"path" | "modified" | "type">("path");
  const [bulk, setBulk] = useState<BulkProgress | null>(null);
  /** Cards rendered at once; real folders can hold 3,000+ files. */
  const [visibleLimit, setVisibleLimit] = useState(240);

  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [witnessFilter, setWitnessFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");

  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const textSearch = useDocumentTextSearch(folderPath, query, 100);

  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [openTranscriptId, setOpenTranscriptId] = useState<string | null>(null);
  const [dateIssuesOnly, setDateIssuesOnly] = useState(false);
  const [analyzingPath, setAnalyzingPath] = useState<string | null>(null);

  const exhibitFileInput = useRef<HTMLInputElement | null>(null);
  const autoScannedFolder = useRef<string | null>(null);

  const timelinePaths = useMemo(
    () => new Set(moments.map((moment) => normalizeRelPath(moment.filePath))),
    [moments],
  );

  const witnesses = useMemo(() => {
    const set = new Set<string>();
    for (const file of library) if (file.witness?.trim()) set.add(file.witness.trim());
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [library]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const file of library) for (const tag of file.tags ?? []) if (tag.trim()) set.add(tag.trim());
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [library]);

  const fileTypes = useMemo(() => {
    const set = new Set<string>();
    for (const file of library) set.add(file.fileType);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [library]);

  const textDocumentCount = useMemo(
    () => library.filter((file) => !file.missing && TEXT_BEARING_TYPES.has(file.fileType)).length,
    [library],
  );
  const imageCount = useMemo(
    () => library.filter((file) => !file.missing && file.fileType === "image").length,
    [library],
  );
  const analyzedCount = useMemo(
    () => library.filter((file) => file.analysis !== undefined).length,
    [library],
  );
  const redFlagCount = useMemo(
    () => library.filter((file) => file.analysis?.redFlag === true).length,
    [library],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const normalizedNeedle = normalizeRelPath(needle);
    const matches = library.filter((file) => {
      if (typeFilter !== "all" && file.fileType !== typeFilter) return false;
      if (statusFilter !== "all" && (file.exhibitStatus ?? "none") !== statusFilter) return false;
      if (witnessFilter !== "all" && (file.witness ?? "") !== witnessFilter) return false;
      if (tagFilter !== "all" && !(file.tags ?? []).some((tag) => tag.toLowerCase() === tagFilter.toLowerCase())) {
        return false;
      }
      if (dateIssuesOnly && file.analysis?.redFlag !== true) return false;
      if (!needle) return true;
      const haystack = [
        file.fileName,
        file.relativePath,
        file.exhibitNumber ?? "",
        file.witness ?? "",
        file.notes ?? "",
        (file.tags ?? []).join(" "),
      ]
        .join("\n")
        .toLowerCase();
      if (haystack.includes(needle) || normalizeRelPath(haystack).includes(normalizedNeedle)) return true;
      return textSearch.paths.has(normalizeSearchPath(file.relativePath));
    });
    const sorted = [...matches];
    if (sortBy === "modified") {
      sorted.sort((a, b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0));
    } else if (sortBy === "type") {
      sorted.sort(
        (a, b) =>
          a.fileType.localeCompare(b.fileType) || a.relativePath.localeCompare(b.relativePath),
      );
    } else {
      sorted.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    }
    return sorted;
  }, [library, query, typeFilter, statusFilter, witnessFilter, tagFilter, dateIssuesOnly, sortBy, textSearch.paths]);

  const visibleFiles = useMemo(() => filtered.slice(0, visibleLimit), [filtered, visibleLimit]);

  useEffect(() => {
    if (!query.trim()) return;
    if (textSearch.searching) return;
    setSearchHits((current) => current ?? textSearch.hits);
  }, [query, textSearch.searching, textSearch.hits]);

  useEffect(() => {
    if (filtered.length === 0) {
      if (editingPath) setEditingPath(null);
      return;
    }
    if (!editingPath || !filtered.some((file) => normalizeRelPath(file.relativePath) === editingPath)) {
      setEditingPath(normalizeRelPath(filtered[0].relativePath));
    }
  }, [filtered, editingPath]);

  useEffect(() => {
    if (expandedFolders.size > 0) return;
    const top = new Set<string>();
    for (const file of library) {
      const first = normalizeRelPath(file.relativePath).split("/").filter(Boolean)[0];
      if (first) top.add(first);
    }
    if (top.size > 0) setExpandedFolders(top);
    // only initialise once when the library first appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library.length]);

  // Reset paging whenever the result set changes.
  useEffect(() => {
    setVisibleLimit(240);
  }, [query, typeFilter, statusFilter, witnessFilter, tagFilter, dateIssuesOnly, sortBy]);

  /* --------------------------- scanning ---------------------------- */

  const runScan = async (withSubfolders: boolean): Promise<LibraryFile[] | null> => {
    if (!folderPath || scanning) return null;
    if (readOnly) {
      setError("This case is read-only for your profile (viewer role).");
      return null;
    }
    setScanning(true);
    setError(null);
    setNotice(null);
    try {
      const scanned = await invoke<LibraryFile[]>("scan_library", {
        folderPath,
        includeSubfolders: withSubfolders,
      });
      const found = Array.isArray(scanned) ? scanned : [];
      const previous = library;
      const previousByPath = new Map(previous.map((file) => [normalizeRelPath(file.relativePath), file]));
      const foundPaths = new Set(found.map((file) => normalizeRelPath(file.relativePath)));

      const merged: LibraryFile[] = found.map((file) => {
        const key = normalizeRelPath(file.relativePath);
        const existing = previousByPath.get(key);
        return {
          ...file,
          relativePath: key,
          tags: existing?.tags ?? [],
          witness: existing?.witness,
          exhibitNumber: existing?.exhibitNumber,
          exhibitStatus: existing?.exhibitStatus ?? "none",
          notes: existing?.notes,
          indexed: existing?.indexed ?? false,
        };
      });

      let missingCount = 0;
      for (const existing of previous) {
        const key = normalizeRelPath(existing.relativePath);
        if (foundPaths.has(key)) continue;
        missingCount++;
        merged.push({ ...existing, missing: true });
      }

      merged.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

      await patchCase(
        (current) => ({ ...current, library: merged }),
        {
          activity: {
            action: "library:scan",
            detail: `${merged.length} file${merged.length === 1 ? "" : "s"}${
              missingCount > 0 ? `, ${missingCount} missing` : ""
            }`,
          },
        },
      );

      setNotice(
        `Scanned ${found.length} file${found.length === 1 ? "" : "s"}.` +
          (missingCount > 0
            ? ` ${missingCount} recorded file${missingCount === 1 ? " is" : "s are"} missing from the folder.`
            : ""),
      );
      setIncludeSubfolders(withSubfolders);
      return merged;
    } catch (err) {
      setError(`Could not scan the case folder: ${describeError(err)}`);
      return null;
    } finally {
      setScanning(false);
    }
  };

  // First visit to Documents: scan automatically if the library is empty.
  useEffect(() => {
    if (!folderPath || readOnly) return;
    if (autoScannedFolder.current === folderPath) return;
    autoScannedFolder.current = folderPath;
    if ((caseData?.library ?? []).length === 0) void runScan(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPath]);

  // Keep the transcript index in sync with the .lex_transcripts folder.
  useEffect(() => {
    if (!folderPath || readOnly) return;
    void refreshTranscripts().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPath]);

  /* ------------------- bulk ingestion (real folders) ----------------- */

  /** Latest library from the store (state can lag behind the last patchCase). */
  const currentLibrary = (): LibraryFile[] => useCaseStore.getState().caseData?.library ?? [];

  /**
   * Make sure the library covers the whole folder tree before a bulk run.
   * A root-only scan is upgraded to a recursive one so "everything" really
   * means everything; an already-recursive library is reused as-is.
   */
  const ensureLibrary = async (): Promise<LibraryFile[] | null> => {
    if (!folderPath) return null;
    let files = currentLibrary();
    const recursive = files.some((file) => normalizeRelPath(file.relativePath).includes("/"));
    if (files.length === 0 || !recursive) {
      setBulk({
        kind: "scan",
        label:
          files.length === 0
            ? "Scanning the case folder (this can take a while for large folders)\u2026"
            : "Scanning subfolders so every file is included\u2026",
        current: 0,
        total: 0,
      });
      const merged = await runScan(true);
      if (!merged) return null;
      files = merged;
    }
    return files;
  };

  /** Run a batch command in chunks, recording a synthetic error per failed chunk. */
  const runTextBatches = async (
    label: string,
    paths: string[],
    doneBefore: number,
    total: number,
    call: (chunk: string[]) => Promise<TextExtractResult[]>,
  ): Promise<TextExtractResult[]> => {
    const results: TextExtractResult[] = [];
    const CHUNK = 250;
    for (let index = 0; index < paths.length; index += CHUNK) {
      const chunk = paths.slice(index, index + CHUNK);
      setBulk({ kind: "extract", label, current: doneBefore + index, total });
      try {
        const batch = await call(chunk);
        if (Array.isArray(batch)) results.push(...batch);
      } catch (err) {
        results.push({
          relativePath: `(batch of ${chunk.length} file(s) starting at ${baseName(chunk[0] ?? "")})`,
          chars: 0,
          error: describeError(err),
        });
      }
      // Let the progress bar paint between chunks.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    setBulk({ kind: "extract", label, current: doneBefore + paths.length, total });
    return results;
  };

  /**
   * One-click draft of the whole chronology: Rust classifies every library
   * file, derives dates/titles and numbers the exhibits; this side appends
   * the new moments in chunks and skips anything already on the timeline.
   */
  const buildTimelineFromEverything = async () => {
    if (!folderPath || readOnly || bulk) return;
    const folder = folderPath;
    const ok = await showConfirm(
      "Build a timeline moment for every evidence file in this case folder?\n\n" +
        "This uses the evidence library (scanning first if it is empty) and creates one moment per " +
        "PDF, image, video, audio, Word, Excel, email, text, HTML or transcript file. Files already on " +
        "the timeline are skipped.",
      { title: "Build timeline from everything", kind: "info" },
    ).catch(() => false);
    if (!ok) return;

    setError(null);
    setNotice(null);
    setBulk({ kind: "build", label: "Preparing the evidence library\u2026", current: 0, total: 0 });
    try {
      const scannedFiles = await ensureLibrary();
      if (!scannedFiles) return;
      const files = skipDuplicates
        ? scannedFiles.filter((file) => !file.duplicateOf || file.duplicateOf === file.relativePath)
        : scannedFiles;
      if (files.length === 0) {
        await showMessage(
          "No files were found in this case folder. Add documents and scan again.",
          { title: "Nothing to build", kind: "warning" },
        ).catch(() => {});
        return;
      }

      setBulk({
        kind: "build",
        label: `Drafting moments from ${files.length.toLocaleString()} files\u2026`,
        current: 0,
        total: 0,
      });
      const seeds = await invoke<TimelineSeed[]>("build_timeline_drafts", {
        folderPath: folder,
        filesJson: JSON.stringify(files.map((file) => normalizeRelPath(file.relativePath))),
        includeAll,
      });
      const seedList = Array.isArray(seeds) ? seeds : [];
      const libraryByPath = new Map(
        files.map((file) => [normalizeRelPath(file.relativePath), file]),
      );
      const existingPaths = new Set(
        (useCaseStore.getState().caseData?.moments ?? []).map((moment) =>
          normalizeRelPath(moment.filePath),
        ),
      );

      const existingByPath = new Map(
        (useCaseStore.getState().caseData?.moments ?? []).map((moment) => [
          normalizeRelPath(moment.filePath),
          moment,
        ]),
      );
      let skipped = 0;
      const created: TimelineMoment[] = [];
      const updatedDates: Array<{ id: string; date: string }> = [];
      for (const seed of seedList) {
        const key = normalizeRelPath(seed.relativePath ?? "");
        if (!key) {
          skipped++;
          continue;
        }
        const existing = existingByPath.get(key);
        if (existing) {
          const libraryFile = libraryByPath.get(key);
          if (libraryFile?.analysis && !existing.dateManual) {
            const candidate = libraryFile.dateOverride ?? bestEvidenceDate(libraryFile.analysis)?.date ?? seed.date?.trim() ?? existing.date;
            if (candidate && candidate !== existing.date) {
              updatedDates.push({ id: existing.id, date: candidate });
            }
          }
          skipped++;
          continue;
        }
        existingPaths.add(key);
        const libraryFile = libraryByPath.get(key);
        const fallbackDate = Number.isFinite(seed.modifiedMs)
          ? new Date(seed.modifiedMs as number).toISOString().slice(0, 10)
          : new Date().toISOString().slice(0, 10);
        created.push({
          id: newId(),
          exhibitNumber: String(seed.exhibitNumber ?? libraryFile?.exhibitNumber ?? "").trim(),
          date: bestEvidenceDate(libraryFile?.analysis)?.date ?? seed.date?.trim() ?? fallbackDate,
          title: seed.title?.trim() || prettifyFileName(seed.fileName ?? baseName(key)),
          filePath: key,
          fileType: timelineFileType(seed.fileType ?? libraryFile?.fileType),
          sticker: "none",
          highlights: [],
          summary: seed.summary?.trim() || libraryFile?.notes?.trim() || undefined,
          tags:
            (libraryFile?.tags ?? []).length > 0 ? [...(libraryFile?.tags ?? [])] : undefined,
          witness: libraryFile?.witness,
          exhibitStatus: libraryFile?.exhibitStatus ?? "none",
        });
      }

      if (updatedDates.length > 0) {
        const updateById = new Map(updatedDates.map((entry) => [entry.id, entry.date]));
        await patchCase((current) => ({
          ...current,
          moments: current.moments
            .map((moment) =>
              updateById.has(moment.id)
                ? { ...moment, date: updateById.get(moment.id) ?? moment.date }
                : moment,
            )
            .sort(sortMomentsByDate),
        }));
      }

      if (created.length === 0) {
        if (updatedDates.length > 0) {
          setNotice(`Updated dates for ${updatedDates.length} existing timeline moment(s) from metadata/OCR.`);
          await showMessage(
            `Updated ${updatedDates.length.toLocaleString()} existing timeline dates from document metadata or OCR.\n` +
              `No new moments were needed (${skipped.toLocaleString()} file(s) already on the timeline).`,
            { title: "Timeline dates refreshed", kind: "info" },
          ).catch(() => {});
          return;
        }
        await showMessage(
          `No new timeline moments were created. ${skipped.toLocaleString()} file(s) were skipped ` +
            "(already on the timeline, or not timeline-eligible).",
          { title: "Timeline unchanged", kind: "info" },
        ).catch(() => {});
        return;
      }

      const CHUNK = 300;
      for (let index = 0; index < created.length; index += CHUNK) {
        const chunk = created.slice(index, index + CHUNK);
        await patchCase((current) => ({
          ...current,
          moments: [...current.moments, ...chunk].sort(sortMomentsByDate),
        }));
        setBulk({
          kind: "build",
          label: "Adding moments to the timeline\u2026",
          current: Math.min(index + CHUNK, created.length),
          total: created.length,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }

      await appendActivity(
        "timeline:build-everything",
        `${created.length.toLocaleString()} moments created, ${updatedDates.length} dates refreshed, ${skipped.toLocaleString()} skipped`,
        folder,
      );
      setNotice(
        `Built ${created.length.toLocaleString()} timeline moments` +
          (updatedDates.length > 0 ? ` and refreshed ${updatedDates.length} existing date(s)` : "") +
          ".",
      );
      await showMessage(
        `Created ${created.length.toLocaleString()} timeline moments.\n` +
          (updatedDates.length > 0
            ? `Updated ${updatedDates.length.toLocaleString()} existing dates from metadata/OCR.\n`
            : "") +
          `Skipped ${skipped.toLocaleString()} file(s) already on the timeline or not eligible.` +
          (includeAll
            ? ""
            : "\n\nTip: tick “Include every file type” to also import unusual files (web assets, archives, logs)."),
        { title: "Timeline built", kind: "info" },
      ).catch(() => {});
    } catch (err) {
      setError(`Could not build the timeline: ${describeError(err)}`);
    } finally {
      setBulk(null);
    }
  };

  /**
   * One-click text extraction + OCR for the whole library. Text-bearing files
   * go through extract_texts_batch; images go through the parallel OCR batch.
   * Successful paths are marked indexed for search.
   */
  const extractEverything = async () => {
    if (!folderPath || readOnly || bulk) return;
    const folder = folderPath;
    const ok = await showConfirm(
      "Extract text from every supported document and run OCR on every image in this case folder?\n\n" +
        "Text extraction covers PDF, Word, Excel, email, HTML, RTF and text files. OCR runs offline and " +
        "can take several minutes on folders with thousands of files.",
      { title: "Extract text from everything", kind: "info" },
    ).catch(() => false);
    if (!ok) return;

    setError(null);
    setNotice(null);
    setBulk({ kind: "extract", label: "Preparing the evidence library\u2026", current: 0, total: 0 });
    try {
      const scannedFiles = await ensureLibrary();
      if (!scannedFiles) return;
      const files = skipDuplicates
        ? scannedFiles.filter((file) => !file.duplicateOf || file.duplicateOf === file.relativePath)
        : scannedFiles;
      const textPaths = files
        .filter((file) => !file.missing && TEXT_BEARING_TYPES.has(file.fileType))
        .map((file) => normalizeRelPath(file.relativePath));
      const imagePaths = files
        .filter((file) => !file.missing && file.fileType === "image")
        .map((file) => normalizeRelPath(file.relativePath));
      if (textPaths.length === 0 && imagePaths.length === 0) {
        await showMessage(
          "No text documents or images were found in the library. Scan the case folder first.",
          { title: "Nothing to extract", kind: "warning" },
        ).catch(() => {});
        return;
      }

      const total = textPaths.length + imagePaths.length;
      const textResults = await runTextBatches(
        `Extracting text from ${textPaths.length.toLocaleString()} document(s)\u2026`,
        textPaths,
        0,
        total,
        (chunk) =>
          invoke<TextExtractResult[]>("extract_texts_batch", {
            folderPath: folder,
            filesJson: JSON.stringify(chunk),
            overwrite: false,
          }),
      );
      const imageResults = await runTextBatches(
        `Reading ${imagePaths.length.toLocaleString()} image(s) with OCR\u2026`,
        imagePaths,
        textPaths.length,
        total,
        (chunk) =>
          invoke<TextExtractResult[]>("ocr_images_batch", {
            folderPath: folder,
            filesJson: JSON.stringify(chunk),
            language: ocrLanguage(),
          }),
      );

      const allResults = [...textResults, ...imageResults];
      const fileTypeByPath = new Map(
        files.map((file) => [normalizeRelPath(file.relativePath), file.fileType]),
      );
      const emptyPdfCount = textResults.filter(
        (result) =>
          !result.error &&
          (result.chars ?? 0) === 0 &&
          fileTypeByPath.get(normalizeRelPath(result.relativePath ?? "")) === "pdf",
      ).length;
      const successful = allResults.filter((result) => !result.error);
      const failures = allResults.filter((result) => result.error);
      const totalChars = successful.reduce(
        (sum, result) => sum + (Number.isFinite(result.chars) ? (result.chars as number) : 0),
        0,
      );

      // Mark every successfully processed file as indexed in chunks.
      const indexedKeys = Array.from(
        new Set(
          successful
            .map((result) => normalizeRelPath(result.relativePath ?? ""))
            .filter((key) => key.length > 0),
        ),
      );
      const CHUNK = 300;
      for (let index = 0; index < indexedKeys.length; index += CHUNK) {
        const chunkKeys = new Set(indexedKeys.slice(index, index + CHUNK));
        await patchCase((current) => ({
          ...current,
          library: (current.library ?? []).map((entry) =>
            chunkKeys.has(normalizeRelPath(entry.relativePath))
              ? { ...entry, indexed: true }
              : entry,
          ),
        }));
        setBulk({
          kind: "extract",
          label: "Updating the library index\u2026",
          current: Math.min(index + CHUNK, indexedKeys.length),
          total: indexedKeys.length,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }

      await appendActivity(
        "documents:extract-all",
        `${successful.length.toLocaleString()} files indexed, ${totalChars.toLocaleString()} characters, ${failures.length.toLocaleString()} errors`,
        folder,
      );
      setNotice(
        `Extracted text from ${successful.length.toLocaleString()} file(s) — ${totalChars.toLocaleString()} characters.`,
      );
      const errorPreview = failures
        .slice(0, 8)
        .map((failure) => `${failure.relativePath ?? "?"}: ${failure.error ?? "unknown error"}`)
        .join("\n");
      await showMessage(
        `Files processed: ${successful.length.toLocaleString()}\n` +
          `Characters extracted: ${totalChars.toLocaleString()}\n` +
          `Errors: ${failures.length.toLocaleString()}` +
          (failures.length > 0
            ? `\n\nFirst errors:\n${errorPreview}${failures.length > 8 ? "\n\u2026" : ""}`
            : "") +
          (emptyPdfCount > 0
            ? `\n\n${emptyPdfCount.toLocaleString()} PDF(s) had no text layer (scanned pages). ` +
              "Use “Index text” on those files to OCR the first pages."
            : ""),
        {
          title: "Text extraction finished",
          kind: failures.length > 0 ? "warning" : "info",
        },
      ).catch(() => {});
    } catch (err) {
      setError(`Could not extract text: ${describeError(err)}`);
    } finally {
      setBulk(null);
    }
  };

  /** Merge analysis results into the library by relative path. */
  const mergeAnalyses = async (analyses: EvidenceAnalysis[]): Promise<void> => {
    const byPath = new Map<string, EvidenceAnalysis>();
    for (const analysis of analyses) {
      const key = normalizeRelPath(analysis.relativePath ?? "");
      if (key) byPath.set(key, analysis);
    }
    if (byPath.size === 0) return;
    await patchCase((current) => ({
      ...current,
      library: (current.library ?? []).map((entry) => {
        const found = byPath.get(normalizeRelPath(entry.relativePath));
        return found ? { ...entry, analysis: found } : entry;
      }),
    }));
    // Analysis refreshed: immediately re-date/re-sort any moments already on the
    // timeline so the chronology reflects the new metadata without a rebuild.
    await useCaseStore.getState().syncTimelineDatesFromEvidence();
  };

  /** Analyze one file's metadata/date audit and merge it into the library. */
  const analyzeFile = async (file: LibraryFile) => {
    if (!folderPath || readOnly) return;
    const key = normalizeRelPath(file.relativePath);
    setAnalyzingPath(key);
    setError(null);
    try {
      const results = await invoke<EvidenceAnalysis[]>("analyze_evidence", {
        folderPath,
        filesJson: JSON.stringify([key]),
        maxFiles: null,
      });
      const analysis = Array.isArray(results) ? results[0] : undefined;
      if (!analysis) throw new Error("The analyzer returned no result for this file.");
      await mergeAnalyses([analysis]);
      if (analysis.error) {
        setError(`Analyzed ${file.fileName} with warnings: ${analysis.error}`);
      } else {
        setNotice(
          `Analyzed ${file.fileName}${
            analysis.redFlag ? " — \u26A0 date red flag" : " — dates look consistent"
          }.`,
        );
      }
    } catch (err) {
      setError(`Could not analyze ${file.fileName}: ${describeError(err)}`);
    } finally {
      setAnalyzingPath(null);
    }
  };

  /**
   * Metadata + date audit for the whole library: PDF Info dictionaries, image
   * EXIF, text/OCR dates and filesystem timestamps, with red flags for
   * document-date mismatches. Results merge into LibraryFile.analysis.
   */
  const analyzeEverything = async () => {
    if (!folderPath || readOnly || bulk) return;
    const folder = folderPath;
    const ok = await showConfirm(
      "Analyze metadata and document dates for every file in this case folder?\n\n" +
        "Reads PDF Info dictionaries, image EXIF, extracted/OCR text dates and file timestamps, then " +
        "audits the document date against the filename and metadata and flags mismatches. Runs offline.",
      { title: "Analyze dates & metadata", kind: "info" },
    ).catch(() => false);
    if (!ok) return;

    setError(null);
    setNotice(null);
    setBulk({ kind: "analyze", label: "Preparing the evidence library\u2026", current: 0, total: 0 });
    try {
      const scannedFiles = await ensureLibrary();
      if (!scannedFiles) return;
      // The date audit is per file (dates can differ per copy), so analyze every
      // non-missing library path rather than applying "skip duplicates".
      const paths = scannedFiles
        .filter((file) => !file.missing)
        .map((file) => normalizeRelPath(file.relativePath));
      if (paths.length === 0) {
        await showMessage(
          "No files in the library to analyze. Scan the case folder first.",
          { title: "Nothing to analyze", kind: "warning" },
        ).catch(() => {});
        return;
      }

      const total = paths.length;
      const CHUNK = 150;
      const pending: EvidenceAnalysis[] = [];
      const errorSamples: string[] = [];
      let analyzed = 0;
      let redFlags = 0;
      let errors = 0;
      const flush = async () => {
        if (pending.length === 0) return;
        const batch = pending.splice(0, pending.length);
        await mergeAnalyses(batch);
      };

      for (let index = 0; index < paths.length; index += CHUNK) {
        const chunk = paths.slice(index, index + CHUNK);
        setBulk({
          kind: "analyze",
          label: `Analyzing metadata & dates (${Math.min(index + CHUNK, total).toLocaleString()}/${total.toLocaleString()})\u2026`,
          current: index,
          total,
        });
        try {
          const results = await invoke<EvidenceAnalysis[]>("analyze_evidence", {
            folderPath: folder,
            filesJson: JSON.stringify(chunk),
            maxFiles: null,
          });
          for (const analysis of Array.isArray(results) ? results : []) {
            pending.push(analysis);
            analyzed++;
            if (analysis.redFlag) redFlags++;
            if (analysis.error) {
              errors++;
              if (errorSamples.length < 10) {
                errorSamples.push(`${analysis.relativePath ?? "?"}: ${analysis.error}`);
              }
            }
          }
        } catch (err) {
          errors += chunk.length;
          if (errorSamples.length < 10) {
            errorSamples.push(`(batch of ${chunk.length} file(s)): ${describeError(err)}`);
          }
        }
        if (pending.length >= 600) await flush();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      await flush();

      await appendActivity(
        "documents:analyze-metadata",
        `${analyzed.toLocaleString()} files analyzed, ${redFlags.toLocaleString()} red flags, ${errors.toLocaleString()} errors`,
        folder,
      );
      setNotice(
        `Analyzed ${analyzed.toLocaleString()} file(s) — ${redFlags.toLocaleString()} date red flag(s).`,
      );
      await showMessage(
        `Files analyzed: ${analyzed.toLocaleString()}\n` +
          `Date red flags: ${redFlags.toLocaleString()}\n` +
          `Errors: ${errors.toLocaleString()}` +
          (redFlags > 0
            ? "\n\nTip: tick “Date issues only” in the filters to review the flagged files."
            : "") +
          (errorSamples.length > 0
            ? `\n\nFirst errors:\n${errorSamples.join("\n")}`
            : ""),
        { title: "Metadata analysis finished", kind: errors > 0 ? "warning" : "info" },
      ).catch(() => {});
    } catch (err) {
      setError(`Could not analyze metadata: ${describeError(err)}`);
    } finally {
      setBulk(null);
    }
  };

  /* --------------------------- indexing ---------------------------- */

  /** Extract (or OCR) the text for one document and cache it in .lex_index. */
  const extractDocumentText = async (file: LibraryFile): Promise<string> => {
    if (!folderPath) return "";
    const key = normalizeRelPath(file.relativePath);

    if (file.fileType === "pdf") {
      let text = "";
      try {
        text = await invoke<string>("extract_pdf_text", { folderPath, relativePath: key });
      } catch {
        text = "";
      }
      if (text.trim().length >= 40) return text;

      // Scanned PDF: rasterize a few pages and OCR them.
      const assetUrl = convertFileSrc(joinCasePath(folderPath, key));
      const pngPages = await rasterizePdfFirstPages(assetUrl, 5);
      const pageTexts: string[] = [];
      for (const pngBase64 of pngPages) {
        try {
          const pageText = await invoke<string>("ocr_image_png", { pngBase64, language: ocrLanguage() });
          if (pageText?.trim()) pageTexts.push(pageText.trim());
        } catch {
          /* one bad page should not lose the rest */
        }
      }
      return [text.trim(), ...pageTexts].filter(Boolean).join("\n\n");
    }

    if (file.fileType === "image") {
      const text = await invoke<string>("ocr_image_file", {
        folderPath,
        relativePath: key,
        language: ocrLanguage(),
      });
      return text ?? "";
    }

    return "";
  };

  const indexFile = async (file: LibraryFile, collectErrors?: string[]): Promise<boolean> => {
    if (!folderPath || readOnly) return false;
    const key = normalizeRelPath(file.relativePath);
    setIndexingPath(key);
    try {
      if (file.fileType === "pdf" || file.fileType === "image") {
        // Existing deep per-file path: PDF text layer (plus scanned-PDF OCR).
        const text = await extractDocumentText(file);
        await invoke<void>("save_text_index", { folderPath, relativePath: key, text });
      } else {
        // Word / Excel / email / HTML / text: the shared batch extractor.
        const results = await invoke<TextExtractResult[]>("extract_texts_batch", {
          folderPath,
          filesJson: JSON.stringify([key]),
          overwrite: false,
        });
        const result = results?.[0];
        if (result?.error) throw new Error(result.error);
      }
      await patchCase(
        (current) => ({
          ...current,
          library: (current.library ?? []).map((entry) =>
            normalizeRelPath(entry.relativePath) === key ? { ...entry, indexed: true } : entry,
          ),
        }),
        { activity: { action: "library:index", detail: file.fileName, target: key } },
      );
      return true;
    } catch (err) {
      const message = `${file.fileName} — ${describeError(err)}`;
      if (collectErrors) collectErrors.push(message);
      else setError(`Could not index ${file.fileName}: ${describeError(err)}`);
      return false;
    } finally {
      setIndexingPath(null);
    }
  };

  const indexAll = async () => {
    if (readOnly || indexingAll) return;
    const indexable = library.filter(
      (file) => !file.missing && isTextIndexableType(file.fileType),
    );
    if (indexable.length === 0) {
      setNotice("No documents available to index. Scan the case folder first.");
      return;
    }
    setIndexingAll(true);
    setError(null);
    setNotice(null);
    const failures: string[] = [];
    let completed = 0;
    try {
      for (let i = 0; i < indexable.length; i++) {
        const file = indexable[i];
        setProgress({ current: i + 1, total: indexable.length, label: file.fileName });
        const ok = await indexFile(file, failures);
        if (ok) completed++;
        // Let the progress bar paint between documents.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      setNotice(
        `Indexed ${completed} of ${indexable.length} document${indexable.length === 1 ? "" : "s"}.` +
          (failures.length > 0 ? ` ${failures.length} failed.` : ""),
      );
      if (failures.length > 0) {
        await showMessage(
          `${failures.length} document(s) could not be fully indexed:\n\n${failures
            .slice(0, 10)
            .join("\n")}${failures.length > 10 ? "\n…" : ""}`,
          { title: "Indexing finished with warnings", kind: "warning" },
        ).catch(() => {});
      }
    } finally {
      setIndexingAll(false);
      setProgress(null);
    }
  };

  /* ----------------------- library mutations ----------------------- */

  const saveTimelineDate = async (file: LibraryFile, value: string | null): Promise<void> => {
    const key = normalizeRelPath(file.relativePath);
    const targetDate = value ?? bestEvidenceDate(file.analysis)?.date ?? moments.find((m) => normalizeRelPath(m.filePath) === key)?.date;
    if (!targetDate) return;
    await patchCase((current) => ({
      ...current,
      library: (current.library ?? []).map((entry) =>
        normalizeRelPath(entry.relativePath) === key
          ? { ...entry, dateOverride: value ?? undefined }
          : entry,
      ),
      moments: current.moments
        .map((moment) =>
          normalizeRelPath(moment.filePath) === key
            ? { ...moment, date: targetDate, dateManual: value !== null }
            : moment,
        )
        .sort(sortMomentsByDate),
    }), {
      activity: {
        action: value ? "timeline:manual-date" : "timeline:reset-date",
        detail: `${file.fileName}: ${targetDate}`,
        target: key,
      },
    });
    setNotice(
      value
        ? `Timeline date for ${file.fileName} set to ${targetDate}.`
        : `Manual date cleared for ${file.fileName}; using ${targetDate}.`,
    );
  };

  const saveMetadata = async (relativePath: string, patch: LibraryPatch): Promise<void> => {
    const key = normalizeRelPath(relativePath);
    const fileName = library.find((file) => normalizeRelPath(file.relativePath) === key)?.fileName ?? key;
    await patchCase(
      (current) => ({
        ...current,
        library: (current.library ?? []).map((entry) =>
          normalizeRelPath(entry.relativePath) === key
            ? {
                ...entry,
                exhibitNumber: patch.exhibitNumber || undefined,
                exhibitStatus: patch.exhibitStatus,
                witness: patch.witness,
                tags: patch.tags,
                notes: patch.notes,
              }
            : entry,
        ),
      }),
      { activity: { action: "library:metadata", detail: fileName, target: key } },
    );
  };

  const addToTimeline = async (file: LibraryFile) => {
    if (!folderPath || readOnly) return;
    if (file.missing) {
      await showMessage("That file is missing from the case folder. Rescan after restoring it.", {
        title: "File not available",
        kind: "warning",
      }).catch(() => {});
      return;
    }
    const key = normalizeRelPath(file.relativePath);
    const fileType = timelineFileType(file.fileType);
    if (timelinePaths.has(key)) {
      await showMessage("This document is already on the timeline.", {
        title: "Already added",
        kind: "info",
      }).catch(() => {});
      return;
    }

    setError(null);
    setNotice(null);
    try {
      const guessed = await invoke<string | null>("guess_date_from_file", {
        folderPath,
        filename: key,
      }).catch(() => null);
      const date =
        file.dateOverride ??
        bestEvidenceDate(file.analysis)?.date ??
        guessed ??
        new Date().toISOString().slice(0, 10);
      const summary = file.notes?.trim() || null;
      const moment: TimelineMoment = {
        id: newId(),
        exhibitNumber: file.exhibitNumber?.trim() ?? "",
        date,
        title: prettifyFileName(file.fileName),
        filePath: key,
        fileType,
        sticker: "none",
        highlights: [],
        summary: summary ?? undefined,
        tags: (file.tags ?? []).length > 0 ? [...(file.tags ?? [])] : undefined,
        witness: file.witness,
        exhibitStatus: file.exhibitStatus ?? "none",
        dateManual: Boolean(file.dateOverride),
      };
      await patchCase(
        (current) => ({
          ...current,
          moments: [...current.moments, moment].sort((a, b) => a.date.localeCompare(b.date)),
        }),
        {
          activity: {
            action: "timeline:add",
            detail: `Exhibit ${moment.exhibitNumber || "(no number)"} — ${moment.title}`,
            target: key,
          },
        },
      );
      setNotice(`Added “${moment.title}” to the timeline (${moment.date}).`);
    } catch (err) {
      setError(`Could not add ${file.fileName} to the timeline: ${describeError(err)}`);
    }
  };

  /* ------------------------ full-text search ----------------------- */

  const runSearch = async () => {
    const trimmed = query.trim();
    if (!folderPath || !trimmed) return;
    setSearching(true);
    setError(null);
    setSearchHits(null);
    try {
      const hits = await invoke<SearchHit[]>("search_library", {
        folderPath,
        query: trimmed,
        limit: 50,
      });
      setSearchHits(Array.isArray(hits) ? hits : []);
    } catch (err) {
      setError(`Search failed: ${describeError(err)}`);
    } finally {
      setSearching(false);
    }
  };

  /** Clicking a search hit narrows the card list to that document. */
  const jumpToHit = (hit: SearchHit) => {
    setSearchHits(null);
    setTypeFilter("all");
    setStatusFilter("all");
    setWitnessFilter("all");
    setTagFilter("all");
    setQuery(normalizeRelPath(hit.relativePath));
  };

  /* ------------------------ exhibit-list import -------------------- */

  const handleExhibitListFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    event.target.value = "";
    if (!chosen || readOnly) return;
    setError(null);
    setNotice(null);
    try {
      const text = await readFileText(chosen);
      const rows = parseExhibitList(text);
      if (rows.length === 0) {
        await showMessage(
          "No exhibit rows could be read. Expected lines like:\n\n14,photo.jpg,Damage to front bumper\nor\n14\tphoto.jpg\tDamage to front bumper",
          { title: "Exhibit list not recognised", kind: "warning" },
        ).catch(() => {});
        return;
      }

      const byFileName = new Map<string, LibraryFile>();
      const byStem = new Map<string, LibraryFile[]>();
      for (const file of library) {
        byFileName.set(normalizeFileName(file.fileName), file);
        const stem = stemOf(file.fileName).toLowerCase();
        const bucket = byStem.get(stem) ?? [];
        bucket.push(file);
        byStem.set(stem, bucket);
      }

      const unmatched: string[] = [];
      const updates = new Map<string, { exhibitNumber: string; description: string }>();
      for (const row of rows) {
        const normalized = normalizeFileName(row.fileName);
        let match = byFileName.get(normalized);
        if (!match) {
          const byPath = library.find((file) => normalizeRelPath(file.relativePath).toLowerCase() === normalizeRelPath(row.fileName).toLowerCase());
          if (byPath) match = byPath;
        }
        if (!match) {
          const stemMatches = byStem.get(stemOf(row.fileName).toLowerCase());
          if (stemMatches && stemMatches.length === 1) match = stemMatches[0];
        }
        if (!match) {
          unmatched.push(row.fileName);
          continue;
        }
        updates.set(normalizeRelPath(match.relativePath), {
          exhibitNumber: row.number,
          description: row.description,
        });
      }

      if (updates.size === 0) {
        await showMessage(
          `None of the ${rows.length} row(s) matched a file in the library.\n\nFirst unmatched names:\n${unmatched
            .slice(0, 10)
            .join("\n")}${unmatched.length > 10 ? "\n…" : ""}`,
          { title: "No exhibits matched", kind: "warning" },
        ).catch(() => {});
        return;
      }

      await patchCase(
        (current) => ({
          ...current,
          library: (current.library ?? []).map((entry) => {
            const update = updates.get(normalizeRelPath(entry.relativePath));
            if (!update) return entry;
            return {
              ...entry,
              exhibitNumber: update.exhibitNumber,
              notes: entry.notes?.trim() ? entry.notes : update.description || entry.notes,
            };
          }),
        }),
        {
          activity: {
            action: "library:import-exhibit-list",
            detail: `${updates.size} exhibits from ${chosen.name}`,
          },
        },
      );

      await showMessage(
        `Matched ${updates.size} exhibit${updates.size === 1 ? "" : "s"} from ${chosen.name}.` +
          (unmatched.length > 0
            ? `\n\n${unmatched.length} row(s) had no matching library file:\n${unmatched
                .slice(0, 12)
                .join("\n")}${unmatched.length > 12 ? "\n…" : ""}`
            : ""),
        {
          title: "Exhibit list imported",
          kind: unmatched.length > 0 ? "warning" : "info",
        },
      ).catch(() => {});
    } catch (err) {
      setError(`Could not import the exhibit list: ${describeError(err)}`);
    }
  };

  /* ----------------------- transcript import ----------------------- */

  const importTranscript = async () => {
    if (!folderPath || readOnly || importingTranscript) return;
    setError(null);
    setNotice(null);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Choose a transcript (.ptx, .txt or .pdf)",
        defaultPath: folderPath,
        filters: [{ name: "Transcripts", extensions: ["ptx", "txt", "pdf"] }],
      });
      if (typeof picked !== "string") return;
      const relativePath = toRelativePath(picked, folderPath);
      if (!relativePath) {
        await showMessage("Choose a transcript that lives inside the case folder.", {
          title: "Transcript must be in the case folder",
          kind: "warning",
        }).catch(() => {});
        return;
      }
      setImportingTranscript(true);
      const doc = await invoke<TranscriptDoc>("parse_transcript", { folderPath, relativePath });
      if (!doc || !Array.isArray(doc.pages)) throw new Error("Transcript could not be parsed.");
      await saveTranscriptDoc(doc);
      await refreshTranscripts().catch(() => undefined);
      setNotice(
        `Imported transcript “${doc.name}” — ${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"}.`,
      );
      setOpenTranscriptId(doc.id);
    } catch (err) {
      setError(`Could not import the transcript: ${describeError(err)}`);
    } finally {
      setImportingTranscript(false);
    }
  };

  const removeTranscript = async (id: string, name: string) => {
    if (readOnly) return;
    const ok = await showConfirm(`Delete the transcript “${name}” and its designations from this case?`, {
      title: "Delete transcript",
      kind: "warning",
    }).catch(() => false);
    if (!ok) return;
    try {
      await deleteTranscript(id);
      setNotice(`Deleted transcript “${name}”.`);
    } catch (err) {
      setError(`Could not delete the transcript: ${describeError(err)}`);
    }
  };

  const editingFile = editingPath
    ? library.find((file) => normalizeRelPath(file.relativePath) === editingPath) ?? null
    : null;
  const editingMoment = editingPath
    ? moments.find((moment) => normalizeRelPath(moment.filePath) === editingPath)
    : undefined;

  const busy = scanning || indexingAll || importingTranscript || bulk !== null;
  const bulkAccent =
    bulk?.kind === "analyze"
      ? "bg-violet-600"
      : bulk?.kind === "extract"
        ? "bg-emerald-600"
        : "bg-blue-600";

  if (!folderPath) {
    return (
      <div className="flex-1 flex items-center justify-center bg-slate-50 p-10">
        <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center space-y-3 max-w-lg">
          <div className="text-5xl" aria-hidden="true">
            {"\u{1F4C1}"}
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Open a case folder first</h1>
          <p className="text-slate-600">
            Documents, exhibits and transcripts live inside your case folder — local, Google Drive,
            OneDrive or a shared network drive.
          </p>
          <button
            type="button"
            onClick={() => onNavigate("home")}
            className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold"
          >
            Go to Home
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50">
      <div className="mx-auto max-w-[1400px] px-8 py-6 space-y-5">
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs font-black uppercase tracking-[0.25em] text-blue-600">Evidence library</div>
            <h1 className="mt-1 text-4xl font-black tracking-tight text-slate-900">Documents</h1>
            <p className="mt-1 text-sm text-slate-600">
              {library.length} file{library.length === 1 ? "" : "s"} in{" "}
              <span className="font-mono" title={folderPath ?? ""}>
                {folderPath ?? "no folder"}
              </span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 px-3 py-2 bg-white border border-slate-200 rounded-xl">
              <input
                type="checkbox"
                checked={includeSubfolders}
                onChange={(e) => setIncludeSubfolders(e.target.checked)}
                disabled={busy}
                title="Bulk actions scan subfolders automatically"
                className="h-4 w-4 accent-blue-600"
              />
              Include subfolders
            </label>
            <button
              type="button"
              onClick={() => void runScan(includeSubfolders)}
              disabled={busy || readOnly}
              className="px-5 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold disabled:opacity-50"
            >
              {scanning ? "Scanning\u2026" : "\u{1F504} Scan folder"}
            </button>
            <button
              type="button"
              onClick={() => void indexAll()}
              disabled={busy || readOnly || library.length === 0}
              title="Deep per-file indexing (slower on large folders — use Extract text from everything instead)"
              className="px-5 py-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold disabled:opacity-50"
            >
              {indexingAll ? "Indexing\u2026" : "\u{1F50D} Index all"}
            </button>
          </div>
        </header>

        {readOnly && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">
            This case is read-only for your profile (viewer role). Ask the case owner for an editor role to
            change documents.
          </div>
        )}
        {error && (
          <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
            <button type="button" onClick={() => setError(null)} className="ml-3 font-bold hover:underline">
              Dismiss
            </button>
          </div>
        )}
        {notice && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        {progress && (
          <div aria-live="polite">
            <div className="flex justify-between text-sm font-medium text-slate-600 mb-1">
              <span className="truncate">
                Indexing {progress.current}/{progress.total} — {progress.label}
              </span>
              <span>{Math.round((progress.current / Math.max(1, progress.total)) * 100)}%</span>
            </div>
            <div className="h-2 bg-slate-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all"
                style={{ width: `${Math.round((progress.current / Math.max(1, progress.total)) * 100)}%` }}
              />
            </div>
          </div>
        )}

        {/* Bulk actions for large real-world case folders */}
        <section className="bg-gradient-to-r from-blue-50 to-indigo-50 rounded-2xl border-2 border-blue-200 shadow-sm p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-xl font-black text-slate-900">Bulk actions</h2>
              <p className="text-sm text-slate-600 mt-1">
                One click for the whole case folder. The evidence library is scanned first if it is empty.
              </p>
              <p className="text-xs text-slate-500 mt-1">
                {library.length.toLocaleString()} file{library.length === 1 ? "" : "s"} in library &middot;{" "}
                {textDocumentCount.toLocaleString()} text document
                {textDocumentCount === 1 ? "" : "s"} &middot; {imageCount.toLocaleString()} image
                {imageCount === 1 ? "" : "s"} &middot; {analyzedCount.toLocaleString()} analyzed
                {redFlagCount > 0 && (
                  <>
                    {" "}&middot;{" "}
                    <span className="font-bold text-red-600">
                      {"\u26A0"} {redFlagCount.toLocaleString()} date red flag
                      {redFlagCount === 1 ? "" : "s"}
                    </span>
                  </>
                )}
              </p>
            </div>
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 px-3 py-2 bg-white border border-slate-300 rounded-xl shrink-0">
              <input
                type="checkbox"
                checked={skipDuplicates}
                onChange={(event) => setSkipDuplicates(event.target.checked)}
                title="Skip byte-identical copies of files that appear more than once in the folder"
              />
              <span className="text-xs text-slate-600 font-semibold">Skip duplicate copies</span>
            </label>

            <label className="flex items-center gap-2 rounded-xl bg-white border border-slate-200 px-3 py-2">
              <input
                type="checkbox"
                checked={includeAll}
                onChange={(e) => setIncludeAll(e.target.checked)}
                disabled={busy}
                className="h-4 w-4 accent-blue-600"
              />
              Include every file type
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 mt-4">
            <button
              type="button"
              onClick={() => void buildTimelineFromEverything()}
              disabled={busy || readOnly}
              className="px-5 py-5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-lg font-black text-left shadow disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {"\u{1F9F1} Build timeline from everything"}
              <span className="block text-xs font-semibold text-blue-100 mt-1">
                Drafts one dated moment per evidence file
              </span>
            </button>
            <button
              type="button"
              onClick={() => void extractEverything()}
              disabled={busy || readOnly}
              className="px-5 py-5 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white text-lg font-black text-left shadow disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {"\u{1F524} Extract text from everything"}
              <span className="block text-xs font-semibold text-emerald-100 mt-1">
                Makes every document and image searchable (offline OCR)
              </span>
            </button>
            <button
              type="button"
              onClick={() => void analyzeEverything()}
              disabled={busy || readOnly}
              className="px-5 py-5 rounded-2xl bg-violet-600 hover:bg-violet-700 text-white text-lg font-black text-left shadow disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {"\u{1F50E} Analyze dates & metadata"}
              <span className="block text-xs font-semibold text-violet-100 mt-1">
                Reads PDF/EXIF/file dates and flags date mismatches
              </span>
            </button>
          </div>
          <p className="text-[11px] text-slate-500 mt-2">
            &ldquo;Include every file type&rdquo; also imports unusual files the chronology normally skips
            (web assets, archives, logs). &ldquo;Analyze dates &amp; metadata&rdquo; reads PDF Info / image
            EXIF / file timestamps and flags document-date mismatches for every file. Large folders can take
            a few minutes.
          </p>
        </section>

        {bulk && (
          <section aria-live="polite" className="bg-white rounded-2xl border-2 border-blue-300 shadow-md p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3 min-w-0">
                <span
                  className={`inline-block h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-slate-300 ${
                    bulk.kind === "analyze"
                      ? "border-t-violet-600"
                      : bulk.kind === "extract"
                        ? "border-t-emerald-600"
                        : "border-t-blue-600"
                  }`}
                  aria-hidden="true"
                />
                <span className="text-sm font-bold text-slate-800 truncate">{bulk.label}</span>
              </div>
              {bulk.total > 0 && (
                <span className="text-sm font-semibold text-slate-600">
                  {bulk.current.toLocaleString()} / {bulk.total.toLocaleString()}
                </span>
              )}
            </div>
            <div className="h-3 bg-slate-200 rounded-full overflow-hidden mt-3">
              <div
                className={`h-full ${bulkAccent} transition-all ${
                  bulk.total === 0 ? "animate-pulse" : ""
                }`}
                style={{
                  width:
                    bulk.total > 0
                      ? `${Math.round((bulk.current / Math.max(1, bulk.total)) * 100)}%`
                      : "100%",
                }}
              />
            </div>
            <p className="text-xs text-slate-500 mt-2">
              Keep this window open while bulk work runs. Other editing buttons are disabled so the case
              file stays consistent.
            </p>
          </section>
        )}

        {/* Search + import actions */}
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (searchHits) setSearchHits(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="Search this library and indexed document text…"
              className="flex-1 min-w-[240px] px-4 py-3 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-blue-500 text-base"
            />
            <button
              type="button"
              onClick={() => void runSearch()}
              disabled={searching || !query.trim()}
              className="px-5 py-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold disabled:opacity-50"
            >
              {searching || textSearch.searching ? "Searching\u2026" : "\u{1F50D} Search all text"}
            </button>
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setSearchHits(null);
              }}
              className="px-4 py-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
            >
              Clear
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              aria-label="Filter by type"
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700"
            >
              <option value="all">All types</option>
              {fileTypes.map((type) => (
                <option key={type} value={type}>
                  {typeLabel(type)}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by exhibit status"
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700"
            >
              <option value="all">All statuses</option>
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABELS[status]}
                </option>
              ))}
            </select>
            <select
              value={witnessFilter}
              onChange={(e) => setWitnessFilter(e.target.value)}
              aria-label="Filter by witness"
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700 max-w-[220px]"
            >
              <option value="all">All witnesses</option>
              {witnesses.map((witness) => (
                <option key={witness} value={witness}>
                  {witness}
                </option>
              ))}
            </select>
            <select
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              aria-label="Filter by tag"
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700 max-w-[220px]"
            >
              <option value="all">All tags</option>
              {allTags.map((tag) => (
                <option key={tag} value={tag}>
                  {tag}
                </option>
              ))}
            </select>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as "path" | "modified" | "type")}
              aria-label="Sort documents"
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700"
            >
              <option value="path">Sort: name A-Z</option>
              <option value="modified">Sort: newest first</option>
              <option value="type">Sort: file type</option>
            </select>
            <label
              className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-sm font-semibold cursor-pointer ${
                dateIssuesOnly
                  ? "border-red-300 bg-red-50 text-red-800"
                  : "border-slate-300 bg-white text-slate-700"
              }`}
              title="Only show files with a date red flag from the metadata analysis"
            >
              <input
                type="checkbox"
                checked={dateIssuesOnly}
                onChange={(e) => setDateIssuesOnly(e.target.checked)}
                className="h-4 w-4 accent-red-600"
              />
              {"\u26A0"} Date issues only
              {redFlagCount > 0 && (
                <span className="text-xs font-bold text-red-600">({redFlagCount.toLocaleString()})</span>
              )}
            </label>
            <span className="text-sm text-slate-500 ml-auto">
              Showing {filtered.length} of {library.length}
              {dateIssuesOnly ? " (date issues)" : ""}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => exhibitFileInput.current?.click()}
              disabled={readOnly || library.length === 0}
              className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm disabled:opacity-50"
            >
              {"\u{1F4CB} Import exhibit list (CSV/TXT)"}
            </button>
            <button
              type="button"
              onClick={() => void importTranscript()}
              disabled={readOnly || importingTranscript}
              className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm disabled:opacity-50"
            >
              {importingTranscript ? "\u{1F4DD} Importing\u2026" : "\u{1F4DD} Import transcript"}
            </button>
            <span className="text-xs text-slate-400">
              Exhibit list rows: <span className="font-mono">number, filename, description</span>
            </span>
            <input
              ref={exhibitFileInput}
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              onChange={(e) => void handleExhibitListFile(e)}
              className="hidden"
            />
          </div>
        </section>

        {/* Full-text search results */}
        {searchHits !== null && (
          <section className="bg-white rounded-2xl border border-blue-200 shadow-sm p-4">
            <div className="flex items-center justify-between gap-3 mb-2">
              <h2 className="font-bold text-slate-900">
                {searchHits.length} match{searchHits.length === 1 ? "" : "es"} for “{query.trim()}”
              </h2>
              <button
                type="button"
                onClick={() => setSearchHits(null)}
                className="text-sm font-semibold text-slate-500 hover:text-slate-800"
              >
                Hide results
              </button>
            </div>
            {searchHits.length === 0 ? (
              <p className="text-sm text-slate-500">
                No indexed text matched. Run “Extract text from everything” (bulk actions) first to make
                documents searchable.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {searchHits.map((hit) => (
                  <li key={`${hit.relativePath}-${hit.score}`}>
                    <button
                      type="button"
                      onClick={() => jumpToHit(hit)}
                      className="w-full text-left py-3 hover:bg-slate-50 rounded-lg px-2"
                    >
                      <div className="font-semibold text-slate-900 text-sm font-mono">
                        {hit.relativePath}
                      </div>
                      <div className="text-sm text-slate-600 mt-0.5">{hit.snippet}</div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Library */}
        {scanning && library.length === 0 ? (
          <div className="flex items-center gap-3 text-slate-600 py-12 justify-center">
            <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600" />
            <span className="text-sm font-medium">Scanning the case folder&hellip;</span>
          </div>
        ) : library.length === 0 ? (
          <section className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center space-y-3">
            <div className="text-5xl" aria-hidden="true">
              {"\u{1F4C2}"}
            </div>
            <h2 className="text-xl font-bold text-slate-900">No documents in this case yet</h2>
            <p className="text-slate-600 max-w-xl mx-auto">
              Put your PDFs, photos, videos, audio, Word/Excel files, emails and text into the case
              folder, then scan. LexChrono hashes each file, detects duplicates and makes everything
              searchable — all offline. Use the bulk buttons above for folders with thousands of files.
            </p>
            <button
              type="button"
              onClick={() => void runScan(includeSubfolders)}
              disabled={scanning || readOnly}
              className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold disabled:opacity-50"
            >
              {scanning ? "Scanning\u2026" : "\u{1F504} Scan case folder"}
            </button>
          </section>
        ) : filtered.length === 0 ? (
          <section className="bg-white rounded-2xl border border-slate-200 p-10 text-center">
            <h2 className="text-lg font-bold text-slate-900">No documents match these filters</h2>
            <p className="text-sm text-slate-500 mt-1">
              {dateIssuesOnly && analyzedCount === 0
                ? "No files have been analyzed yet — run “Analyze dates & metadata” in the bulk actions first."
                : "Clear the search or filters to see the whole library."}
            </p>
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setTypeFilter("all");
                setStatusFilter("all");
                setWitnessFilter("all");
                setTagFilter("all");
              }}
              className="mt-4 px-5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 font-semibold"
            >
              Clear filters
            </button>
          </section>
        ) : (
          <section className="grid min-h-[680px] gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
            <div className="flex min-h-[620px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
              <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2.5">
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500">Case folder</div>
                  <div className="text-[11px] text-slate-400">{filtered.length.toLocaleString()} matching files</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const all = new Set<string>();
                    const addFolders = (prefix: string) => {
                      for (const file of filtered) {
                        const parts = normalizeRelPath(file.relativePath).split("/").slice(0, -1);
                        for (let index = 1; index <= parts.length; index++) {
                          all.add(parts.slice(0, index).join("/"));
                        }
                      }
                      if (prefix) all.add(prefix);
                    };
                    addFolders("");
                    setExpandedFolders((current) => (current.size >= all.size ? new Set() : all));
                  }}
                  className="rounded-lg bg-slate-100 px-2 py-1 text-[10px] font-bold text-slate-600 hover:bg-slate-200"
                >
                  Expand / collapse
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-1.5">
                <FileTree
                  files={filtered}
                  selectedPath={editingPath}
                  onSelect={(file) => setEditingPath(normalizeRelPath(file.relativePath))}
                  expanded={expandedFolders}
                  onToggle={(path) =>
                    setExpandedFolders((current) => {
                      const next = new Set(current);
                      if (next.has(path)) next.delete(path);
                      else next.add(path);
                      return next;
                    })
                  }
                />
              </div>
            </div>

            <div className="flex min-h-[620px] min-w-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
              {editingFile ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
                    <button
                      type="button"
                      onClick={() => void addToTimeline(editingFile)}
                      disabled={readOnly || bulk !== null || timelinePaths.has(normalizeRelPath(editingFile.relativePath))}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-bold text-white disabled:opacity-40"
                    >
                      {timelinePaths.has(normalizeRelPath(editingFile.relativePath)) ? "On timeline" : "Add to timeline"}
                    </button>
                    {isTextIndexableType(editingFile.fileType) && (
                      <button
                        type="button"
                        onClick={() => void indexFile(editingFile)}
                        disabled={readOnly || bulk !== null || indexingPath === normalizeRelPath(editingFile.relativePath)}
                        className="rounded-lg bg-slate-200 px-2.5 py-1.5 text-[11px] font-bold text-slate-700 disabled:opacity-40"
                      >
                        {indexingPath === normalizeRelPath(editingFile.relativePath) ? "Indexing…" : "Index text"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void analyzeFile(editingFile)}
                      disabled={readOnly || bulk !== null || analyzingPath === normalizeRelPath(editingFile.relativePath)}
                      className="rounded-lg bg-violet-100 px-2.5 py-1.5 text-[11px] font-bold text-violet-900 disabled:opacity-40"
                    >
                      {analyzingPath === normalizeRelPath(editingFile.relativePath) ? "Analyzing…" : "Analyze metadata"}
                    </button>
                    <TimelineDateEditor
                      file={editingFile}
                      moment={editingMoment}
                      readOnly={readOnly}
                      onSave={(date) => saveTimelineDate(editingFile, date)}
                    />
                    <span className="ml-auto text-[11px] text-slate-400">All extracted metadata ↓</span>
                  </div>
                  <div className="min-h-0 flex-1">
                    <MetadataEditor
                      key={editingFile.relativePath}
                      file={editingFile}
                      readOnly={readOnly}
                      analyzing={analyzingPath === normalizeRelPath(editingFile.relativePath)}
                      onAnalyze={(selected) => void analyzeFile(selected)}
                      onSave={(patch) => saveMetadata(editingFile.relativePath, patch)}
                      onClose={() => setEditingPath(null)}
                      inline
                    />
                  </div>
                </>
              ) : (
                <div className="flex h-full items-center justify-center p-10 text-center text-sm text-slate-500">
                  Select a document in the folder tree to see all extracted metadata, dates, PDF/EXIF details and text.
                </div>
              )}
            </div>
          </section>
        )}

        {/* Transcripts */}
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="text-xl font-bold text-slate-900">Transcripts</h2>
              <p className="text-sm text-slate-500">
                Import a transcript, then mark the pages and lines you will read or play in court.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshTranscripts().catch(() => undefined)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-sm"
              >
                Refresh
              </button>
              <button
                type="button"
                onClick={() => void importTranscript()}
                disabled={readOnly || importingTranscript}
                className="px-5 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold disabled:opacity-50"
              >
                {importingTranscript ? "Importing\u2026" : "\u{1F4DD} Import transcript"}
              </button>
            </div>
          </div>

          {transcriptIndex.length === 0 ? (
            <p className="text-sm text-slate-500">
              No transcripts imported yet. Choose a <span className="font-mono">.ptx</span>,{" "}
              <span className="font-mono">.txt</span> or text-based{" "}
              <span className="font-mono">.pdf</span> transcript from the case folder.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {transcriptIndex.map((transcript) => (
                <li
                  key={transcript.id}
                  className="py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="font-bold text-slate-900 truncate">{transcript.name}</div>
                    <div className="text-xs text-slate-500 font-mono truncate" title={transcript.filePath}>
                      {transcript.filePath}
                    </div>
                    <div className="text-xs text-slate-500 mt-1">
                      {transcript.pageCount} page{transcript.pageCount === 1 ? "" : "s"} ·{" "}
                      {transcript.lineCount} lines ·{" "}
                      {(transcript.designations ?? []).length} designation
                      {(transcript.designations ?? []).length === 1 ? "" : "s"}
                      {transcript.videoPath ? ` · video: ${transcript.videoPath}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setOpenTranscriptId(transcript.id)}
                      className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-sm"
                    >
                      Open
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeTranscript(transcript.id, transcript.name)}
                      disabled={readOnly}
                      className="px-3 py-2.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-bold text-sm disabled:opacity-40"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {openTranscriptId && (
        <TranscriptPanel
          transcriptId={openTranscriptId}
          onClose={() => setOpenTranscriptId(null)}
          onPresent={() => {
            setOpenTranscriptId(null);
            onNavigate("present");
          }}
        />
      )}
    </div>
  );
}
