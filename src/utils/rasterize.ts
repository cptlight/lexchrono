import { pdfjs } from "./pdfWorker";

/**
 * Cross-platform path join.
 *
 * Mirrors `joinCasePath` in `./exportFallback`: Tauri's `convertFileSrc`
 * accepts forward slashes on every platform, so trim whichever separator the
 * caller supplied on either boundary and join with a single "/".
 */
export function joinCasePath(folderPath: string, relativePath: string): string {
  const folder = folderPath.replace(/[\\/]+$/, "");
  const relative = relativePath.replace(/^[\\/]+/, "");
  if (!folder) return relative;
  if (!relative) return folder;
  return `${folder}/${relative}`;
}

/**
 * Rasterize the first `maxPages` pages of a PDF as base64 PNG payloads
 * (without the `data:image/png;base64,` prefix), ready to hand to the OCR
 * backend command.
 *
 * Rendering is scaled so the page width never exceeds `maxWidth`, capped at
 * scale 2 so huge pages do not blow up memory. pdf.js proxies are typed
 * loosely here because the pdf.js 4.x `canvas` render parameter required at
 * runtime is missing from this version's public RenderParameters type.
 */
export async function rasterizePdfFirstPages(
  assetUrl: string,
  maxPages = 3,
  maxWidth = 2000,
): Promise<string[]> {
  const pdf: any = await pdfjs.getDocument(assetUrl).promise;
  try {
    const pageLimit = Math.max(0, Math.floor(maxPages));
    const total = Math.min(pageLimit, pdf.numPages);
    const out: string[] = [];

    for (let pageNum = 1; pageNum <= total; pageNum++) {
      const page: any = await pdf.getPage(pageNum);
      const baseViewport: { width: number; height: number } = page.getViewport({ scale: 1 });
      const baseWidth = Math.max(1, baseViewport.width);
      const widthLimit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : baseWidth;
      const scale = Math.min(2, widthLimit / baseWidth);
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable");

      // pdf.js 4.x requires the `canvas` parameter alongside the context.
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;

      out.push(canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, ""));
    }

    return out;
  } finally {
    try {
      await pdf.destroy();
    } catch {
      /* teardown best effort: never mask a render/OCR error */
    }
  }
}
