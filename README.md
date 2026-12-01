# LexChrono

**Courtroom chronology, evidence audit and exhibit presentation — local-first Tauri application.**

LexChrono helps legal teams turn a folder of evidence into a defensible chronology, a presentation-ready exhibit set, and an exportable court record. The case lives in a normal folder: no account, no server and no cloud database.

## Current capabilities

- **Evidence library** — scan local, shared or synced folders; hash files; detect duplicates; index text; OCR images.
- **Forensic date audit** — PDF metadata, XMP, EXIF, file-system timestamps and text dates with confidence flags.
- **Timeline** — vertical, horizontal, log, River and Ribbon views.
- **Spine & Branches Ribbon** — parent spine, chapter bands, connected child timelines, density/focus modes, period selection and period tagging.
- **Custom and nested timelines** — named subsets with a tree selector and breadcrumb.
- **Case Room** — five local agents (Lead Detective, Evidence Scout, Chronologist, Case Theorist, Verifier) using a free local Qwen model, with citations and human approval gates.
- **Presentation** — presenter console, external jury stage, rehearsal preview, annotations, timer, transcripts and stage layouts.
- **Reports and exports** — chronology, exhibit list, print packet, forensic audit, shared timeline PDF, DOCX/PPTX/HTML, case bundle.
- **Team workflow** — folder-based merge, conflicts, roles, presence, comments and activity.
- **Local model manager** — Unsloth Qwen3 0.6B / 1.7B / 4B, hardware-aware recommendation, verified download, resumable download and manual GGUF import.

## Technology

- React 18 + TypeScript + Vite + Zustand + Tailwind
- Tauri 2
- Rust backend: case persistence/merge, PDF/image evidence analysis, OCR, transcript parsing, reports, local model management
- jsPDF, pdfjs-dist, docx, pptxgenjs, xlsx, mammoth

## Requirements

- Node.js 20+
- Rust stable (`cargo`)
- Platform build dependencies for Tauri 2
- The local model runtime (`llama.cpp`) is **not committed** because it consists of large prebuilt binaries. Place the runtime under `src-tauri/resources/bin/mac-x64` or `src-tauri/resources/bin/win-x64` before building the optional local-model feature. Model weights are downloaded by the app at runtime.

## Development

```bash
npm install
npm run tauri dev
```

## Build

```bash
npm run build
npm run tauri build
```

The Windows MSIX pipeline is in `scripts/build-msix.ps1`. The Windows production build requires the Tauri `custom-protocol` feature.

## Test

```bash
npm run check
npm run test:dedupe
cd src-tauri && cargo test --release
```

## Data and privacy

- A case is a folder. `timeline.lex.json` is the case document; evidence files remain untouched.
- Hidden case metadata lives inside the case folder (`.lex_history/`, `.lex_index/`, `.lex_agents/`, `.lex_activity.jsonl`, `.lex_roles.json`, `.lex_presence/`).
- Private notes are encrypted locally.
- The Case Room model runs on `127.0.0.1`.
- Exported PDFs/reports contain case content only; the application name is not embedded in exported documents.
- No telemetry or analytics.

## Documentation

- [TECHNICAL_BLUEPRINT.md](TECHNICAL_BLUEPRINT.md)
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- [AUTOPILOT_INTEGRATION.md](AUTOPILOT_INTEGRATION.md)
- [CASE_ROOM.md](CASE_ROOM.md)
- [REPORT_STANDARDS.md](REPORT_STANDARDS.md)

## Licence

MIT. See [LICENSE](LICENSE).
