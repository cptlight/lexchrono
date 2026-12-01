import jsPDF from "jspdf";
import { convertFileSrc } from "@tauri-apps/api/core";
import { pdfjs } from "./pdfWorker";
import type { CaseTimeline, TimelineMoment } from "../types/schema";
import { dedupeDocumentMoments, hashMapForLibrary } from "./dedupeMoments";

/**
 * Cross-platform path join.
 *
 * Tauri's `convertFileSrc` accepts forward slashes on every platform
 * (including Windows), so normalize both sides and join with "/".
 */
export function joinCasePath(folderPath: string, relativePath: string): string {
  const folder = folderPath.replace(/[\\/]+$/, "");
  const relative = relativePath.replace(/^[\\/]+/, "");
  if (!folder) return relative;
  if (!relative) return folder;
  return `${folder}/${relative}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load image: ${src}`));
    img.src = src;
  });
}

function fitImage(
  doc: jsPDF,
  img: HTMLImageElement | HTMLCanvasElement,
  x: number,
  y: number,
  maxW: number,
  maxH: number,
): void {
  const iw = "naturalWidth" in img ? img.naturalWidth : img.width;
  const ih = "naturalHeight" in img ? img.naturalHeight : img.height;
  if (!iw || !ih) throw new Error("Exhibit has zero dimensions");
  const ratio = Math.min(maxW / iw, maxH / ih);
  doc.addImage(img, "PNG", x, y, iw * ratio, ih * ratio);
}

function safeFileStem(title: string): string {
  const stem = title
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return stem || "case";
}

function drawHeader(doc: jsPDF, moment: TimelineMoment): void {
  doc.setFontSize(20);
  doc.text(`Exhibit ${moment.exhibitNumber}  \u00b7  ${moment.date}`, 20, 30);
  doc.setFontSize(14);
  const lines = doc.splitTextToSize(moment.title || "(untitled)", doc.internal.pageSize.getWidth() - 40);
  doc.text(lines, 20, 45);
}

/**
 * Last-resort, court-safe export: one landscape A4 page per moment with an
 * embedded raster of the exhibit. Any single unreadable file is reported on
 * its own page instead of aborting the whole export.
 */
export async function buildFallbackDeck(data: CaseTimeline, folderPath: string): Promise<void> {
  const doc = new jsPDF({ orientation: "landscape", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const contentX = 20;
  const contentY = 60;
  const contentW = pageWidth - 40;
  const contentH = pageHeight - 80;

  const moments = dedupeDocumentMoments(data.moments, data.timelines, hashMapForLibrary(data.library)).moments;
  for (let i = 0; i < moments.length; i++) {
    const moment = moments[i];
    if (i > 0) doc.addPage();
    drawHeader(doc, moment);

    try {
      const url = convertFileSrc(joinCasePath(folderPath, moment.filePath));
      if (moment.fileType === "image") {
        const img = await loadImage(url);
        fitImage(doc, img, contentX, contentY, contentW, contentH);
      } else if (moment.fileType === "pdf") {
        const pdfDoc = await pdfjs.getDocument(url).promise;
        try {
          // pdfjs page proxies are intentionally untyped here: the `canvas`
          // render parameter is required at runtime by pdfjs 4.x but is not
          // present in this version's public RenderParameters type.
          const page = (await pdfDoc.getPage(1)) as unknown as {
            getViewport: (params: { scale: number }) => { width: number; height: number };
            render: (params: {
              canvasContext: CanvasRenderingContext2D;
              viewport: unknown;
              canvas: HTMLCanvasElement;
            }) => { promise: Promise<void> };
          };
          const viewport = page.getViewport({ scale: 2 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("Canvas 2D context unavailable");
          await page.render({ canvasContext: ctx, viewport, canvas }).promise;
          fitImage(doc, canvas, contentX, contentY, contentW, contentH);
        } finally {
          await pdfDoc.destroy().catch(() => undefined);
        }
      } else {
        doc.setFontSize(11);
        doc.text("[Video exhibit \u2014 not embedded]", contentX, contentY + 10);
      }
    } catch {
      doc.setFontSize(11);
      doc.text(`[Could not render: ${moment.filePath}]`, contentX, contentY + 10);
    }
  }

  doc.save(`${safeFileStem(data.caseTitle)}_fallback.pdf`);
}
