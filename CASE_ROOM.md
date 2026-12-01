# Case Room — local five-agent review

## What ships

- Five roles: Lead Detective, Evidence Scout, Chronologist, Case Theorist and Verifier.
- One shared evidence index. Agents do not each re-read every document.
- One local model, played through five role prompts. This keeps CPU and memory use practical.
- Citations are required in the prompts; the UI extracts and displays the cited `[S#]` sources.
- No automatic timeline changes. The room only produces notes and proposals for human review.

## Model

- **Qwen3-1.7B-Instruct**, Unsloth GGUF, Q4_K_M (Apache-2.0).
- Downloaded once from Hugging Face into the user's app-data folder (about 1.1 GB).
- Served by the bundled `llama.cpp` CPU runtime on `127.0.0.1:39273`.
- No API key, account, subscription, telemetry or provider call. The model download contains no case data.
- `THIRD_PARTY_NOTICES.md` contains runtime and model attribution.

## Privacy boundaries

- Agents only see indexed text snippets from the open case folder.
- The transcript is stored in the app's local storage for that case and can be cleared from the Case Room.
- The model runtime is stopped when the app exits.
- AI Assist remains a separate, optional endpoint feature.

## Packaging

The Windows MSIX includes `resources/bin/win-x64` (llama.cpp CPU runtime). The macOS app includes `resources/bin/mac-x64`. The model itself is intentionally not in the installer so the Store package remains ~32 MB; bundling the 1.1 GB weights is a separate packaging decision.

## Windows production build

Direct Windows builds **must** include `--features custom-protocol`:

```bash
cargo xwin build --release --features custom-protocol --target x86_64-pc-windows-msvc
```

Without that feature Tauri marks the build as `dev=true` and the packaged app tries to load `http://localhost:1420`, producing a “localhost refused to connect” page.


## Evidence Requests

- The user describes the missing expertise.
- A local model drafts an expert-evidence request: discipline, questions, standards, samples, supporting and contrary lines.
- A user-triggered OpenAlex search returns public bibliographic leads. Only the technical query is sent; case names and documents must not be included.
- The user can explicitly download a URL or attach a local report/video into `Evidence Requests/` in the case folder; the library is rescanned.
- Results are leads only, not admitted evidence. No expert names or credentials are invented.
