import { open, message as showMessage, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { SaveStatus } from "./SaveStatus";
import { PresenceBar } from "./PresenceBar";

export function TopBar({
  onPresent,
  onOpenRoles,
  onOpenConflicts,
}: {
  onPresent: () => void;
  onOpenRoles: () => void;
  onOpenConflicts: () => void;
}) {
  const {
    openFolder,
    undoLastChange,
    canUndo,
    exportFallbackDeck,
    exportCaseBundle,
    save,
    folderPath,
    caseData,
    courtroom,
    stageConnected,
    previewConnected,
    openPreview,
    closePreview,
    syncStatus,
    lastSavedAt,
    conflicts,
    editor,
    presence,
    myRole,
  } = useCaseStore();

  const readOnly = myRole === "viewer";

  const pickFolder = async () => {
    try {
      const p = await open({
        directory: true,
        multiple: false,
        title: "Choose Case Folder (Local / Google Drive / OneDrive)",
      });
      if (typeof p === "string") await openFolder(p);
    } catch (err) {
      await showMessage(`Could not open the case folder: ${String(err)}`, {
        title: "Open Folder failed",
        kind: "error",
      }).catch(() => {});
    }
  };

  const onExport = async () => {
    try {
      await exportFallbackDeck();
    } catch (err) {
      await showMessage(`Fallback PDF export failed: ${String(err)}`, {
        title: "Export failed",
        kind: "error",
      }).catch(() => {});
    }
  };

  const onBuildBundle = async () => {
    try {
      const safeTitle = (caseData?.caseTitle ?? "case").replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "_");
      const destination = await saveDialog({
        title: "Build Case Bundle",
        defaultPath: `${safeTitle || "case"}_bundle.zip`,
        filters: [{ name: "Case bundle", extensions: ["zip"] }],
      });
      if (typeof destination !== "string") return;
      const written = await exportCaseBundle(destination);
      await showMessage(`Case bundle written to:\n${written}`, {
        title: "Case bundle built",
        kind: "info",
      }).catch(() => {});
    } catch (err) {
      await showMessage(`Could not build the case bundle: ${String(err)}`, {
        title: "Build Case Bundle failed",
        kind: "error",
      }).catch(() => {});
    }
  };

  return (
    <header className="h-20 px-4 bg-white border-b border-slate-200 flex items-center justify-between gap-2 shadow-sm">
      <div className="flex items-center gap-2 min-w-0">
        <button
          onClick={pickFolder}
          className="px-4 py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-base shadow whitespace-nowrap"
        >
          📁 {folderPath ? "Change Folder" : "Open Folder"}
        </button>
        <div className="px-3 py-2 rounded-xl bg-slate-100 text-slate-700 font-semibold max-w-[220px] truncate">
          {caseData?.caseTitle ?? "No case loaded"}
        </div>
        {canUndo && !readOnly && (
          <button
            onClick={() => void undoLastChange()}
            className="px-3 py-3 rounded-2xl bg-amber-100 hover:bg-amber-200 text-amber-900 font-semibold whitespace-nowrap"
          >
            ↩️ Undo
          </button>
        )}
        {folderPath && (
          <PresenceBar
            presence={presence}
            selfId={editor.id}
            myRole={myRole}
            onOpenRoles={onOpenRoles}
          />
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {folderPath && (
          <SaveStatus
            status={syncStatus}
            lastSavedAt={lastSavedAt}
            conflictsCount={conflicts.length}
            disabled={!folderPath || readOnly}
            onSave={() => void save()}
            onOpenConflicts={onOpenConflicts}
            onBuildBundle={() => void onBuildBundle()}
          />
        )}
        {folderPath && (
          <button
            onClick={() => void (previewConnected ? closePreview() : openPreview())}
            className="px-3 py-3 rounded-2xl bg-indigo-100 hover:bg-indigo-200 text-indigo-900 font-semibold whitespace-nowrap"
            title="Open a resizable window showing exactly what the jury stage will display, so you can rehearse before going live"
          >
            👁 {previewConnected ? "Close Preview" : "Preview"}
          </button>
        )}
        <button
          onClick={onExport}
          disabled={!folderPath}
          className="px-3 py-3 rounded-2xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-semibold disabled:opacity-40 whitespace-nowrap"
          title="Export one landscape page per moment"
        >
          PDF
        </button>
        {(!courtroom.isPresenting || !stageConnected) && (
          <button
            onClick={onPresent}
            disabled={!folderPath}
            className="px-4 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-base shadow-lg disabled:opacity-40 whitespace-nowrap"
          >
            📺 {courtroom.isPresenting ? "Relaunch Stage" : "Present to Court"}
          </button>
        )}
      </div>
    </header>
  );
}
