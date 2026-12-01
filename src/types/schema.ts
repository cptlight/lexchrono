export type StickerColor = "red" | "green" | "yellow" | "blue" | "none";

export type ExhibitStatus = "none" | "offered" | "admitted" | "objected" | "withdrawn";

export interface NormalizedBox {
  id: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Kinds of persistent annotation that can be saved on an exhibit page. */
export type AnnotationKind =
  | "highlight"
  | "underline"
  | "pen"
  | "arrow"
  | "box"
  | "text"
  | "redact";

export interface Annotation {
  id: string;
  page: number;
  kind: AnnotationKind;
  color: string;
  /** Normalized (0..1) bounding box for highlights, boxes, redactions, text. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Normalized points for freehand pen strokes. */
  points?: Array<{ x: number; y: number }>;
  text?: string;
  /** Optional stroke width hint (2/4/6/10) for pen/underline/arrow. */
  width?: number;
  createdBy?: string;
  createdAt?: string;
}

export interface TimelineMoment {
  id: string;
  exhibitNumber: string;
  date: string; // ISO-8601
  title: string;
  filePath: string; // relative to case folder
  fileType:
    | "pdf"
    | "image"
    | "video"
    | "audio"
    | "document"
    | "spreadsheet"
    | "email"
    | "text"
    | "html"
    | "other";
  sticker: StickerColor;
  privateNotesEnc?: string; // base64 AES-GCM ciphertext
  privateNotesIv?: string; // base64 12-byte nonce
  highlights: NormalizedBox[];
  /** Short plain-English summary drafted from the exhibit text. */
  summary?: string;
  /** ISO timestamp of the last edit to this moment (collaboration/merge). */
  updatedAt?: string;
  /** Display name of the editor that made the last edit. */
  updatedBy?: string;
  /** Operator-only notes shown on the control window, never on the jury stage. */
  presenterNotes?: string;
  /** Case tags/issues/witness organisation. */
  tags?: string[];
  witness?: string;
  issueIds?: string[];
  exhibitStatus?: ExhibitStatus;
  /** Persistent saved annotations, shown on the stage when annotations are on. */
  annotations?: Annotation[];
  /** Curated "key event" — surfaced first/filtered in the timeline and presenter. */
  featured?: boolean;
  /** True when the user chose this date manually; automatic metadata/OCR sync must not overwrite it. */
  dateManual?: boolean;
  /** Additional evidence files attached to this event (relative paths). */
  evidencePaths?: string[];
}

/** One document known to the case library (stored in timeline.lex.json). */
export interface PdfPageAudit {
  page: number;
  /** MediaBox width/height in points. */
  widthPt?: number;
  heightPt?: number;
  imageWidth?: number;
  imageHeight?: number;
  filter?: string;
  colorSpace?: string;
  bitsPerComponent?: number;
  /** Derived as image pixels / (points / 72). */
  dpi?: number;
  textChars?: number;
}

export interface ForensicAnomaly {
  /** Stable short id shown in the report, e.g. "A1". */
  id: string;
  title: string;
  /** What was read from the file (dates, counters, encodings). */
  evidence: string;
  /** Why it cannot be explained as ordinary scanner/software behaviour. */
  why?: string;
  severity: "high" | "medium" | "low";
}

export interface PdfXmpMetadata {
  bytes?: number;
  createDate?: string;
  modDate?: string;
  documentId?: string;
  instanceId?: string;
}

/** Metadata extracted from a PDF info dictionary / document catalog. */
export interface PdfMetadata {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator?: string;
  producer?: string;
  creationDate?: string;
  modDate?: string;
  pdfVersion?: string;
  pageCount?: number;
  encrypted?: boolean;
  /** Raw PDF date strings exactly as recorded (offsets included). */
  rawCreationDate?: string;
  rawModDate?: string;
  xmp?: PdfXmpMetadata;
  /** Count of %%EOF markers in the file (incremental revisions). */
  eofCount?: number;
  /** Same as eofCount, named for the audit report. */
  revisionCount?: number;
  linearized?: boolean;
  objectCount?: number;
  /** True when the raw date offset is not a well-formed ±HH'MM' value. */
  offsetMalformed?: boolean;
  pages?: PdfPageAudit[];
  anomalies?: ForensicAnomaly[];
  /** Every string key/value found in the PDF /Info dictionary. */
  info: Record<string, string>;
}

/** Metadata extracted from an image (EXIF / dimensions). */
export interface ImageMetadata {
  width?: number;
  height?: number;
  format?: string;
  dateTime?: string;
  dateTimeOriginal?: string;
  make?: string;
  model?: string;
  software?: string;
  gps?: string;
  /** Every EXIF tag exposed by the parser, as label -> value. */
  exif: Record<string, string>;
}

export interface DateCandidate {
  date: string;
  /** e.g. "pdf-created", "pdf-modified", "exif-original", "filename", "document-text" */
  source: string;
  /** Short context around the date in the extracted text. */
  context?: string;
}

export interface MetadataDate {
  label: string;
  date: string;
}

/** OCR/metadata/date audit for one evidence file. */
export interface EvidenceAnalysis {
  relativePath: string;
  fileName: string;
  fileType: string;
  sizeBytes: number;
  /** SHA-256 of the whole evidence file. */
  sha256?: string;
  fileCreated?: string;
  fileModified?: string;
  fileAccessed?: string;
  pdf?: PdfMetadata;
  image?: ImageMetadata;
  filenameDate?: string;
  documentDate?: string;
  documentDateCandidates: DateCandidate[];
  metadataDates: MetadataDate[];
  /** True when the document date and strongest metadata date agree within tolerance. */
  aligned?: boolean;
  redFlag: boolean;
  flags: string[];
  extractedChars: number;
  ocrUsed: boolean;
  error?: string;
}

export interface LibraryFile {
  relativePath: string;
  fileName: string;
  /** "pdf" | "image" | "video" | "transcript" | "other" */
  fileType: string;
  sizeBytes: number;
  sha256: string;
  modifiedMs: number;
  tags: string[];
  witness?: string;
  exhibitNumber?: string;
  exhibitStatus?: ExhibitStatus;
  notes?: string;
  /** True when a text index exists in .lex_index. */
  indexed?: boolean;
  /** Set when another library file has the same sha256. */
  duplicateOf?: string;
  /** False when the file is recorded in the library but missing on disk. */
  missing?: boolean;
  /** Full filesystem/PDF/EXIF metadata and document-date audit. */
  analysis?: EvidenceAnalysis;
  /** Manual timeline date chosen by the user (YYYY-MM-DD); overrides metadata/OCR. */
  dateOverride?: string;
}

export interface SearchHit {
  relativePath: string;
  snippet: string;
  score: number;
}

export interface TranscriptLine {
  line: number;
  timeMs?: number;
  speaker?: string;
  text: string;
}

export interface TranscriptPage {
  page: number;
  lines: TranscriptLine[];
}

export interface TranscriptPosition {
  page: number;
  line: number;
  timeMs?: number;
}

export interface Designation {
  id: string;
  label: string;
  issue?: string;
  start: TranscriptPosition;
  end: TranscriptPosition;
  notes?: string;
}

export interface TranscriptDoc {
  id: string;
  name: string;
  fileName: string;
  filePath: string;
  videoPath?: string;
  pages: TranscriptPage[];
  designations: Designation[];
  importedAt: string;
}

/** Lightweight transcript metadata kept in timeline.lex.json for sync. */
export interface TranscriptMeta {
  id: string;
  name: string;
  fileName: string;
  filePath: string;
  videoPath?: string;
  importedAt: string;
  pageCount: number;
  lineCount: number;
  designations?: Designation[];
}

export interface CaseIssue {
  id: string;
  name: string;
  color: string;
}

export interface CasePerson {
  id: string;
  name: string;
  role?: string;
}

export interface CaseComment {
  id: string;
  targetType: "moment" | "document" | "case";
  targetId: string;
  authorId: string;
  author: string;
  createdAt: string;
  body: string;
  resolved?: boolean;
}

/** A named presentation layout that can be restored instantly. */
export interface SavedStage {
  id: string;
  name: string;
  layout: PresentationLayout;
  primaryMomentId?: string;
  secondaryMomentId?: string;
  transcriptId?: string;
  primaryPage?: number;
  secondaryPage?: number;
  showAnnotations?: boolean;
  createdAt?: string;
}

export interface PresentationEvent {
  id: string;
  at: string;
  sessionId: string;
  type: string;
  momentId?: string;
  exhibitNumber?: string;
  page?: number;
  detail?: string;
}

export type PresentationLayout = "single" | "split" | "transcript";

/** A narrative chapter used to group key events in the Ribbon. */
export interface CaseChapter {
  id: string;
  name: string;
  description?: string;
  color?: string;
  order: number;
  momentIds: string[];
  createdAt?: string;
  updatedAt?: string;
}

/** A curated subset of moments presented as its own chronology. */
export interface CaseTimelineGroup {
  id: string;
  name: string;
  description?: string;
  momentIds: string[];
  color?: string;
  /** Optional parent timeline for nested timelines. */
  parentId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReportProfile {
  standard: string;
  jurisdiction: string;
  court: string;
  dateFormat: "YMD" | "DMY" | "MDY";
  exhibitLabel: string;
  confidentiality: string;
  preparedFor: string;
}

export interface CaseTimeline {
  version: "1.2" | "1.3" | "2.0";
  caseTitle: string;
  moments: TimelineMoment[];
  /** ISO timestamps for the case document itself. */
  createdAt?: string;
  updatedAt?: string;
  updatedBy?: string;
  /** Tombstones: moment id -> ISO deletion timestamp. */
  deletedMoments?: Record<string, string>;
  /** Evidence library metadata (files themselves stay in the case folder). */
  library?: LibraryFile[];
  /** Transcript metadata (full documents live in .lex_transcripts/<id>.json). */
  transcriptIndex?: TranscriptMeta[];
  issues?: CaseIssue[];
  people?: CasePerson[];
  comments?: CaseComment[];
  stages?: SavedStage[];
  presentationLog?: PresentationEvent[];
  /** Named/custom presentation timelines (the full timeline is "All evidence"). */
  timelines?: CaseTimelineGroup[];
  /** Narrative chapters for the Ribbon and chronological reports. */
  chapters?: CaseChapter[];
  settings?: {
    ocrLanguage?: string;
    simpleMode?: boolean;
    uiScale?: number;
  };
  /** Court/regional formatting preferences used by report exports. */
  reportProfile?: ReportProfile;
}

export interface CourtroomLiveState {
  isPresenting: boolean;
  isBlackout: boolean;
  activeMomentId: string | null;
  currentPage: number;
  videoTimestampMs: number;
  isVideoPlaying: boolean;
  popoutBox: NormalizedBox | null;
  laserPoint: { x: number; y: number } | null;
  liveInkStrokes: Array<{ color: string; points: Array<{ x: number; y: number }> }>;
  /* v2 presentation state */
  layout?: PresentationLayout;
  /** Restrict presentation/stepping to this named timeline (null = all evidence). */
  timelineId?: string | null;
  secondaryMomentId?: string | null;
  secondaryPage?: number;
  transcriptId?: string | null;
  activeClip?: { startMs: number; endMs: number } | null;
  showAnnotations?: boolean;
  overlayTitle?: boolean;
  overlayTitleText?: string;
  spotlight?: { x: number; y: number; radius: number } | null;
  magnifier?: { x: number; y: number; scale: number } | null;
  laserTrail?: Array<{ x: number; y: number }>;
  whiteboard?: boolean;
  timer?: {
    visible: boolean;
    running: boolean;
    elapsedMs: number;
    mode: "countup" | "countdown";
    durationMs?: number;
  } | null;
}

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

/* ------------------------------------------------------------------ */
/* Collaboration                                                       */
/* ------------------------------------------------------------------ */

export type MemberRole = "owner" | "editor" | "viewer";

export interface CaseMember {
  editorId: string;
  name: string;
  role: MemberRole;
  addedAt?: string;
}

export interface CaseRoles {
  version: "1.0";
  ownerId: string;
  members: CaseMember[];
}

export interface PresenceInfo {
  editorId: string;
  editorName: string;
  /** Unix epoch milliseconds of the last heartbeat. */
  lastSeenMs: number;
  activeMomentId?: string | null;
  isPresenting?: boolean;
}

export interface ConflictInfo {
  momentId: string;
  exhibitNumber: string;
  title: string;
  /** "modified" | "deleted" | "caseTitle" */
  kind: string;
  /** JSON string of the local version ("" when local deleted it). */
  localJson: string;
  /** JSON string of the remote version ("" when remote deleted it). */
  remoteJson: string;
}

export interface MergeResult {
  /** Pretty JSON of the merged case document (also written when written=true). */
  json: string;
  /** Count of remote changes folded into the merge. */
  mergedFromRemote: number;
  /** Count of local changes written back. */
  localChanges: number;
  conflicts: ConflictInfo[];
  /** True when save_case_merged wrote the document, false for read-only merges. */
  written: boolean;
  /** Role of the requesting editor in the case ("owner" | "editor" | "viewer"). */
  role: string;
}

/** Local editor identity, persisted in localStorage. */
export interface EditorProfile {
  id: string;
  name: string;
}

/* ------------------------------------------------------------------ */
/* Document import / OCR                                               */
/* ------------------------------------------------------------------ */

export interface DocCandidate {
  relativePath: string;
  fileName: string;
  /** "pdf" | "image" */
  fileType: string;
  sizeBytes: number;
  /** Extracted PDF text layer, when the document has one. */
  text: string | null;
  needsOcr: boolean;
  pageCount: number;
}

export interface DraftInput {
  relativePath: string;
  fileName: string;
  fileType: string;
  text: string;
  ocrUsed: boolean;
}

export interface DraftMoment {
  id: string;
  relativePath: string;
  fileName: string;
  fileType: string;
  exhibitNumber: string;
  /** YYYY-MM-DD, or "" when no date was found. */
  date: string;
  dateConfidence: number;
  title: string;
  summary: string;
  docType: string;
  confidence: number;
  ocrUsed: boolean;
  excerpt: string;
}

/* ------------------------------------------------------------------ */
/* v2 reports / history / remote / activity                            */
/* ------------------------------------------------------------------ */

export interface HistorySnapshot {
  name: string;
  bytes: number;
  modifiedMs: number;
  savedAt?: string;
}

export interface ActivityEntry {
  id: string;
  at: string;
  editorId: string;
  editorName: string;
  action: string;
  detail?: string;
  target?: string;
}

export interface RemoteInfo {
  url: string;
  token: string;
  port: number;
}

export interface AiSettings {
  endpoint: string;
  apiKey: string;
  model: string;
}
