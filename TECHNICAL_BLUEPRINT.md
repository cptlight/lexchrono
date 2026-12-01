# LexChrono 2.5.14 — Technical Blueprint and Full Audit

**Audit date:** 29 November 2026  
**Application version:** 2.5.14  
**Platforms:** macOS and Windows (Tauri 2 / MSIX)  
**Audit case used for screenshots:** `<case-folder>` — 3,306 moments, 3,924 library files, 1,511 indexed; plus a small demo case with 24 moments and 4 child timelines for the Ribbon templates.

This document maps the implementation, data flow, storage, page responsibilities, IPC surface and build system. It also lists the issues found during the audit. Screenshots are not included in the public source repository.

---

## 1. What LexChrono is

LexChrono is an offline-first courtroom chronology and exhibit-presentation desktop application.

The core loop is:

```text
Case folder
   ↓ scan
Evidence library (metadata + hashes)
   ↓ index/OCR
Searchable extracted text
   ↓ metadata + forensic dates
Timeline moments
   ↓ chapters + custom timelines + nested timelines
Chronology / Ribbon / presentation
   ↓
Reports, shared PDFs, bundles, jury stage, audience preview
```

Everything is local. A case is a normal folder. The application never requires a cloud account or a server. Optional network features are:

- OpenAlex research metadata lookup (Case Room / Evidence Requests)
- One-time download of the free local Qwen model
- Optional user-configured OpenAI-compatible AI endpoint
- Optional local-network phone remote (presentation only)
- No telemetry or analytics

---

## 2. Runtime topology

### 2.1 Three webviews

| Webview | Entry point | Purpose |
|---|---|---|
| **Main** | `src/main.tsx` → `App.tsx` | Full workspace: Home, Documents, Timeline, Autopilot, Case Room, Present, Reports, Team, Settings, Help |
| **Stage** | `src/stage.tsx` → `JuryStage.tsx` | Clean jury/projector display. No app chrome. Driven by events from the main window. |
| **Preview** | `src/preview.tsx` → `JuryStage.tsx` (`mode="preview"`) | Resizable rehearsal/audience window using exactly the same stage component. |

```text
┌──────────────────────────────────────────────────────────────┐
│                     Tauri application                        │
│                                                              │
│  ┌────────────────┐      Tauri IPC       ┌────────────────┐  │
│  │ Main webview   │ ◄──────────────────► │ Rust backend   │  │
│  │ React/Zustand  │                      │ 30+ modules    │  │
│  └───────┬────────┘                      └───────┬────────┘  │
│          │ events                              │ filesystem │
│          ▼                                     ▼            │
│  ┌────────────────┐                      ┌────────────────┐  │
│  │ Stage webview  │                      │ Case folder    │  │
│  │ JuryStage      │                      │ + hidden dirs  │  │
│  └────────────────┘                      └────────────────┘  │
│  ┌────────────────┐                                           │
│  │ Preview webview│  same JuryStage component                 │
│  └────────────────┘                                           │
│  ┌────────────────┐                                           │
│  │ Phone remote   │  tiny_http on LAN, token-protected        │
│  └────────────────┘                                           │
└──────────────────────────────────────────────────────────────┘
```

### 2.2 Frontend stack

- React 18.3
- TypeScript strict (`tsc --noEmit` in build)
- Vite 5
- Zustand 4.5 store
- Tailwind CSS 3.4
- jsPDF 2.5.2 for PDF exports
- pdfjs-dist 4.7.76 for rendering/auditing PDFs
- docx, pptxgenjs, xlsx, mammoth, postal-mime for document/report formats
- DOMPurify for safe HTML rendering
- Tauri API + dialog/fs plugins

### 2.3 Native stack

Rust 2021, Tauri 2, plus crates including:

- `serde` / `serde_json` — wire formats and case JSON
- `notify` — folder watcher
- `sha2` — file and merge hashing
- `pdf-extract` / PDF libraries — text extraction
- `reqwest` — model download and OpenAlex
- `sysinfo` — hardware/resource checking
- `tiny_http` — LAN phone remote
- `aes-gcm` / `argon2` — encrypted private notes
- `lopdf` / metadata/OCR helpers — forensic analysis
- `tauri-plugin-dialog`, `tauri-plugin-fs`

### 2.4 Tauri windows

Configured in `src-tauri/tauri.conf.json`:

```json
{
  "label": "main",
  "title": "LexChrono",
  "width": 1400,
  "height": 900,
  "resizable": true,
  "center": true
}
```

The stage and preview windows are created at runtime by `src-tauri/src/courtroom.rs`:

- `stage.html` → `JuryStage` in presentation mode
- `preview.html` → `JuryStage mode="preview"`

The stage is positioned on a selected monitor using `list_monitors`. The preview window is a resizable rehearsal surface.

### 2.5 Content security policy

The app uses a restrictive CSP:

```text
default-src 'self';
img-src 'self' asset: http://asset.localhost blob: data:;
media-src 'self' asset: http://asset.localhost blob:;
connect-src 'self' asset: http://asset.localhost ipc: http://ipc.localhost;
style-src 'self' 'unsafe-inline';
script-src 'self';
worker-src 'self' blob: asset: http://asset.localhost
```

Local case files are displayed through Tauri's asset protocol (`convertFileSrc`), not by serving the case folder over HTTP.

---

## 3. Source map

### 3.1 Frontend

| Path | Responsibility |
|---|---|
| `src/App.tsx` | Shell, page router, splash, profile/role/conflict dialogs, presentation setup |
| `src/store/useCaseStore.ts` | Single Zustand store: folder, case data, save/merge, undo, presence, courtroom, broadcast |
| `src/types/schema.ts` | All shared TypeScript contracts |
| `src/types/autopilot.ts` | Autopilot run/proposal contracts |
| `src/types/navigation.ts` | `PageId` and labels |
| `src/components/HomePage.tsx` | Case dashboard and entry points |
| `src/components/DocumentsPage.tsx` | Evidence library, scanning, indexing, metadata audit, search, library tree |
| `src/components/TimelineCanvas.tsx` | Timeline workspace, views, filters, moment editing, chapter manager, custom timelines |
| `src/components/TimelineReferenceViews.tsx` | River and Ribbon renderers; original parent Ribbon plus 8 child-timeline templates |
| `src/components/AutopilotPage.tsx` | Deterministic case preparation, focused timeline proposals, run history |
| `src/components/CaseRoomPage.tsx` | Five-agent review, local model, sources, evidence requests, actions |
| `src/components/CourtroomRemote.tsx` | Presenter control console for the stage |
| `src/components/JuryStage.tsx` | Audience/stage renderer |
| `src/components/ReportsPage.tsx` | Report standard, regional profile, destinations, exports |
| `src/components/TeamPage.tsx` | Profile, roles, presence, comments, activity |
| `src/components/SettingsPage.tsx` | Display, OCR, case folder, backups, local model, optional AI |
| `src/components/HelpPage.tsx` | In-app How-to and snapshots |
| `src/components/ShareTimelineModal.tsx` | Current-vs-exact selection, hash dedupe, PDF share |
| `src/components/ChapterManager.tsx` | Named chapters, colour/order, moment assignment |
| `src/components/TimelineGroupBuilder.tsx` | Custom timeline builder, nested parent selection |
| `src/components/TimelineEvidenceModal.tsx` | Evidence modal from a timeline card |
| `src/utils/exporters.ts` | All PDF/DOCX/PPTX/XLSX exports, including shared timeline PDF |
| `src/utils/dedupeMoments.ts` | SHA-256 document identity and moment collapsing |
| `src/utils/timelines.ts` | Nested timeline traversal/effective IDs |
| `src/hooks/useDocumentTextSearch.ts` | Debounced full-text search IPC hook |
| `src/utils/evidenceDate.ts` | Date merge/sync rules |
| `src/utils/documentRender.ts` | PDF/image/text rendering helpers |

### 3.2 Rust backend

| Module | Responsibility |
|---|---|
| `main.rs` | Tauri builder, plugin setup, state, command registration, shutdown |
| `folder_sync.rs` | Load/init case, atomic save, backups, watcher, polling fallback |
| `merge.rs` | Three-way merge, conflict detection, role enforcement, tombstone handling |
| `backups.rs` | Snapshot `timeline.lex.json` into `.lex_history/`; cap at 25 |
| `history.rs` | List/read/restore snapshots |
| `presence.rs` | Roles, identity, presence files |
| `activity.rs` | Append-only `.lex_activity.jsonl`, capped |
| `bundle.rs` | Case bundle ZIP export |
| `ingest.rs` | Folder scanning, draft moments, transcript parsing |
| `library.rs` | Evidence library index, text index, extraction, search, OCR, timeline draft build |
| `evidence.rs` | PDF/image metadata, forensic audit, date candidates, anomalies |
| `date_guesser.rs` | Filename date inference |
| `ocr.rs` | Offline OCR (Windows OCR / platform paths) |
| `transcript.rs` | Transcript parsing/storage/loading |
| `courtroom.rs` | Monitor selection, stage/preview windows, event fan-out |
| `remote.rs` | Token-protected LAN phone remote |
| `agents.rs` | Autopilot run persistence |
| `ai.rs` | Optional OpenAI-compatible endpoint call |
| `local_model.rs` | Model catalog, recommendation, download, verification, start/stop |
| `caseroom_io.rs` | Approved external evidence import and duplicate hash gate |
| `research.rs` | OpenAlex search |
| `notes_crypto.rs` | AES-GCM encrypted private notes |
| `merge.rs` | Collaboration merge |
| `export_io.rs` | Safe text/binary export writes |

---

## 4. Page-by-page map

### 4.1 Welcome / no case

**Screenshot:** `screens/00-welcome.png`

- Branded Home with **Open Case Folder**.
- No case loaded. Most actions disabled.
- Sidebar is present so Help/Settings remain reachable.
- Last case is remembered in local storage but not auto-opened on launch.
- Opening a folder invokes `load_or_init_case`.

### 4.2 Home

**Screenshot:** `screens/01-home.png`

Data dependencies:

- `caseData.caseTitle`
- `caseData.moments`
- `caseData.library`
- `caseData.transcriptIndex`
- `caseData.presentationLog`
- `folderPath`
- `editor.name`, `myRole`

Actions:

- Change Folder
- Link to Documents / Timeline / Present / Reports / Team / Settings

Current loaded audit case showed:

```text
3,306 timeline moments
3,924 documents in library
0 transcripts
0 admitted exhibits
```

> The audit case is unusually large and includes many duplicate/near-duplicate document references. It is useful for stress testing but not representative of a normal case size.

### 4.3 Documents / Evidence Library

**Screenshot:** `screens/01-documents.png`

Primary data: `caseData.library` (`LibraryFile[]`), `caseData.moments`.

Major actions:

| Action | IPC | Result |
|---|---|---|
| Scan folder | `scan_library` | Adds/updates library metadata |
| Scan folder + subfolders | `scan_library` | Recursive inventory |
| Include every file type | `scan_library` option | Imports unusual files |
| Index all / Extract text | `extract_texts_batch` | `.lex_index/<sha>.txt` search cache |
| OCR images | `ocr_images_batch` | Offline OCR text |
| Analyze dates & metadata | `analyze_evidence` | Metadata, PDF audit, EXIF, date candidates, anomalies, red flags |
| Build timeline from everything | `build_timeline_drafts` | Draft `TimelineMoment[]` |
| Search all text | `search_library` | Multi-term/phrase/exclusion full-text hits |
| Add to timeline | store | Converts library entries into moments |
| Import exhibit list | client parsing | Matches CSV/TXT exhibits |
| Import transcript | `parse_transcript` / `save_transcript` | Transcript document |

Audit observations:

- Counts are clear, but the page is visually dense.
- 895 date red flags in the audit case; red-flag count is prominent.
- Full-text search now covers all extracted text, but only indexed documents are searchable.
- 1,511 of 3,924 files were indexed at audit time.

### 4.4 Timeline

**Screenshots:**

- `screens/01-timeline.png` — parent timeline selected, child tracks below
- `screens/01-timeline-templates.png`
- `screens/03-child-template-1.png` … `03-child-template-8.png`

Data dependencies:

- `caseData.moments`
- `caseData.library`
- `caseData.timelines`
- `caseData.chapters`
- `caseData.stages`
- filters, date issues, key events, custom timeline selection

Top-level controls:

- View tabs: Vertical, Horizontal, Log, River, Ribbon
- Timeline selector: All evidence / custom timeline
- Search (metadata + extracted text)
- Year filter
- Date issues
- Key events
- Style settings
- Filters & sort
- Build from Documents
- Add Moment
- Share section
- Chapters
- + Timeline / Edit

Views:

| View | Implementation |
|---|---|
| Vertical | Rail with `MomentCard` |
| Horizontal | Left-to-right cards |
| Log | Dense rows |
| River | `RiverReference` |
| Ribbon | Original card-column parent + 8 child templates |

Ribbon hierarchy:

```text
Parent Ribbon (original card-column)
   ↓
ChildTimelineTemplates
   ├── 1 Swimlanes
   ├── 2 Sections
   ├── 3 Filmstrip
   ├── 4 Accordion
   ├── 5 Columns
   ├── 6 Ledger
   ├── 7 Focus rail
   └── 8 Matrix
```

Child timelines shown are **direct children** of the selected parent. With “All evidence” selected, only top-level timelines are shown; child timelines appear after selecting their parent. This is a UX issue that needs correction or clearer affordance.

Chapters:

- Created from **Chapters**.
- Named, coloured, ordered, assigned moments.
- Used by the Ribbon grouping/legend.
- Persisted as `caseData.chapters`.

Nested timelines:

- `CaseTimelineGroup.parentId`.
- Selecting a parent includes its descendants for timeline membership (`effectiveTimelineMomentIds`).
- `timelineDepth` indents the selector.
- Cycles blocked in store.
- Deleting a parent detaches children.

Audit observations:

- The original parent Ribbon is restored.
- The eight child templates are testable.
- **Critical:** the parent Ribbon showed “8 moments” for a 24-moment demo case because document-level dedupe collapsed moments sharing the same file. Child tracks then showed 1 event instead of 3. This is a semantic bug for chronology, not just a count display issue.
- The Ribbon parent has a large visual gap when dates are sparse.
- Parent/child relationship is not obvious from the **All evidence** state.

### 4.5 Autopilot

**Screenshot:** `screens/01-autopilot.png`

- Deterministic inventory / read / audit / proposal pipeline.
- No external model.
- Focused timeline input: free-text focus, optional witness, optional date range.
- Full case pass / review queue / proposed timelines.
- Run history stored under `.lex_agents/runs/`.
- Nothing is added without approval.

IPC:

- `save_autopilot_run`
- `list_autopilot_runs`
- `delete_autopilot_run`
- `build_timeline_drafts`
- `analyze_evidence`
- `scan_library`
- `createCaseTimeline` through store when approved

Audit observation: the page reads more like a separate pipeline than part of the timeline workspace; the “Build focused timeline” action is disabled until a focus is entered.

### 4.6 Case Room

**Screenshot:** `screens/01-caseroom.png`

Five roles:

| Agent | Role |
|---|---|
| Lead Detective | Orchestration |
| Evidence Scout | Finds documents/passages |
| Chronologist | Builds sequence, flags dates |
| Case Theorist | Competes explanations; labels hypotheses |
| Verifier | Challenges claims, rejects unsupported facts |

Data/control:

- `.lex_agents/runs/`
- local model status/start/download
- indexed sources
- Evidence Requests tab
- action outputs: timeline, report, presentation, etc.

IPC:

- `local_model_status`, `local_model_select_model`, `local_model_download`, `local_model_start`, `local_model_stop`, `local_model_import`
- `caseroom_import_external`
- `research_search`
- `ai_generate` for optional external endpoint

Audit observation: local model state is clear; the room was empty until a focus and model start. Model download/resume/import is now present.

### 4.7 Present

**Screenshot:** `screens/01-present.png`

Presenter control console:

- Stage status / relaunch
- Current exhibit and page
- Exhibit list with search, date issues, key events
- Pointer/highlight/pen/magnifier/laser/redact tools
- Timer, presenter notes, evidence info
- Layout picker
- Share online
- Exit

Stage and preview are driven by `courtroom` state:

```text
CourtroomRemote (main)
   ↓ updateCourtroom / broadcast
Rust courtroom.rs
   ↓ events: courtroom-state-sync, case-data-sync, transcript-sync
JuryStage (stage or preview)
```

Audit observations:

- The audience preview captured during the audit was black because the demo case had placeholder PDFs with no renderable first page.
- Stage offline banner correctly appears when no external display is connected.
- The presenter page is visually dense but functional.

### 4.8 Reports & Exports

**Screenshot:** `screens/01-reports.png`

Profile fields:

- Regional preset
- Jurisdiction
- Court/tribunal
- Date style
- Exhibit label
- Confidentiality footer
- Prepared for

Destination modes:

- Reports folder in case
- Chosen folder
- Ask each time

Export families include:

- Chronology report
- Exhibit list
- Case summary slides
- Print packet
- Forensic audit
- Shared timeline PDF
- Case bundle ZIP
- Fallback deck
- DOCX/PPTX/XLSX variants

Audit observations:

- Reports page header shows **1,677 moments / 1,658 exhibits** while Home shows **3,306 moments** — dedupe differences.
- PDF heading/back-link fixes are in code but need re-export to verify the generated PDF.

### 4.9 Team

**Screenshot:** `screens/01-team.png`

- Profile name
- Roles: owner / editor / viewer
- Presence
- Comments on whole case or object
- Activity log
- Export CSV

Storage:

- `.lex_roles.json`
- `.lex_presence/`
- `.lex_activity.jsonl`

Audit observation: activity log showed repeated start/exit events from audit presentation tests; expected.

### 4.10 Settings

**Screenshot:** `screens/01-settings.png`

Sections:

- Display & accessibility: UI size, Simple Mode
- Document scanning/OCR language
- Case folder + change/copy
- Backups: case bundle, fallback PDF
- Local model: resource check, recommended model, download/import/start/stop
- Optional AI endpoint (off by default)
- Report destination/profile-related settings

Audit observation: local model recommends Qwen3 4B on the 32 GB audit machine; model is installed but not running.

### 4.11 Help

**Screenshot:** `screens/01-help.png`

- Always-visible contents menu
- Quick start
- Documents/folder tree
- Dates/OCR/forensic audit
- Timeline views/options
- Custom timelines/presenting
- Autopilot/focused timelines
- Case Room & local model
- Evidence & expert requests
- Share timeline section
- Present online
- Presenting & exit
- Transcripts/annotations
- Reports & bundles
- Team/shared folder
- Settings/display
- Troubleshooting

Audit observation: Help is available without a case and the main sidebar is present.

### 4.12 Audience preview window

**Screenshot:** `screens/04-audience-preview.png`

- Separate Tauri window (`preview.html`).
- Uses the same `JuryStage` component as the real stage.
- Black until a moment is selected/rendered.
- This audit capture is black because the demo case used placeholder PDFs.

The real **stage** window uses the same component and event stream; it was not separately captured because the test environment had no external display.

---

## 5. State and persistence

### 5.1 Zustand store

`useCaseStore` is the only shared case store. Major state:

```ts
folderPath, salt, caseData, baseJson, undoStack, canUndo
courtroom, stageConnected, previewConnected
editor, caseRoles, myRole, syncStatus, lastSavedAt, lastError
conflicts, presence
```

Important actions:

- `openFolder` → `load_or_init_case`, then `read_and_merge_case`
- `patchCase` → update local state, mark dirty, schedule save
- `save` → `save_case_merged` (three-way merge + backup)
- `saveMomentAnnotations`
- `syncTimelineDatesFromEvidence`
- `createCaseTimeline` / `updateCaseTimeline` / `deleteCaseTimeline`
- `startCourtroomMode` / `enterPresentation` / `exitCourtroomMode`
- `openPreview` / `closePreview`
- `broadcastCaseToStage`
- `initListeners`

### 5.2 Save pipeline

```text
UI edit
  ↓
patchCase (Zustand)
  ↓
persistCase (local JSON)
  ↓
save_case_merged
  ├── load current disk JSON
  ├── three-way merge with baseJson + localJson
  ├── conflict detection
  ├── role enforcement
  ├── snapshot .lex_history/timeline_*.json
  └── atomic write timeline.lex.json
  ↓
merged JSON returned
  ↓
Zustand baseJson/caseData updated
  ↓
broadcastCaseToStage
  ↓
disk watcher echo → external-timeline-updated
```

### 5.3 Case folder layout

```text
Case folder/
├── timeline.lex.json          # case document (moments, library, timelines, chapters, profile…)
├── .lex_history/              # up to 25 timeline snapshots
├── .lex_index/                # extracted text cache: <sha256(relativePath)>.txt
├── .lex_transcripts/          # transcript JSON documents
├── .lex_agents/               # Autopilot and Case Room runs
├── .lex_activity.jsonl        # append-only activity log (capped)
├── .lex_presence/             # presence records
├── .lex_roles.json            # case roles (when present)
├── Evidence Requests/         # approved external evidence imports
├── Reports/                   # generated reports (when destination = case folder)
├── backups/                   # bundle/backup output (when used)
└── evidence files/folders     # original case material, untouched
```

### 5.4 Identity and collaboration

- Local editor profile stored in `localStorage` (`lex_editor_profile`).
- Case roles stored in `.lex_roles.json`.
- Presence files polled every 5 seconds.
- Activity log append-only; capped.
- Merge is versioned/tombstoned; deleted moment IDs retained in `deletedMoments`.
- Conflict dialog lists conflicting moment fields; user chooses mine/theirs/both.

### 5.5 Folder watcher / sync

- `start_folder_watcher` uses `notify`.
- `poll_case_json_hash` provides a SHA-256 polling fallback.
- On external change, store calls `read_and_merge_case`.
- If remote changes or conflicts exist, store persists merged view and broadcasts to stage.

---

## 6. Data model

### 6.1 `CaseTimeline`

```ts
version: "1.2" | "1.3" | "2.0"
caseTitle: string
createdAt?, updatedAt?, updatedBy?
deletedMoments?: Record<string, string>
moments: TimelineMoment[]
library?: LibraryFile[]
transcriptIndex?: TranscriptMeta[]
issues?: CaseIssue[]
people?: CasePerson[]
comments?: CaseComment[]
stages?: SavedStage[]
presentationLog?: PresentationEvent[]
timelines?: CaseTimelineGroup[]
chapters?: CaseChapter[]
settings?: { ocrLanguage?, simpleMode?, uiScale? }
reportProfile?: ReportProfile
```

### 6.2 `TimelineMoment`

Key fields:

- identity: `id`, `exhibitNumber`, `filePath`, `fileType`
- chronology: `date`, `dateManual`
- presentation: `title`, `summary`, `sticker`, `featured`
- legal: `exhibitStatus`, `witness`, `tags`, `issueIds`
- evidence: `evidencePaths`, `annotations`, `highlights`
- notes: `privateNotesEnc`, `privateNotesIv`, `presenterNotes`
- collaboration: `updatedAt`, `updatedBy`

### 6.3 Dedupe rule

`dedupeDocumentMoments` groups by document identity. Current implementation uses SHA-256 for exact identity. It collapses moments attached to the same document. This is correct for hiding byte-identical duplicate files, but it also collapses **different events that cite the same document**.

Example from the audit demo:

```text
24 distinct dated events
8 underlying files
→ parent Ribbon displayed 8 moments
→ child tracks displayed 1 event each
```

This is a high-priority semantic issue: chronology events must remain distinct even when they share one source document. Byte-identical document copies should be collapsed; **distinct moments must not be**.

### 6.4 `CaseTimelineGroup`

```ts
id, name, description?, momentIds, color?
parentId?: string | null
createdAt?, updatedAt?
```

Nested timelines are organizational. Parent selection includes descendants.

### 6.5 `CaseChapter`

```ts
id, name, description?, color?, order, momentIds
createdAt?, updatedAt?
```

Chapters are narrative groupings; a moment may be in one chapter.

### 6.6 `CourtroomLiveState`

Presentation state includes:

- current moment/page
- layout (`single`, `split`, `transcript`)
- timeline scope (`timelineId`)
- annotations on/off
- overlay title
- spotlight/magnifier/laser trail
- whiteboard
- video clip/timestamp
- timer
- secondary moment/page
- transcript id

### 6.7 Reports

`ReportProfile`:

```ts
standard, jurisdiction, court, dateFormat, exhibitLabel,
confidentiality, preparedFor
```

`ReportDestination` controls:
- case Reports folder
- chosen folder
- ask each time

---

## 7. IPC command map

### Case lifecycle

- `load_or_init_case`
- `save_case_merged`
- `read_and_merge_case`
- `save_case_with_backup` (legacy/basic save)
- `poll_case_json_hash`
- `start_folder_watcher` / `stop_folder_watcher`
- `list_history` / `read_history` / `restore_history`

### Evidence

- `scan_library`
- `load_library_index`
- `save_library_index`
- `extract_pdf_text`
- `extract_document_text`
- `extract_texts_batch`
- `save_text_index` / `load_text_index`
- `search_library`
- `ocr_image_file` / `ocr_image_png`
- `ocr_images_batch`
- `analyze_evidence`
- `guess_date_from_file`
- `build_timeline_drafts`
- `scan_import_folder`
- `draft_moments`

### Transcripts

- `parse_transcript`
- `save_transcript`
- `load_transcript`
- `list_transcripts`
- `delete_transcript`

### Presentation

- `list_monitors`
- `launch_courtroom_stage`
- `close_courtroom_stage`
- `launch_preview_window`
- `close_preview_window`
- `broadcast_stage_state`
- `emit_full_case_to_stage`
- `emit_transcript_to_stage`
- `remote_start` / `remote_stop` / `remote_status`

### Collaboration

- `load_case_roles`
- `save_case_roles`
- `write_presence`
- `list_presence`
- `append_activity`
- `read_activity`
- `save_case_merged`
- `read_and_merge_case`

### Autopilot / Case Room

- `save_autopilot_run`
- `list_autopilot_runs`
- `delete_autopilot_run`
- `local_model_status`
- `local_model_select_model`
- `local_model_download`
- `local_model_start`
- `local_model_stop`
- `local_model_import`
- `caseroom_import_external`
- `research_search`
- `ai_generate`

### Export / security

- `save_export_text`
- `save_export_binary`
- `export_case_bundle`
- `encrypt_notes`
- `decrypt_notes`
- `new_salt`

---

## 8. Core workflows

### 8.1 Open case

```text
Home/Welcome → Open Case Folder
  → pick folder
  → load_or_init_case(folderPath)
      ├── read timeline.lex.json if present
      └── create default if absent
  → read_and_merge_case
  → start_folder_watcher
  → load roles/presence
  → Home dashboard
```

### 8.2 Scan and index

```text
Documents → Scan folder
  → scan_library
  → LibraryFile[]
  → Index all / Extract text
  → extract_texts_batch
  → .lex_index/<sha>.txt
  → search_library covers metadata + extracted text
```

### 8.3 Analyze dates

```text
Documents → Analyze dates & metadata
  → analyze_evidence for each file
  → PDF Info/EXIF/file timestamps
  → date candidates + confidence
  → anomalies / red flags
  → Timeline moments may sync dates unless dateManual
```

### 8.4 Build timeline

```text
Build from Documents / build_timeline_drafts
  → DraftMoment[]
  → addMomentsBulk
  → dedupe + exhibit numbering
  → Timeline views
```

### 8.5 Chapters and nested timelines

```text
Chapters → add/name/colour/order → assign moments
+ Timeline → name/description/select moments
          → choose parent timeline
          → nested timeline
Timeline selector → parent + children
Ribbon → original parent ribbon + 8 child templates
```

### 8.6 Case Room

```text
Case Room
  → check/download local model
  → choose focus
  → gatherSources via search_library
  → agents produce notes with citations
  → verifier audit
  → user inspects source / steers / pauses / stops
  → approved action (timeline/report/presentation)
```

### 8.7 Presentation

```text
Present / Present to Court
  → PresentationSetup
  → list_monitors
  → launch stage
  → JuryStage loads
  → stage-ready → store broadcasts case + state
  → Presenter controls
  → stage receives courtroom-state-sync
  → Exit → logPresentation + close stage
```

### 8.8 Reports

```text
Reports → report standard + destination
  → export family
  → jsPDF / docx / pptxgenjs / xlsx
  → save_export_text/binary
  → destination
```

---

## 9. Local model subsystem

- Catalog:
  - Qwen3 0.6B — compact
  - Qwen3 1.7B — balanced
  - Qwen3 4B Instruct 2507 — quality
- All Apache-2.0, quantised Q4_K_M.
- Runtime bundled in `resources/bin/{mac-x64,win-x64}`.
- Weights downloaded once into app-local storage:
  - macOS: app local data `local-model/`
  - Windows: app local data `local-model/`
- Resource check uses `sysinfo`: total/available RAM, CPU cores, free disk.
- Recommendation rules:
  - 0.6B when low memory/disk
  - 1.7B for typical laptops
  - 4B when enough available RAM/disk
- Download:
  - resumable via HTTP Range
  - SHA-256 verification
  - progress event `local-model-progress`
- Start:
  - `llama-server --model <file> --host 127.0.0.1 --port 39273 --ctx-size 8192 --threads 4`
- UI:
  - Case Room readiness/start/download
  - Settings resource manager
- Security:
  - local only; no case content leaves machine
  - model source is Hugging Face/Unsloth

---

## 10. Shared timeline PDF

`exportTimelineSharePdf` in `src/utils/exporters.ts`.

Pipeline:

```text
ShareTimelineModal
  → selected moments (hash-deduped)
  → exportTimelineSharePdf
  → cover page
  → linked timeline pages (view-specific layout)
  → one evidence page per moment
  → jsPDF links: card → evidence page; evidence → back to timeline page 2
```

Current fixes in 2.5.14:

- No top “LEXCHRONO · SHARED TIMELINE” eyebrow.
- Cover title is the shared timeline name (or “All evidence”).
- Timeline page heading uses shared timeline name.
- “Back to timeline” without page number.
- Evidence footer no longer says “Link: timeline page 2”.
- Page footer uses timeline title.

Known issue:

- The attached PDF supplied in the audit is from an older build and still contains the old headings; it must be regenerated from the app.
- The cover title may wrap to two lines; verify with long custom timeline names.

---

## 11. Build and release

### macOS

```bash
npm run build
npm run tauri build -- --bundles app
hdiutil create -volname LexChrono -srcfolder LexChrono.app -ov -format UDZO ...
```

### Windows

- Cross-build via Docker + `cargo xwin`
- Rust feature `custom-protocol` is required for production HTML loading
- Resources: `src-tauri/resources/bin/win-x64/*`
- MSIX created and signed with test certificate via `pymsix`
- Store restricted capability: `runFullTrust` is required.

Current artifacts:

```text
release/windows/LexChrono_2.5.14.0_x64.msix
release/windows/LexChrono_2.5.14_x64_portable.zip
release/macos/LexChrono_2.5.14_x64.dmg
release/macos/LexChrono_2.5.14_x64.app.zip
```

### Services/resources

- Model runtime is bundled; model weights are not.
- MSIX is self-signed with test certificate; not final Store certificate.
- No GitHub or Store upload performed.

---

## 12. Tests

Rust suite: **133 passed, 0 failed, 2 ignored** (last full run after model changes; timeline frontend changes do not alter Rust tests).

Areas covered include:

- case load/save/history
- folder sync cap
- merge/conflicts/tombstones
- roles/presence
- library scan/extraction/search
- date/evidence analysis
- OCR/transcript persistence
- notes encryption
- model recommendation/catalog
- bundle export
- remote token/whitelist
- activity cap

Not automated:

- full Tauri UI click-through
- macOS/Windows visual regression
- PDF visual regression
- external display/stage connection
- local model end-to-end download/inference on a clean machine
- accessibility audit

---

## 13. Audit findings and risks

### Critical

1. **Document-level dedupe collapses distinct moments.**
   - Demo: 24 events → 8 displayed.
   - Root cause: `dedupeDocumentMoments` collapses by document identity.
   - Impact: chronology events sharing one source file disappear from Ribbon/child timelines/reports.
   - Recommendation: dedupe **copies of the same event**, not all moments sharing a document. Introduce event identity (`moment.id` or equivalence key) and separate `documentKey` dedupe for evidence pages only.

2. **Child timelines are hidden in “All evidence.”**
   - Selecting All evidence shows top-level timelines only.
   - Users see “1 child timeline” even when four exist under a parent.
   - Recommendation: show parent timelines with their children by default, or add a “Child timelines” section/count under All evidence.

3. **Parent/child relationship is not obvious.**
   - Parent ribbon at top, child templates below.
   - User must select parent timeline to see children.
   - Recommendation: show a hierarchy chip/breadcrumb and expand/collapse control.

### High

4. **Toolbar density.**
   - Timeline has title, view tabs, timeline selector, search, year, date issues, key events, style, filters, build, add, share, chapters.
   - 1400×900 shows substantial crowding.
   - Recommendation: group secondary actions into a “More” menu; keep view tabs + search + primary add.

5. **Ribbon sparsity / empty space.**
   - Original parent Ribbon uses card columns; sparse date ranges create large empty bands.
   - Recommendation: optional proportional or compressed mode; already partly available in style settings.

6. **Deduplication counts are inconsistent across pages.**
   - Home: 3,306 moments.
   - Reports: 1,677 moments / 1,658 exhibits.
   - Sidebar timeline: 1,677.
   - Recommendation: state clearly “raw moments” vs “unique documents”; use one definition consistently.

7. **PDF regenerate/verification gap.**
   - Code fixes are present, but the old attached PDF still has the old text.
   - Recommendation: export a new PDF and visually verify headings/link annotations.

### Medium

8. **Huge-case performance.**
   - 3,306 moments / 3,924 files causes heavy pages and scroll; parent Ribbon initially shows only 200 due limit.
   - Recommendation: virtualize lists, lazy-load documents, add progress skeletons.

9. **Local model recommendation vs performance.**
   - 4B recommended on 32 GB machine, but CPU-only inference can be slow.
   - Recommendation: show expected latency tier and let user choose 1.7B for speed.

10. **Reports page uses a large single scroll surface.**
    - Important export buttons are below the fold.
    - Recommendation: sticky export action bar.

11. **No auto-reopen last case.**
    - Welcome is always shown at launch.
    - Recommendation: optional “Reopen last case” card.

12. **Audience/stage visual verification limited.**
    - Stage requires external display; audit preview was black due placeholder evidence.
    - Recommendation: add a “Test pattern / sample exhibit” mode for display setup.

---

## 14. Recommended next work (priority order)

1. Fix dedupe granularity:
   - separate document copy identity from event identity
   - preserve multiple moments on one file
   - add regression test with 24 events / 8 files
2. Fix child timeline discoverability:
   - show child counts under All evidence
   - add parent/child breadcrumb and expand/collapse
3. Choose one of the 8 child templates and simplify the rest behind an “experimental” setting.
4. Reduce Timeline toolbar to:
   - view tabs
   - timeline selector
   - search
   - Add / Build
   - overflow menu for style, filters, chapters, key events, date issues
5. Add visual regression tests for:
   - Ribbon parent
   - each child template
   - shared PDF cover/timeline/evidence pages
6. Add performance tests on a 3,000+ moment case.
7. Add PDF verification script that checks:
   - no old eyebrow text
   - title equals shared timeline name
   - back link has no page number
8. Audit accessibility and keyboard navigation.
