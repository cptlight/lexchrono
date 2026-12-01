import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { DocCandidate, DraftInput, DraftMoment } from "../types/schema";
import { joinCasePath, rasterizePdfFirstPages } from "../utils/rasterize";

interface Props {
  folderPath: string;
  existingPaths: string[];
  onAdd: (drafts: DraftMoment[]) => Promise<void>;
  onClose: () => void;
}

/** Review rows keep a stable key even if the backend reuses draft ids. */
interface ReviewDraft extends DraftMoment {
  key: string;
}

interface Progress {
  current: number;
  total: number;
  fileName: string;
}

type Tone = "green" | "amber" | "blue" | "slate";

const TONE_CLASSES: Record<Tone, string> = {
  green: "bg-green-100 text-green-800",
  amber: "bg-amber-100 text-amber-800",
  blue: "bg-blue-100 text-blue-800",
  slate: "bg-slate-100 text-slate-600",
};

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}

/** Normalize a case-relative path for comparison and display. */
function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function iconFor(fileType: string): string {
  if (fileType === "pdf") return "\u{1F4C4}";
  if (fileType === "image") return "\u{1F5BC}\u{FE0F}";
  return "\u{1F4CE}";
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function pageLabel(count: number): string {
  return `PDF \u00b7 ${count} ${count === 1 ? "page" : "pages"}`;
}

export function ImportWizard({ folderPath, existingPaths, onAdd, onClose }: Props) {
  // --- scan state ---------------------------------------------------------
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [scanNonce, setScanNonce] = useState(0);
  const [candidates, setCandidates] = useState<DocCandidate[] | null>(null);
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());

  // --- analysis state -----------------------------------------------------
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [analysisErrors, setAnalysisErrors] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [drafts, setDrafts] = useState<ReviewDraft[] | null>(null);
  const [selectedDraftKeys, setSelectedDraftKeys] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);

  const existingSet = useMemo(
    () => new Set(existingPaths.map(normalizeRelPath)),
    [existingPaths],
  );
  // Latest timeline contents, read by the scan effect without re-triggering it.
  const existingSetRef = useRef(existingSet);
  existingSetRef.current = existingSet;

  // Scan on mount, whenever the folder/subfolder toggle changes, or on Rescan.
  useEffect(() => {
    let cancelled = false;
    setScanning(true);
    setScanError(null);
    setCandidates(null);
    setSelectedPaths(new Set());

    if (!folderPath) {
      setScanning(false);
      setCandidates([]);
      setScanError("Choose a case folder before importing documents.");
      return () => {
        cancelled = true;
      };
    }

    invoke<DocCandidate[]>("scan_import_folder", { folderPath, includeSubfolders })
      .then((list) => {
        if (cancelled) return;
        const found = Array.isArray(list) ? list : [];
        setCandidates(found);
        setSelectedPaths(
          new Set(
            found
              .filter((c) => !existingSetRef.current.has(normalizeRelPath(c.relativePath)))
              .map((c) => c.relativePath),
          ),
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setCandidates([]);
        setScanError(`Could not scan folder: ${describeError(err)}`);
      })
      .finally(() => {
        if (!cancelled) setScanning(false);
      });

    return () => {
      cancelled = true;
    };
  }, [folderPath, includeSubfolders, scanNonce]);

  // Escape closes the wizard unless an analysis / add is in flight.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (analyzing || adding) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [analyzing, adding, onClose]);

  const isExcluded = (c: DocCandidate) => existingSet.has(normalizeRelPath(c.relativePath));

  const selectable = (candidates ?? []).filter((c) => !isExcluded(c));
  const selectedCandidates = selectable.filter((c) => selectedPaths.has(c.relativePath));
  const selectedCount = selectedCandidates.length;
  const allCandidatesSelected = selectable.length > 0 && selectedCount === selectable.length;
  const busy = scanning || analyzing;

  const togglePath = (relativePath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  };

  const selectAllCandidates = () => setSelectedPaths(new Set(selectable.map((c) => c.relativePath)));
  const selectNoCandidates = () => setSelectedPaths(new Set());

  /** Extract plain text for one candidate, running OCR when needed. */
  const extractText = async (c: DocCandidate): Promise<{ text: string; ocrUsed: boolean }> => {
    const textLayer = c.text ?? "";
    if (textLayer && textLayer.trim().length >= 40) {
      return { text: textLayer, ocrUsed: false };
    }

    if (c.fileType === "pdf") {
      const assetUrl = convertFileSrc(joinCasePath(folderPath, c.relativePath));
      const pages = await rasterizePdfFirstPages(assetUrl, 3);
      if (pages.length === 0) throw new Error("PDF has no pages to rasterize");
      const pageTexts: string[] = [];
      for (const pngBase64 of pages) {
        const pageText = await invoke<string>("ocr_image_png", { pngBase64 });
        if (pageText && pageText.trim()) pageTexts.push(pageText.trim());
      }
      return { text: pageTexts.join("\n\n"), ocrUsed: true };
    }

    const imageText = await invoke<string>("ocr_image_file", {
      folderPath,
      relativePath: c.relativePath,
    });
    return { text: imageText ?? "", ocrUsed: true };
  };

  const analyze = async () => {
    if (analyzing || selectedCount === 0) return;
    setAnalyzing(true);
    setError(null);
    setAnalysisErrors([]);
    setProgress(null);
    setReviewing(false);

    const items: DraftInput[] = [];
    const failures: string[] = [];

    try {
      for (let i = 0; i < selectedCandidates.length; i++) {
        const c = selectedCandidates[i];
        setProgress({ current: i + 1, total: selectedCandidates.length, fileName: c.fileName });
        try {
          const { text, ocrUsed } = await extractText(c);
          items.push({
            relativePath: c.relativePath,
            fileName: c.fileName,
            fileType: c.fileType,
            text,
            ocrUsed,
          });
        } catch (err) {
          failures.push(`${c.fileName} \u2014 Could not analyze: ${describeError(err)}`);
        }
        // Let React paint the progress text between documents.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }

      setAnalysisErrors(failures);
      if (items.length === 0) {
        setError("No selected documents could be analyzed.");
        return;
      }

      const generated = await invoke<DraftMoment[]>("draft_moments", { items });
      const review: ReviewDraft[] = (generated ?? []).map((d, index) => ({
        ...d,
        key: `${d.id || d.relativePath || "draft"}-${index}`,
      }));
      setDrafts(review);
      setSelectedDraftKeys(new Set(review.map((d) => d.key)));
      setReviewing(true);
    } catch (err) {
      setError(`Could not draft moments: ${describeError(err)}`);
    } finally {
      setAnalyzing(false);
      setProgress(null);
    }
  };

  const updateDraft = (key: string, patch: Partial<DraftMoment>) => {
    setDrafts((prev) => (prev ? prev.map((d) => (d.key === key ? { ...d, ...patch } : d)) : prev));
  };

  const removeDraft = (key: string) => {
    setDrafts((prev) => (prev ? prev.filter((d) => d.key !== key) : prev));
    setSelectedDraftKeys((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const selectedDraftCount = (drafts ?? []).filter((d) => selectedDraftKeys.has(d.key)).length;
  const allDraftsSelected = (drafts ?? []).length > 0 && selectedDraftCount === (drafts ?? []).length;

  const toggleDraft = (key: string) => {
    setSelectedDraftKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAllDrafts = () =>
    setSelectedDraftKeys(new Set((drafts ?? []).map((d) => d.key)));
  const selectNoDrafts = () => setSelectedDraftKeys(new Set());

  const addSelected = async () => {
    if (!drafts || selectedDraftCount === 0 || adding) return;
    const chosen = drafts.filter((d) => selectedDraftKeys.has(d.key));
    setAdding(true);
    setError(null);
    try {
      await onAdd(chosen.map(({ key, ...rest }) => rest));
      onClose();
    } catch (err) {
      setError(`Could not add moments: ${describeError(err)}`);
      setAdding(false);
    }
  };

  const progressPct = progress ? Math.round((progress.current / Math.max(1, progress.total)) * 100) : 0;
  const headerLocked = analyzing || adding;

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-wizard-title"
        className="bg-white rounded-2xl shadow-2xl w-full max-w-7xl max-h-[90vh] overflow-y-auto p-8"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="import-wizard-title" className="text-2xl font-bold text-slate-900">
              Build Case from Documents
            </h2>
            <p className="text-sm text-slate-500 mt-1 max-w-3xl">
              Scans this case folder, runs offline OCR on scanned PDFs and photos, then drafts
              timeline moments for you to review. Nothing leaves this machine.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={headerLocked}
            aria-label="Close import wizard"
            className="shrink-0 w-9 h-9 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xl font-bold leading-none disabled:opacity-40 disabled:cursor-not-allowed"
          >
            &times;
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {error}
          </div>
        )}
        {scanError && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {scanError}
          </div>
        )}
        {analysisErrors.length > 0 && (
          <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <div className="font-semibold mb-1">
              {analysisErrors.length} file{analysisErrors.length === 1 ? "" : "s"} could not be
              analyzed
            </div>
            <ul className="list-disc pl-5 space-y-0.5 max-h-24 overflow-y-auto">
              {analysisErrors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        )}

        {reviewing && drafts ? (
          /* ----------------------------- review ----------------------------- */
          <div className="mt-6">
            <div className="flex flex-wrap items-center gap-3 mb-2">
              <h3 className="text-lg font-bold text-slate-900">Review Draft Moments</h3>
              <span className="text-sm text-slate-500">
                {drafts.length} drafted &middot; {selectedDraftCount} selected
              </span>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={selectAllDrafts}
                  disabled={adding || drafts.length === 0}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-slate-700 disabled:opacity-50"
                >
                  Select all
                </button>
                <button
                  type="button"
                  onClick={selectNoDrafts}
                  disabled={adding || selectedDraftCount === 0}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-slate-700 disabled:opacity-50"
                >
                  Select none
                </button>
              </div>
            </div>

            {drafts.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">
                No draft moments were generated. Go back and analyze different documents.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full min-w-[980px] text-sm">
                  <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="p-2 w-10">
                        <input
                          type="checkbox"
                          checked={allDraftsSelected}
                          onChange={(e) => (e.target.checked ? selectAllDrafts() : selectNoDrafts())}
                          disabled={adding}
                          aria-label="Select all draft moments"
                          className="h-4 w-4 accent-blue-600"
                        />
                      </th>
                      <th className="p-2 w-24">Exhibit #</th>
                      <th className="p-2 w-36">Date</th>
                      <th className="p-2 min-w-[220px]">Title</th>
                      <th className="p-2 min-w-[320px]">Summary</th>
                      <th className="p-2 w-24">Type</th>
                      <th className="p-2 w-24">Confidence</th>
                      <th className="p-2 w-16">OCR</th>
                      <th className="p-2 w-20" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {drafts.map((d) => (
                      <tr key={d.key} className="align-top hover:bg-slate-50">
                        <td className="p-2">
                          <input
                            type="checkbox"
                            checked={selectedDraftKeys.has(d.key)}
                            onChange={() => toggleDraft(d.key)}
                            disabled={adding}
                            aria-label={`Select ${d.title || d.fileName}`}
                            className="h-4 w-4 accent-blue-600"
                          />
                        </td>
                        <td className="p-2">
                          <input
                            value={d.exhibitNumber}
                            onChange={(e) => updateDraft(d.key, { exhibitNumber: e.target.value })}
                            disabled={adding}
                            aria-label="Exhibit number"
                            placeholder="Ex. 14"
                            className="w-full px-2 py-1.5 border border-slate-200 rounded-lg"
                          />
                        </td>
                        <td className="p-2">
                          <input
                            type="date"
                            value={d.date}
                            onChange={(e) => updateDraft(d.key, { date: e.target.value })}
                            disabled={adding}
                            aria-label="Moment date"
                            title={`Date confidence: ${Math.round(d.dateConfidence * 100)}%`}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded-lg"
                          />
                        </td>
                        <td className="p-2">
                          <input
                            value={d.title}
                            onChange={(e) => updateDraft(d.key, { title: e.target.value })}
                            disabled={adding}
                            aria-label="Moment title"
                            className="w-full px-2 py-1.5 border border-slate-200 rounded-lg"
                          />
                          <div
                            className="mt-1 text-[10px] font-mono text-slate-400 truncate"
                            title={d.relativePath}
                          >
                            {d.fileName}
                          </div>
                        </td>
                        <td className="p-2">
                          <textarea
                            value={d.summary}
                            onChange={(e) => updateDraft(d.key, { summary: e.target.value })}
                            disabled={adding}
                            rows={2}
                            aria-label="Moment summary"
                            title={d.excerpt}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded-lg resize-y"
                          />
                        </td>
                        <td className="p-2">
                          <Badge tone="slate">{d.docType || d.fileType || "document"}</Badge>
                        </td>
                        <td className="p-2 font-semibold text-slate-700">
                          {Math.round(d.confidence * 100)}%
                        </td>
                        <td className="p-2">
                          {d.ocrUsed ? <Badge tone="amber">OCR</Badge> : <span className="text-slate-300">&mdash;</span>}
                        </td>
                        <td className="p-2">
                          <button
                            type="button"
                            onClick={() => removeDraft(d.key)}
                            disabled={adding}
                            className="px-2 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-xs font-bold disabled:opacity-50"
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 mt-8">
              <button
                type="button"
                onClick={() => {
                  setReviewing(false);
                  setError(null);
                }}
                disabled={adding}
                className="px-5 py-3 rounded-xl bg-slate-200 font-semibold disabled:opacity-50"
              >
                Back
              </button>
              <div className="flex items-center gap-3">
                <span className="text-sm text-slate-500">
                  {selectedDraftCount} of {drafts.length} selected
                </span>
                <button
                  type="button"
                  onClick={() => void addSelected()}
                  disabled={selectedDraftCount === 0 || adding}
                  className="px-6 py-3 rounded-xl bg-blue-600 text-white font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {adding
                    ? "Adding\u2026"
                    : `Add ${selectedDraftCount} moment${selectedDraftCount === 1 ? "" : "s"}`}
                </button>
              </div>
            </div>
          </div>
        ) : (
          /* --------------------------- document list ------------------------ */
          <div className="mt-4">
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={includeSubfolders}
                  onChange={(e) => setIncludeSubfolders(e.target.checked)}
                  disabled={busy}
                  className="h-4 w-4 accent-blue-600"
                />
                Include subfolders
              </label>
              <button
                type="button"
                onClick={() => setScanNonce((n) => n + 1)}
                disabled={busy}
                className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-slate-700 disabled:opacity-50"
              >
                Rescan
              </button>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={allCandidatesSelected ? selectNoCandidates : selectAllCandidates}
                  disabled={busy || selectable.length === 0}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-slate-700 disabled:opacity-50"
                >
                  {allCandidatesSelected ? "Select none" : "Select all"}
                </button>
                <button
                  type="button"
                  onClick={() => void analyze()}
                  disabled={busy || selectedCount === 0}
                  className="px-5 py-2.5 rounded-xl bg-blue-600 text-white font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {analyzing
                    ? "Analyzing\u2026"
                    : `Analyze ${selectedCount} document${selectedCount === 1 ? "" : "s"}`}
                </button>
              </div>
            </div>

            {progress && (
              <div className="mt-4" aria-live="polite">
                <div className="flex justify-between text-sm font-medium text-slate-600 mb-1">
                  <span className="truncate">
                    Analyzing {progress.current}/{progress.total} &mdash; {progress.fileName}
                  </span>
                  <span>{progressPct}%</span>
                </div>
                <div className="h-2 bg-slate-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            {scanning || candidates === null ? (
              <div className="mt-6 flex items-center gap-3 text-slate-600">
                <span
                  className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600"
                  aria-hidden="true"
                />
                <span className="text-sm font-medium">Scanning folder for documents&hellip;</span>
              </div>
            ) : candidates.length === 0 ? (
              <div className="mt-6 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">
                No PDFs or images found{includeSubfolders ? "" : " in the case folder root"}. Try
                enabling &ldquo;Include subfolders&rdquo; or add documents to the case folder.
              </div>
            ) : (
              <div className="mt-3 space-y-2">
                {candidates.map((c) => {
                  const excluded = isExcluded(c);
                  const hasText = Boolean(c.text && c.text.trim().length > 0);
                  return (
                    <label
                      key={c.relativePath}
                      className={`flex items-start gap-3 rounded-xl border p-3 ${
                        excluded
                          ? "border-slate-100 bg-slate-50 text-slate-500"
                          : "border-slate-200 hover:bg-slate-50"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={selectedPaths.has(c.relativePath)}
                        onChange={() => togglePath(c.relativePath)}
                        disabled={excluded || busy}
                        aria-label={`Select ${c.fileName}`}
                        className="mt-1 h-4 w-4 accent-blue-600"
                      />
                      <span className="text-2xl leading-none mt-0.5" aria-hidden="true">
                        {iconFor(c.fileType)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="font-semibold text-slate-900 break-all">{c.fileName}</span>
                          <span className="text-xs text-slate-400">{formatSize(c.sizeBytes)}</span>
                        </span>
                        <span className="block text-xs font-mono text-slate-500 break-all">
                          {normalizeRelPath(c.relativePath)}
                        </span>
                        <span className="mt-1.5 flex flex-wrap gap-1.5">
                          {c.fileType === "pdf" && c.pageCount > 0 && (
                            <Badge tone="slate">{pageLabel(c.pageCount)}</Badge>
                          )}
                          {hasText && <Badge tone="green">Text layer</Badge>}
                          {c.needsOcr && <Badge tone="amber">Needs OCR</Badge>}
                          {excluded && <Badge tone="blue">Already in timeline</Badge>}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 mt-6 text-xs text-slate-500">
              <span>
                OCR runs offline on this device. Only text is sent to the local drafting command.
              </span>
              <span>
                {selectedCount} of {selectable.length} selected
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
