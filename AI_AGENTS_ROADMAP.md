# LexChrono — Agentic Case Preparation Roadmap

## The thesis

LexChrono should not become “a chatbot for lawyers.” It should become the **case-preparation agent that does the work between a production folder and a courtroom**, while every conclusion remains traceable to a document, page and span.

The differentiator is not that an LLM can summarize a PDF. It is:

> **Automated preparation with receipts, governed by human approval.**

That is the right fit for TCPcore: capabilities, risk tiers, explicit approval and an audit trail are already the organisation’s thesis. Apply that thesis to legal evidence preparation.

---

## What the product should feel like

A lawyer opens LexChrono, chooses a case folder, and presses **Run case autopilot**.

The app then works through a visible pipeline:

1. **Inventory** — scan, hash, classify, detect duplicates/versions/missing pages.
2. **Read** — OCR, text extraction, layout/page structure, email threads.
3. **Audit** — PDF/XMP/EXIF metadata, forensic anomalies, date candidates.
4. **Understand** — identify people, organisations, events, exhibits, issues and relationships.
5. **Propose** — draft a master chronology and suggested custom timelines.
6. **Review** — surface low-confidence dates, contradictions, duplicate documents and uncited claims.
7. **Present** — build a key-exhibit shortlist and presentation narrative.
8. **Record** — write an audit ledger of every agent action, model, prompt hash, source and approval.

The user never has to trust an opaque result. Every proposal opens to the exact page and highlighted span that supports it.

---

## The core data model: an evidence graph

The current app is document/moment-centric. Agentic preparation needs a richer graph.

```text
Case
 └── Document (hash, path, type, metadata, forensic findings)
      └── Page / Sheet / Email part
           └── Span / Bounding box / OCR token
                └── Entity mention (person, org, date, amount, location, role)
                └── Event mention (date, actor, action, object, source span)
                └── Citation (document → page → bbox → text hash)

Event
 ├── canonical date + alternative date candidates + confidence/source
 ├── participants / entities
 ├── supporting citations (many documents)
 ├── contradictions (other events/dates that conflict)
 ├── status (proposed / approved / rejected / manual)
 └── timeline memberships (master, witness, issue, key events)
```

An **event** is not a document. One letter can contain three events; three documents can describe the same event. This is the main upgrade over “one moment per file.”

Every event and summary must be citation-complete. A model response with no valid citation is rejected by the orchestrator.

---

## Agent roles

### 1. Intake agent
- Watches/opens a folder and builds the manifest.
- Classifies documents; identifies pleadings, correspondence, medical records, invoices, transcripts, photographs.
- Detects exact and near-duplicate exhibits, versions and missing pages.
- Suggests exhibit numbers and flags numbering gaps.
- Produces a “case inventory” brief.

### 2. Reading agent
- Runs text extraction/OCR and structures pages.
- Detects email threads and reconstructs participants, sent dates and quoted history.
- Extracts entities, roles, amounts, locations and defined terms.
- Builds the local search index; no case content leaves the device by default.

### 3. Chronology agent
- Extracts **event mentions** with dates and citations.
- Reconciles document date vs event date vs metadata date.
- Clusters duplicate descriptions of the same event across documents.
- Proposes a master chronology, ordered by the deterministic date engine.
- Marks disputes: “this event appears in two documents with different dates.”
- Never overwrites a manual date. Never commits a proposed event without approval.

### 4. Forensic agent
- Explains metadata anomalies in plain language.
- Correlates PDF CreationDate/ModDate, XMP, revisions, structure, page count and content dates.
- Flags: creation after claimed signature date, modified after production, multiple revisions, missing pages, inconsistent fonts/objects, duplicate content with different metadata.
- Separates **observations** from **conclusions**. It does not opine that a document is forged; it says what the record shows and what requires an expert.

### 5. Issue / witness agent
- Groups events and documents by person, issue, claim element or period.
- Proposes named timelines: “Dr. Rivera”, “Causation”, “Damages”, “The 2021 consultation”, “Documents the jury must see”.
- Explains why each event belongs; the user can accept, remove or rename.
- Answers natural-language scoping: “Build a timeline for the MRI dispute after March 2021, only documents from Dr. Rivera.”

### 6. Contradiction / QA agent
- Builds a contradiction matrix across documents, dates, amounts, names and sequence.
- Finds chronology gaps and impossible sequences.
- Checks every AI summary and proposed event for citation coverage.
- Re-runs deterministic checks; never silently “fixes” a date.
- Produces a review queue ordered by risk.

### 7. Presentation agent
- Suggests a key-event shortlist and presentation order for a chosen custom timeline.
- Drafts speaker notes with citations.
- Suggests which exhibit/page to open for each event.
- Generates a printable fallback outline.
- The presenter remains in control; the giant Exit and blank screen are always available.

### 8. Second-chair retrieval
- During preparation, ask: “What did Dr. Rivera say about the MRI before the surgery?”
- Returns cited passages, not legal advice.
- Can add an event to a draft timeline, but only as a proposal.

---

## Orchestration architecture

```text
Folder watcher / Open case
        │
        ▼
Deterministic pipeline (Rust)
  scan → hash → OCR → metadata → date engine → index
        │
        ▼
Evidence graph (local SQLite/JSON)
        │
        ▼
Agent orchestrator (Rust jobs + typed tool calls)
  Intake → Reading → Chronology → Forensic → Issue/Witness → QA → Presentation
        │
        ├── Model gateway (local model or private endpoint)
        ├── Citation validator
        ├── Policy / risk-tier gate
        └── Audit ledger
        │
        ▼
Proposal store (.lex_agents/runs/<id>/)
        │
        ▼
Human review UI → approved events / timelines / presentation
```

### Principles

- **The model never writes case data directly.** It writes proposals to `.lex_agents/`.
- **Tools are deterministic.** Scanning, hashing, OCR, PDF parsing and date ranking are normal code, not model calls.
- **Every model call has a schema.** JSON Schema validation; reject malformed or uncited output.
- **Every claim has a citation.** Document ID + page/bbox + text hash + extraction version.
- **Every run is reproducible.** Store model name, endpoint, prompt hash, tool versions, source hashes and timestamps.
- **Every approval is explicit.** Risk tiers determine what can be automatic vs approved.

### Risk tiers

| Tier | Example | Automation |
|---|---|---|
| 0 — Read-only | inventory, classification, OCR, metadata extraction | fully automatic |
| 1 — Proposal | new event, duplicate grouping, issue timeline | automatic proposal; human approves |
| 2 — Case change | edit date, merge events, delete moment | explicit approval only |
| 3 — External | send content to a cloud model, export bundle | explicit consent per case, logged |

This maps directly to TCPcore’s capability/approval model.

---

## Model strategy

### Default: local-only deterministic + optional local LLM

- Deterministic pipeline always runs; OCR, metadata and date extraction do not need a model.
- Local LLM support (Ollama / llama.cpp / LM Studio or a bundled small model) for extraction and drafting.
- No default cloud connection. Nothing leaves the machine unless the user configures an endpoint and consents.
- A user-supplied OpenAI-compatible endpoint remains available for firms that have an approved provider and DPA.

### Private endpoint option

- Firm-hosted gateway; API keys brokered per case; no training; request logging disabled by contract.
- Only send the minimum necessary chunks, with citations, not the entire folder.
- Redact selected entities before external calls if the firm requires it.

### Do not ship a frontier model inside the app

- Licensing, size, update cadence and GPU requirements make this impractical.
- Detect local runtimes and provide a guided setup; fall back to deterministic features if no model.

---

## The “one folder, automatic” UX

### Autopilot dashboard

- **Stage progress**: Inventory → Reading → Audit → Events → Proposals → Review.
- **Counts**: documents, pages, events proposed, date conflicts, duplicate groups, missing pages.
- **Case brief**: parties, date range, document categories, major gaps.
- **Review queue** sorted by risk:
  - low-confidence dates
  - conflicting dates
  - duplicate/versioned exhibits
  - uncited or weakly cited events
  - metadata anomalies
- **Approve / Edit / Reject** individually or in bulk, with an “approve all high-confidence” action.

### Proposed timelines

Three tabs after the first run:

1. **Master chronology** — one event per distinct event, not per file.
2. **Suggested timelines** — by witness, issue, claim element, period; each with a rationale and citation coverage.
3. **Key events** — shortlist for presentation, with why each matters.

The user can ask:

> “Make a defence timeline focused on Dr. Rivera and the MRI, from 2021 onward, only documents produced by the clinic.”

The agent returns a proposed timeline; the user accepts it as a named custom timeline.

### Presentation builder

- Choose a timeline → agent proposes:
  - 8–12 key exhibits
  - order and transitions
  - one-sentence “why this exhibit”
  - page/zoom target
  - speaker notes with citations
- Human edits; presentation runs exactly as today.

---

## What makes it materially better than competitors

1. **Event-level, not document-level** chronology. Multiple events per document; one event across many documents.
2. **Citation-complete AI.** Every summary and event opens to the source page/bbox.
3. **Deterministic date engine with AI explanation**, not AI-guessed dates. Manual override remains supreme.
4. **Forensic contradictions surfaced automatically**, with observations separated from conclusions.
5. **Custom timelines generated on request** around a witness, issue or legal element.
6. **Local-first confidentiality** with an explicit external-model boundary.
7. **Audit-grade provenance**: model/prompt/tool/source/approval history for every proposed fact.
8. **Presentation workflow built in**, so preparation and courtroom display share one source of truth.

Positioning line:

> **LexChrono — agentic case preparation with receipts.**

Not “AI decides your case.” The lawyer decides; the agent does the reading, cross-checking and assembly.

---

## Guardrails and legal risk

- **Hallucination**: schema + citation validator; reject unsupported assertions; show confidence; human approval.
- **OCR/layout errors**: preserve page image and bbox; let the user verify in one click.
- **Privilege/confidentiality**: local by default; per-case consent before any external endpoint; no training; DPA guidance.
- **Prompt injection in documents**: treat document text as untrusted data; no tool execution from document instructions; fixed tool allowlist.
- **Authenticity**: the forensic agent reports observable metadata/structure; it does not certify authenticity or opine on forgery.
- **Professional responsibility**: AI assistance is disclosure-ready; audit log shows what was machine-proposed and what a human approved.
- **Court admissibility**: export the citation map and audit ledger with the chronology; keep deterministic source artifacts.
- **Bias/fairness**: surface conflicting evidence, not just the theory the agent thinks is strongest; do not generate legal conclusions.
- **Data protection**: update the privacy policy for optional AI; disclose model endpoint and data flow.

---

## Delivery plan

### Phase 0 — Provenance foundation (now)
- Evidence graph schema (documents, pages, spans, citations, events).
- Job queue with resumable stages and run artifacts.
- Audit ledger for deterministic operations.
- No model required; this alone improves forensic traceability.

### Phase 1 — Case Autopilot v1
- Background inventory, OCR, metadata and date audit.
- Event extraction with citations from text/OCR using an optional local model.
- Review queue for low-confidence/conflicting dates.
- Proposed master chronology + three suggested timelines.
- “Approve selected” writes normal LexChrono moments.
- Manual dates and existing deterministic dates remain authoritative.

### Phase 2 — Forensic and witness agents
- Contradiction matrix, duplicate/version grouping, missing-page detection.
- Entity/role graph and witness/issue timelines.
- Natural-language timeline scoping.
- Case brief and citation coverage report.

### Phase 3 — Presentation agent
- Key-exhibit shortlist, order, speaker notes and zoom targets.
- Printable fallback outline; presenter rehearsal suggestions.
- Q&A retrieval with citations during preparation.

### Phase 4 — TCPcore governance integration
- Capability declarations and risk tiers per agent/tool.
- Human approval gates; credential brokering for model endpoints.
- Complete run ledger; exportable audit package.
- Model/prompt versioning and reproducible runs.

---

## MVP definition (what I would build first)

**“Run Case Autopilot” on one folder, producing a reviewable, citation-backed draft chronology.**

Must-have:
- Resumable pipeline with progress and failure recovery.
- Event extraction from documents (multiple events per document).
- Citation validation: no event without document/page/span.
- Deterministic date engine remains the source of truth; AI only proposes event dates with citations.
- Review queue for date conflicts, low confidence and duplicates.
- Proposed master timeline + 2–3 custom timelines.
- One-click approve selected; nothing auto-committed.
- Full audit record of the run.

Do **not** start with a free-form legal chatbot. Start with the workflow that saves hours and is defensible in court.

---

## The product narrative for TCPcore

> **LexChrono is the agentic case-preparation workspace.**
> It reads the record, reconstructs the chronology, audits the metadata, surfaces the contradictions, and assembles the presentation — with every claim traced to the page that proves it. The lawyer approves; the record is auditable; the case stays local.

That is a more intriguing, more defensible product than “AI for legal documents,” and it is a natural extension of TCPcore’s governance thesis.
