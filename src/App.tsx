import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit as emitEvent, listen } from "@tauri-apps/api/event";
import { message as showMessage } from "@tauri-apps/plugin-dialog";
import { TopBar } from "./components/TopBar";
import { Sidebar } from "./components/Sidebar";
import { HomePage } from "./components/HomePage";
import { DocumentsPage } from "./components/DocumentsPage";
import { TimelineCanvas } from "./components/TimelineCanvas";
import { AutopilotPage } from "./components/AutopilotPage";
import { CaseRoomPage } from "./components/CaseRoomPage";
import { CourtroomRemote } from "./components/CourtroomRemote";
import { ReportsPage } from "./components/ReportsPage";
import { TeamPage } from "./components/TeamPage";
import { SettingsPage } from "./components/SettingsPage";
import { HelpPage } from "./components/HelpPage";
import { BrandMark, BrandWordmark } from "./components/Brand";
import { PresentationSetup } from "./components/PresentationSetup";
import { ConflictDialog } from "./components/ConflictDialog";
import { EditorProfileDialog } from "./components/EditorProfileDialog";
import { RolesDialog } from "./components/RolesDialog";
import { useCaseStore } from "./store/useCaseStore";
import type { MonitorInfo } from "./types/schema";
import type { PageId } from "./types/navigation";

/** Applies the persisted UI scale (Settings page dispatches this event). */
function applyUiScale(): void {
  try {
    const raw = localStorage.getItem("lex_ui_scale");
    const scale = raw ? Number(raw) : 100;
    document.documentElement.style.zoom = String(Number.isFinite(scale) ? scale / 100 : 1);
  } catch {
    /* ignore */
  }
}

export default function App() {
  const {
    courtroom,
    folderPath,
    initListeners,
    stageConnected,
    previewConnected,
    enterPresentation,
    startCourtroomMode,
    openPreview,
    editor,
    conflicts,
    caseRoles,
    saveRoles,
    resolveConflict,
    myRole,
  } = useCaseStore();
  const [page, setPage] = useState<PageId>("home");
  const [brandSplash, setBrandSplash] = useState(true);
  const [showPresentationSetup, setShowPresentationSetup] = useState(false);
  const [showRoles, setShowRoles] = useState(false);
  const [showConflicts, setShowConflicts] = useState(false);
  const [showProfile, setShowProfile] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setBrandSplash(false), 1800);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    void initListeners();
    applyUiScale();
    const onSettings = () => applyUiScale();
    window.addEventListener("lex-settings-changed", onSettings);
    return () => window.removeEventListener("lex-settings-changed", onSettings);
  }, [initListeners]);

  useEffect(() => {
    if (!editor.name.trim()) setShowProfile(true);
  }, [editor.name]);

  useEffect(() => {
    setShowConflicts(conflicts.length > 0);
  }, [conflicts.length]);

  // Entering the Present tab starts the rehearsal/control workspace even before
  // the jury display is launched. (Handled inside navigate(); an effect here
  // would immediately re-enter Present after Exit.)

  // Any presentation start (stage, preview or rehearsal) lands on Present.
  useEffect(() => {
    if (courtroom.isPresenting && page !== "present") setPage("present");
  }, [courtroom.isPresenting, page]);

  // If the operator exits the presentation, return them to the timeline/editor.
  useEffect(() => {
    if (page === "present" && !courtroom.isPresenting) setPage(folderPath ? "timeline" : "home");
  }, [page, courtroom.isPresenting, folderPath]);

  useEffect(() => {
    if (!folderPath) return;
    try {
      localStorage.setItem("lex_last_folder", folderPath);
    } catch {
      /* ignore */
    }
  }, [folderPath]);

  // Hand the case folder to the stage/preview windows when they come up.
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const syncFolder = () => {
      const folder = useCaseStore.getState().folderPath;
      if (folder) emitEvent("stage-folder-sync", folder).catch(() => {});
    };
    const attach = (event: string) => {
      listen<null>(event, syncFolder)
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };
    attach("stage-ready");
    attach("preview-ready");
    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, []);

  const navigate = useCallback(
    (next: PageId) => {
      setPage(next);
      try {
        localStorage.setItem("lex_last_page", next);
      } catch {
        /* ignore */
      }
      if (next === "present" && !useCaseStore.getState().courtroom.isPresenting) {
        void enterPresentation();
      }
    },
    [enterPresentation],
  );

  const openPicker = () => setShowPresentationSetup(true);

  const renderPage = () => {
    switch (page) {
      case "documents":
        return <DocumentsPage onNavigate={navigate} />;
      case "timeline":
        return <TimelineCanvas />;
      case "autopilot":
        return <AutopilotPage onNavigate={navigate} />;
      case "caseroom":
        return <CaseRoomPage onNavigate={navigate} />;
      case "present":
        return <CourtroomRemote onPresent={openPicker} />;
      case "reports":
        return <ReportsPage />;
      case "team":
        return <TeamPage />;
      case "settings":
        return <SettingsPage />;
      case "help":
        return <HelpPage onNavigate={navigate} />;
      case "home":
      default:
        return <HomePage onNavigate={navigate} />;
    }
  };

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-50 text-slate-900 select-none overflow-hidden">
      <TopBar
        onPresent={openPicker}
        onOpenRoles={() => setShowRoles(true)}
        onOpenConflicts={() => setShowConflicts(true)}
      />

      {brandSplash && !courtroom.isPresenting && (
        <div
          className="brand-splash-overlay fixed inset-0 z-[100] flex cursor-pointer items-center justify-center bg-slate-950"
          role="status"
          aria-label="LexChrono is opening"
          onClick={() => setBrandSplash(false)}
        >
          <div className="brand-splash flex flex-col items-center text-center">
            <BrandMark variant="light" size={104} />
            <BrandWordmark className="mt-5 text-5xl text-white" />
            <span className="brand-tagline mt-3 text-slate-400">Courtroom chronology · Forensic evidence</span>
          </div>
        </div>
      )}

      <div className="flex flex-1 min-h-0">
        <Sidebar page={page} onNavigate={navigate} />
        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">{renderPage()}</main>
      </div>

      {courtroom.isPresenting && !stageConnected && !previewConnected && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 bg-amber-500 text-black px-5 py-3 rounded-xl font-bold shadow-lg">
          ⚠️ Jury display is not connected. Click "Present to Court" to launch it.
        </div>
      )}

      {showPresentationSetup && (
        <PresentationSetup
          folderPath={folderPath}
          onClose={() => setShowPresentationSetup(false)}
          onStartStage={async (index) => {
            await startCourtroomMode(index);
            navigate("present");
          }}
          onStartPreview={async () => {
            await openPreview();
            navigate("present");
          }}
        />
      )}

      {showProfile && (
        <EditorProfileDialog
          initialName={editor.name}
          onSubmit={(name) => {
            void useCaseStore.getState().setEditorName(name);
            setShowProfile(false);
          }}
        />
      )}

      {showConflicts && conflicts.length > 0 && (
        <ConflictDialog
          conflicts={conflicts}
          onResolve={resolveConflict}
          onClose={() => setShowConflicts(false)}
        />
      )}

      {showRoles && caseRoles && (
        <RolesDialog
          roles={caseRoles}
          presence={useCaseStore.getState().presence}
          selfId={editor.id}
          onSave={saveRoles}
          onClose={() => setShowRoles(false)}
        />
      )}

      {myRole === "viewer" && (
        <div className="fixed bottom-3 right-3 z-30 bg-slate-800 text-white text-xs font-semibold px-3 py-2 rounded-lg shadow">
          Read-only (viewer)
        </div>
      )}
    </div>
  );
}
