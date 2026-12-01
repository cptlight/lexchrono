import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SearchHit } from "../types/schema";

export function normalizeSearchPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

/**
 * Debounced full-text search over every extracted document index.
 *
 * The backend supports multi-term AND, quoted phrases and -exclusions. This
 * hook only handles the UI side; it never searches metadata substitutes.
 */
export function useDocumentTextSearch(
  folderPath: string | null,
  query: string,
  limit = 100,
) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (!folderPath || trimmed.length < 2) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void invoke<SearchHit[]>("search_library", { folderPath, query: trimmed, limit })
        .then((next) => {
          if (!cancelled) setHits(Array.isArray(next) ? next : []);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [folderPath, query, limit]);

  const paths = useMemo(
    () => new Set(hits.map((hit) => normalizeSearchPath(hit.relativePath))),
    [hits],
  );

  return { hits, paths, searching };
}
