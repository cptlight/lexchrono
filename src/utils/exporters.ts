import jsPDF from "jspdf";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import pptxgen from "pptxgenjs";
import { joinCasePath, rasterizePdfFirstPages } from "./rasterize";
import { dedupeDocumentMoments, hashMapForLibrary } from "./dedupeMoments";
import {
  DEFAULT_REPORT_PROFILE,
  formatReportDate,
  normaliseReportProfile,
  type ReportProfile,
} from "./reportProfiles";
import type {
  ActivityEntry,
  CaseTimeline,
  EvidenceAnalysis,
  ForensicAnomaly,
  LibraryFile,
  PdfMetadata,
  PdfPageAudit,
  PresentationEvent,
  TimelineMoment,
} from "../types/schema";

/* ------------------------------------------------------------------ */
/* Shared types                                                        */
/* ------------------------------------------------------------------ */

export interface ExportProgress {
  message: string;
  current?: number;
  total?: number;
}

export type ProgressCallback = (progress: ExportProgress) => void;

export interface ExportOptions {
  folderPath: string;
  caseData: CaseTimeline;
  /** Name shown on cover pages / generated-by lines. */
  preparedBy?: string;
  progress?: ProgressCallback;
}

export type ReportExportMode = "auto" | "ask";

export interface ReportExportContext {
  /** Absolute directory for reports, or null to use the normal save dialog default. */
  directory?: string | null;
  /** auto = write into directory; ask = open a save dialog inside directory. */
  mode?: ReportExportMode;
  profile?: ReportProfile;
}

let activeReportProfile: ReportProfile = DEFAULT_REPORT_PROFILE;
let activeReportDirectory: string | null = null;
let activeReportMode: ReportExportMode = "ask";

/** Set by ReportsPage immediately before an export. */
export function setReportExportContext(context: ReportExportContext): void {
  activeReportProfile = normaliseReportProfile(context.profile);
  activeReportDirectory = context.directory?.replace(/[\\/]+$/, "") || null;
  activeReportMode = context.mode ?? "ask";
}

export function getActiveReportProfile(): ReportProfile {
  return activeReportProfile;
}

interface PdfColumn {
  header: string;
  width: number;
}

interface Points {
  w: number;
  h: number;
}

const PDF_MARGIN = 36;
const PDF_LINE_HEIGHT = 11;
const INK: [number, number, number] = [15, 23, 42];
const BODY_INK: [number, number, number] = [30, 41, 59];
const MUTED: [number, number, number] = [100, 116, 139];
const LINE_COLOR: [number, number, number] = [203, 213, 225];
const HEADER_FILL: [number, number, number] = [241, 245, 249];
const ZEBRA_FILL: [number, number, number] = [248, 250, 252];

/* ------------------------------------------------------------------ */
/* Save-dialog + file-write helpers                                    */
/* ------------------------------------------------------------------ */

export function safeFileStem(value: string, fallback = "case"): string {
  const cleaned = (value || "")
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

export function reportFileName(caseTitle: string, label: string, extension: string): string {
  const stem = safeFileStem(caseTitle, "case");
  const stamped = new Date().toISOString().slice(0, 10);
  return `${stem}_${label}_${stamped}.${extension}`;
}

/** Ask the user where to write an export. Returns null when cancelled. */
export async function pickExportPath(
  defaultName: string,
  filterName: string,
  extensions: string[],
): Promise<string | null> {
  try {
    if (activeReportDirectory && activeReportMode === "auto") {
      const extension = defaultName.includes(".") ? defaultName.slice(defaultName.lastIndexOf(".")) : "";
      const stem = extension ? defaultName.slice(0, -extension.length) : defaultName;
      const time = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
      return `${activeReportDirectory}/${stem}_${time}${extension}`;
    }
    const defaultPath = activeReportDirectory
      ? `${activeReportDirectory}/${defaultName}`
      : defaultName;
    const destination = await save({
      title: "Save export",
      defaultPath,
      filters: [{ name: filterName, extensions }],
    });
    return typeof destination === "string" && destination.trim() ? destination : null;
  } catch {
    return null;
  }
}

/** Write a UTF-8 text file through the Rust export IO command. */
export async function writeTextExport(destination: string, content: string): Promise<void> {
  // Rust signature: save_export_text(destination_path, content).
  await invoke<void>("save_export_text", { destinationPath: destination, content });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(buffer));
}

/** Write binary data (PDF/DOCX/PPTX bytes) through the Rust export IO command. */
export async function writeBinaryExport(
  destination: string,
  data: ArrayBuffer | Uint8Array,
): Promise<void> {
  const base64 = data instanceof Uint8Array ? bytesToBase64(data) : arrayBufferToBase64(data);
  // Rust signature: save_export_binary(destination_path, base64_data).
  await invoke<void>("save_export_binary", { destinationPath: destination, base64Data: base64 });
}

async function toArrayBuffer(value: unknown): Promise<ArrayBuffer> {
  if (value instanceof ArrayBuffer) return value;
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.arrayBuffer();
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  throw new Error("Unexpected binary output from exporter.");
}

async function writePdfExport(destination: string, doc: jsPDF): Promise<void> {
  await writeBinaryExport(destination, doc.output("arraybuffer"));
}

/* ------------------------------------------------------------------ */
/* Date / text helpers                                                 */
/* ------------------------------------------------------------------ */

function generatedAtLabel(): string {
  return new Date().toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTimestamp(iso: string | undefined): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function csvCell(value: string): string {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(header: string[], rows: string[][]): string {
  const lines = [header, ...rows].map((row) => row.map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

function sortedMoments(caseData: CaseTimeline): TimelineMoment[] {
  const unique = dedupeDocumentMoments(caseData.moments ?? [], caseData.timelines, hashMapForLibrary(caseData.library)).moments;
  return unique.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}

function exhibitNumber(moment: TimelineMoment): string {
  const number = moment.exhibitNumber?.trim();
  if (!number) return "-";
  return `${activeReportProfile.exhibitLabel || "Exhibit"} ${number}`;
}

function fileBaseName(path: string | undefined): string {
  if (!path) return "";
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function exhibitStatusLabel(moment: TimelineMoment): string {
  const status = moment.exhibitStatus;
  if (!status || status === "none") return moment.fileType || "-";
  return status;
}

function momentSummary(moment: TimelineMoment): string {
  return (
    moment.summary?.trim() ||
    moment.presenterNotes?.trim() ||
    (moment.tags?.length ? `Tags: ${moment.tags.join(", ")}` : "") ||
    "-"
  );
}

function annotationCount(caseData: CaseTimeline): number {
  return (caseData.moments ?? []).reduce(
    (total, moment) => total + (moment.annotations?.length ?? 0),
    0,
  );
}

/* ------------------------------------------------------------------ */
/* PDF helpers                                                         */
/* ------------------------------------------------------------------ */

function createPdf(orientation: "portrait" | "landscape" = "landscape"): jsPDF {
  return new jsPDF({ orientation, unit: "pt", format: "a4", compress: true });
}

/** Case title / report title / generated date header. Returns the next Y. */
function drawPdfHeader(
  doc: jsPDF,
  reportTitle: string,
  caseTitle: string,
  subtitle?: string,
): number {
  const pageWidth = doc.internal.pageSize.getWidth();
  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.setTextColor(...INK);
  const titleLines = (
    doc.splitTextToSize(caseTitle || "Untitled case", pageWidth - PDF_MARGIN * 2) as string[]
  ).slice(0, 2);
  doc.text(titleLines, PDF_MARGIN, 48);
  const offset = Math.max(0, titleLines.length - 1) * 18;

  doc.setFontSize(12);
  doc.setTextColor(37, 99, 235);
  doc.text(reportTitle, PDF_MARGIN, 68 + offset);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...MUTED);
  const profileLine = [activeReportProfile.jurisdiction, activeReportProfile.court]
    .filter((value) => value && !value.toLowerCase().includes("not set"))
    .join("  \u00b7  ");
  if (profileLine) doc.text(profileLine, PDF_MARGIN, 82 + offset);
  doc.setFontSize(9);
  const generated = `Generated ${generatedAtLabel()}${subtitle ? `  \u00b7  ${subtitle}` : ""}`;
  doc.text(generated, PDF_MARGIN, 96 + offset, { maxWidth: pageWidth - PDF_MARGIN * 2 });

  doc.setDrawColor(...LINE_COLOR);
  doc.setLineWidth(0.8);
  doc.line(PDF_MARGIN, 106 + offset, pageWidth - PDF_MARGIN, 106 + offset);
  return 118 + offset;
}

function addPdfPageNumbers(doc: jsPDF, footerLabel: string, skipFirst = false): void {
  const total = doc.getNumberOfPages();
  for (let page = 1; page <= total; page++) {
    if (skipFirst && page === 1) continue;
    doc.setPage(page);
    // Mixed-orientation documents (print packet) need each page's own size.
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text(`${footerLabel} \u00b7 ${activeReportProfile.confidentiality}`, PDF_MARGIN, pageHeight - 20);
    doc.text(`Page ${page} of ${total}`, pageWidth - PDF_MARGIN, pageHeight - 20, {
      align: "right",
    });
  }
}

interface PdfTableOptions {
  fontSize?: number;
  headerFontSize?: number;
  /** Cap wrapped cell lines (adds an ellipsis). Default: unlimited. */
  maxCellLines?: number;
  /** Per-cell text colour, e.g. to highlight severity. */
  cellColor?: (rowIndex: number, columnIndex: number) => [number, number, number] | undefined;
  /** Optional label drawn as a repeated continuation line when a page breaks. */
  continuationLabel?: string;
}

function drawPdfTable(
  doc: jsPDF,
  columns: PdfColumn[],
  rows: string[][],
  startY: number,
  emptyMessage: string,
  options?: PdfTableOptions,
): number {
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const tableWidth = pageWidth - PDF_MARGIN * 2;
  const fontSize = options?.fontSize ?? 8.5;
  const headerFontSize = options?.headerFontSize ?? 8.5;
  const maxCellLines = options?.maxCellLines;
  let y = startY;

  const drawHeaderRow = (): void => {
    doc.setFillColor(...HEADER_FILL);
    doc.rect(PDF_MARGIN, y - 12, tableWidth, 20, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(headerFontSize);
    doc.setTextColor(51, 65, 85);
    let x = PDF_MARGIN + 4;
    for (const column of columns) {
      doc.text(column.header.toUpperCase(), x, y + 2);
      x += column.width;
    }
    y += 20;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(fontSize);
    doc.setTextColor(...BODY_INK);
  };

  drawHeaderRow();

  if (rows.length === 0) {
    doc.setFontSize(10);
    doc.setTextColor(...MUTED);
    doc.text(emptyMessage, PDF_MARGIN, y + 12);
    return y + 20;
  }

  rows.forEach((row, index) => {
    const cellLines = row.map((value, columnIndex) => {
      let lines = doc.splitTextToSize(
        String(value || "-"),
        Math.max(20, (columns[columnIndex]?.width ?? 80) - 8),
      ) as string[];
      if (maxCellLines && lines.length > maxCellLines) {
        lines = lines.slice(0, maxCellLines);
        lines[lines.length - 1] = `${lines[lines.length - 1]} \u2026`;
      }
      return lines;
    });
    const maxLines = Math.max(1, ...cellLines.map((lines) => lines.length));
    const rowHeight = maxLines * PDF_LINE_HEIGHT + 10;

    if (y + rowHeight > pageHeight - 52) {
      doc.addPage();
      y = 48;
      if (options?.continuationLabel) {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(8);
        doc.setTextColor(...MUTED);
        doc.text(options.continuationLabel, PDF_MARGIN, y - 8);
        doc.setFont("helvetica", "normal");
        doc.setTextColor(...BODY_INK);
        y += 8;
      }
      drawHeaderRow();
    }

    if (index % 2 === 1) {
      doc.setFillColor(...ZEBRA_FILL);
      doc.rect(PDF_MARGIN, y, tableWidth, rowHeight, "F");
    }

    let x = PDF_MARGIN + 4;
    cellLines.forEach((lines, columnIndex) => {
      const customColor = options?.cellColor?.(index, columnIndex);
      doc.setTextColor(...(customColor ?? BODY_INK));
      lines.forEach((line, lineIndex) => {
        doc.text(line, x, y + 9 + lineIndex * PDF_LINE_HEIGHT);
      });
      x += columns[columnIndex]?.width ?? 80;
    });
    doc.setTextColor(...BODY_INK);

    doc.setDrawColor(...LINE_COLOR);
    doc.setLineWidth(0.4);
    doc.line(PDF_MARGIN, y + rowHeight, pageWidth - PDF_MARGIN, y + rowHeight);
    y += rowHeight;
  });

  return y;
}

function fitWithin(available: Points, image: Points): Points {
  if (image.w <= 0 || image.h <= 0) return { w: 0, h: 0 };
  const scale = Math.min(available.w / image.w, available.h / image.h, 1);
  return { w: image.w * scale, h: image.h * scale };
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Could not load image: ${src}`));
    image.src = src;
  });
}

async function dataUrlSize(dataUrl: string): Promise<Points> {
  try {
    const image = await loadImageElement(dataUrl);
    return { w: image.naturalWidth || 1, h: image.naturalHeight || 1 };
  } catch {
    return { w: 1, h: 1 };
  }
}

/* ------------------------------------------------------------------ */
/* Exhibit page rendering (pdf.js for PDFs, canvas for images)         */
/* ------------------------------------------------------------------ */

/**
 * Render up to `maxPages` pages of an exhibit as PNG data URLs. Videos have
 * no static pages. Callers should treat failures as "page could not be
 * rendered" and keep going.
 */
export async function renderMomentPages(
  folderPath: string,
  moment: TimelineMoment,
  maxPages = 2,
  maxWidth = 1400,
): Promise<string[]> {
  if (!folderPath || !moment.filePath) return [];
  const assetUrl = convertFileSrc(joinCasePath(folderPath, moment.filePath));

  if (moment.fileType === "pdf") {
    const pages = await rasterizePdfFirstPages(assetUrl, maxPages, maxWidth);
    return pages.map((base64) => `data:image/png;base64,${base64}`);
  }

  if (moment.fileType === "image") {
    const image = await loadImageElement(assetUrl);
    const sourceWidth = Math.max(1, image.naturalWidth || image.width || 1);
    const sourceHeight = Math.max(1, image.naturalHeight || image.height || 1);
    const scale = Math.min(1, maxWidth / sourceWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return [canvas.toDataURL("image/png")];
  }

  return [];
}

/* ------------------------------------------------------------------ */
/* A. Chronology Report PDF                                            */
/* ------------------------------------------------------------------ */

export async function exportChronologyPdf(options: ExportOptions): Promise<string | null> {
  const { caseData, preparedBy } = options;
  const moments = sortedMoments(caseData);
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "chronology_report", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("landscape");
  const startY = drawPdfHeader(
    doc,
    "Chronology Report",
    caseData.caseTitle,
    `${moments.length} moment${moments.length === 1 ? "" : "s"}${preparedBy ? `  \u00b7  Prepared by ${preparedBy}` : ""}`,
  );

  const columns: PdfColumn[] = [
    { header: "Exhibit", width: 52 },
    { header: "Date", width: 64 },
    { header: "Title", width: 130 },
    { header: "Summary", width: 268 },
    { header: "File", width: 148 },
    { header: "Status", width: 70 },
  ];
  const rows = moments.map((moment) => [
    exhibitNumber(moment),
    formatReportDate(moment.date, activeReportProfile),
    moment.title?.trim() || "(untitled)",
    momentSummary(moment),
    moment.filePath || "-",
    exhibitStatusLabel(moment),
  ]);

  drawPdfTable(doc, columns, rows, startY, "This case has no moments yet.");
  addPdfPageNumbers(doc, "Chronology Report");
  await writePdfExport(destination, doc);
  return destination;
}

/* ------------------------------------------------------------------ */
/* B. Exhibit List PDF                                                 */
/* ------------------------------------------------------------------ */

export async function exportExhibitListPdf(options: ExportOptions): Promise<string | null> {
  const { caseData, preparedBy } = options;
  const moments = sortedMoments(caseData);
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "exhibit_list", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("landscape");
  const startY = drawPdfHeader(
    doc,
    "Exhibit List",
    caseData.caseTitle,
    `${moments.length} exhibit${moments.length === 1 ? "" : "s"}${preparedBy ? `  \u00b7  Prepared by ${preparedBy}` : ""}`,
  );

  const columns: PdfColumn[] = [
    { header: "Exhibit", width: 55 },
    { header: "Date", width: 68 },
    { header: "File", width: 190 },
    { header: "Type", width: 58 },
    { header: "Status", width: 66 },
    { header: "Witness", width: 95 },
    { header: "Summary / Notes", width: 190 },
  ];
  const rows = moments.map((moment) => [
    exhibitNumber(moment),
    formatReportDate(moment.date, activeReportProfile),
    moment.filePath || "-",
    moment.fileType || "-",
    moment.exhibitStatus && moment.exhibitStatus !== "none" ? moment.exhibitStatus : "-",
    moment.witness?.trim() || "-",
    moment.summary?.trim() || moment.tags?.join(", ") || "-",
  ]);

  drawPdfTable(doc, columns, rows, startY, "No exhibits have been added to this case yet.");
  addPdfPageNumbers(doc, "Exhibit List");
  await writePdfExport(destination, doc);
  return destination;
}

/* ------------------------------------------------------------------ */
/* C. Print Packet PDF (cover + chronology + first 2 exhibit pages)    */
/* ------------------------------------------------------------------ */

export const PRINT_PACKET_MOMENT_CAP = 40;

function drawPacketCover(doc: jsPDF, options: ExportOptions): void {
  const { caseData, preparedBy } = options;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const moments = sortedMoments(caseData);

  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 150, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(28);
  doc.setTextColor(255, 255, 255);
  doc.text("Print Packet", PDF_MARGIN, 92);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(21);
  doc.setTextColor(...INK);
  const titleLines = doc.splitTextToSize(caseData.caseTitle || "Untitled case", pageWidth - PDF_MARGIN * 2);
  doc.text(titleLines, PDF_MARGIN, 200);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  doc.setTextColor(...MUTED);
  doc.text(`Generated ${generatedAtLabel()}`, PDF_MARGIN, 236);
  if (preparedBy) doc.text(`Prepared by ${preparedBy}`, PDF_MARGIN, 254);

  const admitted = moments.filter((moment) => moment.exhibitStatus === "admitted").length;
  const lines = [
    `Moments: ${moments.length}`,
    `Exhibits: ${moments.filter((moment) => moment.fileType === "pdf" || moment.fileType === "image").length}`,
    `Admitted: ${admitted}`,
    `Saved annotations: ${annotationCount(caseData)}`,
    `Packet exhibits (max ${PRINT_PACKET_MOMENT_CAP}): ${Math.min(moments.length, PRINT_PACKET_MOMENT_CAP)}`,
  ];
  doc.setFontSize(12);
  doc.setTextColor(...BODY_INK);
  lines.forEach((line, index) => doc.text(line, PDF_MARGIN, 300 + index * 22));

  doc.setDrawColor(...LINE_COLOR);
  doc.line(PDF_MARGIN, pageHeight - 80, pageWidth - PDF_MARGIN, pageHeight - 80);
  doc.setFontSize(9);
  doc.setTextColor(...MUTED);
  doc.text("Cover \u00b7 Chronology \u00b7 First two pages of each exhibit", PDF_MARGIN, pageHeight - 60);
}

export async function exportPrintPacketPdf(options: ExportOptions): Promise<string | null> {
  const { folderPath, caseData, progress } = options;
  const moments = sortedMoments(caseData).slice(0, PRINT_PACKET_MOMENT_CAP);
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "print_packet", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("portrait");
  drawPacketCover(doc, options);

  // Chronology (portrait) on page 2.
  doc.addPage("a4", "portrait");
  const chronoStartY = drawPdfHeader(
    doc,
    "Chronology",
    caseData.caseTitle,
    `${caseData.moments?.length ?? 0} moment${(caseData.moments?.length ?? 0) === 1 ? "" : "s"}`,
  );
  const chronoColumns: PdfColumn[] = [
    { header: "Exhibit", width: 44 },
    { header: "Date", width: 52 },
    { header: "Title", width: 108 },
    { header: "Summary", width: 176 },
    { header: "File", width: 100 },
  ];
  const chronoRows = sortedMoments(caseData).map((moment) => [
    exhibitNumber(moment),
    formatReportDate(moment.date, activeReportProfile),
    moment.title?.trim() || "(untitled)",
    momentSummary(moment),
    moment.filePath || "-",
  ]);
  drawPdfTable(doc, chronoColumns, chronoRows, chronoStartY, "This case has no moments yet.");

  // First two pages of each exhibit, landscape.
  for (let index = 0; index < moments.length; index++) {
    const moment = moments[index];
    progress?.({
      message: `Rendering exhibit ${index + 1} of ${moments.length} \u2014 ${fileBaseName(moment.filePath) || moment.title || "exhibit"}`,
      current: index + 1,
      total: moments.length,
    });

    doc.addPage("a4", "landscape");
    let y = drawPdfHeader(
      doc,
      `${exhibitNumber(moment)}`,
      caseData.caseTitle,
      `${formatReportDate(moment.date, activeReportProfile)}  \u00b7  ${moment.filePath || ""}`,
    );
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.setTextColor(...INK);
    const headingLines = doc.splitTextToSize(moment.title?.trim() || "(untitled)", 500);
    doc.text(headingLines, PDF_MARGIN, y);
    y += headingLines.length * 15 + 6;

    try {
      const pages = await renderMomentPages(folderPath, moment, 2, 1200);
      if (pages.length === 0) {
        doc.setFont("helvetica", "normal");
        doc.setFontSize(10);
        doc.setTextColor(...MUTED);
        doc.text(
          moment.fileType === "video"
            ? "Video exhibit - no printable page."
            : "No printable page could be rendered for this exhibit.",
          PDF_MARGIN,
          y + 12,
        );
        continue;
      }

      const pageWidth = doc.internal.pageSize.getWidth();
      const pageHeight = doc.internal.pageSize.getHeight();
      const availableWidth = pageWidth - PDF_MARGIN * 2;
      const availableHeight = pageHeight - y - 52;
      const slotWidth =
        pages.length > 1 ? (availableWidth - 14) / 2 : Math.min(availableWidth, 620);
      let x = PDF_MARGIN;
      for (const dataUrl of pages) {
        const size = await dataUrlSize(dataUrl);
        const fitted = fitWithin({ w: slotWidth, h: availableHeight }, size);
        if (fitted.w > 0 && fitted.h > 0) {
          doc.addImage(dataUrl, "PNG", x, y, fitted.w, fitted.h);
        }
        x += slotWidth + 14;
      }
    } catch (err) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      doc.setTextColor(185, 28, 28);
      doc.text(`Could not render exhibit: ${String(err)}`, PDF_MARGIN, y + 12);
    }
  }

  addPdfPageNumbers(doc, "Print Packet");
  await writePdfExport(destination, doc);
  return destination;
}

/* ------------------------------------------------------------------ */
/* D. Presentation Log CSV / PDF                                       */
/* ------------------------------------------------------------------ */

export function presentationLogToCsv(events: PresentationEvent[]): string {
  const header = ["at", "sessionId", "type", "exhibitNumber", "page", "momentId", "detail"];
  const rows = [...(events ?? [])]
    .sort((a, b) => (a.at || "").localeCompare(b.at || ""))
    .map((event) => [
      event.at || "",
      event.sessionId || "",
      event.type || "",
      event.exhibitNumber || "",
      event.page !== undefined && event.page !== null ? String(event.page + 1) : "",
      event.momentId || "",
      event.detail || "",
    ]);
  return toCsv(header, rows);
}

export async function exportPresentationLogCsv(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "presentation_log", "csv"),
    "CSV file",
    ["csv"],
  );
  if (!destination) return null;
  await writeTextExport(destination, presentationLogToCsv(caseData.presentationLog ?? []));
  return destination;
}

export async function exportPresentationLogPdf(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const events = [...(caseData.presentationLog ?? [])].sort((a, b) =>
    (a.at || "").localeCompare(b.at || ""),
  );
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "presentation_log", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("landscape");
  const startY = drawPdfHeader(
    doc,
    "Presentation Log",
    caseData.caseTitle,
    `${events.length} event${events.length === 1 ? "" : "s"}`,
  );
  const columns: PdfColumn[] = [
    { header: "When", width: 130 },
    { header: "Event", width: 120 },
    { header: "Exhibit", width: 80 },
    { header: "Page", width: 44 },
    { header: "Detail", width: 340 },
  ];
  const rows = events.map((event) => [
    formatTimestamp(event.at),
    event.type || "-",
    event.exhibitNumber || "-",
    event.page !== undefined && event.page !== null ? String(event.page + 1) : "-",
    event.detail || "-",
  ]);
  drawPdfTable(doc, columns, rows, startY, "No presentation events have been logged yet.");
  addPdfPageNumbers(doc, "Presentation Log");
  await writePdfExport(destination, doc);
  return destination;
}

/* ------------------------------------------------------------------ */
/* E. Annotation Report PDF                                            */
/* ------------------------------------------------------------------ */

export async function exportAnnotationReportPdf(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const moments = sortedMoments(caseData);
  const total = annotationCount(caseData);
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "annotation_report", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("landscape");
  const startY = drawPdfHeader(
    doc,
    "Annotation Report",
    caseData.caseTitle,
    `${total} saved annotation${total === 1 ? "" : "s"}`,
  );
  const columns: PdfColumn[] = [
    { header: "Exhibit", width: 58 },
    { header: "Page", width: 44 },
    { header: "Kind", width: 70 },
    { header: "Color", width: 62 },
    { header: "Note", width: 300 },
    { header: "Author", width: 120 },
    { header: "Created", width: 110 },
  ];
  const rows: string[][] = [];
  for (const moment of moments) {
    for (const annotation of moment.annotations ?? []) {
      const note =
        annotation.text?.trim() ||
        (annotation.points && annotation.points.length > 0
          ? `Freehand stroke (${annotation.points.length} points)`
          : "-");
      rows.push([
        exhibitNumber(moment),
        String((annotation.page ?? 0) + 1),
        annotation.kind || "-",
        annotation.color || "-",
        note,
        annotation.createdBy || "-",
        formatTimestamp(annotation.createdAt),
      ]);
    }
  }
  drawPdfTable(doc, columns, rows, startY, "No annotations have been saved for this case yet.");
  addPdfPageNumbers(doc, "Annotation Report");
  await writePdfExport(destination, doc);
  return destination;
}

/* ------------------------------------------------------------------ */
/* F/G. DOCX exports                                                   */
/* ------------------------------------------------------------------ */

function docxTextCell(text: string, bold = false): TableCell {
  return new TableCell({
    children: [
      new Paragraph({
        children: [new TextRun({ text: text || "-", bold, size: 18 })],
      }),
    ],
  });
}

function docxReportHeading(caseTitle: string, reportTitle: string): Paragraph[] {
  return [
    new Paragraph({ text: caseTitle || "Untitled case", heading: HeadingLevel.HEADING_1 }),
    new Paragraph({
      children: [
        new TextRun({ text: reportTitle, bold: true, size: 26, color: "1D4ED8" }),
      ],
    }),
    new Paragraph({
      children: [
        new TextRun({
          text: [activeReportProfile.jurisdiction, activeReportProfile.court].filter(Boolean).join(" \u00b7 "),
          size: 19,
          color: "334155",
        }),
      ],
    }),
    new Paragraph({
      children: [
        new TextRun({
          text: `Generated ${generatedAtLabel()} \u00b7 ${activeReportProfile.confidentiality}`,
          italics: true,
          size: 18,
          color: "64748B",
        }),
      ],
    }),
    new Paragraph({ text: "" }),
  ];
}

export async function exportChronologyDocx(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "chronology_report", "docx"),
    "Word document",
    ["docx"],
  );
  if (!destination) return null;

  const moments = sortedMoments(caseData);
  const headerRow = new TableRow({
    children: ["Exhibit", "Date", "Title", "Summary", "File"].map((label) =>
      docxTextCell(label, true),
    ),
  });
  const bodyRows = moments.map(
    (moment) =>
      new TableRow({
        children: [
          exhibitNumber(moment),
          formatReportDate(moment.date, activeReportProfile),
          moment.title?.trim() || "(untitled)",
          momentSummary(moment),
          moment.filePath || "-",
        ].map((value) => docxTextCell(value)),
      }),
  );

  const children: Array<Paragraph | Table> = [
    ...docxReportHeading(caseData.caseTitle, "Chronology Report"),
    ...(moments.length === 0
      ? [new Paragraph({ text: "This case has no moments yet." })]
      : [
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...bodyRows],
          }),
        ]),
  ];

  const document = new Document({ sections: [{ children }] });
  await writeBinaryExport(destination, await Packer.toArrayBuffer(document));
  return destination;
}

export async function exportExhibitListDocx(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "exhibit_list", "docx"),
    "Word document",
    ["docx"],
  );
  if (!destination) return null;

  const moments = sortedMoments(caseData);
  const headerRow = new TableRow({
    children: ["Exhibit", "Date", "File", "Type", "Status", "Witness", "Summary / Notes"].map(
      (label) => docxTextCell(label, true),
    ),
  });
  const bodyRows = moments.map(
    (moment) =>
      new TableRow({
        children: [
          exhibitNumber(moment),
          formatReportDate(moment.date, activeReportProfile),
          moment.filePath || "-",
          moment.fileType || "-",
          moment.exhibitStatus && moment.exhibitStatus !== "none"
            ? moment.exhibitStatus
            : "-",
          moment.witness?.trim() || "-",
          moment.summary?.trim() || moment.tags?.join(", ") || "-",
        ].map((value) => docxTextCell(value)),
      }),
  );

  const children: Array<Paragraph | Table> = [
    ...docxReportHeading(caseData.caseTitle, "Exhibit List"),
    ...(moments.length === 0
      ? [new Paragraph({ text: "No exhibits have been added to this case yet." })]
      : [
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...bodyRows],
          }),
        ]),
  ];

  const document = new Document({ sections: [{ children }] });
  await writeBinaryExport(destination, await Packer.toArrayBuffer(document));
  return destination;
}

/* ------------------------------------------------------------------ */
/* H. Case Summary PPTX (one slide per moment + first page image)      */
/* ------------------------------------------------------------------ */

const PPT_WIDE_IN = 13.33;
const PPT_WIDE_HEIGHT_IN = 7.5;

export async function exportSummaryPptx(options: ExportOptions): Promise<string | null> {
  const { folderPath, caseData, preparedBy, progress } = options;
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "case_summary", "pptx"),
    "PowerPoint presentation",
    ["pptx"],
  );
  if (!destination) return null;

  const moments = sortedMoments(caseData);
  const deck = new pptxgen();
  deck.layout = "LAYOUT_WIDE";
  deck.author = preparedBy || "";
  deck.company = "";
  deck.subject = `Case summary \u2014 ${caseData.caseTitle || "Untitled case"}`;
  deck.title = caseData.caseTitle || "Case Summary";

  const cover = deck.addSlide();
  cover.background = { color: "0F172A" };
  cover.addText(caseData.caseTitle || "Untitled case", {
    x: 0.6,
    y: 1.7,
    w: PPT_WIDE_IN - 1.2,
    h: 1.6,
    fontSize: 36,
    bold: true,
    color: "FFFFFF",
    fontFace: "Arial",
  });
  cover.addText("Case Summary", {
    x: 0.6,
    y: 3.35,
    w: 8,
    h: 0.7,
    fontSize: 22,
    color: "93C5FD",
    fontFace: "Arial",
  });
  cover.addText(
    `${moments.length} moment${moments.length === 1 ? "" : "s"}  \u00b7  Generated ${generatedAtLabel()}`,
    {
      x: 0.6,
      y: 4.15,
      w: PPT_WIDE_IN - 1.2,
      h: 0.5,
      fontSize: 14,
      color: "CBD5E1",
      fontFace: "Arial",
    },
  );

  if (moments.length === 0) {
    const empty = deck.addSlide();
    empty.addText("This case has no moments yet.", {
      x: 0.8,
      y: 3.2,
      w: PPT_WIDE_IN - 1.6,
      h: 1,
      fontSize: 24,
      color: "334155",
      fontFace: "Arial",
    });
  }

  for (let index = 0; index < moments.length; index++) {
    const moment = moments[index];
    progress?.({
      message: `Building slide ${index + 1} of ${moments.length} \u2014 ${moment.title || fileBaseName(moment.filePath) || "moment"}`,
      current: index + 1,
      total: moments.length,
    });
    const slide = deck.addSlide();
    slide.background = { color: "FFFFFF" };
    slide.addText(`${exhibitNumber(moment).toUpperCase()}   \u00b7   ${formatReportDate(moment.date, activeReportProfile)}`, {
      x: 0.6,
      y: 0.5,
      w: PPT_WIDE_IN - 1.2,
      h: 0.4,
      fontSize: 14,
      bold: true,
      color: "2563EB",
      fontFace: "Arial",
    });
    slide.addText(moment.title?.trim() || "(untitled)", {
      x: 0.6,
      y: 1.0,
      w: 6,
      h: 1.4,
      fontSize: 26,
      bold: true,
      color: "0F172A",
      fontFace: "Arial",
      valign: "top",
    });
    slide.addText(momentSummary(moment), {
      x: 0.6,
      y: 2.55,
      w: 5.8,
      h: 3.2,
      fontSize: 13,
      color: "334155",
      fontFace: "Arial",
      valign: "top",
    });
    const footerBits = [
      moment.filePath,
      moment.exhibitStatus && moment.exhibitStatus !== "none" ? moment.exhibitStatus : "",
    ].filter(Boolean);
    if (footerBits.length > 0) {
      slide.addText(footerBits.join("  \u00b7  "), {
        x: 0.6,
        y: 6.55,
        w: 6,
        h: 0.4,
        fontSize: 10,
        color: "94A3B8",
        fontFace: "Arial",
      });
    }

    try {
      const pages = await renderMomentPages(folderPath, moment, 1, 1100);
      const first = pages[0];
      if (first) {
        slide.addImage({
          data: first,
          x: 6.8,
          y: 1.15,
          w: 5.9,
          h: 5.35,
          sizing: { type: "contain", w: 5.9, h: 5.35 },
        });
      }
    } catch {
      // Text-only slide is still a valid summary slide.
    }
  }

  const output = await deck.write({ outputType: "arraybuffer" });
  await writeBinaryExport(destination, await toArrayBuffer(output));
  return destination;
}

/* ------------------------------------------------------------------ */
/* I. Chronology HTML                                                  */
/* ------------------------------------------------------------------ */

export function buildChronologyHtml(caseData: CaseTimeline): string {
  const moments = sortedMoments(caseData);
  const generated = generatedAtLabel();
  const rows = moments
    .map((moment) => {
      const status =
        moment.exhibitStatus && moment.exhibitStatus !== "none" ? moment.exhibitStatus : "-";
      return `      <tr>
        <td class="exhibit">${escapeHtml(exhibitNumber(moment))}</td>
        <td>${escapeHtml(formatReportDate(moment.date, activeReportProfile))}</td>
        <td><strong>${escapeHtml(moment.title?.trim() || "(untitled)")}</strong></td>
        <td>${escapeHtml(momentSummary(moment))}</td>
        <td class="mono">${escapeHtml(moment.filePath || "-")}</td>
        <td>${escapeHtml(status)}</td>
      </tr>`;
    })
    .join("\n");

  const bodyRows =
    moments.length === 0
      ? '      <tr><td colspan="6" class="empty">This case has no moments yet.</td></tr>'
      : rows;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(caseData.caseTitle || "Untitled case")} \u2014 Chronology</title>
  <style>
    :root { color-scheme: light; }
    body { margin: 0; padding: 32px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; background: #f8fafc; }
    main { max-width: 1100px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; }
    h1 { margin: 0 0 4px; font-size: 26px; }
    .subtitle { margin: 0 0 4px; color: #2563eb; font-weight: 700; }
    .meta { color: #64748b; font-size: 13px; margin-bottom: 24px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; text-transform: uppercase; letter-spacing: 0.04em; font-size: 11px; color: #475569; background: #f1f5f9; padding: 8px; border-bottom: 1px solid #cbd5e1; }
    td { padding: 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    tr:nth-child(even) td { background: #f8fafc; }
    .exhibit { font-weight: 700; white-space: nowrap; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #475569; word-break: break-all; }
    .empty { text-align: center; color: #64748b; padding: 24px; }
    footer { margin-top: 24px; color: #94a3b8; font-size: 11px; }
    @media print {
      body { background: #ffffff; padding: 0; }
      main { border: none; border-radius: 0; padding: 0; max-width: none; }
      tr { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(caseData.caseTitle || "Untitled case")}</h1>
    <p class="subtitle">Chronology</p>
    <p class="meta">${moments.length} moment${moments.length === 1 ? "" : "s"} \u00b7 Generated ${escapeHtml(generated)}</p>
    <p class="meta">${escapeHtml([activeReportProfile.jurisdiction, activeReportProfile.court].filter(Boolean).join(" \u00b7 "))}</p>
    <table>
      <thead>
        <tr><th>Exhibit</th><th>Date</th><th>Title</th><th>Summary</th><th>File</th><th>Status</th></tr>
      </thead>
      <tbody>
${bodyRows}
      </tbody>
    </table>
    <footer>${escapeHtml(activeReportProfile.confidentiality)}. This local file contains case information — handle it accordingly.</footer>
  </main>
</body>
</html>
`;
}

export async function exportChronologyHtml(options: ExportOptions): Promise<string | null> {
  const { caseData } = options;
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "chronology", "html"),
    "Web page",
    ["html", "htm"],
  );
  if (!destination) return null;
  await writeTextExport(destination, buildChronologyHtml(caseData));
  return destination;
}

/* ------------------------------------------------------------------ */
/* Team page: activity CSV                                             */
/* ------------------------------------------------------------------ */

export function activityToCsv(entries: ActivityEntry[]): string {
  const header = ["at", "editor", "action", "detail", "target"];
  const rows = [...(entries ?? [])]
    .sort((a, b) => (b.at || "").localeCompare(a.at || ""))
    .map((entry) => [
      entry.at || "",
      entry.editorName || entry.editorId || "",
      entry.action || "",
      entry.detail || "",
      entry.target || "",
    ]);
  return toCsv(header, rows);
}

export async function exportActivityCsv(entries: ActivityEntry[]): Promise<string | null> {
  const destination = await pickExportPath(
    reportFileName("team", "activity", "csv"),
    "CSV file",
    ["csv"],
  );
  if (!destination) return null;
  await writeTextExport(destination, activityToCsv(entries));
  return destination;
}

/* ------------------------------------------------------------------ */
/* J. Forensic metadata audit (PDFs)                                   */
/* ------------------------------------------------------------------ */

export interface ForensicAuditOptions {
  /** Include every analyzed PDF, every captured page audit and every anomaly. */
  fullDetail?: boolean;
  /** Limit the audit to these relative paths (case-insensitive). Empty = all analyzed PDFs. */
  onlyPaths?: string[];
  /** Choose which sections to print. All default to true. */
  sections?: {
    pages?: boolean;
    anomalies?: boolean;
    arithmetic?: boolean;
    requests?: boolean;
  };
}

export const FORENSIC_MAX_INVENTORY_ROWS = 300;
export const FORENSIC_MAX_DETAIL_FILES = 60;
export const FORENSIC_MAX_PAGES_PER_FILE = 40;
export const FORENSIC_MAX_ANOMALY_ROWS = 250;
export const FORENSIC_MAX_ARITHMETIC_ROWS = 140;

type Rgb = [number, number, number];

interface AnalyzedPdfRecord {
  file: LibraryFile;
  analysis: EvidenceAnalysis;
  pdf: PdfMetadata;
}

interface AggregatedAnomaly {
  /** Report-wide code, e.g. "F03-A2". */
  code: string;
  record: AnalyzedPdfRecord;
  anomaly: ForensicAnomaly;
}

interface ForensicRequest {
  request: string;
  from: string;
  resolves: string;
}

interface ForensicDetailSection {
  code: string;
  record: AnalyzedPdfRecord;
  pageRows: string[][];
  pageNote: string | null;
  anomalyCodes: string[];
}

interface ForensicAuditModel {
  fullDetail: boolean;
  caseTitle: string;
  generated: string;
  allPdfs: LibraryFile[];
  analyzed: AnalyzedPdfRecord[];
  details: ForensicDetailSection[];
  anomalies: AggregatedAnomaly[];
  requests: ForensicRequest[];
  scopeRows: string[][];
  methodRows: string[][];
  inventoryRows: string[][];
  inventoryNote: string | null;
  dpiRows: string[][];
  dpiNote: string | null;
  timestampRows: string[][];
  timestampNote: string | null;
  totalPages: number;
  totalBytes: number;
  filesWithAnomalies: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
}

const METHOD_ROWS: string[][] = [
  [
    "Identity",
    "SHA-256 of the whole file, size, PDF header version and object count. No file was opened for editing.",
  ],
  [
    "Info dictionary",
    "/Title, /Author, /Creator, /Producer, /CreationDate and /ModDate read directly from the PDF dictionary. The raw date strings are kept exactly as recorded so malformed offsets stay visible.",
  ],
  [
    "XMP metadata",
    "The /Metadata stream is read as XML, not through a date parser: xmp:CreateDate, xmp:ModifyDate, xmpMM:DocumentID and xmpMM:InstanceID, plus the stream byte length.",
  ],
  [
    "Edit history",
    "Count of %%EOF markers in the raw bytes gives the revision count. The /Linearized flag is read separately because linearised files carry a stub EOF marker.",
  ],
  [
    "Page geometry",
    "/MediaBox per page, in points. The analyser caps at 200 audited pages per file.",
  ],
  [
    "Page image",
    "The image object with the largest rendered coverage on the page (taken from its placement box, not pixel area). /Filter, /ColorSpace and /BitsPerComponent are read from the image dictionary; no image is decoded to establish them.",
  ],
  [
    "Effective dpi",
    "Image pixels / (placement box in points / 72), computed per page. Section 6 shows the arithmetic.",
  ],
  [
    "Anomaly rules",
    "Deterministic comparisons of raw dates, revision and linearisation flags, XMP identifiers, page encodings/geometry and filename date tokens. Each anomaly records the evidence read from the file and why it is not ordinary scanner or software behaviour.",
  ],
];

function isPdfLibraryFile(file: LibraryFile): boolean {
  if (file.fileType === "pdf") return true;
  return /\.pdf$/i.test(file.fileName || file.relativePath || "");
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function roundOne(value: number | undefined): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "-";
  return String(Math.round(value * 10) / 10);
}

function severityRank(severity: string | undefined): number {
  if (severity === "high") return 0;
  if (severity === "medium") return 1;
  return 2;
}

function severityColor(severity: string | undefined): Rgb {
  if (severity === "high") return [185, 28, 28];
  if (severity === "medium") return [180, 83, 9];
  return [37, 99, 235];
}

function rawPdfDate(pdf: PdfMetadata, which: "created" | "modified"): string {
  const raw = which === "created" ? pdf.rawCreationDate : pdf.rawModDate;
  if (raw && raw.trim()) return raw.trim();
  const key = which === "created" ? "CreationDate" : "ModDate";
  const infoValue = pdf.info?.[key];
  if (infoValue && infoValue.trim()) return infoValue.trim();
  const normalized = which === "created" ? pdf.creationDate : pdf.modDate;
  return normalized || "-";
}

function pdfDevice(pdf: PdfMetadata): string {
  return pdf.producer?.trim() || pdf.creator?.trim() || "-";
}

function revisionLabel(pdf: PdfMetadata): string {
  const revisions = pdf.revisionCount ?? pdf.eofCount;
  return revisions === undefined || revisions === null ? "-" : String(revisions);
}

function linearizedLabel(pdf: PdfMetadata): string {
  if (pdf.linearized === true) return "yes";
  if (pdf.linearized === false) return "no";
  return "-";
}

function pageBoxLabel(page: PdfPageAudit): string {
  const width = page.widthPt;
  const height = page.heightPt;
  if (width === undefined || height === undefined) return "-";
  const dimensions = `${roundOne(width)} \u00d7 ${roundOne(height)}`;
  if (Math.abs(width - 595) <= 3 && Math.abs(height - 842) <= 3) return `${dimensions} (A4)`;
  if (Math.abs(width - 612) <= 3 && Math.abs(height - 792) <= 3) {
    return `${dimensions} (Letter)`;
  }
  return dimensions;
}

function imagePixelLabel(page: PdfPageAudit): string {
  if (page.imageWidth === undefined || page.imageHeight === undefined) return "-";
  return `${page.imageWidth} \u00d7 ${page.imageHeight}`;
}

function dayDifference(from: string, to: string): number | null {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

function maxSeverityForRecord(record: AnalyzedPdfRecord): number {
  const severities = (record.pdf.anomalies ?? []).map((anomaly) =>
    severityRank(anomaly.severity),
  );
  return severities.length === 0 ? 3 : Math.min(...severities);
}

function buildForensicRequests(anomalies: AggregatedAnomaly[]): ForensicRequest[] {
  const taxonomy: Array<{ test: RegExp; request: string; from: string }> = [
    {
      test: /revis|incremental|eof|rewrit|moddate|modified/i,
      request:
        "Produce the native files as first created, plus the producing application's save history or the device log covering the recorded modification dates.",
      from: "Producing party",
    },
    {
      test: /xmp|documentid|instanceid/i,
      request:
        "Provide the export configuration or XMP template used by the producing software, and an explanation for any missing document or instance identifiers.",
      from: "Producing party / software vendor",
    },
    {
      test: /offset|timezone|time zone|dst|malformed/i,
      request:
        "Provide the scanning device's date, time and timezone configuration as it stood on the recorded scan date.",
      from: "Records custodian",
    },
    {
      test: /filter|colour|color|greyscale|grayscale|bilevel|jpeg|ccitt|encoding|compress|resolution|dpi/i,
      request:
        "Provide the original scanner settings and device job log for the affected scans, and confirm whether any images were re-encoded after scanning.",
      from: "Records custodian",
    },
    {
      test: /mediabox|page box|crop|geometry/i,
      request:
        "Provide the scanner's auto-crop and page-size settings for the recorded dates, together with an unaltered original of each affected page.",
      from: "Records custodian",
    },
    {
      test: /filename|job.?name|job.?title|naming|title date/i,
      request:
        "Provide device job logs matching the identifiers embedded in the file names, to test the embedded dates against the recorded timestamps.",
      from: "Records custodian",
    },
  ];

  const requests: ForensicRequest[] = [];
  for (const item of taxonomy) {
    const matches = anomalies.filter((entry) =>
      item.test.test(
        `${entry.anomaly.title} ${entry.anomaly.evidence} ${entry.anomaly.why ?? ""} ${entry.anomaly.id}`,
      ),
    );
    if (matches.length === 0) continue;
    const codes = [...new Set(matches.map((entry) => entry.code))];
    const shown = codes.slice(0, 10);
    requests.push({
      request: item.request,
      from: item.from,
      resolves:
        shown.join(", ") +
        (codes.length > shown.length ? ` (+${codes.length - shown.length} more)` : ""),
    });
  }

  requests.push({
    request:
      "Produce the native electronic files (not re-saved or printed copies) and identify the software name and version used to create or alter each PDF.",
    from: "Producing party",
    resolves: anomalies.length > 0 ? "All anomalies" : "-",
  });

  return requests.slice(0, 10);
}

function buildForensicAuditModel(
  caseData: CaseTimeline,
  options: ForensicAuditOptions = {},
): ForensicAuditModel {
  const fullDetail = options.fullDetail === true;
  const includePages = options.sections?.pages !== false;
  const includeAnomalies = options.sections?.anomalies !== false;
  const includeArithmetic = options.sections?.arithmetic !== false;
  const includeRequests = options.sections?.requests !== false;
  const maxInventoryRows = fullDetail ? Number.POSITIVE_INFINITY : FORENSIC_MAX_INVENTORY_ROWS;
  const maxDetailFiles = fullDetail ? Number.POSITIVE_INFINITY : FORENSIC_MAX_DETAIL_FILES;
  const maxPagesPerFile = fullDetail ? Number.POSITIVE_INFINITY : FORENSIC_MAX_PAGES_PER_FILE;
  const maxAnomalyRows = fullDetail ? Number.POSITIVE_INFINITY : FORENSIC_MAX_ANOMALY_ROWS;
  const maxArithmeticRows = fullDetail ? Number.POSITIVE_INFINITY : FORENSIC_MAX_ARITHMETIC_ROWS;
  const library = caseData.library ?? [];
  const pdfLibrary = library.filter(isPdfLibraryFile).sort((a, b) =>
    (a.relativePath || "").localeCompare(b.relativePath || ""),
  );
  const seenPdfHashes = new Set<string>();
  let duplicatePdfCopies = 0;
  const allPdfs = pdfLibrary.filter((file) => {
    const key = (file.sha256 || `path:${file.relativePath}`).toLowerCase();
    if (seenPdfHashes.has(key)) {
      duplicatePdfCopies += 1;
      return false;
    }
    seenPdfHashes.add(key);
    return true;
  });

  const analyzed: AnalyzedPdfRecord[] = [];
  for (const file of allPdfs) {
    if (!file.analysis?.pdf) continue;
    analyzed.push({ file, analysis: file.analysis, pdf: file.analysis.pdf });
  }

  const recordNumber = new Map<string, number>();
  analyzed.forEach((record, index) => recordNumber.set(record.file.relativePath, index + 1));

  const anomalies: AggregatedAnomaly[] = [];
  for (const record of analyzed) {
    const number = recordNumber.get(record.file.relativePath) ?? 0;
    for (const anomaly of record.pdf.anomalies ?? []) {
      anomalies.push({
        code: `F${String(number).padStart(2, "0")}-${anomaly.id || "A?"}`,
        record,
        anomaly,
      });
    }
  }
  anomalies.sort(
    (a, b) =>
      severityRank(a.anomaly.severity) - severityRank(b.anomaly.severity) ||
      (a.record.file.relativePath || "").localeCompare(b.record.file.relativePath || "") ||
      (a.anomaly.id || "").localeCompare(b.anomaly.id || ""),
  );

  const highCount = anomalies.filter((entry) => entry.anomaly.severity === "high").length;
  const mediumCount = anomalies.filter((entry) => entry.anomaly.severity === "medium").length;
  const lowCount = anomalies.length - highCount - mediumCount;
  const filesWithAnomalies = new Set(
    anomalies.map((entry) => entry.record.file.relativePath),
  ).size;

  const totalPages = analyzed.reduce(
    (sum, record) => sum + (record.pdf.pageCount ?? record.pdf.pages?.length ?? 0),
    0,
  );
  const totalBytes = analyzed.reduce((sum, record) => sum + (record.file.sizeBytes ?? 0), 0);

  const producerCounts = new Map<string, number>();
  for (const record of analyzed) {
    const device = pdfDevice(record.pdf);
    if (device === "-") continue;
    producerCounts.set(device, (producerCounts.get(device) ?? 0) + 1);
  }
  const sortedProducers = [...producerCounts.entries()].sort((a, b) => b[1] - a[1]);
  const producersSummary =
    sortedProducers.length === 0
      ? "-"
      : sortedProducers
          .slice(0, 4)
          .map(([name, count]) => `${name} (${count})`)
          .join(", ") +
        (sortedProducers.length > 4 ? ` +${sortedProducers.length - 4} more` : "");

  const dateValues = analyzed
    .flatMap((record) => [record.pdf.creationDate, record.pdf.modDate])
    .filter((value): value is string => Boolean(value))
    .sort();
  const dateRange =
    dateValues.length === 0
      ? "-"
      : dateValues.length === 1
        ? dateValues[0]
        : `${dateValues[0]} to ${dateValues[dateValues.length - 1]}`;

  const shaCount = analyzed.filter((record) => Boolean(record.analysis.sha256)).length;

  const scopeRows: string[][] = [
    ["PDFs in case library (unique)", String(allPdfs.length)],
    ["Exact duplicate copies collapsed", String(duplicatePdfCopies)],
    ["PDFs analyzed (metadata extracted)", String(analyzed.length)],
    ["PDFs not yet analyzed", String(Math.max(0, allPdfs.length - analyzed.length))],
    ["Pages represented", String(totalPages)],
    ["Bytes represented", formatFileSize(totalBytes)],
    ["Distinct producers / creators", producersSummary],
    ["Creation / modification date range", dateRange],
    [
      "Anomalies recorded",
      `${anomalies.length} (${highCount} high, ${mediumCount} medium, ${lowCount} low) across ${filesWithAnomalies} file${filesWithAnomalies === 1 ? "" : "s"}`,
    ],
    ["SHA-256 recorded", `${shaCount} of ${analyzed.length}`],
    ["Examination", "Read-only. No file was modified, re-saved or re-encoded."],
  ];

  const inventorySource = analyzed.slice(0, maxInventoryRows);
  const inventoryRows: string[][] = inventorySource.map((record) => [
    record.file.relativePath,
    String(record.pdf.pageCount ?? record.pdf.pages?.length ?? "-"),
    formatFileSize(record.file.sizeBytes ?? 0),
    pdfDevice(record.pdf),
    rawPdfDate(record.pdf, "created"),
    rawPdfDate(record.pdf, "modified"),
    revisionLabel(record.pdf),
    linearizedLabel(record.pdf),
  ]);
  const inventoryNote =
    analyzed.length > inventorySource.length
      ? `Showing the first ${inventorySource.length} of ${analyzed.length} analyzed PDFs. Every analyzed PDF still contributes to the scope counts and to the anomaly register.`
      : null;

  const detailRecords = [...analyzed]
    .sort(
      (a, b) =>
        maxSeverityForRecord(a) - maxSeverityForRecord(b) ||
        (a.file.relativePath || "").localeCompare(b.file.relativePath || ""),
    )
    .slice(0, maxDetailFiles);

  const details: ForensicDetailSection[] = (includePages ? detailRecords : []).map((record) => {
    const number = recordNumber.get(record.file.relativePath) ?? 0;
    const code = `F${String(number).padStart(2, "0")}`;
    const pages = record.pdf.pages ?? [];
    const shownPages = pages.slice(0, maxPagesPerFile);
    const pageRows: string[][] = shownPages.map((page) => [
      String(page.page ?? "-"),
      pageBoxLabel(page),
      imagePixelLabel(page),
      page.filter?.trim() || "-",
      page.colorSpace?.trim() || "-",
      page.bitsPerComponent === undefined ? "-" : String(page.bitsPerComponent),
      page.dpi === undefined ? "-" : String(Math.round(page.dpi)),
      page.textChars === undefined ? "-" : String(page.textChars),
    ]);
    const pageNote =
      pages.length === 0
        ? "No per-page geometry or image encoding was recorded for this file."
        : pages.length > shownPages.length
          ? `First ${shownPages.length} of ${pages.length} page audits shown (the analyser caps at 200 audited pages per file).`
          : null;
    const anomalyCodes = (record.pdf.anomalies ?? []).map(
      (anomaly) => `F${String(number).padStart(2, "0")}-${anomaly.id || "A?"}`,
    );
    return { code, record, pageRows, pageNote, anomalyCodes };
  });

  const dpiRows: string[][] = [];
  for (const record of analyzed) {
    const pages = record.pdf.pages ?? [];
    let added = 0;
    for (const page of pages) {
      if (dpiRows.length >= maxArithmeticRows) break;
      if (added >= 2) break;
      const widthPt = page.widthPt;
      const imageWidth = page.imageWidth;
      if (widthPt === undefined || imageWidth === undefined || widthPt <= 0) continue;
      const measured = imageWidth / (widthPt / 72);
      if (!Number.isFinite(measured)) continue;
      dpiRows.push([
        `${record.file.fileName}${pages.length > 1 ? ` p${page.page}` : ""}`,
        `${imageWidth} \u00f7 (${roundOne(widthPt)} \u00f7 72) = ${measured.toFixed(1)}`,
        `${Math.round(measured)} dpi`,
      ]);
      added += 1;
    }
    if (dpiRows.length >= maxArithmeticRows) break;
  }
  const dpiNote =
    dpiRows.length >= maxArithmeticRows
      ? `First ${maxArithmeticRows} page computations shown.`
      : null;

  const timestampRows: string[][] = [];
  for (const record of analyzed) {
    if (timestampRows.length >= maxArithmeticRows) break;
    const created = record.pdf.creationDate;
    const modified = record.pdf.modDate;
    if (!created || !modified) continue;
    const difference = dayDifference(created, modified);
    if (difference === null) continue;
    const verdict =
      difference === 0
        ? "same date"
        : difference > 0
          ? "modified after creation"
          : "modification precedes creation";
    timestampRows.push([
      record.file.fileName,
      created,
      modified,
      `${difference > 0 ? "+" : ""}${difference} day${Math.abs(difference) === 1 ? "" : "s"}`,
      verdict,
    ]);
  }
  const timestampNote =
    timestampRows.length >= maxArithmeticRows
      ? `First ${maxArithmeticRows} timestamp comparisons shown.`
      : null;

  return {
    fullDetail,
    caseTitle: caseData.caseTitle || "Untitled case",
    generated: generatedAtLabel(),
    allPdfs,
    analyzed,
    details,
    anomalies: includeAnomalies ? anomalies : [],
    requests: includeRequests ? buildForensicRequests(anomalies) : [],
    scopeRows,
    methodRows: METHOD_ROWS,
    inventoryRows,
    inventoryNote,
    dpiRows: includeArithmetic ? dpiRows : [],
    dpiNote: includeArithmetic ? dpiNote : null,
    timestampRows: includeArithmetic ? timestampRows : [],
    timestampNote: includeArithmetic ? timestampNote : null,
    totalPages,
    totalBytes,
    filesWithAnomalies,
    highCount,
    mediumCount,
    lowCount,
  };
}

/* ----------------------------- PDF rendering ---------------------- */

/** Let React paint progress updates between heavy audit sections. */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function startForensicSection(
  doc: jsPDF,
  caseTitle: string,
  sectionTitle: string,
  subtitle?: string,
): number {
  doc.addPage("a4", "portrait");
  return drawPdfHeader(doc, sectionTitle, caseTitle, subtitle);
}

function ensureForensicSpace(doc: jsPDF, y: number, needed: number): number {
  const pageHeight = doc.internal.pageSize.getHeight();
  if (y + needed <= pageHeight - 52) return y;
  doc.addPage("a4", "portrait");
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(...BODY_INK);
  return 48;
}

function drawForensicParagraph(
  doc: jsPDF,
  text: string,
  y: number,
  options?: { size?: number; bold?: boolean; italic?: boolean; color?: Rgb },
): number {
  const pageWidth = doc.internal.pageSize.getWidth();
  doc.setFont("helvetica", options?.bold ? "bold" : options?.italic ? "italic" : "normal");
  doc.setFontSize(options?.size ?? 9.5);
  doc.setTextColor(...(options?.color ?? BODY_INK));
  const lines = doc.splitTextToSize(text, pageWidth - PDF_MARGIN * 2) as string[];
  y = ensureForensicSpace(doc, y, lines.length * 12 + 6);
  doc.text(lines, PDF_MARGIN, y);
  doc.setFont("helvetica", "normal");
  return y + lines.length * 12 + 8;
}

function drawForensicNote(doc: jsPDF, text: string, y: number): number {
  return drawForensicParagraph(doc, `Note: ${text}`, y, {
    size: 8,
    italic: true,
    color: MUTED,
  });
}

function drawForensicCover(doc: jsPDF, model: ForensicAuditModel): void {
  const pageWidth = doc.internal.pageSize.getWidth();
  const usableWidth = pageWidth - PDF_MARGIN * 2;

  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 176, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(147, 197, 253);
  doc.text("FORENSIC METADATA AUDIT", PDF_MARGIN, 46);

  doc.setFontSize(24);
  doc.setTextColor(255, 255, 255);
  doc.text("Forensic Metadata Audit", PDF_MARGIN, 92);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.setTextColor(203, 213, 225);
  doc.text(
    "PDF metadata, revision history, page encoding and derived resolution",
    PDF_MARGIN,
    116,
    { maxWidth: usableWidth },
  );
  doc.text("Read-only examination \u00b7 no file was modified or re-saved", PDF_MARGIN, 136);
  const auditProfile = [activeReportProfile.jurisdiction, activeReportProfile.court].filter((value) => value && !value.toLowerCase().includes("not set")).join("  \u00b7  ");
  if (auditProfile) doc.text(auditProfile, PDF_MARGIN, 156, { maxWidth: usableWidth });

  let y = 214;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(19);
  doc.setTextColor(...INK);
  const titleLines = (
    doc.splitTextToSize(model.caseTitle, usableWidth) as string[]
  ).slice(0, 3);
  doc.text(titleLines, PDF_MARGIN, y);
  y += titleLines.length * 22 + 4;

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10.5);
  doc.setTextColor(...MUTED);
  doc.text(
    `Case library audit \u00b7 ${model.allPdfs.length} PDF file${model.allPdfs.length === 1 ? "" : "s"} in scope \u00b7 Generated ${model.generated}`,
    PDF_MARGIN,
    y,
  );
  y += 18;

  const stats: Array<[string, string]> = [
    ["Analyzed PDFs", String(model.analyzed.length)],
    ["Pages represented", String(model.totalPages)],
    ["Anomalies recorded", String(model.anomalies.length)],
    ["Files with anomalies", String(model.filesWithAnomalies)],
    ["High-severity anomalies", String(model.highCount)],
    ["Bytes represented", formatFileSize(model.totalBytes)],
  ];
  const columns = 3;
  const gap = 10;
  const boxWidth = (usableWidth - gap * (columns - 1)) / columns;
  const boxHeight = 58;
  y += 18;
  stats.forEach(([label, value], index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = PDF_MARGIN + column * (boxWidth + gap);
    const boxY = y + row * (boxHeight + gap);
    doc.setFillColor(...ZEBRA_FILL);
    doc.setDrawColor(...LINE_COLOR);
    doc.setLineWidth(0.6);
    doc.rect(x, boxY, boxWidth, boxHeight, "FD");
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(label.toUpperCase(), x + 8, boxY + 16);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(17);
    doc.setTextColor(...INK);
    doc.text(value, x + 8, boxY + 40);
  });
  y += boxHeight * 2 + gap + 20;

  if (model.analyzed.length === 0) {
    const warningLines = doc.splitTextToSize(
      "No PDF metadata analysis is available yet. Open Documents, run \u201cAnalyze dates & metadata\u201d, then export this audit again. The sections below explain what the audit will contain.",
      usableWidth - 16,
    ) as string[];
    const warningHeight = warningLines.length * 11 + 14;
    doc.setFillColor(254, 243, 199);
    doc.setDrawColor(217, 119, 6);
    doc.rect(PDF_MARGIN, y, usableWidth, warningHeight, "FD");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    doc.setTextColor(120, 53, 15);
    doc.text("Action required", PDF_MARGIN + 8, y + 14);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.text(warningLines, PDF_MARGIN + 8, y + 28);
    y += warningHeight + 16;
  }

  y = drawForensicParagraph(
    doc,
    "Provenance: every figure below was read programmatically from the PDF file bytes and dictionaries. The Method section states how each value was obtained; the Arithmetic section records the derived-resolution and timestamp calculations so they can be checked.",
    y,
    { size: 8.5, color: MUTED },
  );

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(...BODY_INK);
  doc.text("Contents", PDF_MARGIN, y + 4);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...MUTED);
  const contents = [
    "1. Scope",
    "2. Method",
    "3. Master inventory",
    "4. Per-file page audits",
    "5. Anomaly register",
    "6. Arithmetic: derived resolution and timestamps",
    "7. What should be requested",
    "8. Limitations and provenance",
  ];
  contents.forEach((entry, index) => {
    doc.text(entry, PDF_MARGIN, y + 22 + index * 13);
  });
}

export async function exportForensicAuditPdf(
  caseData: CaseTimeline,
  onProgress?: ProgressCallback,
  options: ForensicAuditOptions = {},
): Promise<string | null> {
  const model = buildForensicAuditModel(caseData, options);
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "forensic_audit", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  onProgress?.({ message: "Preparing forensic audit cover and scope\u2026" });
  const doc = createPdf("portrait");
  drawForensicCover(doc, model);

  // 1. Scope
  let y = startForensicSection(
    doc,
    caseData.caseTitle,
    "1. Scope",
    `${model.analyzed.length} of ${model.allPdfs.length} PDFs analyzed`,
  );
  y = drawForensicParagraph(
    doc,
    "This audit covers the PDF files in the case library. The rows below summarise the production; every analyzed file appears in the master inventory and every recorded anomaly appears in section 5.",
    y,
  );
  y = drawPdfTable(
    doc,
    [
      { header: "Measure", width: 180 },
      { header: "Value", width: 343 },
    ],
    model.scopeRows,
    y,
    "No PDFs have been analyzed yet.",
    { fontSize: 8.5, maxCellLines: 6 },
  );
  y = drawForensicNote(
    doc,
    "Only PDFs with completed metadata analysis are included. Images, documents and other evidence types are intentionally out of scope for this report.",
    y + 6,
  );

  // 2. Method
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "2. Method",
    "Every value was read from the file, not inferred from a screenshot",
  );
  y = drawForensicParagraph(
    doc,
    "The audit is deterministic: the same file produces the same figures. Nothing was re-saved, printed or re-encoded during the examination.",
    y,
  );
  y = drawPdfTable(
    doc,
    [
      { header: "Step", width: 118 },
      { header: "How it was done", width: 405 },
    ],
    model.methodRows,
    y,
    "Method notes unavailable.",
    { fontSize: 8.5, maxCellLines: 8 },
  );

  // 3. Master inventory
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "3. Master inventory",
    `${model.analyzed.length} analyzed PDF${model.analyzed.length === 1 ? "" : "s"}`,
  );
  y = drawForensicParagraph(
    doc,
    "Raw CreationDate and ModDate strings are reproduced exactly as recorded, including any malformed timezone offset. Rev is the %%EOF count; Lin is the /Linearized flag.",
    y,
  );
  y = drawPdfTable(
    doc,
    [
      { header: "File", width: 144 },
      { header: "pp", width: 22 },
      { header: "Bytes", width: 50 },
      { header: "Device", width: 92 },
      { header: "Created (raw)", width: 78 },
      { header: "Modified (raw)", width: 78 },
      { header: "Rev", width: 26 },
      { header: "Lin", width: 30 },
    ],
    model.inventoryRows,
    y,
    "No analyzed PDFs.",
    {
      fontSize: 7.5,
      headerFontSize: 7.5,
      maxCellLines: 4,
      continuationLabel: "3. Master inventory (continued)",
    },
  );
  if (model.inventoryNote) y = drawForensicNote(doc, model.inventoryNote, y + 6);

  // 4. Per-file page audits
  onProgress?.({ message: "Writing per-file page audits\u2026" });
  await yieldToUi();
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "4. Per-file page audits",
    `${model.details.length} file${model.details.length === 1 ? "" : "s"} with page-level detail`,
  );
  y = drawForensicParagraph(
    doc,
    model.fullDetail
      ? `${model.details.length} of ${model.analyzed.length} analyzed PDFs are shown in full detail, with every captured page audit.`
      : `${model.details.length} of ${model.analyzed.length} analyzed PDFs are shown in detail, prioritising files with the highest-severity anomalies. Page tables show the first ${FORENSIC_MAX_PAGES_PER_FILE} audited pages per file. All other files remain in the master inventory.`,
    y,
  );

  for (let index = 0; index < model.details.length; index++) {
    const section = model.details[index];
    onProgress?.({
      message: `Page audit ${index + 1} of ${model.details.length} \u2014 ${section.record.file.fileName}`,
      current: index + 1,
      total: model.details.length,
    });

    y = ensureForensicSpace(doc, y, 150);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(...INK);
    const headingLines = doc.splitTextToSize(
      `${section.code}. ${section.record.file.relativePath}`,
      doc.internal.pageSize.getWidth() - PDF_MARGIN * 2,
    ) as string[];
    doc.text(headingLines, PDF_MARGIN, y);
    y += headingLines.length * 13 + 4;

    const { pdf, analysis } = section.record;
    const metaLine = [
      `SHA-256 ${analysis.sha256 || "not recorded"}`,
      formatFileSize(analysis.sizeBytes ?? section.record.file.sizeBytes ?? 0),
      `PDF ${pdf.pdfVersion || "?"}`,
      `${pdf.pageCount ?? pdf.pages?.length ?? "?"} pp`,
      `${revisionLabel(pdf)} revision${revisionLabel(pdf) === "1" ? "" : "s"}`,
      `linearised: ${linearizedLabel(pdf)}`,
      `${pdf.objectCount === undefined ? "?" : pdf.objectCount} objects`,
    ].join("  \u00b7  ");
    y = drawForensicParagraph(doc, metaLine, y, { size: 8, color: MUTED });
    y += 2;

    const dateLine = `Created ${rawPdfDate(pdf, "created")} \u00b7 Modified ${rawPdfDate(pdf, "modified")} \u00b7 Producer ${pdfDevice(pdf)} \u00b7 Creator ${pdf.creator?.trim() || "-"}`;
    y = drawForensicParagraph(doc, dateLine, y, { size: 8, color: MUTED });
    y += 2;

    if (pdf.xmp) {
      const xmpLine = [
        `XMP ${pdf.xmp.bytes === undefined ? "?" : pdf.xmp.bytes} bytes`,
        `CreateDate ${pdf.xmp.createDate || "-"}`,
        `ModifyDate ${pdf.xmp.modDate || "-"}`,
        `DocumentID ${pdf.xmp.documentId ? "present" : "absent"}`,
        `InstanceID ${pdf.xmp.instanceId ? "present" : "absent"}`,
      ].join("  \u00b7  ");
      y = drawForensicParagraph(doc, xmpLine, y, { size: 8, color: MUTED });
      y += 2;
    }

    const anomalyLine =
      section.anomalyCodes.length === 0
        ? "Anomalies: none recorded for this file."
        : `Anomalies: ${section.anomalyCodes.join(", ")} (evidence and reasoning in section 5).`;
    y = drawForensicParagraph(doc, anomalyLine, y, {
      size: 8,
      bold: section.anomalyCodes.length > 0,
      color: section.anomalyCodes.length > 0 ? [185, 28, 28] : BODY_INK,
    });
    y += 2;

    if (section.pageRows.length > 0) {
      y = drawPdfTable(
        doc,
        [
          { header: "Page", width: 30 },
          { header: "MediaBox (pt)", width: 92 },
          { header: "Image (px)", width: 86 },
          { header: "Filter", width: 82 },
          { header: "Colour", width: 78 },
          { header: "bpc", width: 28 },
          { header: "Derived dpi", width: 52 },
          { header: "Text", width: 52 },
        ],
        section.pageRows,
        y,
        "No page audits.",
        {
          fontSize: 7.5,
          headerFontSize: 7.5,
          maxCellLines: 5,
          continuationLabel: `4. ${section.code} page audit (continued)`,
        },
      );
    }
    if (section.pageNote) y = drawForensicNote(doc, section.pageNote, y + 4);
    y += 12;
    await yieldToUi();
  }

  // 5. Anomaly register
  onProgress?.({ message: "Writing anomaly register and arithmetic\u2026" });
  await yieldToUi();
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "5. Anomaly register",
    `${model.anomalies.length} anomalies (${model.highCount} high, ${model.mediumCount} medium, ${model.lowCount} low)`,
  );
  y = drawForensicParagraph(
    doc,
    "Each anomaly states what was read from the file and why the same observation would not be produced by ordinary scanner or software behaviour. Severity reflects how directly the observation bears on authenticity; it is not a legal conclusion.",
    y,
  );
  if (model.anomalies.length === 0) {
    y = drawForensicParagraph(doc, "No forensic anomalies were recorded for the analyzed PDFs.", y, {
      bold: true,
    });
  } else {
    const anomalyLimit = model.fullDetail ? model.anomalies.length : Math.min(model.anomalies.length, FORENSIC_MAX_ANOMALY_ROWS);
    const anomalyRows = model.anomalies.slice(0, anomalyLimit).map((entry) => [
      entry.code,
      entry.record.file.fileName,
      entry.anomaly.title || "-",
      entry.anomaly.evidence || "-",
      entry.anomaly.why || "-",
      (entry.anomaly.severity || "-").toUpperCase(),
    ]);
    const severityByRow = model.anomalies
      .slice(0, anomalyLimit)
      .map((entry) => entry.anomaly.severity);
    y = drawPdfTable(
      doc,
      [
        { header: "Code", width: 48 },
        { header: "File", width: 88 },
        { header: "Anomaly", width: 104 },
        { header: "Evidence in the file", width: 138 },
        { header: "Why it matters", width: 103 },
        { header: "Severity", width: 42 },
      ],
      anomalyRows,
      y,
      "No forensic anomalies recorded.",
      {
        fontSize: 7.5,
        headerFontSize: 7.5,
        maxCellLines: 8,
        cellColor: (rowIndex, columnIndex) =>
          columnIndex === 5 ? severityColor(severityByRow[rowIndex]) : undefined,
        continuationLabel: "5. Anomaly register (continued)",
      },
    );
    if (model.anomalies.length > anomalyLimit) {
      y = drawForensicNote(
        doc,
        `${model.anomalies.length - anomalyLimit} additional anomalies are not printed here; they remain recorded in the case library analysis.`,
        y + 6,
      );
    }
  }

  // 6. Arithmetic
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "6. Arithmetic: derived resolution and timestamps",
    "The calculations behind sections 3 to 5",
  );
  y = drawForensicParagraph(doc, "Derived resolution. pixels / (points / 72):", y, {
    bold: true,
    size: 9,
  });
  y = drawPdfTable(
    doc,
    [
      { header: "File / page", width: 150 },
      { header: "Computation", width: 280 },
      { header: "Result", width: 93 },
    ],
    model.dpiRows,
    y,
    "No page image dimensions were recorded, so resolution could not be derived.",
    { fontSize: 8, maxCellLines: 3, continuationLabel: "6. DPI arithmetic (continued)" },
  );
  if (model.dpiNote) y = drawForensicNote(doc, model.dpiNote, y + 4);

  y += 8;
  y = drawForensicParagraph(doc, "Timestamp differences. Normalised CreationDate against ModDate:", y, {
    bold: true,
    size: 9,
  });
  y = drawPdfTable(
    doc,
    [
      { header: "File", width: 150 },
      { header: "CreationDate", width: 78 },
      { header: "ModDate", width: 78 },
      { header: "Difference", width: 60 },
      { header: "Verdict", width: 157 },
    ],
    model.timestampRows,
    y,
    "No PDF recorded both a CreationDate and a ModDate.",
    { fontSize: 8, maxCellLines: 3, continuationLabel: "6. Timestamp arithmetic (continued)" },
  );
  if (model.timestampNote) y = drawForensicNote(doc, model.timestampNote, y + 4);

  // 7. Requests
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "7. What should be requested",
    "Follow-ups that would resolve the recorded anomalies",
  );
  y = drawForensicParagraph(
    doc,
    "These requests are suggested by the anomalies actually recorded in this case. They are listed in plain language and name the anomaly each would resolve.",
    y,
  );
  y = drawPdfTable(
    doc,
    [
      { header: "#", width: 26 },
      { header: "Request", width: 250 },
      { header: "From", width: 96 },
      { header: "Resolves", width: 151 },
    ],
    model.requests.map((entry, index) => [
      String(index + 1),
      entry.request,
      entry.from,
      entry.resolves,
    ]),
    y,
    "No requests are needed because no PDFs were analyzed.",
    { fontSize: 8, maxCellLines: 6, continuationLabel: "7. Requests (continued)" },
  );

  // 8. Limitations
  y = startForensicSection(
    doc,
    caseData.caseTitle,
    "8. Limitations and provenance",
    "What this audit does and does not establish",
  );
  const limitations = [
    "The audit reads metadata and file structure. It does not authenticate the content of a document, recover deleted file-system data, or carve slack space.",
    model.fullDetail
      ? "This is the full-detail audit: every analyzed PDF, every page captured by the analyser (up to 200 pages per file), and every anomaly is printed. The analyser itself caps page-level capture at 200 pages per file."
      : `Page-level audits are limited to 200 pages per file by the analyser, and this report prints at most ${FORENSIC_MAX_PAGES_PER_FILE} pages per file and ${FORENSIC_MAX_DETAIL_FILES} files in detail. The master inventory and anomaly register still reflect every analyzed PDF.`,
    "Anomalies are observations, not legal conclusions. A benign explanation may exist; the recorded evidence and reasoning are provided so the explanation can be tested.",
    "Nothing in this examination modified the evidence. All figures can be reproduced by re-running the same analysis on the same files.",
    "This is a document review, not legal advice.",
  ];
  for (const limitation of limitations) {
    y = drawForensicParagraph(doc, `\u2022  ${limitation}`, y, { size: 8.5 });
  }

  addPdfPageNumbers(doc, "Forensic Metadata Audit", true);
  await writePdfExport(destination, doc);
  return destination;
}

/* ----------------------------- HTML rendering --------------------- */

function htmlCell(value: string, className = ""): string {
  return `<td${className ? ` class="${className}"` : ""}>${escapeHtml(value)}</td>`;
}

function htmlTable(headers: string[], rows: string[][], options?: { rowClass?: (index: number) => string; cellClass?: (rowIndex: number, columnIndex: number) => string }): string {
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const body = rows
    .map((row, rowIndex) => {
      const rowClass = options?.rowClass?.(rowIndex) ?? "";
      const cells = row
        .map((cell, columnIndex) => htmlCell(cell, options?.cellClass?.(rowIndex, columnIndex) ?? ""))
        .join("");
      return `<tr${rowClass ? ` class="${rowClass}"` : ""}>${cells}</tr>`;
    })
    .join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function buildForensicAuditHtml(
  caseData: CaseTimeline,
  options: ForensicAuditOptions = {},
): string {
  const model = buildForensicAuditModel(caseData, options);
  const severityClass = (severity: string | undefined): string =>
    severity === "high" ? "sev-high" : severity === "medium" ? "sev-medium" : "sev-low";

  const scope = htmlTable(["Measure", "Value"], model.scopeRows);
  const method = htmlTable(["Step", "How it was done"], model.methodRows);
  const inventory = htmlTable(
    ["File", "pp", "Bytes", "Producer / creator", "CreationDate (raw)", "ModDate (raw)", "Rev", "Lin"],
    model.inventoryRows,
    { cellClass: (_row, column) => (column === 0 ? "mono" : "") },
  );
  const anomalyRows = model.anomalies
    .slice(0, model.fullDetail ? model.anomalies.length : FORENSIC_MAX_ANOMALY_ROWS)
    .map((entry) => [
      entry.code,
      entry.record.file.fileName,
      entry.anomaly.title || "-",
      entry.anomaly.evidence || "-",
      entry.anomaly.why || "-",
      (entry.anomaly.severity || "-").toUpperCase(),
    ]);
  const anomalyTable = htmlTable(
    ["Code", "File", "Anomaly", "Evidence in the file", "Why it matters", "Severity"],
    anomalyRows,
    {
      cellClass: (rowIndex, columnIndex) =>
        columnIndex === 5
          ? severityClass(model.anomalies[rowIndex]?.anomaly.severity)
          : columnIndex === 0
            ? "mono"
            : "",
    },
  );
  const dpiTable = htmlTable(["File / page", "Computation", "Result"], model.dpiRows);
  const timestampTable = htmlTable(
    ["File", "CreationDate", "ModDate", "Difference", "Verdict"],
    model.timestampRows,
  );
  const requestsTable = htmlTable(
    ["#", "Request", "From", "Resolves"],
    model.requests.map((entry, index) => [
      String(index + 1),
      entry.request,
      entry.from,
      entry.resolves,
    ]),
  );

  const detailSections = model.details
    .map((section) => {
      const { pdf, analysis } = section.record;
      const meta = [
        `SHA-256: ${escapeHtml(analysis.sha256 || "not recorded")}`,
        `Size: ${escapeHtml(formatFileSize(analysis.sizeBytes ?? section.record.file.sizeBytes ?? 0))}`,
        `PDF: ${escapeHtml(pdf.pdfVersion || "?")}`,
        `Pages: ${escapeHtml(String(pdf.pageCount ?? pdf.pages?.length ?? "?"))}`,
        `Revisions: ${escapeHtml(revisionLabel(pdf))}`,
        `Linearised: ${escapeHtml(linearizedLabel(pdf))}`,
        `Objects: ${escapeHtml(pdf.objectCount === undefined ? "?" : String(pdf.objectCount))}`,
      ]
        .map((entry) => `<span>${entry}</span>`)
        .join("");
      const xmp = pdf.xmp
        ? `<p class="meta">XMP ${escapeHtml(String(pdf.xmp.bytes ?? "?"))} bytes &middot; CreateDate ${escapeHtml(pdf.xmp.createDate || "-")} &middot; ModifyDate ${escapeHtml(pdf.xmp.modDate || "-")} &middot; DocumentID ${pdf.xmp.documentId ? "present" : "absent"} &middot; InstanceID ${pdf.xmp.instanceId ? "present" : "absent"}</p>`
        : "";
      const anomalyLine =
        section.anomalyCodes.length === 0
          ? `<p class="meta">Anomalies: none recorded for this file.</p>`
          : `<p class="meta warn">Anomalies: ${escapeHtml(section.anomalyCodes.join(", "))} (see section 5).</p>`;
      const pageTable =
        section.pageRows.length === 0
          ? `<p class="meta">${escapeHtml(section.pageNote || "No page audits.")}</p>`
          : htmlTable(
              ["Page", "MediaBox (pt)", "Image (px)", "Filter", "Colour", "bpc", "Derived dpi", "Text"],
              section.pageRows,
              { cellClass: (_row, column) => (column >= 6 ? "num" : "") },
            ) +
            (section.pageNote ? `<p class="meta">${escapeHtml(section.pageNote)}</p>` : "");
      return `<section class="file">
        <h3>${escapeHtml(section.code)} &middot; ${escapeHtml(section.record.file.relativePath)}</h3>
        <div class="metagrid">${meta}</div>
        <p class="meta">Created ${escapeHtml(rawPdfDate(pdf, "created"))} &middot; Modified ${escapeHtml(rawPdfDate(pdf, "modified"))} &middot; Producer ${escapeHtml(pdfDevice(pdf))} &middot; Creator ${escapeHtml(pdf.creator?.trim() || "-")}</p>
        ${xmp}
        ${anomalyLine}
        ${pageTable}
      </section>`;
    })
    .join("\n");

  const warning =
    model.analyzed.length === 0
      ? `<div class="warning"><strong>No PDF analysis yet.</strong> Open Documents and run &ldquo;Analyze dates &amp; metadata&rdquo;, then export this audit again.</div>`
      : "";

  const inventoryNote = model.inventoryNote
    ? `<p class="meta">${escapeHtml(model.inventoryNote)}</p>`
    : "";
  const anomalyNote =
    !model.fullDetail && model.anomalies.length > FORENSIC_MAX_ANOMALY_ROWS
      ? `<p class="meta">The first ${FORENSIC_MAX_ANOMALY_ROWS} of ${model.anomalies.length} anomalies are shown; all remain recorded in the case library.</p>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(model.caseTitle)} \u2014 Forensic Metadata Audit</title>
  <style>
    :root { color-scheme: light; }
    body { margin: 0; padding: 32px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; background: #f8fafc; }
    main { max-width: 1180px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; }
    header.cover { background: #0f172a; color: #ffffff; margin: -32px -32px 28px; padding: 28px 32px 24px; border-radius: 16px 16px 0 0; }
    header.cover .kicker { color: #93c5fd; font-weight: 700; font-size: 11px; letter-spacing: 0.09em; }
    header.cover h1 { margin: 10px 0 6px; font-size: 28px; }
    header.cover p { margin: 0; color: #cbd5e1; font-size: 13px; }
    .case-title { font-size: 24px; font-weight: 800; margin: 0 0 4px; }
    .subtitle { color: #64748b; font-size: 13px; margin: 0 0 18px; }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 18px 0 20px; }
    .stat { border: 1px solid #e2e8f0; background: #f8fafc; border-radius: 10px; padding: 10px 12px; }
    .stat span { display: block; color: #64748b; font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; font-weight: 700; }
    .stat strong { display: block; margin-top: 4px; font-size: 20px; }
    .warning { border: 1px solid #f59e0b; background: #fffbeb; color: #78350f; border-radius: 10px; padding: 12px 14px; margin: 16px 0; font-size: 13px; }
    h2 { margin: 30px 0 8px; font-size: 19px; border-bottom: 2px solid #e2e8f0; padding-bottom: 6px; }
    h3 { margin: 22px 0 6px; font-size: 14px; }
    p { font-size: 13px; line-height: 1.55; margin: 8px 0; }
    p.meta { color: #64748b; font-size: 11px; margin: 4px 0; }
    p.meta.warn { color: #b91c1c; font-weight: 700; }
    .metagrid { display: flex; flex-wrap: wrap; gap: 4px 16px; color: #475569; font-size: 11px; margin: 4px 0; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; margin: 10px 0 8px; }
    th { text-align: left; text-transform: uppercase; letter-spacing: 0.04em; font-size: 9.5px; color: #475569; background: #f1f5f9; padding: 6px; border-bottom: 1px solid #cbd5e1; }
    td { padding: 6px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    tr:nth-child(even) td { background: #f8fafc; }
    td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; word-break: break-all; }
    td.num { text-align: right; white-space: nowrap; }
    td.sev-high { color: #b91c1c; font-weight: 800; }
    td.sev-medium { color: #b45309; font-weight: 800; }
    td.sev-low { color: #2563eb; font-weight: 800; }
    section.file { border-top: 1px solid #e2e8f0; padding-top: 6px; margin-top: 18px; break-inside: avoid; }
    ul.limits { font-size: 13px; line-height: 1.55; padding-left: 20px; }
    footer { margin-top: 26px; color: #94a3b8; font-size: 11px; }
    @media print {
      body { background: #ffffff; padding: 0; }
      main { border: none; border-radius: 0; padding: 0; max-width: none; }
      header.cover { margin: 0 0 20px; border-radius: 0; }
      section.file { break-inside: auto; }
      tr { break-inside: avoid; }
      h2 { break-after: avoid; }
    }
  </style>
</head>
<body>
  <main>
    <header class="cover">
      <div class="kicker">FORENSIC METADATA AUDIT</div>
      <h1>Forensic Metadata Audit</h1>
      <p>PDF metadata, revision history, page encoding and derived resolution &middot; read-only examination &middot; generated ${escapeHtml(model.generated)}</p>
      <p>${escapeHtml([activeReportProfile.jurisdiction, activeReportProfile.court].filter(Boolean).join(" \u00b7 "))}</p>
    </header>

    <h1 class="case-title">${escapeHtml(model.caseTitle)}</h1>
    <p class="subtitle">Case library audit &middot; ${model.allPdfs.length} PDF file${model.allPdfs.length === 1 ? "" : "s"} in scope &middot; ${model.analyzed.length} analyzed</p>
    ${warning}

    <div class="stats">
      <div class="stat"><span>Analyzed PDFs</span><strong>${model.analyzed.length}</strong></div>
      <div class="stat"><span>Pages represented</span><strong>${model.totalPages}</strong></div>
      <div class="stat"><span>Anomalies recorded</span><strong>${model.anomalies.length}</strong></div>
      <div class="stat"><span>Files with anomalies</span><strong>${model.filesWithAnomalies}</strong></div>
      <div class="stat"><span>High severity</span><strong>${model.highCount}</strong></div>
      <div class="stat"><span>Bytes represented</span><strong>${escapeHtml(formatFileSize(model.totalBytes))}</strong></div>
    </div>

    <p class="meta">Provenance: every figure below was read programmatically from the PDF file bytes and dictionaries. The Method section states how each value was obtained; section 6 records the derived-resolution and timestamp calculations so they can be checked.</p>

    <h2>1. Scope</h2>
    ${scope}

    <h2>2. Method</h2>
    ${method}

    <h2>3. Master inventory</h2>
    <p>Raw CreationDate and ModDate strings are reproduced exactly as recorded, including any malformed timezone offset. Rev is the %%EOF count; Lin is the /Linearized flag.</p>
    ${inventory}
    ${inventoryNote}

    <h2>4. Per-file page audits</h2>
    <p>${model.fullDetail
      ? `${model.details.length} of ${model.analyzed.length} analyzed PDFs are shown in full detail, with every captured page audit.`
      : `${model.details.length} of ${model.analyzed.length} analyzed PDFs are shown in detail, prioritising files with the highest-severity anomalies. Page tables show the first ${FORENSIC_MAX_PAGES_PER_FILE} audited pages per file. All other files remain in the master inventory.`}</p>
    ${detailSections || '<p class="meta">No analyzed PDFs to detail.</p>'}

    <h2>5. Anomaly register</h2>
    <p>Each anomaly states what was read from the file and why the same observation would not be produced by ordinary scanner or software behaviour. Severity reflects how directly the observation bears on authenticity; it is not a legal conclusion.</p>
    ${model.anomalies.length === 0 ? '<p><strong>No forensic anomalies were recorded for the analyzed PDFs.</strong></p>' : anomalyTable}
    ${anomalyNote}

    <h2>6. Arithmetic: derived resolution and timestamps</h2>
    <p><strong>Derived resolution.</strong> pixels / (points / 72):</p>
    ${dpiTable}
    ${model.dpiNote ? `<p class="meta">${escapeHtml(model.dpiNote)}</p>` : ""}
    <p><strong>Timestamp differences.</strong> Normalised CreationDate against ModDate:</p>
    ${timestampTable}
    ${model.timestampNote ? `<p class="meta">${escapeHtml(model.timestampNote)}</p>` : ""}

    <h2>7. What should be requested</h2>
    <p>These requests are suggested by the anomalies actually recorded in this case. They are listed in plain language and name the anomaly each would resolve.</p>
    ${requestsTable}

    <h2>8. Limitations and provenance</h2>
    <ul class="limits">
      <li>The audit reads metadata and file structure. It does not authenticate the content of a document, recover deleted file-system data, or carve slack space.</li>
      <li>${model.fullDetail
        ? "This full-detail audit prints every analyzed PDF and every page captured by the analyser (up to 200 pages per file)."
        : `Page-level audits are limited to 200 pages per file by the analyser; this report prints at most ${FORENSIC_MAX_PAGES_PER_FILE} pages per file and ${FORENSIC_MAX_DETAIL_FILES} files in detail.`}</li>
      <li>Anomalies are observations, not legal conclusions. A benign explanation may exist; the evidence and reasoning are provided so the explanation can be tested.</li>
      <li>Nothing in this examination modified the evidence. All figures can be reproduced by re-running the same analysis on the same files.</li>
      <li>This is a document review, not legal advice.</li>
    </ul>

    <footer>Forensic metadata audit &middot; generated ${escapeHtml(model.generated)} &middot; ${escapeHtml(activeReportProfile.confidentiality)} &middot; this local file contains case information.</footer>
  </main>
</body>
</html>
`;
}

export async function exportForensicAuditHtml(
  caseData: CaseTimeline,
  options: ForensicAuditOptions = {},
): Promise<string | null> {
  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "forensic_audit", "html"),
    "Web page",
    ["html", "htm"],
  );
  if (!destination) return null;
  await writeTextExport(destination, buildForensicAuditHtml(caseData));
  return destination;
}

/* ------------------------------------------------------------------ */
/* K. Shared timeline slice                                            */
/* ------------------------------------------------------------------ */

export interface TimelineShareOptions extends ExportOptions {
  moments: TimelineMoment[];
  viewLabel: string;
  groupName?: string;
  includeEvidence?: boolean;
}

interface TimelineShareCard {
  moment: TimelineMoment;
  evidencePage: number;
}

/** Case-detail cover, a linked visual timeline, then the selected evidence. */
export async function exportTimelineSharePdf(options: TimelineShareOptions): Promise<string | null> {
  const { caseData, folderPath, moments, viewLabel, groupName, preparedBy } = options;
  const selected = dedupeDocumentMoments(moments, undefined, hashMapForLibrary(caseData.library)).moments.slice(0, 60);
  if (selected.length === 0) throw new Error("There are no moments in the selected timeline section.");

  const destination = await pickExportPath(
    reportFileName(caseData.caseTitle, "shared_timeline", "pdf"),
    "PDF document",
    ["pdf"],
  );
  if (!destination) return null;

  const doc = createPdf("landscape");
  const viewMode = viewLabel.trim().toLowerCase();
  const isRiver = viewMode.includes("river");
  const isVertical = viewMode.includes("vertical");
  const isLog = viewMode.includes("log");
  const perTimelinePage = isRiver ? 6 : isVertical ? 6 : isLog ? 8 : 12;
  const timelinePages = Math.max(1, Math.ceil(selected.length / perTimelinePage));
  const evidenceStart = 2 + timelinePages;
  // Distinct event cards remain distinct, but the same source document gets
  // only one evidence page. Each card links to that shared evidence page.
  const hashes = hashMapForLibrary(caseData.library);
  const documentKey = (moment: TimelineMoment): string => {
    const path = moment.filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    const hash = hashes.get(path);
    return hash ? `sha256:${hash}` : `path:${path}`;
  };
  const evidenceMoments: TimelineMoment[] = [];
  const evidencePageByDocument = new Map<string, number>();
  for (const moment of selected) {
    const key = documentKey(moment);
    if (!evidencePageByDocument.has(key)) {
      evidencePageByDocument.set(key, evidenceStart + evidenceMoments.length);
      evidenceMoments.push(moment);
    }
  }
  const cards: TimelineShareCard[] = selected.map((moment) => ({
    moment,
    evidencePage: evidencePageByDocument.get(documentKey(moment)) ?? evidenceStart,
  }));
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const usableWidth = pageWidth - PDF_MARGIN * 2;
  const shareTitle = (groupName || "").trim() || "All evidence";
  const coverTitleLines = (doc.splitTextToSize(shareTitle, usableWidth) as string[]).slice(0, 2);

  /* 1. Case-detail title page */
  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 190, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(coverTitleLines.length > 1 ? 22 : 27);
  doc.setTextColor(255, 255, 255);
  doc.text(coverTitleLines, PDF_MARGIN, 58);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(203, 213, 225);
  doc.text("A case-detail cover, a selected timeline section, and the linked evidence pages.", PDF_MARGIN, 108);
  doc.text("Shared copy — not a filed copy.", PDF_MARGIN, 124);

  const caseTitle = doc.splitTextToSize(caseData.caseTitle || "Untitled case", usableWidth) as string[];
  doc.setFont("helvetica", "bold");
  doc.setFontSize(19);
  doc.setTextColor(...INK);
  doc.text(caseTitle.slice(0, 3), PDF_MARGIN, 232);
  let infoY = 232 + Math.max(1, caseTitle.length) * 24 + 18;

  const profile = activeReportProfile;
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...MUTED);
  doc.text(
    `Prepared ${new Date().toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}  ·  ${profile.confidentiality}`,
    PDF_MARGIN,
    infoY,
    { maxWidth: usableWidth },
  );
  infoY += 26;

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(PDF_MARGIN, infoY, usableWidth, 82, 6, 6, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...INK);
  doc.text("How to use this document", PDF_MARGIN + 12, infoY + 18);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...BODY_INK);
  const howTo = doc.splitTextToSize(
    "The next pages show the timeline section as selected. Click any timeline card to jump to its evidence page. Every evidence page has a link back to the timeline. Printed copies retain the page references shown on each card. Private notes and annotations are not included. Verify redactions before sending this document outside the legal team.",
    usableWidth - 24,
  ) as string[];
  doc.text(howTo, PDF_MARGIN + 12, infoY + 32);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(...MUTED);
  doc.text(`Timeline pages: 2–${1 + timelinePages}  ·  Evidence pages: ${evidenceStart}–${evidenceStart + selected.length - 1}`, PDF_MARGIN, pageHeight - 34);

  /* 2. Linked timeline pages — the selected view determines the layout. */
  for (let pageIndex = 0; pageIndex < timelinePages; pageIndex++) {
    doc.addPage("a4", "landscape");
    const pageCards = cards.slice(pageIndex * perTimelinePage, (pageIndex + 1) * perTimelinePage);
    doc.setFillColor(250, 248, 245);
    doc.rect(0, 0, pageWidth, pageHeight, "F");
    doc.setFont("helvetica", "bold");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(15);
    doc.setTextColor(...INK);
    doc.text(pageIndex === 0 ? shareTitle : `${shareTitle} (continued)`, PDF_MARGIN, 42, { maxWidth: usableWidth });
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(...MUTED);
    doc.text(`${viewLabel || "Timeline"}  ·  ${selected.length} moments  ·  Shared copy — not filed copy`, PDF_MARGIN, 60);
    doc.setDrawColor(...LINE_COLOR);
    doc.line(PDF_MARGIN, 70, pageWidth - PDF_MARGIN, 70);

    if (isRiver) {
      const centerX = pageWidth / 2;
      doc.setDrawColor(185, 174, 157);
      doc.setLineWidth(1.4);
      doc.line(centerX, 96, centerX, pageHeight - 38);
      const cardWidth = (usableWidth / 2) - 34;
      const cardHeight = 96;
      pageCards.forEach((card, localIndex) => {
        const column = localIndex % 2;
        const row = Math.floor(localIndex / 2);
        const y = 104 + row * 130;
        const x = column === 0 ? centerX - 22 - cardWidth : centerX + 22;
        doc.setFillColor(255, 253, 250);
        doc.setDrawColor(221, 227, 225);
        doc.roundedRect(x, y, cardWidth, cardHeight, 6, 6, "FD");
        doc.setFillColor(47, 107, 79);
        doc.circle(centerX, y + 18, 4.5, "F");
        doc.setDrawColor(185, 174, 157);
        doc.setLineWidth(0.8);
        doc.line(column === 0 ? x + cardWidth : x, y + 18, column === 0 ? centerX - 5 : centerX + 5, y + 18);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(...INK);
        doc.text(formatReportDate(card.moment.date, activeReportProfile), x + 10, y + 15);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(8.3);
        const title = doc.splitTextToSize(card.moment.title?.trim() || "(untitled)", cardWidth - 20) as string[];
        doc.text(title.slice(0, 3), x + 10, y + 30);
        doc.setFontSize(7);
        doc.setTextColor(...MUTED);
        doc.text(exhibitNumber(card.moment), x + 10, y + 72);
        doc.setTextColor(37, 99, 235);
        doc.setFont("helvetica", "bold");
        doc.text(`Evidence p. ${card.evidencePage}`, x + 10, y + 85);
        doc.link(x, y, cardWidth, cardHeight, { pageNumber: card.evidencePage });
      });
    } else if (isVertical) {
      const railX = PDF_MARGIN + 18;
      doc.setDrawColor(185, 174, 157);
      doc.setLineWidth(1.4);
      doc.line(railX, 96, railX, pageHeight - 38);
      const cardX = PDF_MARGIN + 44;
      const cardWidth = usableWidth - 44;
      const cardHeight = 66;
      pageCards.forEach((card, localIndex) => {
        const y = 104 + localIndex * 76;
        doc.setFillColor(255, 253, 250);
        doc.setDrawColor(221, 227, 225);
        doc.roundedRect(cardX, y, cardWidth, cardHeight, 5, 5, "FD");
        doc.setFillColor(47, 107, 79);
        doc.circle(railX, y + 16, 4.5, "F");
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(...INK);
        doc.text(formatReportDate(card.moment.date, activeReportProfile), cardX + 10, y + 14);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(8.6);
        doc.text((doc.splitTextToSize(card.moment.title?.trim() || "(untitled)", cardWidth - 170) as string[]).slice(0, 2), cardX + 118, y + 14);
        doc.setFontSize(7);
        doc.setTextColor(...MUTED);
        doc.text(exhibitNumber(card.moment), cardX + 10, y + 31);
        doc.setTextColor(37, 99, 235);
        doc.setFont("helvetica", "bold");
        doc.text(`Evidence p. ${card.evidencePage}`, cardX + 10, y + 48);
        doc.link(cardX, y, cardWidth, cardHeight, { pageNumber: card.evidencePage });
      });
    } else if (isLog) {
      const headerY = 96;
      doc.setFillColor(235, 241, 237);
      doc.rect(PDF_MARGIN, headerY, usableWidth, 19, "F");
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      doc.setTextColor(...INK);
      doc.text("DATE", PDF_MARGIN + 8, headerY + 12);
      doc.text("EXHIBIT", PDF_MARGIN + 96, headerY + 12);
      doc.text("EVENT", PDF_MARGIN + 170, headerY + 12);
      doc.text("EVIDENCE", pageWidth - PDF_MARGIN - 64, headerY + 12);
      pageCards.forEach((card, localIndex) => {
        const y = 122 + localIndex * 50;
        if (localIndex % 2 === 0) {
          doc.setFillColor(252, 250, 247);
          doc.rect(PDF_MARGIN, y - 12, usableWidth, 46, "F");
        }
        doc.setDrawColor(226, 232, 240);
        doc.line(PDF_MARGIN, y + 34, pageWidth - PDF_MARGIN, y + 34);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(...INK);
        doc.text(formatReportDate(card.moment.date, activeReportProfile), PDF_MARGIN + 8, y + 3);
        doc.setFont("helvetica", "normal");
        doc.setTextColor(...MUTED);
        doc.text(exhibitNumber(card.moment), PDF_MARGIN + 96, y + 3);
        doc.setFontSize(8.4);
        doc.setTextColor(...INK);
        const title = doc.splitTextToSize(card.moment.title?.trim() || "(untitled)", usableWidth - 260) as string[];
        doc.text(title.slice(0, 2), PDF_MARGIN + 170, y + 3);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(37, 99, 235);
        doc.text(`p. ${card.evidencePage}`, pageWidth - PDF_MARGIN - 64, y + 3);
        doc.link(PDF_MARGIN, y - 10, usableWidth, 44, { pageNumber: card.evidencePage });
      });
    } else {
      const columns = 4;
      const gap = 12;
      const cardWidth = (usableWidth - gap * (columns - 1)) / columns;
      const cardHeight = 94;
      const rowGap = 12;
      const startY = 116;

      const yearCounts = new Map<string, number>();
      for (const card of pageCards) {
        const year = (card.moment.date || "").slice(0, 4) || "Undated";
        yearCounts.set(year, (yearCounts.get(year) ?? 0) + 1);
      }
      let bandX = PDF_MARGIN;
      for (const [year, count] of yearCounts) {
        const bandWidth = (usableWidth * count) / pageCards.length;
        doc.setFillColor(235, 241, 237);
        doc.rect(bandX, 88, bandWidth - 2, 18, "F");
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(...INK);
        doc.text(`${year}  ·  ${count}`, bandX + 7, 100);
        bandX += bandWidth;
      }

      pageCards.forEach((card, localIndex) => {
        const column = localIndex % columns;
        const row = Math.floor(localIndex / columns);
        const x = PDF_MARGIN + column * (cardWidth + gap);
        const y = startY + row * (cardHeight + rowGap);
        doc.setFillColor(255, 253, 250);
        doc.setDrawColor(221, 227, 225);
        doc.roundedRect(x, y, cardWidth, cardHeight, 5, 5, "FD");
        doc.setFillColor(47, 107, 79);
        doc.roundedRect(x, y, 4, cardHeight, 2, 2, "F");
        doc.setFont("helvetica", "bold");
        doc.setFontSize(7.5);
        doc.setTextColor(...INK);
        doc.text(formatReportDate(card.moment.date, activeReportProfile), x + 12, y + 14);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(8.3);
        const title = doc.splitTextToSize(card.moment.title?.trim() || "(untitled)", cardWidth - 22) as string[];
        doc.text(title.slice(0, 3), x + 12, y + 29);
        doc.setFontSize(7);
        doc.setTextColor(...MUTED);
        doc.text(exhibitNumber(card.moment), x + 12, y + 68);
        doc.setTextColor(37, 99, 235);
        doc.setFont("helvetica", "bold");
        doc.text(`Evidence p. ${card.evidencePage}`, x + 12, y + 82);
        doc.link(x, y, cardWidth, cardHeight, { pageNumber: card.evidencePage });
      });
    }

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`View: ${viewLabel || "Timeline"} · Click a card to open its evidence page. The page reference is printed for paper copies.`, PDF_MARGIN, pageHeight - 28);
  }

  /* 3. Evidence pages */
  for (let index = 0; index < evidenceMoments.length; index++) {
    const card: TimelineShareCard = { moment: evidenceMoments[index], evidencePage: evidenceStart + index };
    doc.addPage("a4", "landscape");
    doc.setFillColor(255, 255, 255);
    doc.rect(0, 0, pageWidth, pageHeight, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text("EVIDENCE", PDF_MARGIN, 28);
    doc.setFontSize(14);
    doc.setTextColor(...INK);
    doc.text(`${exhibitNumber(card.moment)} · ${card.moment.title?.trim() || "(untitled)"}`, PDF_MARGIN, 52, { maxWidth: usableWidth - 150 });
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(...MUTED);
    doc.text(`${formatReportDate(card.moment.date, activeReportProfile)}  ·  ${card.moment.filePath || ""}`, PDF_MARGIN, 68, { maxWidth: usableWidth - 150 });
    doc.textWithLink("Back to timeline", pageWidth - PDF_MARGIN - 74, 52, { pageNumber: 2 });
    doc.setDrawColor(...LINE_COLOR);
    doc.line(PDF_MARGIN, 78, pageWidth - PDF_MARGIN, 78);

    try {
      const pages = await renderMomentPages(folderPath, card.moment, 1, 1800);
      if (pages.length > 0) {
        const image = pages[0];
        const maxWidth = usableWidth;
        const maxHeight = pageHeight - 112;
        const properties = doc.getImageProperties(image);
        const ratio = Math.min(maxWidth / properties.width, maxHeight / properties.height);
        const width = properties.width * ratio;
        const height = properties.height * ratio;
        doc.addImage(image, "PNG", PDF_MARGIN + (maxWidth - width) / 2, 92, width, height, undefined, "FAST");
      } else {
        doc.setFont("helvetica", "normal");
        doc.setFontSize(10);
        doc.setTextColor(...MUTED);
        doc.text("No printable first page is available for this exhibit.", PDF_MARGIN, 108);
      }
    } catch {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      doc.setTextColor(...MUTED);
      doc.text("The evidence page could not be rendered for this shared PDF.", PDF_MARGIN, 108);
    }
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`Evidence ${index + 1} of ${evidenceMoments.length}  ·  This is a shared copy.`, PDF_MARGIN, pageHeight - 26);
  }

  addPdfPageNumbers(doc, shareTitle.length > 64 ? `${shareTitle.slice(0, 61)}...` : shareTitle);
  await writePdfExport(destination, doc);
  return destination;
}
