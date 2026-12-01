# LexChrono — Microsoft Store listing copy

Use this copy in Partner Center and on `tcpcore.org/lexchrono`.

## Product name

**LexChrono**

## Short description (≤100 characters)

Courtroom chronology, forensic evidence dates and confident exhibit presentation.

## Full description

LexChrono turns a case folder into a court-ready chronology.

Built for legal teams, LexChrono reads the evidence already in your folder, audits the dates behind every document, and builds the timelines you need for trial. It runs offline: case documents, OCR text, notes and timelines stay in the folder you choose.

**See the evidence, not just a list of files**
Browse the real folder tree. Select any document to see its extracted PDF/XMP/EXIF metadata, raw dates, OCR candidates and forensic anomalies inline, alongside the editable exhibit details.

**Dates you can defend**
LexChrono ranks every date candidate by reliability: manual override, email Date header, EXIF DateTimeOriginal, agreeing PDF raw CreationDate + XMP, OCR near a date label, filename, then file-modified time. When PDF metadata disagrees or shows revision/malformed-date signs, the document/OCR date is preferred. Every result shows its source and confidence.

**Build the timeline that matters**
Create named timelines for a witness, a disputed issue, the defence case or the key events the jury must see. Choose any timeline in the presenter and the stage, next/previous and exhibit jump all follow that subset.

**Read time five ways**
Vertical, horizontal, log, River and Ribbon views. Mark key events, filter by date issues, tags, source and period, and open any card to annotate the actual exhibit.

**Present with confidence**
Extend to a projector or TV, screen-blank instantly, page through PDFs, annotate, and use the deliberately huge red Exit button when the presentation is over.

**Private by architecture**
No LexChrono account. No analytics. No case-content upload. Optional AI Assist, if enabled, goes directly to the endpoint you configure. Work locally or on a shared network drive.

**Also included**
- Forensic metadata audit and printable reports
- Case bundles, history and conflict-preserving shared-folder editing
- Transcripts with page/line designations
- Encrypted private notes
- Offline fallback export
- Windows 10/11 x64 and macOS Intel/Apple Silicon builds

LexChrono is in active development. Features and availability may change before general release.

## Category

- Primary: **Business**
- Subcategory: **Legal + HR**
- Secondary: **Productivity**

## Support and privacy

- Product page: `https://tcpcore.org/lexchrono/`
- Privacy policy: `https://tcpcore.org/lexchrono/privacy/`
- Support: `hello@tcpcore.org`
- Publisher: Trillion Capital Partners Inc.
- Copyright: © 2026 Trillion Capital Partners Inc.

## Screenshot suggestions (four minimum)

1. Timeline — Ribbon or River with custom timeline selector and key-event stars.
2. Documents — folder tree on the left, extracted PDF/date details on the right.
3. Date audit — forensic anomalies and the confidence ladder for one document.
4. Present — transport bar with the giant red Exit and selected timeline.
5. Optional: custom timeline builder with witness/tag filters.
6. Optional: Help & How-to page showing the annotated snapshots.

Capture at 1920×1080 or 1366×768. Avoid real client data; use a synthetic demo case.

## Age rating / declarations

- Not directed to children; legal-professional productivity tool.
- No advertising, no in-app purchases, no user accounts.
- No telemetry or case-content collection.
- Optional user-configured AI Assist (external endpoint).
- Full-trust desktop package (`runFullTrust`) required for user-selected case folders, OCR, PDF rendering and second-display presentation.

## Deployment notes

The static pages live at:

```text
store/tcpcore/lexchrono/index.html
store/tcpcore/lexchrono/privacy/index.html
store/tcpcore/lexchrono/assets/lexchrono-icon.png
store/tcpcore/lexchrono/assets/lexchrono-icon-256.png
```

Upload the `lexchrono` folder to the TCPcore web root so the URLs resolve as:

- `https://tcpcore.org/lexchrono/`
- `https://tcpcore.org/lexchrono/privacy/`

Then use the privacy URL in Partner Center → Properties → Privacy policy URL.
