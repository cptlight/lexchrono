import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { VersionHistory } from "./VersionHistory";
import type { ExportOptions, ExportProgress } from "../utils/exporters";
import type { ReportProfile } from "../types/schema";
import {
  DEFAULT_REPORT_PROFILE,
  REPORT_PRESETS,
  normaliseReportProfile,
} from "../utils/reportProfiles";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";
import {
  exportAnnotationReportPdf,
  exportChronologyDocx,
  exportChronologyHtml,
  exportChronologyPdf,
  exportExhibitListDocx,
  exportExhibitListPdf,
  exportForensicAuditHtml,
  exportForensicAuditPdf,
  exportPresentationLogCsv,
  exportPresentationLogPdf,
  exportPrintPacketPdf,
  exportSummaryPptx,
  pickExportPath,
  PRINT_PACKET_MOMENT_CAP,
  safeFileStem,
  setReportExportContext,
} from "../utils/exporters";

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function StatChip({ label, value }: { label: string; value: number }) {
  return (
    <span className="inline-flex items-baseline gap-1.5 rounded-full bg-white border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 shadow-sm">
      <span className="text-sm font-black text-slate-900">{value}</span>
      {label}
    </span>
  );
}

function ReportCard({
  icon,
  title,
  description,
  highlight,
  children,
}: {
  icon: string;
  title: string;
  description: string;
  highlight?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={`rounded-2xl border bg-white p-5 shadow-sm flex flex-col ${
        highlight ? "border-blue-300 ring-1 ring-blue-100" : "border-slate-200"
      }`}
    >
      <div className="flex items-start gap-3">
        <span className="text-2xl leading-none mt-0.5" aria-hidden="true">
          {icon}
        </span>
        <div className="min-w-0">
          <h3 className="text-lg font-bold text-slate-900 leading-snug">{title}</h3>
          <p className="text-sm text-slate-500 mt-1 leading-snug">{description}</p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">{children}</div>
    </section>
  );
}

function ExportButton({
  label,
  onClick,
  disabled,
  busy,
  primary,
  title,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  busy: boolean;
  primary?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || busy}
      title={title}
      className={`px-4 py-2.5 rounded-xl text-sm font-bold transition disabled:opacity-40 disabled:cursor-not-allowed ${
        primary
          ? "bg-blue-600 hover:bg-blue-700 text-white shadow"
          : "bg-slate-100 hover:bg-slate-200 text-slate-700"
      }`}
    >
      {busy ? "Working…" : label}
    </button>
  );
}

export function ReportsPage() {
  const {
    folderPath,
    caseData,
    editor,
    appendActivity,
    exportFallbackDeck,
    exportCaseBundle,
    patchCase,
  } = useCaseStore();

  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditFullDetail, setAuditFullDetail] = useState(false);
  const [auditScope, setAuditScope] = useState<"all" | "selected">("all");
  const [auditSelected, setAuditSelected] = useState<Set<string>>(new Set());
  const [auditSections, setAuditSections] = useState({
    pages: true,
    anomalies: true,
    arithmetic: true,
    requests: true,
  });
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reportProfile, setReportProfile] = useState<ReportProfile>(() => normaliseReportProfile(caseData?.reportProfile));
  const [destinationMode, setDestinationMode] = useState<"case" | "folder" | "ask">("case");
  const [destinationDir, setDestinationDir] = useState<string | null>(null);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);

  const updateProfile = (patch: Partial<ReportProfile>) => {
    setReportProfile((current) => ({ ...current, ...patch }));
  };

  const ready = Boolean(folderPath && caseData);
  const busy = Boolean(busyOp);
  const moments = useMemo(
    () => caseData ? dedupeDocumentMoments(caseData.moments, caseData.timelines, hashMapForLibrary(caseData.library)).moments : [],
    [caseData],
  );
  const exhibitKeys = new Set(
    moments.map((moment) => {
      const file = (caseData?.library ?? []).find((item) => item.relativePath === moment.filePath);
      return file?.sha256 ? `sha256:${file.sha256}` : `path:${moment.filePath.toLowerCase()}`;
    }),
  );
  const exhibits = exhibitKeys.size;
  const annotations = moments.reduce(
    (total, moment) => total + (moment.annotations?.length ?? 0),
    0,
  );
  const presentationEvents = caseData?.presentationLog?.length ?? 0;
  const pdfLibrary = (caseData?.library ?? []).filter(
    (file) => file.fileType === "pdf" || /\.pdf$/i.test(file.fileName || file.relativePath || ""),
  );
  const analyzedPdfs = pdfLibrary.filter((file) => Boolean(file.analysis?.pdf));
  const forensicAnomalyCount = analyzedPdfs.reduce(
    (total, file) => total + (file.analysis?.pdf?.anomalies?.length ?? 0),
    0,
  );
  const forensicFilesWithAnomalies = analyzedPdfs.filter(
    (file) => (file.analysis?.pdf?.anomalies?.length ?? 0) > 0,
  ).length;

  useEffect(() => {
    setReportProfile(normaliseReportProfile(caseData?.reportProfile));
  }, [caseData?.reportProfile, folderPath]);

  useEffect(() => {
    if (!folderPath) {
      setDestinationMode("case");
      setDestinationDir(null);
      return;
    }
    try {
      const saved = localStorage.getItem(`lex_report_destination_${folderPath}`);
      if (saved) {
        const parsed = JSON.parse(saved) as { mode?: "case" | "folder" | "ask"; dir?: string | null };
        if (parsed.mode) setDestinationMode(parsed.mode);
        if (parsed.dir) setDestinationDir(parsed.dir);
      }
    } catch {
      /* destination defaults are non-critical */
    }
  }, [folderPath]);

  const caseReportsDirectory = folderPath
    ? `${folderPath.replace(/[\\/]+$/, "")}/Reports`
    : undefined;
  const activeDirectory = destinationMode === "ask"
    ? null
    : destinationMode === "case"
      ? caseReportsDirectory
      : destinationDir;

  const applyExportContext = () => {
    setReportExportContext({
      directory: activeDirectory,
      mode: destinationMode === "ask" ? "ask" : "auto",
      profile: reportProfile,
    });
  };

  const rememberDestination = (mode: "case" | "folder" | "ask", dir: string | null) => {
    setDestinationMode(mode);
    setDestinationDir(dir);
    if (!folderPath) return;
    try {
      localStorage.setItem(`lex_report_destination_${folderPath}`, JSON.stringify({ mode, dir }));
    } catch {
      /* ignore */
    }
  };

  const chooseReportDirectory = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: "Choose report export folder" });
      if (typeof selected === "string" && selected.trim()) {
        rememberDestination("folder", selected);
      }
    } catch {
      /* cancelled */
    }
  };

  const saveReportProfile = async () => {
    if (!caseData) return;
    try {
      await patchCase((current) => ({ ...current, reportProfile }));
      setProfileNotice("Report standard saved to this case.");
      window.setTimeout(() => setProfileNotice(null), 2200);
    } catch (err) {
      setError(`Could not save the report standard: ${describeError(err)}`);
    }
  };

  const applyPreset = (presetId: string) => {
    const preset = REPORT_PRESETS.find((item) => item.id === presetId);
    if (preset) setReportProfile({ ...preset.profile });
  };

  const run = async (id: string, task: () => Promise<string | null>) => {
    if (busyOp) return;
    setBusyOp(id);
    setError(null);
    setResult(null);
    setProgress(null);
    try {
      const path = await task();
      if (path) {
        setResult(`Saved to ${path}`);
        void appendActivity("report:export", id);
      }
    } catch (err) {
      setError(`Could not create the export: ${describeError(err)}`);
    } finally {
      setBusyOp(null);
      setProgress(null);
    }
  };

  const handle = (id: string, task: (options: ExportOptions) => Promise<string | null>) => {
    if (!folderPath || !caseData) return;
    const options: ExportOptions = {
      folderPath,
      caseData,
      preparedBy: editor.name.trim() || undefined,
      progress: (next) => setProgress(next),
    };
    applyExportContext();
    void run(id, () => task(options));
  };

  const fallbackPdf = async () => {
    if (!ready || busy) return;
    setBusyOp("fallback");
    setError(null);
    setResult(null);
    setProgress(null);
    try {
      await exportFallbackDeck();
      setResult("Fallback PDF created. Choose where to save it in the download prompt.");
    } catch (err) {
      setError(`Could not create the fallback PDF: ${describeError(err)}`);
    } finally {
      setBusyOp(null);
    }
  };

  const caseBundle = async () => {
    if (!folderPath || !caseData || busy) return;
    applyExportContext();
    setBusyOp("bundle");
    setError(null);
    setResult(null);
    setProgress(null);
    try {
      const destination = await pickExportPath(
        `${safeFileStem(caseData.caseTitle || "case")}_bundle.zip`,
        "Case bundle",
        ["zip"],
      );
      if (!destination) return;
      const written = await exportCaseBundle(destination);
      setResult(`Saved to ${written}`);
      void appendActivity("report:bundle");
    } catch (err) {
      setError(`Could not build the case bundle: ${describeError(err)}`);
    } finally {
      setBusyOp(null);
    }
  };

  const forensicAuditPdf = () => {
    if (!caseData || busy) return;
    applyExportContext();
    void run("forensic-pdf", () =>
      exportForensicAuditPdf(caseData, (next) => setProgress(next), {
        fullDetail: auditFullDetail,
        onlyPaths: auditScope === "selected" ? [...auditSelected] : undefined,
        sections: auditSections,
      }),
    );
  };

  const forensicAuditHtml = () => {
    if (!caseData || busy) return;
    applyExportContext();
    void run("forensic-html", () =>
      exportForensicAuditHtml(caseData, {
        fullDetail: auditFullDetail,
        onlyPaths: auditScope === "selected" ? [...auditSelected] : undefined,
        sections: auditSections,
      }),
    );
  };

  const progressPct =
    progress && typeof progress.current === "number" && progress.total
      ? Math.round((progress.current / Math.max(1, progress.total)) * 100)
      : null;

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <div className="max-w-6xl mx-auto p-6 lg:p-8 space-y-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-3xl font-black text-slate-900">Reports &amp; Exports</h1>
            <p className="text-sm text-slate-500 mt-1 max-w-2xl">
              Create court-ready documents from this case. Everything is generated offline on this
              computer and written where you choose.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <StatChip label="moments" value={moments.length} />
            <StatChip label="exhibits" value={exhibits} />
            <StatChip label="annotations" value={annotations} />
            <StatChip label="presentation events" value={presentationEvents} />
          </div>
        </header>

        <div className="sticky top-0 z-20 -mx-2 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white/95 px-3 py-2 shadow-sm backdrop-blur">
          <span className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-400">Quick jump</span>
          <button type="button" onClick={() => document.getElementById("report-standard")?.scrollIntoView({ behavior: "smooth" })} className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-bold text-slate-700">Report standard</button>
          <button type="button" onClick={() => document.getElementById("export-tools")?.scrollIntoView({ behavior: "smooth" })} className="rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-bold text-white">Export tools</button>
          <span className="ml-auto text-[10px] text-slate-400">All exports are generated offline</span>
        </div>

        {!folderPath && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-900">
            <span className="font-bold">Open a case folder first.</span> Reports are built from the
            case loaded in the shared folder.
          </div>
        )}
        {folderPath && !caseData && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-900">
            This case has not finished loading yet. Try again in a moment.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-2xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-700 break-all"
          >
            {error}
          </div>
        )}
        {result && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-5 py-4 text-sm text-emerald-800 break-all">
            <span className="font-bold">Export complete. </span>
            {result}
          </div>
        )}

        {progress && (
          <div className="rounded-2xl border border-blue-200 bg-blue-50 px-5 py-4" aria-live="polite">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
              <span className="text-sm font-semibold text-blue-900 truncate">
                {progress.message}
              </span>
              {progressPct !== null && (
                <span className="text-xs font-bold text-blue-800">{progressPct}%</span>
              )}
            </div>
            <div className="h-2 bg-blue-100 rounded-full overflow-hidden">
              <div
                className={`h-full bg-blue-600 ${progressPct === null ? "animate-pulse" : "transition-all"}`}
                style={{ width: progressPct === null ? "35%" : `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        <section id="report-standard" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-[10px] font-black uppercase tracking-[0.18em] text-blue-600">Report standard</div>
              <h2 className="mt-1 text-lg font-black text-slate-900">One format for this case</h2>
              <p className="text-xs text-slate-500">Applied to chronology, exhibit list, print packet, slides, and forensic audit exports. Formatting preset only — verify local filing rules.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void saveReportProfile()} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white">Save standard</button>
              <button type="button" onClick={() => { setReportProfile({ ...DEFAULT_REPORT_PROFILE }); setProfileNotice(null); }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Reset</button>
            </div>
          </div>
          {profileNotice && <div className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">{profileNotice}</div>}
          <div className="mt-4 grid gap-5 lg:grid-cols-2">
            <div className="space-y-3">
              <label className="block text-[10px] font-black uppercase tracking-[0.14em] text-slate-500">Regional preset
                <select value={REPORT_PRESETS.find((preset) => preset.profile.standard === reportProfile.standard)?.id ?? "custom"} onChange={(event) => applyPreset(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal normal-case tracking-normal">
                  {REPORT_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                  <option value="custom">Custom</option>
                </select>
              </label>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">Jurisdiction
                  <input value={reportProfile.jurisdiction} onChange={(event) => updateProfile({ jurisdiction: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal" />
                </label>
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">Court / tribunal
                  <input value={reportProfile.court} onChange={(event) => updateProfile({ court: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal" />
                </label>
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">Date style
                  <select value={reportProfile.dateFormat} onChange={(event) => updateProfile({ dateFormat: event.target.value as ReportProfile["dateFormat"] })} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal normal-case tracking-normal">
                    <option value="YMD">2021-03-04 (ISO)</option>
                    <option value="DMY">4 March 2021</option>
                    <option value="MDY">March 4, 2021</option>
                  </select>
                </label>
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">Exhibit label
                  <input value={reportProfile.exhibitLabel} onChange={(event) => updateProfile({ exhibitLabel: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal" />
                </label>
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500 sm:col-span-2">Confidentiality footer
                  <input value={reportProfile.confidentiality} onChange={(event) => updateProfile({ confidentiality: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal" />
                </label>
                <label className="block text-[10px] font-black uppercase tracking-[0.12em] text-slate-500 sm:col-span-2">Prepared for
                  <input value={reportProfile.preparedFor} onChange={(event) => updateProfile({ preparedFor: event.target.value })} placeholder="Optional: court, judge, client or matter reference" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal" />
                </label>
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-[10px] font-black uppercase tracking-[0.14em] text-slate-500">Where should reports go?</div>
              <div className="mt-2 space-y-2 text-sm text-slate-700">
                <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
                  <input type="radio" checked={destinationMode === "case"} onChange={() => rememberDestination("case", destinationDir)} className="mt-1" />
                  <span><b>Reports folder in the case</b><span className="block text-[11px] text-slate-500">Creates a new <code>Reports/</code> folder beside the case files.</span></span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
                  <input type="radio" checked={destinationMode === "folder"} onChange={() => { if (destinationDir) rememberDestination("folder", destinationDir); else void chooseReportDirectory(); }} className="mt-1" />
                  <span><b>Choose a folder</b><span className="block break-all text-[11px] text-slate-500">{destinationDir || "No folder selected yet."}</span></span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
                  <input type="radio" checked={destinationMode === "ask"} onChange={() => rememberDestination("ask", destinationDir)} className="mt-1" />
                  <span><b>Ask me each time</b><span className="block text-[11px] text-slate-500">The save dialog opens inside the selected folder.</span></span>
                </label>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void chooseReportDirectory()} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Choose folder…</button>
                <span className="break-all text-[10px] text-slate-500">{activeDirectory || "Ask on each export"}</span>
              </div>
              <p className="mt-2 text-[10px] leading-relaxed text-slate-500">The folder is created automatically on the first export. Existing files are not overwritten; an automatic export gets a time suffix.</p>
            </div>
          </div>
        </section>

        <div id="export-tools" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <ReportCard
            icon="🕘"
            title="Chronology Report"
            description="Every event in date order with exhibit numbers, dates, and summaries."
          >
            <ExportButton
              label="PDF"
              primary
              onClick={() => handle("chronology-pdf", exportChronologyPdf)}
              disabled={!ready}
              busy={busyOp === "chronology-pdf"}
            />
            <ExportButton
              label="DOCX"
              onClick={() => handle("chronology-docx", exportChronologyDocx)}
              disabled={!ready}
              busy={busyOp === "chronology-docx"}
            />
            <ExportButton
              label="HTML"
              onClick={() => handle("chronology-html", exportChronologyHtml)}
              disabled={!ready}
              busy={busyOp === "chronology-html"}
            />
          </ReportCard>

          <ReportCard
            icon="📑"
            title="Exhibit List"
            description="A clean list of every exhibit with status, witness, and source file."
          >
            <ExportButton
              label="PDF"
              primary
              onClick={() => handle("exhibit-list-pdf", exportExhibitListPdf)}
              disabled={!ready}
              busy={busyOp === "exhibit-list-pdf"}
            />
            <ExportButton
              label="DOCX"
              onClick={() => handle("exhibit-list-docx", exportExhibitListDocx)}
              disabled={!ready}
              busy={busyOp === "exhibit-list-docx"}
            />
          </ReportCard>

          <ReportCard
            icon="🖥️"
            title="Case Summary Slides"
            description="A guided walkthrough: one slide per moment with its first page image."
          >
            <ExportButton
              label="PPTX"
              primary
              onClick={() => handle("summary-pptx", exportSummaryPptx)}
              disabled={!ready}
              busy={busyOp === "summary-pptx"}
            />
          </ReportCard>

          <ReportCard
            icon="🖨️"
            title="Print Packet"
            description={`Cover page, chronology, and the first two pages of up to ${PRINT_PACKET_MOMENT_CAP} exhibits — ready to print and hand up.`}
            highlight
          >
            <ExportButton
              label="Print Packet PDF"
              primary
              onClick={() => handle("print-packet", exportPrintPacketPdf)}
              disabled={!ready}
              busy={busyOp === "print-packet"}
            />
          </ReportCard>

          <ReportCard
            icon="🔎"
            title="Forensic Audit"
            description="Court-ready PDF metadata audit: SHA-256, raw dates, XMP, revisions, page encodings and derived DPI, with an anomaly register and follow-up requests."
            highlight
          >
            {pdfLibrary.length === 0 ? (
              <div className="w-full text-xs text-slate-500">
                No PDFs in this case library yet. Add PDFs in Documents to make a forensic audit
                possible.
              </div>
            ) : (
              <div className="w-full flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold text-slate-600">
                <span>
                  <span className="text-sm font-black text-slate-900">{analyzedPdfs.length}</span> of{" "}
                  {pdfLibrary.length} PDFs analyzed
                </span>
                <span>
                  <span className="text-sm font-black text-slate-900">{forensicAnomalyCount}</span>{" "}
                  anomalies in {forensicFilesWithAnomalies} file
                  {forensicFilesWithAnomalies === 1 ? "" : "s"}
                </span>
              </div>
            )}
            {pdfLibrary.length > 0 && analyzedPdfs.length === 0 && (
              <div className="w-full rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
                <span className="font-bold">No PDF analysis yet.</span> Open Documents and run{" "}
                <span className="font-semibold">Analyze dates &amp; metadata</span>, then export
                this audit.
              </div>
            )}
            <ExportButton
              label="Choose scope & contents…"
              onClick={() => setAuditOpen(true)}
              disabled={!ready || analyzedPdfs.length === 0}
              busy={false}
              title="Choose which analyzed PDFs and which sections the audit should contain"
            />
            <ExportButton
              label="Forensic Audit PDF"
              primary
              onClick={forensicAuditPdf}
              disabled={!ready || analyzedPdfs.length === 0}
              busy={busyOp === "forensic-pdf"}
              title="Full forensic metadata audit with page tables, anomaly register and requests"
            />
            <ExportButton
              label="HTML"
              onClick={forensicAuditHtml}
              disabled={!ready || analyzedPdfs.length === 0}
              busy={busyOp === "forensic-html"}
              title="Portable web version of the forensic audit"
            />
          </ReportCard>

          <ReportCard
            icon="▶️"
            title="Presentation Log"
            description="What was shown in court, when, and in what order."
          >
            <ExportButton
              label="CSV"
              onClick={() => handle("log-csv", exportPresentationLogCsv)}
              disabled={!ready}
              busy={busyOp === "log-csv"}
            />
            <ExportButton
              label="PDF"
              primary
              onClick={() => handle("log-pdf", exportPresentationLogPdf)}
              disabled={!ready}
              busy={busyOp === "log-pdf"}
            />
          </ReportCard>

          <ReportCard
            icon="✏️"
            title="Annotation Report"
            description="Every saved highlight, note, and redaction listed by exhibit page."
          >
            <ExportButton
              label="PDF"
              primary
              onClick={() => handle("annotations-pdf", exportAnnotationReportPdf)}
              disabled={!ready}
              busy={busyOp === "annotations-pdf"}
            />
          </ReportCard>

          <ReportCard
            icon="🕘"
            title="Version History"
            description="Browse automatic save history, preview a version, restore it, or export a copy."
          >
            <ExportButton
              label="Open Version History"
              onClick={() => setHistoryOpen(true)}
              disabled={!folderPath}
              busy={false}
              primary
            />
          </ReportCard>

          <ReportCard
            icon="💾"
            title="Case Backup"
            description="Take the whole case with you: a zip bundle for transfer, or a simple fallback PDF."
          >
            <ExportButton
              label="Case Bundle (.zip)"
              primary
              onClick={() => void caseBundle()}
              disabled={!ready}
              busy={busyOp === "bundle"}
              title="Creates a zip with the timeline, exhibits, manifest, and recent version history"
            />
            <ExportButton
              label="Fallback PDF"
              onClick={() => void fallbackPdf()}
              disabled={!ready}
              busy={busyOp === "fallback"}
              title="One landscape page per moment — useful when a file cannot be embedded"
            />
          </ReportCard>
        </div>

        <footer className="text-xs text-slate-400 pb-2">
          Reports are generated locally with jsPDF, docx, and PptxGenJS. No case data leaves this
          computer.
        </footer>
      </div>

      {auditOpen && caseData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900">Configure forensic audit</h2>
                <p className="text-xs text-slate-500">Choose the PDFs and the sections to include.</p>
              </div>
              <button type="button" onClick={() => setAuditOpen(false)} className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100">✕</button>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-sm">
              <div>
                <div className="font-bold text-slate-800 mb-2">Scope</div>
                <label className="flex items-center gap-2 mb-1"><input type="radio" checked={auditScope === "all"} onChange={() => setAuditScope("all")} /> All {analyzedPdfs.length} analyzed PDFs</label>
                <label className="flex items-center gap-2 mb-2"><input type="radio" checked={auditScope === "selected"} onChange={() => setAuditScope("selected")} /> Only selected PDFs</label>
                {auditScope === "selected" && (
                  <div className="rounded-xl border border-slate-200">
                    <div className="flex gap-2 p-2 border-b border-slate-100">
                      <button type="button" className="rounded bg-slate-100 px-2 py-1 text-xs" onClick={() => setAuditSelected(new Set(analyzedPdfs.map((f) => f.relativePath)))}>Select all</button>
                      <button type="button" className="rounded bg-slate-100 px-2 py-1 text-xs" onClick={() => setAuditSelected(new Set())}>Clear</button>
                      <span className="text-xs text-slate-500 self-center">{auditSelected.size} selected</span>
                    </div>
                    <div className="max-h-40 overflow-y-auto p-2 space-y-1">
                      {analyzedPdfs.map((file) => (
                        <label key={file.relativePath} className="flex items-center gap-2 text-xs">
                          <input type="checkbox" checked={auditSelected.has(file.relativePath)} onChange={(event) => setAuditSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(file.relativePath); else next.delete(file.relativePath); return next; })} />
                          <span className="truncate">{file.relativePath}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <div>
                <div className="font-bold text-slate-800 mb-2">Contents</div>
                <label className="flex items-center gap-2 mb-1"><input type="checkbox" checked={auditSections.pages} onChange={(event) => setAuditSections((value) => ({ ...value, pages: event.target.checked }))} /> Page-level geometry, encodings and DPI</label>
                <label className="flex items-center gap-2 mb-1"><input type="checkbox" checked={auditSections.anomalies} onChange={(event) => setAuditSections((value) => ({ ...value, anomalies: event.target.checked }))} /> Anomaly register</label>
                <label className="flex items-center gap-2 mb-1"><input type="checkbox" checked={auditSections.arithmetic} onChange={(event) => setAuditSections((value) => ({ ...value, arithmetic: event.target.checked }))} /> DPI and timestamp arithmetic</label>
                <label className="flex items-center gap-2 mb-2"><input type="checkbox" checked={auditSections.requests} onChange={(event) => setAuditSections((value) => ({ ...value, requests: event.target.checked }))} /> Follow-up requests</label>
                <label className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 px-2 py-1.5"><input type="checkbox" checked={auditFullDetail} onChange={(event) => setAuditFullDetail(event.target.checked)} /> Full detail: every analyzed PDF and every captured page (may be very large)</label>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 border-t border-slate-200 px-5 py-3">
              <button type="button" className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-bold text-white" onClick={() => { setAuditOpen(false); forensicAuditPdf(); }}>Generate PDF</button>
              <button type="button" className="rounded-xl bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700" onClick={() => { setAuditOpen(false); forensicAuditHtml(); }}>Generate HTML</button>
            </div>
          </div>
        </div>
      )}

      {historyOpen && <VersionHistory onClose={() => setHistoryOpen(false)} />}
    </div>
  );
}
