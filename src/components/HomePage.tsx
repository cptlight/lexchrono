import { useEffect, useState } from "react";
import { open, message as showMessage, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";
import type { PageId } from "../types/navigation";
import { BrandMasthead } from "./Brand";
import type { RecentCase } from "../utils/recentCases";
import {
  forgetRecentCase,
  formatRecentTime,
  listRecentCases,
  rememberRecentCase,
} from "../utils/recentCases";

interface Props {
  onNavigate: (p: PageId) => void;
}

interface WorkflowStep {
  step: number;
  title: string;
  blurb: string;
  page: PageId;
  icon: string;
  cta: string;
  tone: string;
}

const WORKFLOW: WorkflowStep[] = [
  {
    step: 1,
    title: "Add your documents",
    blurb: "Point LexChrono at police reports, photos, PDFs and transcripts. It builds your evidence library.",
    page: "documents",
    icon: "\u{1F4C1}",
    cta: "Open Documents",
    tone: "bg-blue-600 hover:bg-blue-700",
  },
  {
    step: 2,
    title: "Build the timeline",
    blurb: "Turn documents into dated exhibits. Put the story in order in minutes — no charts or spreadsheets.",
    page: "timeline",
    icon: "\u{1F5D3}\u{FE0F}",
    cta: "Build Timeline",
    tone: "bg-emerald-600 hover:bg-emerald-700",
  },
  {
    step: 3,
    title: "Rehearse & present",
    blurb: "Practise your sequence, then put exhibits on the jury display with big, simple controls.",
    page: "present",
    icon: "\u{1F4FA}",
    cta: "Go to Present",
    tone: "bg-indigo-600 hover:bg-indigo-700",
  },
  {
    step: 4,
    title: "Reports & bundle",
    blurb: "Print a chronology, an exhibit list and a safe fallback packet for court day.",
    page: "reports",
    icon: "\u{1F4C4}",
    cta: "Open Reports",
    tone: "bg-slate-700 hover:bg-slate-800",
  },
];

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function StatCard({ label, value, icon }: { label: string; value: number; icon: string }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 flex items-center gap-4">
      <span className="text-3xl leading-none" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">
        <div className="text-3xl font-black text-slate-900 leading-none">{value}</div>
        <div className="text-sm font-semibold text-slate-500 mt-1">{label}</div>
      </div>
    </div>
  );
}

export function HomePage({ onNavigate }: Props) {
  const { folderPath, caseData, editor, myRole, openFolder, exportCaseBundle } = useCaseStore();
  const [recents, setRecents] = useState<RecentCase[]>(() => listRecentCases());
  const [building, setBuilding] = useState(false);
  const [busy, setBusy] = useState(false);

  // Whenever a case is open, keep the local "recent cases" list current.
  useEffect(() => {
    if (!folderPath || !caseData) return;
    setRecents(rememberRecentCase(folderPath, caseData.caseTitle));
  }, [folderPath, caseData?.caseTitle]);

  const pickFolder = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: "Choose Case Folder (Local / Google Drive / OneDrive)",
      });
      if (typeof picked !== "string") return;
      await openFolder(picked);
    } catch (err) {
      await showMessage(`Could not open the case folder:\n${describeError(err)}`, {
        title: "Could not open folder",
        kind: "error",
      }).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const openRecent = async (entry: RecentCase) => {
    if (busy) return;
    setBusy(true);
    try {
      await openFolder(entry.path);
    } catch (err) {
      setRecents(forgetRecentCase(entry.path));
      await showMessage(
        `That case folder could not be opened. It may have been moved, renamed, or be offline.\n\n${entry.path}\n\n${describeError(err)}`,
        { title: "Recent case unavailable", kind: "warning" },
      ).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const buildBundle = async () => {
    if (building || !folderPath || !caseData) return;
    setBuilding(true);
    try {
      const safeTitle = (caseData.caseTitle || "case").replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "_");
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
      await showMessage(`Could not build the case bundle:\n${describeError(err)}`, {
        title: "Build Case Bundle failed",
        kind: "error",
      }).catch(() => {});
    } finally {
      setBuilding(false);
    }
  };

  /* ----------------------------- welcome ----------------------------- */
  if (!folderPath) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50">
        <div className="mx-auto max-w-6xl px-10 py-10 space-y-10">
          <header className="text-center space-y-3">
            <BrandMasthead size={104} className="mb-7" />
            <h1 className="text-5xl font-black tracking-tight text-slate-900">
              Your whole case, in order. Ready for court.
            </h1>
            <p className="text-xl text-slate-600 max-w-3xl mx-auto">
              Big, simple controls for building a chronology, rehearsing your presentation, and showing
              exhibits on the jury display. Works offline; syncs through whatever folder you trust.
            </p>
          </header>

          <div className="flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={() => void pickFolder()}
              disabled={busy}
              className="px-12 py-7 rounded-3xl bg-blue-600 hover:bg-blue-700 text-white text-2xl font-black shadow-xl disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {busy ? "Opening\u2026" : "\u{1F4C1}  Open Case Folder"}
            </button>
            {recents[0] && (
              <button
                type="button"
                onClick={() => void openRecent(recents[0])}
                disabled={busy}
                className="rounded-xl border border-blue-300 bg-blue-50 px-4 py-2 text-sm font-bold text-blue-800 hover:bg-blue-100 disabled:opacity-50"
              >
                Continue last case: {recents[0].title}
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate("help")}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-100"
            >
              ❓ Help &amp; How-to
            </button>
            <p className="text-sm text-slate-500">
              Pick any folder — local drive, Google Drive, OneDrive or a shared network folder. A{" "}
              <code className="px-1 bg-slate-100 rounded">timeline.lex.json</code> file is created inside it
              if one does not exist.
            </p>
          </div>

          <section className="grid gap-4 md:grid-cols-3">
            {[
              { icon: "\u{1F4C2}", title: "Add documents", blurb: "PDFs, photos, scanned pages and transcripts live in your case folder." },
              { icon: "\u{1F522}", title: "Build the chronology", blurb: "Dates are guessed from files and metadata; you confirm and reorder." },
              { icon: "\u{1F3DB}\u{FE0F}", title: "Present with confidence", blurb: "One-click jury display, plus a printable fallback packet." },
            ].map((item) => (
              <div key={item.title} className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
                <div className="text-3xl" aria-hidden="true">
                  {item.icon}
                </div>
                <h2 className="mt-3 text-lg font-bold text-slate-900">{item.title}</h2>
                <p className="mt-1 text-sm text-slate-600">{item.blurb}</p>
              </div>
            ))}
          </section>

          <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
            <div className="flex items-center justify-between gap-3 mb-4">
              <h2 className="text-lg font-bold text-slate-900">Recent cases</h2>
              {recents.length > 0 && (
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {recents.length} folder{recents.length === 1 ? "" : "s"}
                </span>
              )}
            </div>
            {recents.length === 0 ? (
              <p className="text-sm text-slate-500">
                Cases you open will appear here, so you can jump back in with one click.
              </p>
            ) : (
              <ul className="space-y-2">
                {recents.map((entry) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      onClick={() => void openRecent(entry)}
                      disabled={busy}
                      className="w-full text-left flex items-center gap-4 rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-blue-50/60 px-4 py-3 transition disabled:opacity-50"
                    >
                      <span className="text-2xl" aria-hidden="true">
                        {"\u{1F4C1}"}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-bold text-slate-900 truncate">{entry.title}</span>
                        <span className="block text-xs font-mono text-slate-500 truncate">{entry.path}</span>
                      </span>
                      <span className="text-xs font-semibold text-slate-400 whitespace-nowrap">
                        {formatRecentTime(entry.openedAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="text-center text-xs text-slate-400 pb-4">
            Everything stays on this machine and in your case folder. No account, no cloud subscription.
          </p>
        </div>
      </div>
    );
  }

  /* ---------------------------- dashboard ---------------------------- */
  if (!caseData) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="flex items-center gap-3 text-slate-600">
          <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600" />
          <span className="text-sm font-medium">Opening case&hellip;</span>
        </div>
      </div>
    );
  }

  const moments = dedupeDocumentMoments(caseData.moments ?? [], caseData.timelines, hashMapForLibrary(caseData.library)).moments;
  const library = caseData.library ?? [];
  const transcripts = caseData.transcriptIndex ?? [];

  // "Admitted" is counted across exhibits and their timeline moments, deduped by file.
  const admittedPaths = new Set<string>();
  for (const file of library) {
    if (file.exhibitStatus === "admitted") admittedPaths.add(file.relativePath);
  }
  for (const moment of moments) {
    if (moment.exhibitStatus === "admitted") admittedPaths.add(moment.filePath);
  }

  const readOnly = myRole === "viewer";

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50">
      <div className="mx-auto max-w-6xl px-10 py-8 space-y-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs font-black uppercase tracking-[0.25em] text-blue-600">Case dashboard</div>
            <h1 className="mt-1 text-4xl font-black tracking-tight text-slate-900 truncate">
              {caseData.caseTitle || "Untitled case"}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-slate-500">
              <span className="font-mono truncate max-w-[560px]" title={folderPath}>
                {folderPath}
              </span>
              <span aria-hidden="true">&middot;</span>
              <span>
                {editor.name.trim() ? `Signed in as ${editor.name.trim()}` : "No display name yet"}
                {readOnly ? " (viewer)" : ""}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void pickFolder()}
            disabled={busy}
            className="px-6 py-4 rounded-2xl bg-white border-2 border-slate-300 hover:border-blue-400 hover:bg-blue-50 text-slate-800 text-lg font-bold shadow-sm disabled:opacity-50"
          >
            {busy ? "Opening\u2026" : "\u{1F4C1}  Change Folder"}
          </button>
        </header>

        <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard label="Timeline events" value={moments.length} icon={"\u{1F5D3}\u{FE0F}"} />
          <StatCard label="Documents in library" value={library.length} icon={"\u{1F4C4}"} />
          <StatCard label="Transcripts" value={transcripts.length} icon={"\u{1F4DD}"} />
          <StatCard label="Admitted exhibits" value={admittedPaths.size} icon={"\u2705"} />
        </section>

        <section>
          <h2 className="text-xl font-bold text-slate-900 mb-3">Next steps</h2>
          <div className="grid gap-4 md:grid-cols-2">
            {WORKFLOW.map((item) => (
              <button
                key={item.step}
                type="button"
                onClick={() => onNavigate(item.page)}
                className="text-left bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md hover:border-slate-300 p-6 flex gap-5 transition"
              >
                <div className="shrink-0 w-12 h-12 rounded-2xl bg-slate-900 text-white flex items-center justify-center text-2xl font-black">
                  {item.step}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="text-2xl" aria-hidden="true">
                      {item.icon}
                    </span>
                    <h3 className="text-lg font-bold text-slate-900">{item.title}</h3>
                  </div>
                  <p className="mt-1 text-sm text-slate-600">{item.blurb}</p>
                  <span className="mt-3 inline-flex items-center gap-1 text-sm font-bold text-blue-700">
                    {item.cta} <span aria-hidden="true">&rarr;</span>
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>

        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <div className="flex items-center justify-between gap-3 mb-4">
            <h2 className="text-xl font-bold text-slate-900">Quick actions</h2>
            <div className="flex items-center gap-3 text-sm font-semibold">
              <button type="button" onClick={() => onNavigate("team")} className="text-slate-600 hover:text-blue-700">
                Team
              </button>
              <button type="button" onClick={() => onNavigate("settings")} className="text-slate-600 hover:text-blue-700">
                Settings
              </button>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <button
              type="button"
              onClick={() => onNavigate("documents")}
              className="px-5 py-6 rounded-2xl bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-900 text-lg font-bold text-left"
            >
              <span className="block text-2xl mb-1" aria-hidden="true">{"\u{1F4C1}"}</span>
              Add Documents
            </button>
            <button
              type="button"
              onClick={() => onNavigate("timeline")}
              className="px-5 py-6 rounded-2xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-900 text-lg font-bold text-left"
            >
              <span className="block text-2xl mb-1" aria-hidden="true">\u2795</span>
              Add a Moment
            </button>
            <button
              type="button"
              onClick={() => onNavigate("present")}
              className="px-5 py-6 rounded-2xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-900 text-lg font-bold text-left"
            >
              <span className="block text-2xl mb-1" aria-hidden="true">{"\u{1F4FA}"}</span>
              Present to Court
            </button>
            <button
              type="button"
              onClick={() => void buildBundle()}
              disabled={building}
              className="px-5 py-6 rounded-2xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 text-lg font-bold text-left disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="block text-2xl mb-1" aria-hidden="true">{"\u{1F4E6}"}</span>
              {building ? "Building\u2026" : "Build Case Bundle"}
            </button>
          </div>
        </section>

        {moments.length === 0 && (
          <section className="rounded-2xl border border-amber-200 bg-amber-50 p-6 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-amber-900">Let&rsquo;s start with your documents</h2>
              <p className="text-sm text-amber-800 mt-1">
                Scan the case folder, then add exhibits to the timeline. Your chronology builds itself.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("documents")}
              className="px-6 py-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-base"
            >
              Go to Documents
            </button>
          </section>
        )}

        {moments.length > 0 && library.length === 0 && (
          <section className="rounded-2xl border border-blue-200 bg-blue-50 p-6 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-blue-900">Add the rest of the evidence</h2>
              <p className="text-sm text-blue-800 mt-1">
                Scan the case folder so documents, tags, witnesses and transcripts stay organised.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("documents")}
              className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-base"
            >
              Scan Documents
            </button>
          </section>
        )}

        {library.length > 0 && transcripts.length === 0 && (
          <p className="text-sm text-slate-500">
            Have a transcript? Import it from the{" "}
            <button
              type="button"
              onClick={() => onNavigate("documents")}
              className="font-semibold text-blue-700 hover:underline"
            >
              Documents page
            </button>{" "}
            to create clip designations for court.
          </p>
        )}

        <p className="text-xs text-slate-400 pb-4">
          Folder: <span className="font-mono">{folderPath}</span> &middot; case data syncs through this folder
          for co-counsel.
        </p>
      </div>
    </div>
  );
}
