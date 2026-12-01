import type { CaseTimelineGroup, LibraryFile, TimelineMoment } from "../types/schema";

const pathKey = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function mergeUnique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function boxKey(box: { x: number; y: number; w: number; h: number }): string {
  return `${box.x.toFixed(5)}:${box.y.toFixed(5)}:${box.w.toFixed(5)}:${box.h.toFixed(5)}`;
}

/**
 * Merge duplicate copies of the same chronology event created by repeated
 * focused-timeline creation. Moments that share a document but represent
 * different dated events are preserved. Merges annotations/notes/tags and
 * rewrites every custom timeline to the surviving IDs.
 */
export function hashMapForLibrary(library: LibraryFile[] | undefined): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const file of library ?? []) {
    if (file.sha256) hashes.set(pathKey(file.relativePath), file.sha256.toLowerCase());
  }
  return hashes;
}

function momentIdentity(moment: TimelineMoment, hashes: Map<string, string>): string {
  const hash = hashes.get(pathKey(moment.filePath));
  const documentKey = hash ? `sha256:${hash}` : `path:${pathKey(moment.filePath)}`;
  // A document is evidence, not an event. Two distinct chronology events may
  // validly cite the same document, so only collapse moments that are also
  // duplicates of the same event.
  const date = (moment.date || "").trim().toLowerCase();
  const title = (moment.title || moment.summary || "").trim().toLowerCase().replace(/\s+/g, " ");
  return `${documentKey}|${date}|${title}`;
}

export function dedupeDocumentMoments(
  moments: TimelineMoment[],
  timelines: CaseTimelineGroup[] | undefined,
  hashes: Map<string, string> = new Map(),
): {
  moments: TimelineMoment[];
  timelines: CaseTimelineGroup[];
  removed: number;
  duplicateFiles: number;
  idMap: Map<string, string>;
} {
  const groups = new Map<string, TimelineMoment[]>();
  for (const moment of moments) {
    const key = momentIdentity(moment, hashes);
    const list = groups.get(key) ?? [];
    list.push(moment);
    groups.set(key, list);
  }

  const idMap = new Map<string, string>();
  const kept: TimelineMoment[] = [];
  let duplicateFiles = 0;
  let removed = 0;

  for (const group of groups.values()) {
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    duplicateFiles += 1;
    // Prefer a manually dated copy, then the one with annotations/highlights.
    const canonical =
      group.find((moment) => moment.dateManual) ??
      group.find((moment) => (moment.annotations ?? []).length > 0) ??
      group.find((moment) => (moment.highlights ?? []).length > 0) ??
      group[0];
    const manual = group.find((moment) => moment.dateManual);
    const annotations = new Map<string, NonNullable<TimelineMoment["annotations"]>[number]>();
    const highlights = new Map<string, TimelineMoment["highlights"][number]>();
    for (const moment of group) {
      idMap.set(moment.id, canonical.id);
      for (const annotation of moment.annotations ?? []) annotations.set(annotation.id, annotation);
      for (const highlight of moment.highlights ?? []) highlights.set(boxKey(highlight), highlight);
    }
    const merged: TimelineMoment = {
      ...canonical,
      date: manual?.date ?? canonical.date,
      dateManual: group.some((moment) => moment.dateManual),
      exhibitNumber: group.find((moment) => moment.exhibitNumber?.trim())?.exhibitNumber ?? canonical.exhibitNumber,
      title: group.find((moment) => moment.title?.trim())?.title ?? canonical.title,
      summary:
        group
          .map((moment) => moment.summary ?? "")
          .sort((a, b) => b.length - a.length)[0] || canonical.summary,
      presenterNotes:
        group
          .map((moment) => moment.presenterNotes ?? "")
          .sort((a, b) => b.length - a.length)[0] || canonical.presenterNotes,
      tags: mergeUnique(group.flatMap((moment) => moment.tags ?? [])),
      issueIds: mergeUnique(group.flatMap((moment) => moment.issueIds ?? [])),
      evidencePaths: mergeUnique(group.flatMap((moment) => moment.evidencePaths ?? [])),
      highlights: [...highlights.values()],
      annotations: permutations(annotations),
      featured: group.some((moment) => moment.featured),
      witness: group.find((moment) => moment.witness?.trim())?.witness ?? canonical.witness,
      exhibitStatus:
        canonical.exhibitStatus && canonical.exhibitStatus !== "none"
          ? canonical.exhibitStatus
          : group.find((moment) => moment.exhibitStatus && moment.exhibitStatus !== "none")?.exhibitStatus,
    };
    removed += group.length - 1;
    kept.push(merged);
  }

  const nextTimelines = (timelines ?? []).map((timeline) => ({
    ...timeline,
    momentIds: [...new Set(timeline.momentIds.map((id) => idMap.get(id) ?? id))].filter((id) =>
      kept.some((moment) => moment.id === id),
    ),
  }));

  kept.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
  return { moments: kept, timelines: nextTimelines, removed, duplicateFiles, idMap };
}

function permutations<T>(map: Map<string, T>): T[] {
  return Array.from(map.values());
}
