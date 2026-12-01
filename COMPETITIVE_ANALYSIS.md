# LexChrono 1.3 — Competitive Gap Analysis

**Prepared:** 2026-11-18 (vendor pages accessed this date)
**Question:** Which features do existing courtroom-presentation / chronology products have that
LexChrono does not?
**Method:** review of vendor product pages and vendor help documentation (links in §9), plus one 2026
industry article on AI in trial presentation. This is a **documented-claims review**, not hands-on
testing of each competitor. "All options on the market" is not literally enumerable; the products
below are the major commercial products in the category plus the closest chronology tools and the
adjacent AI/services layer.

---

## 1. Executive summary — the biggest gaps

LexChrono is a focused, local-first courtroom **chronology + exhibit presentation** tool. It is
strong on offline operation, simple case folders, a rehearsal preview, encrypted private notes and
conflict-preserving shared-folder collaboration. Against the mature commercial suites it is missing
these categories, roughly in order of courtroom impact:

| # | Missing capability category | Who demonstrates it | Why it matters |
|---|---|---|---|
| 1 | **Evidence library, tagging and full-text search over the whole case** (not just timeline entries) | ExhibitView "e-Search", TrialDirector EVIDENCE explorers, OnCue reductive search, DocReviewPad | In a real case the chronology is a fraction of the documents; counsel needs to find and present anything in seconds |
| 2 | **Deposition transcript + synchronized video workflow** (page/line import, designations, clips, playlists, impeachment reports) | TrialDirector (DVT/clips/designations), OnCue, TranscriptPad, Sanction, ExhibitView | This is a core part of most trials and completely absent from LexChrono |
| 3 | **Rich in-court annotation and saved callouts** (highlight/underline/redact, text boxes, arrows, spotlight, magnifier, whiteboard, laser trail, saved/exported annotations) | TrialPad, ExhibitView, TrialDirector, TranscriptPad | LexChrono has ephemeral pen strokes and a laser dot only; nothing persists or exports |
| 4 | **Multi-document presentation: side-by-side exhibits, exhibit + transcript, saved presentation "stages" / layouts** | ExhibitView, TrialPad, TrialDirector ("save stage", snapshots), OnCue workspaces | Side-by-side comparison is one of the most-used courtroom techniques |
| 5 | **Presenter notes / script visible to the operator during presentation** | TrialPad ("presenter notes stay visible"), TrialDirector presentation zones | LexChrono's private notes are encrypted and effectively hidden in presentation mode; no speaker notes |
| 6 | **Exhibit workflow: numbering/renumbering, admission tracking, exhibit stamps/Bates, presentation logs/reports, print or juror exhibit packets** | TrialPad (admitted-exhibit tracking, reports/logs), TrialDirector (Admit Exhibits, workbooks), ExhibitView, ExhibitsPad | Courtroom admin and post-day records; LexChrono has no exhibit status or reports |
| 7 | **Video editing/transcoding and clip export** (trim objections, playback speed, scrolling transcript, link documents, export matching playback) | OnCue (video editor/exports), TranscriptPad, Sanction, TrialDirector | LexChrono can play a video file, but cannot prepare or export deposition clips |
| 8 | **Companion tablet / wireless presenter and remote presentation** | TrialPad (iPad/Mac, wireless, "in court or remote"), iTrial, ExhibitsPad | Attorneys want to walk the well with a tablet; LexChrono is desktop-window only |
| 9 | **Multi-display / on-air control** (on-air mode, independent display routing, mirror mode, matrix-switcher-like control) | OnCue, TrialDirector | LexChrono has one stage window + one preview; no per-display routing or on-air/mirror semantics |
| 10 | **Cloud/team collaboration depth**: accounts/team licensing, item-level shared case with notifications, audit/presentation logs, MDM/centralized deployment | TrialDirector Data Sync (shared case + offline re-sync + bell notifications), LIT SUITE Teams (central licensing, MDM), CaseMap Cloud (cloud sharing) | LexChrono's folder merge is clever but file-level; no account system, audit trail, or fleet management |
| 11 | **AI-assisted preparation**: deposition summaries/queries with page-line citations, medical-record chronology extraction, contradiction/admission spotting, AI-drafted timelines/demonstratives | Lexitas Deposition Insights / Record Insights (2026 article), Epiq AI; category-wide trend | LexChrono's "AI" is heuristic OCR drafting only |
| 12 | **Case/issue/fact modeling and multiple timeline views** (people, issues, tags, layers, scenes, zoomable ranges, automated timeline from facts) | TimelinePad, CaseMap Cloud (fact management + automated timeline + Shepard's) | LexChrono's timeline is a flat list of moments with a sticker colour |
| 13 | **Reports/exports beyond PDF**: formatted chronology report, Word/PPT/HTML, presentation logs, exhibit lists | Timeline Maker Pro, TrialDirector reports, TrialPad reports | LexChrono exports a fallback PDF and a `.zip` bundle only |
| 14 | **Presentation chrome**: timer/clock, lower-thirds/exhibit title treatments, transitions, jury-instruction/verdict-form screens | Common in trial presentation setups / competitors' presentation themes | Small but visible courtroom polish; absent |
| 15 | **Hardware/peripheral integration**: barcode scanner exhibit lookup, document camera/ELMO, matrix switchers, confidence monitors | TrialDirector (barcode loading), courtroom-AV ecosystem | LexChrono relies on display windows only |
| 16 | **Enterprise/packaging**: code signing + notarization, auto-update, support/training, trial/evaluation licensing, procurement-ready EULA/invoicing | LIT SUITE Teams, ExhibitView/TrialDirector enterprise | LexChrono is an unsigned binary with no update/support channel |

---

## 2. Products reviewed

| Product | Form factor / model | Documented focus / notable strengths |
|---|---|---|
| **TrialPad (LIT SUITE)** | iPad + Mac; subscription ($50/mo annual solo; team pricing custom) | Attorney-operated wireless presentation, presenter notes, live highlights/zoom, side-by-side, laser trail/whiteboard, camera capture, admitted-exhibit tracking, reports/logs; companion apps TranscriptPad, DocReviewPad, TimelinePad, ExhibitsPad |
| **ExhibitView Trial Presenter + iTrial** | Windows PC prep + iPad presentation; $599 perpetual (iTrial $99.99 standalone) | Hot Docs/witness folders, exhibit library, single-click present, live annotation, synchronized video depositions, side-by-side, keyboard shortcuts, web-page capture, "e-Search" over thousands of documents with reports; hybrid export to iPad |
| **OnCue** | Desktop trial presentation (consultant-built) | On-air mode, independent display control, unlimited workspace layouts, rename/resolution/reductive search, designation dashboard, video editor + exports, AV clip editing, durations/page counts/annotation activity |
| **TrialDirector 360 (IPRO)** | Enterprise Windows suite (EVIDENCE + Presentation), custom pricing | Workbooks/explorers, issues, designations, clips, playlists, reports, transcripts/DVT, presentation zones, preview, mirror mode, snapshots/save stages, barcode loading, command scripts, live exhibit admission; **Data Sync** shared case with offline re-sync and notifications |
| **Sanction (LexisNexis)** | Enterprise Windows trial presentation | Multiple backups, duplicate-import detection, Case Editor find/replace, Transcript Manager, synchronized text/video, export of exhibits/clips/playlists |
| **TimelinePad (LIT SUITE)** | iPad/Mac; part of LIT SUITE | Tags/scenes/layers, zoomable date ranges, spreadsheets/drag-drop import, evidence attached to events, people/issues/facts/icons/colour relationships, interactive timeline presentation |
| **TranscriptPad (LIT SUITE)** | iPad/Mac; part of LIT SUITE | Transcript annotations/redaction, designations + issue codes, page-line Q&A capture, auto-scroll, read-aloud, synced deposition video, summaries/impeachment reports/testimony slides, handoff to TrialPad |
| **ExhibitsPad (LIT SUITE)** | iPad (juror-facing) | Enumerated exhibit distribution, instant number/name lookup, page navigation, annotation snapshots, USB loading, Guided Access locking, identical sets on multiple iPads |
| **CaseMap Cloud (LexisNexis)** | Cloud case analysis/fact management | Fact management, **automated timeline**, cloud dashboard, Shepard's citations, secure sharing |
| **Timeline Maker Pro** | Windows desktop, perpetual licence | One-click charts/themes, external links, category colours, import/export, notes, multiple charts, custom fields, spell-check, print any size, JPG/PNG/PDF/HTML export, presentation mode, PowerPoint integration, "Package for Sharing" zip, chronology report |
| **AI/services layer (Lexitas et al., 2026)** | Services/platforms around trial prep | AI deposition summaries/queries with page-line citations, contradiction/key-admission identification, AI medical-record chronology (Record Insights), AI-assisted draft timelines/demonstratives — with verification/confidentiality caveats |

Also in the broader "similar option" space: Nextpoint (cloud case building/trial prep), Epiq
(discovery/trial-services + AI), PowerPoint/Keynote used as ad-hoc demonstrative decks, and trial
consultants/hot-seat services. They compete for the same job even where they are not direct
software substitutes.

---

## 3. What LexChrono already has (baseline for the gap list)

Case folder (`timeline.lex.json` + exhibits), vertical/horizontal chronology, OCR document import
with heuristic draft moments, date/exhibit/title/summary extraction, browser-style presenter stage
on a chosen monitor, rehearsal Preview window with ghost chronology and click-to-expand, blackout,
pop-out crop, pen ink, laser dot, PDF page nav, exhibit jump, basic video play/pause sync,
encrypted private notes, fallback PDF, case bundle zip, 25-snapshot history, atomic saves, folder
watcher + 2 s polling, three-way merge with conflict sidecars + resolution dialog, presence
heartbeats, local owner/editor/viewer roles, explicit Save and status, undo, offline operation, no
subscription.

---

## 4. Detailed gaps by category

### 4.1 Evidence organization and search

**Competitors have:**
- A case-wide **document/exhibit library** with thumbnails or lists, not just timeline cards —
  ExhibitView's "exhibit library … thumbnail or list view", TrialDirector's Documents/Workbooks
  explorers, ExhibitsPad's flat exhibit-first organisation.
- **Hot Docs / witness folders** and "workbooks" to group exhibits for a witness or issue —
  ExhibitView, TrialDirector.
- **Tags, custom issue codes, page-level coding** — LIT SUITE DocReviewPad ("assign tags and custom
  issue codes to pages or entire documents"), TrialDirector Issues/Designations.
- **Full-text / reductive search** across documents and transcripts — ExhibitView e-Search,
  OnCue reductive search, TranscriptPad search, TrialDirector explorers.
- **Duplicate detection, naming-conflict resolution and bulk renaming** — OnCue, Sanction.
- **Bates/exhibit stamping and exhibit numbering/renumbering** — ExhibitView workflow/staff prep,
  ExhibitsPad enumerated exhibits, TrialDirector exhibit labels.
- **Camera capture** into the case (TrialPad) and **web-page capture** (ExhibitView).

**LexChrono:** only the timeline moments and files referenced by them; no document library, tags,
search, exhibit numbering administration, or metadata. This is the single largest functional gap.

### 4.2 Transcripts, depositions and video

**Competitors have:**
- Import of **deposition transcripts** with page/line, designations and issue codes — TrialDirector
  Transcripts/Designations, TranscriptPad, Sanction Transcript Manager.
- **Synchronized video transcripts (DVT)** with searchable text and video playback — TrialDirector,
  ExhibitView, Sanction, TranscriptPad, OnCue.
- **Clip creation/playlists** and a **designation dashboard** (elapsed/remaining/next) — TrialDirector
  Clips/Playlists, OnCue, Sanction.
- **Video editing**: remove objections/dead air, edit scrolling transcript text, link documents to
  video, waveform, hotkeys — OnCue; playback-speed editing and source preservation; exports that
  match playback.
- **Impeachment/testimony reports and slides** — TranscriptPad.
- **Automatic scrolling / read-aloud / typography controls** for transcript review — TranscriptPad.

**LexChrono:** can play one video exhibit with time/play-state sync, but has no transcripts, no page/
line mapping, no designations, no clips/playlists, no video editing or export. This is the second
largest gap and is core to many trials.

### 4.3 In-court presentation and annotation

**Competitors have:**
- **Side-by-side comparison** of two exhibits — ExhibitView, TrialPad.
- **Rich saved annotations**: highlight, underline, draw, text boxes, callouts, arrows, redaction —
  TrialPad, ExhibitView, TrialDirector (annotations and callouts in documents/transcripts/video),
  TranscriptPad.
- **Presentation tools**: laser trail, whiteboard, spotlight/magnifier, touch annotation — TrialPad;
  on-air mode, independent display control, presentation zones, snapshots, save/load stages —
  TrialDirector/OnCue.
- **Presenter notes visible during presentation** — TrialPad explicitly keeps presenter notes on
  screen while the jury sees the exhibit.
- **Presentation logs/reports, admitted-exhibit tracking, durations/page counts/annotation activity**
  — TrialPad, TrialDirector, OnCue.
- **Timers, lower-thirds/title treatments, transitions, jury-instruction/verdict screens** — common
  in mature setups; TrialDirector themes/zones, presentation themes.
- **Barcode/script/hotkey-driven loading and command lists** — TrialDirector; custom hotkeys —
  ExhibitView/OnCue.

**LexChrono:** stage + preview, blackout, one popout crop, ephemeral pen ink, laser dot, page nav,
exhibit jump and fixed keyboard shortcuts. It lacks side-by-side, saved/exported annotations, text/
shapes/redaction, presenter notes, admitted-exhibit status, presentation reports/logs, timers, and
custom scripting.

### 4.4 Multi-display, devices and remote

**Competitors have:**
- **iPad/tablet presentation** (TrialPad, iTrial) with wireless freedom; **juror iPads** with locked
  exhibit sets (ExhibitsPad).
- **On-air mode / independent display control / mirror mode** — OnCue, TrialDirector; multiple
  monitors with per-display content.
- **Remote presentation** support — TrialPad markets "in court or remote"; Lexitas/LegalView remote
  proceedings; remote depositions.
- **Camera/document-camera capture** — TrialPad camera capture; courtroom ELMO/document cameras are
  a standard peripheral in the ecosystem.

**LexChrono:** desktop control window + one jury stage window (plus a rehearsal preview). No tablet
companion, no remote/network display, no per-display matrix routing, no camera/web capture.

### 4.5 Collaboration, accounts and audit

**Competitors have:**
- **Shared case databases with invited team members**, item-level editing, **notifications** and
  offline re-sync — TrialDirector Data Sync (lock-free editing; bell notification; 20-second sync;
  offline "bring data local"; last-writer-wins on the same item).
- **Team licensing / central administration / MDM-ready deployment** — LIT SUITE Teams.
- **Cloud case analysis and sharing** — CaseMap Cloud ("organize, analyze and share case information
  in a secure environment").
- **Presentation logs/reports** and (in enterprise e-discovery suites) audit trails.
- **Annotation/issue sharing and comments** across the team — TranscriptPad/DocReviewPad/TrialDirector
  workbooks.

**LexChrono:** folder-level three-way merge with conflict sidecars, 5-second presence heartbeat, and
local owner/editor/viewer roles. It does not have accounts/passwords, server-side sharing, item-level
sync notifications, centralized licensing, audit/activity logs, or shared comments. Notably, its
conflict-preserving merge is *more conservative* than TrialDirector Data Sync's documented
last-writer-wins behavior on the same item.

### 4.6 Case/chronology modeling and reports

**Competitors have:**
- **Fact/issue/people modeling** and multiple views/layers/scenes/tags — TimelinePad; fact management
  + **automated timeline** + Shepard's citations — CaseMap Cloud.
- **Attach multiple documents/evidence to a timeline event**, model relationships, zoomable date
  ranges, build from spreadsheets/drag-drop — TimelinePad; Timeline Maker Pro themes, links, custom
  fields, multiple charts, spell-check, PowerPoint export, "Package for Sharing", chronology report.
- **Formatted report exports**: chronology reports, exhibit lists, testimony/impeachment reports,
  presentation logs — Timeline Maker Pro, TranscriptPad, TrialPad, TrialDirector.

**LexChrono:** a flat moment list (date, exhibit number/title, one file, sticker, summary), two
layouts, a fallback PDF and a case bundle `.zip`. No people/issues/tags/layers, no multiple evidence
items per event, no multiple views, no formatted chronology/Word/PPT/report export.

### 4.7 AI-assisted preparation

**2026 state of the art (Lexitas article):**
- AI **deposition summaries and cross-deposition queries** with page-line citations, contradiction
  and key-admission spotting.
- AI **medical-record chronology** extraction (Record Insights).
- AI-generated **draft chronologies/demonstratives** as working drafts that humans verify.
- Strong emphasis on **source traceability, confidentiality and human verification** (ABA Formal
  Opinion 512, FRE 107/901 context).

**LexChrono:** offline OCR + deterministic heuristics (dates, exhibit number, title, summary,
doc-type/confidence). No learned summarization, semantic search, contradiction detection, or cited
AI answers. This is a legitimate gap if positioned as an AI-assisted product; it is also the area
with the highest verification/confidentiality risk, so it should stay local/optional.

### 4.8 Packaging, deployment and support

**Competitors have:** signed/notarized installers; trials and evaluation licences; per-seat/team
subscriptions or perpetual licences with invoicing/POs; MDM/central licence management; onboarding,
training and active-trial support; enterprise EULA/procurement; app-store distribution; Windows +
iPad (and Mac for LIT SUITE) coverage.

**LexChrono:** unsigned macOS/Windows builds, no auto-update, no licensing/payments, no support or
training, no MDM/enterprise rollout tooling. Functionally fine for an internal tool; a blocker for
commercial distribution.

### 4.9 Courtroom hardware and integration ecosystem

**Competitors have:** barcode scanners for exhibit lookup (TrialDirector), document cameras / ELMO,
matrix switchers and confidence monitors (OnCue's independent display control, TrialDirector
presentation zones), e-discovery/case-management integrations (TrialDirector Data Sync with
CaseMap/ecosystem; Lexitas/LexisNexis integrations), remote-proceedings platforms.

**LexChrono:** local display windows only; no peripheral/hardware integration and no import/export
connectors to case-management or e-discovery systems.

### 4.10 Smaller but noticeable gaps

- No **multi-case dashboard / recent cases** (opens one folder at a time).
- No **formatted exhibit headers/lower-thirds** on the stage (only a plain top-left title bar).
- No **timer/clock/countdown** or **jury-instruction/verdict-form** screens.
- No **presentation-history/undo** at the stage level (no "go back to what the jury saw 30 seconds
  ago").
- No **saved/exported annotation layer** or annotation report.
- No **redaction-for-display** tool.
- No **multi-language UI/OCR language selection** (uses OS OCR defaults).
- No **accessibility controls** (font scaling/high contrast for display chrome).
- No **session-level crash recovery UI** — `.lex_history/` snapshots exist, but there is no
  "restore a previous version" dialog or automatic recovery prompt.
- No **customizable hotkeys/scripts**, no **barcode input**.
- No **media transcoding/format normalisation** — playback relies on the platform webview codecs.
- No **support for multiple evidence files per moment** or attaching a transcript/video to the same
  event.
- No **exhibit list import** from a court exhibit list; numbering is manual text.

---

## 5. Where LexChrono is ahead / differentiated

Useful to keep in the story; the competitor gap list above is not the whole comparison.

- **Local-first, open, inspectable case format** (`timeline.lex.json` + files in a normal folder).
  No proprietary database, no vendor lock-in, cloud entirely optional.
- **No subscription / no account required**; offline by design (including OCR). Competitors are
  subscription (TrialPad $50/mo), perpetual+peripheral (ExhibitView/iTrial), or enterprise-licensed.
- **macOS + Windows native desktop** in one codebase; several competitors are Windows-only
  (OnCue/TrialDirector/Sanction/Timeline Maker) or Apple-only (TrialPad/LIT SUITE/ExhibitsPad).
- **Rehearsal-aware preview with ghost chronology and click-to-expand** — a polished "see exactly
  what the jury sees before you present" workflow (competitors have preview/mirror modes and save
  stages, but this chronology-background/rehearsal presentation is a distinctive UX).
- **Conflict-preserving folder merge** with sidecar copies and a resolution UI, better data safety
  than the documented last-writer-wins "same item" behavior of TrialDirector Data Sync (though far
  less granular/team-oriented).
- **Encrypted private notes** with Argon2id/AES-GCM as part of the case file; none of the reviewed
  product pages advertise an equivalent for bench-side personal notes.
- **Free/open development foundation** — easier to extend for a specific firm's workflow than
  closed enterprise suites.
- **Very low setup overhead**: a case is a folder; no case database creation, dongle, or server.

---

## 6. Recommended roadmap (if closing gaps for a commercial release)

**P0 — needed to be credible in a real trial (largest value)**
1. **Evidence workspace**: import a folder/zip of documents into a case library; thumbnails/list;
   tags/issue codes; witness folders; full-text search across PDFs/images/OCR text; duplicate and
   missing-file checks. (Leverages existing OCR; biggest missing pillar.)
2. **Presentation essentials**: side-by-side of two exhibits; persistent annotations/callouts
   (highlight, pen, text, arrow, redaction) saved per exhibit/page and exportable; presenter notes
   visible on the control window; presentation log (what was shown, when); timer/clock.
3. **Exhibit administration**: exhibit list import, renumbering, exhibit stamps/Bates, admitted/
   offered status, exhibit-list PDF/print packet.
4. **Reliability/packaging**: signed & notarized builds, auto-update channel, restore-previous-version
   UI, trial/evaluation licensing, crash recovery prompt.

**P1 — high-value differentiators**
5. **Transcript/deposition module** (or deliberate integration/import path): page/line transcripts,
   designations, clips/playlists, synchronized video, impeachment report. This is a large build; if
   not built, partner/import with a transcript tool.
6. **Video preparation**: trim, playback speed, clip export matching playback, format normalisation.
7. **Multi-display/on-air** semantics: per-display routing, mirror/on-air toggle, confidence monitor
   behaviour, and a tablet remote/companion app (even a simple LAN remote for next/previous/blackout).
8. **Collaboration depth**: shared case server or a much richer file protocol (item-level sync,
   activity/audit log, comments), plus optional accounts/SSO and centralized licensing for firms.
9. **Reports/exports**: chronology report (PDF/Word/HTML), presentation log, exhibit list, prepared
   testimony slides; optional PowerPoint export.

**P2 — ecosystem/AI and polish**
10. **AI-assisted prep** (local/opt-in): cited deposition summaries, contradictions, medical-record
    chronology extraction, AI-drafted timeline suggestions. Keep source citations and verification
    prominent (see ABA 512 / FRE 107/901 context in the Lexitas article).
11. **Integrations**: case-management/e-discovery import-export, e-filing package formats,
    cloud-folder connectors (already folder-based), barcode scanner, document camera, matrix switcher.
12. **Case modeling**: people/issues/tags/layers, multiple views, automated timeline from fact lists
    (CaseMap/TimelinePad parity).
13. **UX polish**: lower-thirds/title treatments, transitions, jury-instruction/verdict screens,
    multi-language UI/OCR, accessibility settings, customizable hotkeys/scripts.
14. **Commercial packaging**: support/training, onboarding, per-seat/team licensing, MDM/enterprise
    deployment, procurement EULA.

---

## 7. Bottom line

- LexChrono currently competes well as a **lightweight, local-first chronology + exhibit presenter**
  with a strong rehearsal/preview workflow, offline OCR, encrypted notes and safe folder
  collaboration.
- Against TrialPad, ExhibitView, OnCue, TrialDirector, Sanction, TimelinePad/TranscriptPad,
  CaseMap Cloud and Timeline Maker Pro, the missing pillars are: **evidence library/search**,
  **transcripts/deposition video**, **rich saved annotations + side-by-side**, **presenter notes &
  presentation reports**, **exhibit administration**, **multi-device/remote/multi-display
  presentation**, **accounts/audit/enterprise deployment**, **video editing**, **formatted reports**
  and **AI-assisted preparation**.
- The fastest path to a court-credible v2 is: evidence workspace → presentation essentials
  (side-by-side, saved annotations, presenter notes, presentation log) → exhibit administration →
  signing/auto-update/restore UI. Transcript/video and AI are the big strategic builds; be explicit
  about whether they are in scope or a partner/integration play.

---

## 8. Caveats

- Competitor features are taken from **vendor marketing pages and help docs** (2026), not from
  hands-on trials; some capabilities may be module/edition-specific or newer than the public pages.
  Pricing can change; enterprise products do not publish prices.
- "All existing options" is not enumerable; this covers the major US-market trial-presentation
  products and the closest chronology tools, plus the AI/services layer. Open-source tools and
  bespoke firm workflows are not individually reviewed.
- Several features overlap with LexChrono's existing capabilities (e.g., TrialDirector has preview
  and save stages; TrialPad has wireless iPad control). The gap list focuses on those with no
  LexChrono equivalent or only a minimal analogue.
- AI features carry verification/confidentiality obligations; vendor claims there should not be
  treated as legal advice (see the Lexitas article's references to ABA Formal Opinion 512 and
  FRE 107/901).

---

## 9. Sources

**TrialPad / LIT SUITE**
- TrialPad product page — <https://www.litsoftware.com/trialpad>
- LIT SUITE pricing — <https://www.litsoftware.com/pricing>
- TimelinePad — <https://www.litsoftware.com/timelinepad>
- TranscriptPad — <https://www.litsoftware.com/transcriptpad>
- ExhibitsPad — <https://www.litsoftware.com/exhibitspad>

**ExhibitView / iTrial**
- ExhibitView Trial Presenter — <https://exhibitview.net/exhibitview-trial-presenter/>
- ExhibitView + iTrial comparison (2026) — <https://exhibitview.net/2026/10/05/why-the-combo-of-exhibitview-and-itrial-blows-the-competition-out-of-the-water/>

**OnCue**
- OnCue working page (features) — <https://www.oncuetech.com/ocworking>
- OnCue home — <https://www.oncuetech.com/>

**TrialDirector 360 (IPRO)**
- EVIDENCE overview — <https://my.ipro.com/help/trialdirector/content/trialdirector/F_Articles/Evidence/Working%20in%20Evidence/Overview_TrialDirector_EVIDENCE.htm>
- Presentation overview — <https://my.ipro.com/help/trialdirector/content/trialdirector/f_articles/PRESENT/Overview_Presentation.htm>
- Data Sync (shared case, offline re-sync, conflicts) — <https://my.ipro.com/help/TrialDirector/Content/TrialDirector/CaseManager/Overview_Datasync.htm>

**Sanction**
- What's New in Sanction 5 — <https://www.lexisnexis.com/Casemapsuitesupport/sanction/SN5/sn_whats_new.htm>

**CaseMap Cloud**
- CaseMap Cloud overview — <https://law.lexisnexis.com/casemap-cloud>

**Timeline Maker Pro**
- Feature overview — <https://timelinemaker.com/products/timeline-maker-pro/>

**AI in trial prep/presentation (2026)**
- Lexitas, "How AI Is Changing Trial Preparation and Presentation Technology" (Oct 7, 2026) — <https://www.lexitaslegal.com/resources/ai-trial-presentation-technology>
