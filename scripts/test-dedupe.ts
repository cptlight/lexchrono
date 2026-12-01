import { dedupeDocumentMoments, hashMapForLibrary } from "../src/utils/dedupeMoments";
import type { LibraryFile, TimelineMoment } from "../src/types/schema";

const files = Array.from({ length: 8 }, (_, index) => `evidence/file-${index}.pdf`);
const library: LibraryFile[] = files.map((relativePath, index) => ({
  relativePath,
  fileName: `file-${index}.pdf`,
  fileType: "pdf",
  sha256: `hash-${index}`,
  size: 1,
})) as LibraryFile[];
const hashes = hashMapForLibrary(library);

const moments: TimelineMoment[] = Array.from({ length: 24 }, (_, index) => ({
  id: `m-${index}`,
  exhibitNumber: String(100 + index),
  date: `202${index % 5}-0${(index % 9) + 1}-${String((index % 27) + 1).padStart(2, "0")}`,
  title: `Event ${index}`,
  filePath: files[index % files.length],
  fileType: "pdf",
  sticker: "none",
  highlights: [],
}));

const distinct = dedupeDocumentMoments(moments, [], hashes);
if (distinct.moments.length !== 24) throw new Error(`expected 24 distinct events, got ${distinct.moments.length}`);
if (distinct.removed !== 0) throw new Error(`unexpected removals: ${distinct.removed}`);

const duplicate = { ...moments[0], id: "duplicate-of-first" };
const deduped = dedupeDocumentMoments([...moments, duplicate], [], hashes);
if (deduped.moments.length !== 24) throw new Error(`expected exact duplicate collapsed to 24, got ${deduped.moments.length}`);
if (deduped.removed !== 1) throw new Error(`expected 1 exact duplicate removed, got ${deduped.removed}`);
console.log("PASS dedupe: distinct events on one document preserved; identical event copy collapsed");
