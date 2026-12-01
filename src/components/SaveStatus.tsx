export type SaveStatusState = "idle" | "saving" | "saved" | "merged" | "dirty" | "error";

interface Props {
  status: SaveStatusState;
  lastSavedAt: number | null;
  conflictsCount: number;
  disabled: boolean;
  onSave: () => void;
  onOpenConflicts: () => void;
  onBuildBundle: () => void;
}

/** Locale wall-clock time as HH:MM. */
function formatClock(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

interface StatusDescription {
  label: string;
  dotClass: string;
  textClass: string;
  title: string;
}

function describe(status: SaveStatusState, lastSavedAt: number | null): StatusDescription {
  switch (status) {
    case "saving":
      return {
        label: "Saving…",
        dotClass: "bg-blue-500 animate-pulse",
        textClass: "text-slate-700",
        title: "Saving changes to the shared case folder",
      };
    case "saved": {
      if (lastSavedAt !== null && Number.isFinite(lastSavedAt)) {
        return {
          label: `Saved ${formatClock(lastSavedAt)}`,
          dotClass: "bg-emerald-500",
          textClass: "text-emerald-700",
          title: `Last saved at ${new Date(lastSavedAt).toLocaleString()}`,
        };
      }
      return {
        label: "Saved",
        dotClass: "bg-emerald-500",
        textClass: "text-emerald-700",
        title: "All changes are saved to the shared folder",
      };
    }
    case "merged":
      return {
        label: "Merged remote changes",
        dotClass: "bg-blue-500",
        textClass: "text-blue-700",
        title: "Co-counsel's changes were merged into this case",
      };
    case "dirty":
      return {
        label: "Unsaved changes",
        dotClass: "bg-amber-500",
        textClass: "text-amber-700",
        title: "You have changes that are not saved to the shared folder yet",
      };
    case "error":
      return {
        label: "Save failed",
        dotClass: "bg-red-500",
        textClass: "text-red-600",
        title: "The last save failed — check that the case folder is available and try again",
      };
    case "idle":
    default:
      return {
        label: "Not saved yet",
        dotClass: "bg-slate-400",
        textClass: "text-slate-500",
        title: "This case has not been saved to the shared folder yet",
      };
  }
}

/**
 * Compact save/merge status cluster for the top bar. Purely presentational —
 * the parent owns saving, conflict review and bundle building.
 */
export function SaveStatus({
  status,
  lastSavedAt,
  conflictsCount,
  disabled,
  onSave,
  onOpenConflicts,
  onBuildBundle,
}: Props) {
  const info = describe(status, lastSavedAt);
  const saving = status === "saving";
  const conflictsLabel = `${conflictsCount} conflict${conflictsCount === 1 ? "" : "s"}`;

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onSave}
        disabled={disabled || saving}
        title="Save this case to the shared case folder"
        className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold shadow disabled:opacity-40 disabled:cursor-not-allowed"
      >
        Save
      </button>

      <span className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100" title={info.title}>
        <span className={`h-2 w-2 rounded-full ${info.dotClass}`} aria-hidden="true" />
        <span className={`text-xs font-semibold ${info.textClass}`}>{info.label}</span>
      </span>

      {conflictsCount > 0 && (
        <button
          type="button"
          onClick={onOpenConflicts}
          title="Review and resolve concurrent edits from co-counsel"
          className="px-3 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-900 text-xs font-bold"
        >
          ⚠ {conflictsLabel}
        </button>
      )}

      <button
        type="button"
        onClick={onBuildBundle}
        disabled={disabled}
        title="Build a shareable case bundle (.zip) with the timeline, exhibits, manifest, and recent history"
        className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
      >
        Bundle
      </button>
    </div>
  );
}
