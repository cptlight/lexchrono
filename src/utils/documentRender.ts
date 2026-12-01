import { convertFileSrc } from "@tauri-apps/api/core";
import type { TimelineMoment } from "../types/schema";

/** Files above this size are not parsed/rendered (video/audio stream instead). */
export const MAX_RENDER_BYTES = 40 * 1024 * 1024;

/** Guard rail for very large text/HTML evidence so the display cannot freeze. */
const MAX_TEXT_CHARS = 2_000_000;

export type RenderKind = TimelineMoment["fileType"];

export interface EmailView {
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  html: string | null;
  text: string | null;
}

export type LoadedContent =
  | { kind: "html"; html: string; sourceLabel: string; meta?: string }
  | { kind: "text"; text: string; truncated: boolean; sourceLabel: string }
  | { kind: "email"; email: EmailView }
  | { kind: "unsupported"; icon: string; title: string; message: string; detail?: string };

export class FileTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super(
      `This file is ${formatBytes(bytes)} — larger than the ${formatBytes(
        MAX_RENDER_BYTES,
      )} presentation limit. Convert or split it first.`,
    );
    this.name = "FileTooLargeError";
    this.bytes = bytes;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Lower-case extension without the dot ("file.PDF" -> "pdf"). */
export function extensionOf(filePath: string): string {
  // Do not split on "#" or "?" — real evidence files are named e.g. "Map # 1.pdf".
  const clean = filePath.replace(/\\/g, "/");
  const base = clean.split("/").pop() ?? clean;
  const index = base.lastIndexOf(".");
  return index > 0 ? base.slice(index + 1).toLowerCase() : "";
}

export function baseNameOf(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/");
  return clean.split("/").pop() ?? clean;
}

/** Asset-protocol URL for a path relative to the open case folder. */
export function assetUrlFor(folderPath: string, relPath: string): string {
  const base = folderPath.replace(/[\\/]+$/, "");
  const rel = relPath.replace(/^[\\/]+/, "");
  return convertFileSrc(`${base}/${rel}`);
}

/** Absolute filesystem path (used by the fs-plugin fallback reader). */
export function absolutePathFor(folderPath: string, relPath: string): string {
  const base = folderPath.replace(/[\\/]+$/, "");
  const rel = relPath.replace(/^[\\/]+/, "");
  return `${base}/${rel}`;
}

const EXTENSION_KIND: Record<string, RenderKind> = {};

function register(kind: RenderKind, extensions: string[]): void {
  for (const extension of extensions) EXTENSION_KIND[extension] = kind;
}

register("pdf", ["pdf"]);
register("image", [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "bmp",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
  "svg",
  "ico",
]);
register("video", ["mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv", "mpg", "mpeg", "3gp"]);
register("audio", ["m4a", "mp3", "wav", "aac", "ogg", "oga", "opus", "flac", "wma", "aiff", "aif"]);
register("document", ["docx", "docm", "dotx", "doc", "dot", "rtf"]);
register("spreadsheet", ["xlsx", "xls", "xlsm", "xlsb"]);
register("email", ["eml", "msg"]);
register("html", ["html", "htm", "xhtml"]);
register("text", ["txt", "md", "markdown", "csv", "tsv", "log", "json", "xml", "yml", "yaml"]);

/**
 * Presentation kind for a moment. The extension is authoritative when we know
 * it: real case folders contain files that were imported with a generic or
 * legacy `fileType`, and an audio file mislabelled "image" must still play.
 */
export function resolveRenderKind(moment: Pick<TimelineMoment, "fileType" | "filePath">): RenderKind {
  const byExtension = EXTENSION_KIND[extensionOf(moment.filePath)];
  return byExtension ?? moment.fileType;
}

export function isRichRenderKind(kind: RenderKind): boolean {
  return (
    kind === "document" ||
    kind === "spreadsheet" ||
    kind === "email" ||
    kind === "text" ||
    kind === "html"
  );
}

export function isLegacyWordExt(ext: string): boolean {
  return ext === "doc" || ext === "dot" || ext === "rtf";
}

function decodeText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return new TextDecoder("utf-8").decode(bytes.subarray(3));
    }
    // Strict UTF-8 first; real-world exports are often Windows-1252.
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      try {
        return new TextDecoder("windows-1252").decode(bytes);
      } catch {
        return new TextDecoder("utf-8").decode(bytes);
      }
    }
  } catch {
    // Last-resort byte-to-char decoding rather than failing the exhibit.
    let text = "";
    for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return text;
  }
}

/** Fallback reader used when fetch() is unavailable for the asset scheme. */
async function readBytesViaFsPlugin(absolutePath: string): Promise<ArrayBuffer | null> {
  try {
    const fs = await import("@tauri-apps/plugin-fs");
    try {
      const info = await fs.stat(absolutePath);
      const size = Number(info.size ?? -1);
      if (Number.isFinite(size) && size > MAX_RENDER_BYTES) throw new FileTooLargeError(size);
    } catch (err) {
      if (err instanceof FileTooLargeError) throw err;
      /* stat is best-effort; readFile below still enforces the cap */
    }
    const bytes = await fs.readFile(absolutePath);
    if (bytes.byteLength > MAX_RENDER_BYTES) throw new FileTooLargeError(bytes.byteLength);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } catch (err) {
    if (err instanceof FileTooLargeError) throw err;
    return null;
  }
}

/** Read an exhibit file, preferring the asset protocol and falling back to fs. */
async function readAssetBytes(folderPath: string, filePath: string): Promise<ArrayBuffer> {
  try {
    return await fetchAssetBytes(assetUrlFor(folderPath, filePath));
  } catch (err) {
    if (err instanceof FileTooLargeError) throw err;
    const viaFs = await readBytesViaFsPlugin(absolutePathFor(folderPath, filePath));
    if (viaFs) return viaFs;
    throw err;
  }
}

async function fetchAssetBytes(url: string): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(
      `Could not read the file through the asset protocol (${String(err)}).`,
    );
  }
  if (!response.ok) {
    throw new Error(`Could not read the file (HTTP ${response.status}).`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RENDER_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      /* ignore — the response is discarded either way */
    }
    throw new FileTooLargeError(declaredLength);
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_RENDER_BYTES) throw new FileTooLargeError(buffer.byteLength);
  return buffer;
}

/** Directory portion of a relative path, with a trailing slash ("" when root). */
function directoryOf(filePath: string): string {
  const normalised = filePath.replace(/\\/g, "/");
  const index = normalised.lastIndexOf("/");
  return index >= 0 ? normalised.slice(0, index + 1) : "";
}

/** Resolve "img/../photo.png" against a relative base directory. */
function resolveRelativePath(baseDirectory: string, reference: string): string {
  const cleaned = reference.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = (baseDirectory + cleaned).split("/");
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") resolved.pop();
    else resolved.push(segment);
  }
  return resolved.join("/");
}

function isAbsoluteReference(reference: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(reference) || reference.startsWith("//") || reference.startsWith("#");
}

/**
 * Downloaded HTML evidence usually references sibling images/CSS relatively.
 * Rewrite relative <img src> to asset-protocol URLs so the exhibit shows its
 * figures; absolute/data URLs are left alone (CSP still governs them).
 */
function rewriteRelativeImageSources(
  raw: string,
  folderPath: string,
  filePath: string,
): string {
  if (typeof DOMParser === "undefined") return raw;
  try {
    const parsed = new DOMParser().parseFromString(raw, "text/html");
    const baseDirectory = directoryOf(filePath);
    for (const image of Array.from(parsed.querySelectorAll("img"))) {
      const src = image.getAttribute("src");
      if (!src || isAbsoluteReference(src)) continue;
      let decoded = src;
      try {
        decoded = decodeURIComponent(src);
      } catch {
        /* keep the raw reference */
      }
      const relative = resolveRelativePath(baseDirectory, decoded);
      if (!relative) continue;
      image.setAttribute("src", assetUrlFor(folderPath, relative));
      image.removeAttribute("srcset");
    }
    return parsed.body ? parsed.body.innerHTML : raw;
  } catch {
    return raw;
  }
}

function extractBodyHtml(raw: string): string {
  if (typeof DOMParser === "undefined") return raw;
  try {
    const parsed = new DOMParser().parseFromString(raw, "text/html");
    return parsed.body ? parsed.body.innerHTML : raw;
  } catch {
    return raw;
  }
}

/**
 * Sanitise untrusted HTML before it is injected with dangerouslySetInnerHTML.
 *
 * Scripts, embedded frames/objects, stylesheets, forms and navigation-bearing
 * attributes are removed. Inline `style` attributes are kept so ordinary Word /
 * email formatting survives; they are only ever applied inside the sandboxed
 * exhibit card, never to the app chrome.
 */
async function sanitizeHtml(html: string): Promise<string> {
  const module = await import("dompurify");
  const DOMPurify = module.default;
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: [
      "script",
      "style",
      "iframe",
      "frame",
      "frameset",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "select",
      "textarea",
      "link",
      "meta",
      "base",
      "audio",
      "video",
      "source",
      "track",
      "template",
    ],
    FORBID_ATTR: ["href", "target", "srcset", "formaction", "action", "ping"],
    ALLOW_DATA_ATTR: false,
  });
}

/** True when sanitised HTML has anything worth showing (text or media/tables). */
function hasVisibleContent(html: string): boolean {
  if (/<(img|table|hr|br)\b/i.test(html)) return true;
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .trim().length > 0;
}

function formatAddress(address?: { name?: string; address?: string }): string {
  if (!address) return "";
  const name = (address.name ?? "").trim();
  const email = (address.address ?? "").trim();
  if (name && email) return `${name} <${email}>`;
  return name || email;
}

function formatEmailDate(raw?: string): string {
  if (!raw) return "";
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  try {
    return parsed.toLocaleString();
  } catch {
    return raw;
  }
}

function unsupported(
  icon: string,
  title: string,
  message: string,
  detail?: string,
): LoadedContent {
  return { kind: "unsupported", icon, title, message, detail };
}

/**
 * Turn a document / spreadsheet / email / text / html exhibit into displayable
 * content. Parsers are loaded lazily so ordinary PDF/image/video presentations
 * never pay for Mammoth/SheetJS/PostalMime.
 */
export async function loadRichContent(
  folderPath: string,
  filePath: string,
  kind: RenderKind,
): Promise<LoadedContent> {
  const ext = extensionOf(filePath);
  const name = baseNameOf(filePath);

  if (kind === "document") {
    if (ext === "docx" || ext === "docm" || ext === "dotx") {
      const buffer = await readAssetBytes(folderPath, filePath);
      const module = await import("mammoth");
      const mammoth = module.default ?? module;
      const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
      const sanitized = await sanitizeHtml(result.value);
      if (!hasVisibleContent(sanitized)) {
        return unsupported(
          "📄",
          "Empty Word document",
          "This Word document has no text or images to display.",
          name,
        );
      }
      return { kind: "html", html: sanitized, sourceLabel: "Word document" };
    }
    if (isLegacyWordExt(ext)) {
      return unsupported(
        "📄",
        "Legacy Word document",
        "This is a legacy .doc file, which LexChrono cannot lay out reliably. Convert it to PDF or DOCX, then present that version.",
        name,
      );
    }
    return unsupported(
      "📄",
      "Unsupported document",
      "This document format cannot be shown on the jury display. Convert it to PDF or DOCX first.",
      name,
    );
  }

  if (kind === "spreadsheet") {
    if (!["xlsx", "xls", "xlsm", "xlsb"].includes(ext)) {
      return unsupported(
        "📊",
        "Unsupported spreadsheet",
        "This spreadsheet format cannot be shown. Re-save it as .xlsx or export it to PDF first.",
        name,
      );
    }
    const buffer = await readAssetBytes(folderPath, filePath);
    const XLSX = await import("xlsx");
    const workbook = XLSX.read(new Uint8Array(buffer), { type: "array" });
    const sheetName = workbook.SheetNames?.[0];
    if (!sheetName) {
      return unsupported("📊", "Empty workbook", "This workbook has no sheets to display.", name);
    }
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) {
      return unsupported("📊", "Empty worksheet", `Sheet "${sheetName}" has no cells to display.`, name);
    }
    const rawHtml = XLSX.utils.sheet_to_html(sheet);
    const sanitized = await sanitizeHtml(extractBodyHtml(rawHtml));
    if (!hasVisibleContent(sanitized)) {
      return unsupported("📊", "Empty worksheet", `Sheet "${sheetName}" has nothing to display.`, name);
    }
    const extraSheets = workbook.SheetNames.length - 1;
    return {
      kind: "html",
      html: sanitized,
      sourceLabel: "Spreadsheet",
      meta: extraSheets > 0 ? `Sheet: ${sheetName} (first of ${workbook.SheetNames.length})` : `Sheet: ${sheetName}`,
    };
  }

  if (kind === "email") {
    if (ext !== "eml") {
      return unsupported(
        "✉️",
        "Unsupported email file",
        "Only .eml email files can be displayed. Save/export this message as .eml (or PDF) first.",
        name,
      );
    }
    const buffer = await readAssetBytes(folderPath, filePath);
    const module = await import("postal-mime");
    const PostalMime = module.default;
    const email = await PostalMime.parse(buffer);
    const html = email.html ? await sanitizeHtml(email.html) : null;
    return {
      kind: "email",
      email: {
        subject: email.subject?.trim() || "(no subject)",
        from: formatAddress(email.from),
        to: (email.to ?? []).map(formatAddress).filter(Boolean).join(", "),
        cc: (email.cc ?? []).map(formatAddress).filter(Boolean).join(", "),
        date: formatEmailDate(email.date),
        html,
        text: email.text ?? null,
      },
    };
  }

  if (kind === "text") {
    const buffer = await readAssetBytes(folderPath, filePath);
    let text = decodeText(buffer);
    if (!text.trim()) {
      return unsupported("📝", "Empty text file", "This file has no text to display.", name);
    }
    const truncated = text.length > MAX_TEXT_CHARS;
    if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
    return {
      kind: "text",
      text,
      truncated,
      sourceLabel: ext === "md" || ext === "markdown" ? "Markdown file" : "Text file",
    };
  }

  if (kind === "html") {
    const buffer = await readAssetBytes(folderPath, filePath);
    const raw = decodeText(buffer);
    const sanitized = await sanitizeHtml(rewriteRelativeImageSources(raw, folderPath, filePath));
    if (!hasVisibleContent(sanitized)) {
      return unsupported(
        "🌐",
        "Empty HTML page",
        "This HTML file has no visible content (it may be a redirect or script-only page).",
        name,
      );
    }
    return { kind: "html", html: sanitized, sourceLabel: "HTML document" };
  }

  return unsupported(
    "📎",
    "Unsupported exhibit format",
    "This file type cannot be shown on the jury display. Convert it to PDF, an image or a video to present it.",
    name,
  );
}
