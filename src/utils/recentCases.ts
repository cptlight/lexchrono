/**
 * Recently opened case folders, persisted locally.
 *
 * The case itself is just a folder (local / Google Drive / OneDrive), so the
 * "recent cases" list is only a convenience index of folders the user has
 * opened in this app. Nothing sensitive is stored — just the path, the case
 * title at the time it was opened, and a timestamp.
 */

export interface RecentCase {
  /** Absolute path to the case folder, without a trailing separator. */
  path: string;
  /** Case title at the time the folder was opened (falls back to folder name). */
  title: string;
  /** Unix epoch milliseconds of the most recent open. */
  openedAt: number;
}

const STORAGE_KEY = "lex_recent_cases";
const MAX_RECENT = 8;

function isRecentCase(value: unknown): value is RecentCase {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.path === "string" &&
    record.path.trim().length > 0 &&
    typeof record.title === "string" &&
    typeof record.openedAt === "number" &&
    Number.isFinite(record.openedAt)
  );
}

/** Strip trailing separators so the same folder always compares equal. */
function normalizePath(path: string): string {
  return path.trim().replace(/[\\/]+$/, "");
}

/** Last path segment, working for both "/" and "\" separators. */
export function caseFolderName(path: string): string {
  const normalized = normalizePath(path).replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function readStore(): RecentCase[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isRecentCase)
      .map((entry) => ({ ...entry, path: normalizePath(entry.path) }))
      .filter((entry) => entry.path.length > 0)
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function writeStore(entries: RecentCase[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_RECENT)));
  } catch {
    /* localStorage unavailable — recents are a convenience only */
  }
}

/** Newest-first list of recently opened case folders. */
export function listRecentCases(): RecentCase[] {
  return readStore();
}

/** Remember a folder as just opened (deduplicated, newest first, capped). */
export function rememberRecentCase(path: string, title?: string): RecentCase[] {
  const normalized = normalizePath(path);
  if (!normalized) return readStore();
  const fallbackTitle = caseFolderName(normalized) || "Untitled case";
  const entry: RecentCase = {
    path: normalized,
    title: (title ?? "").trim() || fallbackTitle,
    openedAt: Date.now(),
  };
  const next = [entry, ...readStore().filter((item) => item.path !== normalized)].slice(0, MAX_RECENT);
  writeStore(next);
  return next;
}

/** Drop a folder from the recents list (e.g. it was moved or deleted). */
export function forgetRecentCase(path: string): RecentCase[] {
  const normalized = normalizePath(path);
  const next = readStore().filter((item) => item.path !== normalized);
  writeStore(next);
  return next;
}

/** Human-friendly "when" label for a recent case row. */
export function formatRecentTime(openedAt: number, now: number = Date.now()): string {
  const diffMs = now - openedAt;
  if (!Number.isFinite(diffMs) || diffMs < 0) return "just now";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  try {
    return new Date(openedAt).toLocaleDateString();
  } catch {
    return `${days} days ago`;
  }
}
