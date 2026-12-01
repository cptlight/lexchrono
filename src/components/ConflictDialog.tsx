import { useEffect, useState } from "react";
import type { ConflictInfo } from "../types/schema";

type ResolutionChoice = "mine" | "theirs" | "both";

interface Props {
  conflicts: ConflictInfo[];
  onResolve: (momentId: string, choice: ResolutionChoice) => Promise<void>;
  onClose: () => void;
}

interface VersionSummary {
  /** True when the JSON string is empty, i.e. this side deleted the moment. */
  deleted: boolean;
  caseTitle?: string;
  exhibitNumber?: string;
  date?: string;
  title?: string;
  summary?: string;
  /** Pretty-printed JSON (or raw text) when no known fields could be parsed. */
  fallback: string | null;
}

function summarize(json: string): VersionSummary {
  const raw = json.trim();
  if (!raw) return { deleted: true, fallback: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { deleted: false, fallback: raw };
  }

  // Case-title conflicts may serialise a bare string.
  if (typeof parsed === "string") {
    return { deleted: false, caseTitle: parsed, fallback: null };
  }

  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const read = (key: string): string | undefined => {
      const value = obj[key];
      return typeof value === "string" && value.trim() !== "" ? value : undefined;
    };
    const known = {
      caseTitle: read("caseTitle"),
      exhibitNumber: read("exhibitNumber"),
      date: read("date"),
      title: read("title"),
      summary: read("summary"),
    };
    const hasKnownField = Object.values(known).some((value) => value !== undefined);
    return {
      deleted: false,
      ...known,
      fallback: hasKnownField ? null : JSON.stringify(parsed, null, 2),
    };
  }

  return { deleted: false, fallback: String(parsed) };
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <span className="w-20 shrink-0 pt-0.5 text-xs font-semibold text-slate-500">{label}</span>
      <span className="text-sm text-slate-800 break-words">{value}</span>
    </div>
  );
}

function VersionColumn({ heading, json, deletedText }: { heading: string; json: string; deletedText: string }) {
  const summary = summarize(json);
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
      <div className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-500">{heading}</div>
      {summary.deleted ? (
        <div className="text-sm italic text-red-600">{deletedText}</div>
      ) : (
        <div className="space-y-1.5">
          {summary.caseTitle !== undefined && <SummaryRow label="Case title" value={summary.caseTitle} />}
          {summary.exhibitNumber !== undefined && <SummaryRow label="Exhibit #" value={summary.exhibitNumber} />}
          {summary.date !== undefined && <SummaryRow label="Date" value={summary.date} />}
          {summary.title !== undefined && <SummaryRow label="Title" value={summary.title} />}
          {summary.summary !== undefined && <SummaryRow label="Summary" value={summary.summary} />}
          {summary.fallback !== null && (
            <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-slate-200 bg-white p-2 text-[11px] leading-snug text-slate-700">
              {summary.fallback}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Modal for reviewing concurrent edits found during a merge. The parent owns
 * the conflict list and the merge store call; this component only collects the
 * per-moment resolution choice and shows progress/errors.
 */
export function ConflictDialog({ conflicts, onResolve, onClose }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyChoice, setBusyChoice] = useState<ResolutionChoice | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape" && busyId === null) onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [busyId, onClose]);

  const resolve = async (momentId: string, choice: ResolutionChoice) => {
    if (busyId !== null) return;
    setError(null);
    setBusyId(momentId);
    setBusyChoice(choice);
    try {
      await onResolve(momentId, choice);
    } catch (err) {
      setError(`Could not apply that resolution: ${String(err)}`);
    } finally {
      setBusyId(null);
      setBusyChoice(null);
    }
  };

  const busy = busyId !== null;

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <div className="bg-white rounded-2xl p-8 max-w-4xl w-full shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold">Resolve concurrent edits</h2>
            <p className="text-slate-600 text-sm mt-1">
              You and co-counsel changed the same exhibits since the last sync. Choose a version for each conflict,
              or keep both.
            </p>
          </div>
          {conflicts.length > 0 && (
            <span className="px-3 py-1.5 rounded-xl bg-amber-100 text-amber-900 text-sm font-bold whitespace-nowrap">
              {conflicts.length} conflict{conflicts.length === 1 ? "" : "s"}
            </span>
          )}
        </div>

        {error && (
          <div className="mt-4 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        {conflicts.length === 0 ? (
          <div className="py-12 text-center">
            <div className="text-4xl mb-3">✅</div>
            <div className="font-semibold text-slate-700">No conflicts to resolve</div>
            <div className="text-sm text-slate-500 mt-1">Everything is in sync. You can close this window.</div>
          </div>
        ) : (
          <div className="space-y-6 mt-6">
            {conflicts.map((conflict) => (
              <div key={conflict.momentId} className="rounded-2xl border border-slate-200 p-5">
                <div className="flex items-center justify-between gap-3 mb-4">
                  <div className="min-w-0">
                    <div className="font-bold text-lg truncate">
                      {conflict.exhibitNumber ? `Exhibit ${conflict.exhibitNumber}` : "Untitled exhibit"}
                      {conflict.title && <span className="text-slate-500 font-normal"> — {conflict.title}</span>}
                    </div>
                  </div>
                  <span
                    className={`px-2 py-1 rounded-lg text-xs font-bold whitespace-nowrap ${
                      conflict.kind === "deleted" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-900"
                    }`}
                  >
                    {conflict.kind === "deleted" ? "deleted" : "modified"}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <VersionColumn
                    heading="Your version"
                    json={conflict.localJson}
                    deletedText="Deleted on this machine"
                  />
                  <VersionColumn
                    heading="Co-counsel version"
                    json={conflict.remoteJson}
                    deletedText="Deleted by co-counsel"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2 mt-4">
                  <button
                    type="button"
                    onClick={() => void resolve(conflict.momentId, "mine")}
                    disabled={busy}
                    title="Keep your version of this exhibit; co-counsel's version is not applied"
                    className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busyId === conflict.momentId && busyChoice === "mine" ? "Resolving…" : "Keep mine"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void resolve(conflict.momentId, "theirs")}
                    disabled={busy}
                    title="Use co-counsel's version; your local edits to this exhibit are replaced"
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busyId === conflict.momentId && busyChoice === "theirs" ? "Resolving…" : "Take theirs"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void resolve(conflict.momentId, "both")}
                    disabled={busy}
                    title="Keep both copies — co-counsel's version is added as a duplicate exhibit"
                    className="px-4 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-900 text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busyId === conflict.momentId && busyChoice === "both" ? "Resolving…" : "Keep both"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex justify-end gap-3 mt-8">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            title="Close this dialog"
            className="px-5 py-3 rounded-xl bg-slate-200 font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
