import type { EvidenceAnalysis, LibraryFile, TimelineMoment } from "../types/schema";

export function ymd(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const iso = trimmed.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const exif = trimmed.match(/^(\d{4}):(\d{2}):(\d{2})/);
  if (exif) return `${exif[1]}-${exif[2]}-${exif[3]}`;
  const compact = trimmed.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return undefined;
}

function rawPdfDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = raw.match(/D:(\d{4})(\d{2})(\d{2})/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  return ymd(raw);
}

/**
 * Every plausible date captured by metadata, document text or OCR.
 *
 * PDFs use the *raw* /Info dates from the forensic audit, never the normalised
 * "creation" convenience field. If forensic anomalies indicate date tampering
 * (creation/modification mismatch, malformed offsets, multiple revisions), the
 * document/OCR date is preferred over the suspect metadata.
 *
 * Emails use the earliest date found in the message/thread (sent date and
 * quoted replies) rather than the copy's filesystem timestamps.
 */
export function collectEvidenceDates(analysis: EvidenceAnalysis | undefined): string[] {
  if (!analysis) return [];
  const maxYear = new Date().getFullYear() + 2;
  const valid = (values: Array<string | undefined>): string[] =>
    Array.from(
      new Set(
        values
          .map((value) => ymd(value))
          .filter((value): value is string => Boolean(value))
          .filter((value) => {
            const year = Number(value.slice(0, 4));
            return Number.isFinite(year) && year >= 1900 && year <= maxYear;
          }),
      ),
    ).sort();

  const textDates = valid([
    analysis.documentDate,
    ...analysis.documentDateCandidates
      .filter((candidate) => candidate.source !== "filename")
      .map((candidate) => candidate.date),
  ]);
  const isEmail =
    analysis.fileType === "email" || /\.(eml|msg)$/i.test(analysis.fileName ?? "");
  if (isEmail) {
    // Sent date and earlier dates quoted in the thread; no file-copy mtime.
    return textDates;
  }

  const pdf = analysis.pdf;
  const rawPdfDates = valid([
    rawPdfDate(pdf?.rawCreationDate),
    rawPdfDate(pdf?.rawModDate),
    pdf?.xmp?.createDate,
    pdf?.xmp?.modDate,
  ]);
  const forensicDateProblem =
    pdf?.offsetMalformed === true ||
    (pdf?.anomalies ?? []).some((anomaly) =>
      /creationdate and moddate|createdate|moddate|malformed|revision/i.test(
        `${anomaly.title} ${anomaly.evidence}`,
      ),
    );
  if (pdf) {
    if (forensicDateProblem && textDates.length > 0) return textDates;
    return valid([...textDates, ...rawPdfDates, analysis.fileCreated, analysis.fileModified]);
  }

  const imageDates = valid([
    analysis.image?.dateTimeOriginal,
    analysis.image?.dateTime,
    analysis.image?.exif?.DateTimeOriginal,
    analysis.image?.exif?.DateTime,
  ]);
  return valid([
    ...textDates,
    ...imageDates,
    analysis.fileCreated,
    analysis.fileModified,
    ...analysis.metadataDates
      .filter((entry) => entry.label !== "filename" && !entry.label.startsWith("pdf-"))
      .map((entry) => entry.date),
  ]);
}

export type DateConfidence = "highest" | "high" | "medium-high" | "medium" | "low" | "lowest";

export interface RankedDate {
  date: string;
  source: string;
  confidence: DateConfidence;
  score: number;
  detail?: string;
}

const CONFIDENCE_SCORE: Record<DateConfidence, number> = {
  highest: 100,
  high: 90,
  "medium-high": 80,
  medium: 60,
  low: 30,
  lowest: 10,
};

function isDateHint(context: string | undefined): boolean {
  if (!context) return false;
  return /(?:^|\s)(date|dated|sent|issued|received|filed|letter date|service date)\s*[:.]?/i.test(context);
}

/**
 * Deterministic confidence-ranked date extraction (no AI).
 *
 * The highest-ranked candidate is used for timeline attachment. Manual user
 * overrides live outside this function and always outrank every candidate.
 */
export function rankedEvidenceDates(analysis: EvidenceAnalysis | undefined): RankedDate[] {
  if (!analysis) return [];
  const maxYear = new Date().getFullYear() + 2;
  const candidates: RankedDate[] = [];
  const add = (date: string | undefined, source: string, confidence: DateConfidence, detail?: string) => {
    const parsed = ymd(date);
    if (!parsed) return;
    const year = Number(parsed.slice(0, 4));
    if (!Number.isFinite(year) || year < 1900 || year > maxYear) return;
    candidates.push({ date: parsed, source, confidence, score: CONFIDENCE_SCORE[confidence], detail });
  };

  const textCandidates = analysis.documentDateCandidates.filter(
    (candidate) => candidate.source !== "filename",
  );
  const isEmail =
    analysis.fileType === "email" || /\.(eml|msg)$/i.test(analysis.fileName ?? "");

  if (isEmail) {
    // Date: / Received: headers are the closest thing email has to a sent date.
    const headerCandidates = textCandidates.filter((candidate) =>
      /(?:^|\s)(date|sent|received)\s*:/i.test(candidate.context ?? ""),
    );
    for (const candidate of headerCandidates) {
      add(candidate.date, "Email Date header", "high", candidate.context);
    }
    if (headerCandidates.length === 0) {
      // No header available: earliest quoted/thread date, then body.
      for (const candidate of textCandidates) {
        const quoted = /wrote:|on .*wrote|from:|to:/i.test(candidate.context ?? "");
        add(candidate.date, quoted ? "Email thread" : "Email body", quoted ? "medium-high" : "medium", candidate.context);
      }
      add(analysis.documentDate, "Email extracted date", "medium-high");
    }
    return dedupeRanked(candidates);
  }

  const pdf = analysis.pdf;
  const image = analysis.image;
  const pdfDateProblem =
    pdf?.offsetMalformed === true ||
    (pdf?.anomalies ?? []).some((anomaly) =>
      /creationdate and moddate|createdate|moddate|malformed|revision/i.test(
        `${anomaly.title} ${anomaly.evidence}`,
      ),
    );
  const rawCreate = rawPdfDate(pdf?.rawCreationDate);
  const xmpCreate = ymd(pdf?.xmp?.createDate);
  const metadataAgrees = Boolean(rawCreate && xmpCreate && rawCreate === xmpCreate);
  const metadataDisagrees = Boolean(rawCreate && xmpCreate && rawCreate !== xmpCreate);
  const metadataSuspect = pdfDateProblem || metadataDisagrees;

  // Embedded original metadata.
  if (image?.dateTimeOriginal) add(image.dateTimeOriginal, "EXIF DateTimeOriginal", "high");
  if (image?.dateTime) add(image.dateTime, "EXIF DateTime", "medium-high");
  const exifOriginal = image?.exif?.DateTimeOriginal ?? image?.exif?.DateTime;
  if (exifOriginal && !image?.dateTimeOriginal) add(exifOriginal, "EXIF tag", "medium-high");

  if (pdf) {
    if (metadataSuspect) {
      // Suspect PDF metadata: rank it low so a real document/OCR date wins.
      add(rawCreate, "PDF raw CreationDate (forensically suspect)", "low");
      add(pdf.rawModDate, "PDF raw ModDate (forensically suspect)", "low");
      add(xmpCreate, "XMP CreateDate (forensically suspect)", "low");
    } else {
      add(rawCreate, metadataAgrees ? "PDF raw CreationDate + XMP agree" : "PDF raw CreationDate",
        metadataAgrees ? "medium-high" : "medium");
      add(xmpCreate, metadataAgrees ? "XMP CreateDate agrees with PDF" : "XMP CreateDate",
        metadataAgrees ? "medium-high" : "medium");
      add(pdf.rawModDate, "PDF raw ModDate", "low");
      add(pdf.xmp?.modDate, "XMP ModifyDate", "low");
    }
  }

  // Dates found in the actual document text / OCR.
  for (const candidate of textCandidates) {
    add(
      candidate.date,
      isDateHint(candidate.context) ? "OCR/document date near a date label" : "OCR/document date",
      isDateHint(candidate.context) ? "medium" : "low",
      candidate.context,
    );
  }
  if (analysis.documentDate) {
    const hint = textCandidates.find((candidate) => candidate.date === analysis.documentDate);
    if (!hint) add(analysis.documentDate, "Document/OCR date", "medium");
  }

  // Provenance / fallbacks.
  add(analysis.filenameDate, "Filename date", "low");
  add(analysis.fileCreated, "File creation timestamp", "lowest");
  add(analysis.fileModified, "File modified timestamp", "lowest");

  return dedupeRanked(candidates);
}

function dedupeRanked(candidates: RankedDate[]): RankedDate[] {
  const best = new Map<string, RankedDate>();
  for (const candidate of candidates) {
    const current = best.get(candidate.date);
    if (!current || candidate.score > current.score) best.set(candidate.date, candidate);
  }
  return Array.from(best.values()).sort(
    (a, b) => b.score - a.score || a.date.localeCompare(b.date),
  );
}

/** Highest-confidence date for timeline attachment, with its provenance. */
export function bestEvidenceDate(analysis: EvidenceAnalysis | undefined): RankedDate | undefined {
  return rankedEvidenceDates(analysis)[0];
}

/** Oldest date across the evidence (kept for audit/date-candidate display). */
export function earliestEvidenceDate(analysis: EvidenceAnalysis | undefined): string | undefined {
  return collectEvidenceDates(analysis)[0];
}

function pathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

/**
 * Re-date moments from the latest library metadata/OCR analysis and sort by the
 * resulting earliest date. Returns the new array plus the number of changes.
 */
export function syncMomentDatesFromLibrary(
  moments: TimelineMoment[],
  library: LibraryFile[] | undefined,
): { moments: TimelineMoment[]; updated: number } {
  const byPath = new Map<string, LibraryFile>();
  for (const file of library ?? []) byPath.set(pathKey(file.relativePath), file);
  let updated = 0;
  const next = moments.map((moment) => {
    const file = byPath.get(pathKey(moment.filePath));
    // A manually chosen date always wins over metadata/OCR.
    if (moment.dateManual) return moment;
    const earliest = file?.dateOverride || bestEvidenceDate(file?.analysis)?.date;
    if (!earliest || earliest === moment.date) return moment;
    updated += 1;
    return { ...moment, date: earliest };
  });
  next.sort(
    (a, b) => a.date.localeCompare(b.date) || (a.exhibitNumber || "").localeCompare(b.exhibitNumber || "", undefined, { numeric: true }),
  );
  return { moments: next, updated };
}
