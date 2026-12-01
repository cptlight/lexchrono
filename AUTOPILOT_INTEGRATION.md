# Integrating Case Autopilot into LexChrono without destabilising the product

## The principle

**Do not replace the current workflow. Add an agentic layer beside it.**

The existing LexChrono workflow remains the source of truth:

- Open folder → scan → index/OCR → analyze metadata → build timeline → curate → present.
- Existing manual dates, custom timelines, annotations, key events and presentation features continue to work exactly as they do now.

The Autopilot layer:

- runs parallel to that workflow;
- uses the same deterministic tools;
- writes proposals to a separate agent workspace;
- can only change the case after explicit human approval;
- can be disabled completely without affecting existing cases.

This is the safest way to ship AI in a legal product and the cleanest way to get it through Microsoft Store certification.

---

## Product shape

Add a new sidebar item:

```text
🏠 Home
📄 Documents
🕘 Timeline
🤖 Autopilot      ← new, opt-in
📺 Present
📊 Reports
👥 Team
⚙️ Settings
❓ Help
```

The existing Timeline page does not change. Autopilot has three tabs:

1. **Run** — inventory/read/audit/extract/propose with stage progress.
2. **Review queue** — proposed events, dates, duplicates, contradictions, citation problems.
3. **Proposed timelines** — master chronology + suggested witness/issue/key-event timelines; approve into normal LexChrono timelines.

A user can ignore Autopilot entirely and use the current product as before.

---

## What is reused, what is added

### Reused unchanged

- `scan_library`, hashing, duplicate detection
- `extract_texts_batch`, OCR
- `analyze_evidence` forensic metadata/date audit
- deterministic date/confidence engine
- current moments, custom timelines, annotations and presentation
- `timeline.lex.json`, `.lex_history`, `.lex_index`
- Microsoft Store identity and `runFullTrust`

### Added

```text
src-tauri/src/agents/
  mod.rs                 command registration
  orchestrator.rs        run lifecycle, stages, cancel/resume
  jobs.rs                persistent job queue
  graph.rs               evidence graph (documents, pages, spans, citations)
  proposals.rs           proposal store + approval
  model.rs               local/private model gateway
  prompts.rs             versioned prompt templates
  schema.rs              structured tool-output schemas
  safety.rs              prompt-injection and citation validation
  audit.rs               run ledger

src/components/autopilot/
  AutopilotPage.tsx
  RunPanel.tsx
  ReviewQueue.tsx
  ProposalTimeline.tsx
  CitationViewer.tsx
  AgentRunStatus.tsx

src/store/autopilotStore.ts
src/types/agents.ts
```

### New case-folder data

```text
.lex_agents/
  runs/<run-id>/
    manifest.json        model, tools, versions, status
    inventory.json       file classification/duplicates
    events.jsonl         proposed events with citations
    timelines.json       proposed master/custom timelines
    contradictions.json  proposed conflict matrix
    approvals.jsonl      approve/reject/merge actions
    audit.jsonl          every tool/model call
```

Nothing in `.lex_agents/` is read by older LexChrono versions. The case remains fully usable if the folder is opened in an earlier build.

---

## Safe integration rules

1. **No direct model writes.**
   Agents write only to `.lex_agents/runs/...`. They never call `patchCase` or mutate timeline data directly.

2. **Approval is the only write path.**
   “Approve selected” converts proposals into normal `TimelineMoment`s through the existing store actions. Existing manual dates and custom timelines are preserved.

3. **Deterministic facts stay deterministic.**
   OCR, PDF metadata, hashes, dates and forensic anomalies come from the current Rust code. The model may explain or group them; it may not invent them.

4. **Citations are mandatory.**
   Every proposed event must contain at least one valid citation: document hash, page, bounding box and text hash. Invalid/missing citations reject the proposal.

5. **Feature flag and per-case consent.**
   Autopilot is off by default until enabled in Settings. First use shows a plain-language AI/data-flow notice.

6. **No schema break.**
   `CaseTimeline.version` moves to `2.1`; all new fields are optional. Existing `1.2`, `1.3` and `2.0` cases load unchanged. Saving preserves unknown fields where possible.

7. **Rollback.**
   Autopilot can be turned off; `.lex_agents` can be deleted; approved moments can be removed normally; `.lex_history` still snapshots every save.

---

## Run lifecycle

```text
queued
  → inventory
  → reading/ocr
  → forensic audit
  → event extraction
  → citation validation
  → chronology proposal
  → timeline suggestions
  → contradiction/QA
  → ready for review

Any stage:
  → paused
  → failed (resumable)
  → cancelled
```

- Runs are resumable and idempotent.
- Each stage checkpoints to `.lex_agents/runs/<id>`.
- A run can be cancelled without touching case data.
- Model calls are bounded by timeouts, token budgets and retry limits.
- Progress is sent to the UI with Tauri events; the app remains usable while a run proceeds in the background.

---

## Evidence graph

Minimum tables/JSON structures:

### Document
- id/hash/path/type/size
- page count, encrypted, duplicate-of
- extraction/index versions

### PageSpan
- document id, page index
- bbox (normalised coordinates)
- text, OCR confidence, extraction source
- text hash

### Entity
- person/organisation/role/date/amount/location
- aliases
- citations to mentions

### EventProposal
- proposed title, event date
- date alternatives from deterministic engine
- participants/entities
- citations[]
- confidence, rationale
- status: proposed / approved / rejected / merged
- agent run id, model/prompt version

### Citation
- document hash
- page index
- bbox
- quoted text
- text hash
- extractor version

A proposal without at least one valid citation cannot reach the review queue.

---

## Model gateway

### Default architecture

```text
Rust orchestrator
  → model gateway trait
      ├── LocalModel (Ollama/llama.cpp/LM Studio endpoint)
      ├── PrivateEndpoint (OpenAI-compatible, firm-controlled)
      └── Disabled (deterministic-only mode)
```

- Local model is optional; no model bundled in the MSIX.
- Deterministic inventory/OCR/metadata/date stages work without any model.
- Cloud endpoint is opt-in per case, with a consent screen.
- API keys are stored in the OS credential store, not in `timeline.lex.json`.
- The gateway sends only the chunks needed for the current task, with citations, not the whole folder.
- No training; prefer zero-retention endpoints; log the endpoint/model per run.

### Prompt/output discipline

- Versioned system prompts, not ad-hoc strings.
- Structured JSON output with JSON Schema validation.
- Temperature low; deterministic seeds where supported.
- Prompt injection defence: document text is quoted as untrusted data; tools are a fixed allowlist; no tool execution from document instructions.
- Model output cannot call filesystem/export/presentation commands directly.

---

## Review queue

The review queue is the product’s trust surface. Each item shows:

- Proposed event/title/date
- Deterministic date candidates and source
- Why the agent proposed it
- Citation preview (page thumbnail + highlighted span)
- Confidence and risk tier
- Actions: Approve / Edit / Merge / Reject / Open source

Queue filters:

- Low-confidence dates
- Conflicting dates
- Duplicate/versioned exhibits
- Missing citations
- Metadata anomalies
- Events without a timeline
- Unreviewed high-risk items

Bulk action: “Approve all high-confidence, fully cited proposals” — never “approve everything automatically.”

---

## Proposed timelines

The Chronology agent produces:

- **Master chronology** — distinct events, not one per file.
- **Suggested timelines** — by witness, issue, claim element, period.
- **Key events** — presentation shortlist with rationale.

Approval creates ordinary LexChrono custom timelines (`CaseTimelineGroup`) so the current presenter, filters, key events and timeline views work unchanged.

The user can edit a proposal before approval, or ask in natural language:

> “Build a defence timeline for Dr. Rivera from 2021, only clinic records.”

The agent returns a proposal with citations; it does not silently create the timeline.

---

## Presentation integration

Once events/timelines are approved, the existing presenter remains the runtime:

- The Presentation agent only proposes a key-exhibit order and speaker notes.
- It writes a proposal, not a live stage command.
- The user approves it; then it can be opened in the current Present experience.
- Blank screen, annotations, layouts and the giant Exit are untouched.

---

## Microsoft Store submission plan

### Versioning

- Current Store package: `2.3.2.0`.
- Autopilot release: `2.4.0.0` (four-part MSIX version).
- Update `package.json`, `src-tauri/Cargo.toml`, `tauri.conf.json` and `msix/Package.appxmanifest`.
- Keep the same identity:
  - `cptlight.LexChrono`
  - Publisher `CN=2F1689F9-D3E5-4845-8C2F-B0A3507DE697`
  - Publisher display name `cptlight`

### Manifest/capabilities

- Keep `runFullTrust`; it is already required and approved/justified for the desktop app.
- Do not add new restricted capabilities for AI.
- No bundled model, so package size stays reasonable.
- Store re-signs the MSIX; no new code-signing certificate needed.
- Continue shipping Store updates through the MSIX pipeline.

### Privacy policy updates before submission

Add an **AI section** covering:

- Autopilot is optional and off by default.
- Deterministic processing remains local.
- Local model: no external transfer.
- Private/cloud endpoint: content sent only to the endpoint the user configures, only after consent; provider terms apply.
- No training by the publisher; no case content received by the publisher.
- Model endpoint/model/prompt version recorded in the audit log.
- User can delete `.lex_agents` runs.
- Legal confidentiality responsibility remains with the user.

Update:
- `store/tcpcore/lexchrono/privacy/index.html`
- Store listing privacy URL stays `https://tcpcore.org/lexchrono/privacy/`
- Product page adds an “Autopilot” section labelled **optional / in development** until enabled.

### Store listing updates

Add to the feature list:

- Optional Case Autopilot: inventory, event extraction and proposed timelines with citations
- Human approval required; nothing auto-committed
- Local-first; optional private model endpoint

Category stays:
- Primary `Business` → `Legal + HR`
- Secondary `Productivity`

### Certification notes

Provide testers with:

- A synthetic sample case folder.
- Instructions to run Autopilot without a model (deterministic stages) and with a local endpoint if available.
- Explanation that no external service is required.
- Explanation that AI proposals require human approval and do not provide legal advice.
- Citation/review workflow screenshots.

### Release sequence

1. **2.4.0 — Foundation + optional beta**
   - Evidence graph, job queue, agent workspace, review queue.
   - Deterministic inventory/event placeholders.
   - Autopilot feature flag off by default.
   - Existing workflow unchanged.
   - Store package submitted; AI can be enabled by users who configure a model.

2. **2.5.0 — Citation-backed event extraction**
   - Local/private model gateway.
   - Event proposals with citations.
   - Review queue and approval.
   - Store update.

3. **2.6.0 — Custom timeline and forensic agents**
   - Witness/issue timelines.
   - Contradiction matrix.
   - Presentation agent.

This avoids a risky “big bang” rewrite and keeps every Store update certifiable.

---

## Regression protection

Before each Store submission:

- Run all Rust tests (124+).
- TypeScript typecheck and production build.
- Open a pre-Autopilot case and verify timeline, custom timelines, annotations and presentation.
- Run a synthetic 50-document case through Autopilot with model disabled and with local model.
- Verify no case data changes until approval.
- Verify `.lex_agents` removal leaves the case intact.
- Verify MSIX install/launch and `runFullTrust` behaviour on Windows.
- Run Windows App Certification Kit.

---

## Recommended first implementation slice

Build this before any model integration:

1. `.lex_agents` run store + job queue + audit ledger.
2. Autopilot page with feature flag and a deterministic “Inventory & audit” run.
3. Review queue using existing documents/date candidates (no AI).
4. Approve-to-moment path using existing store actions.
5. Privacy/help copy and Store 2.4.0 foundation release.

Then add the model gateway and citation-backed event extraction as 2.5.0.

This gives TCPcore a credible agentic product story immediately, without putting the existing court-ready workflow at risk.
