import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { message as showMessage } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { bestEvidenceDate } from "../utils/evidenceDate";
import { newId } from "../utils/uuid";
import type { EvidenceAnalysis, LibraryFile, TimelineMoment } from "../types/schema";
import type { AutopilotEventProposal, AutopilotIssue, AutopilotRun, AutopilotStats, AutopilotTimelineProposal } from "../types/autopilot";
import { EMPTY_AUTOPILOT_STATS } from "../types/autopilot";
import type { PageId } from "../types/navigation";
import { FocusedTimelineBuilder } from "./FocusedTimelineBuilder";

const pathKey = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function titleFor(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\w/, (letter) => letter.toUpperCase());
}

function timelineFileType(value: string | undefined): TimelineMoment["fileType"] {
  switch (value) {
    case "pdf":
    case "image":
    case "video":
    case "audio":
    case "document":
    case "spreadsheet":
    case "email":
    case "html":
    case "text":
      return value;
    case "transcript":
      return "text";
    default:
      return "other";
  }
}

function sortMoments(a: TimelineMoment, b: TimelineMoment): number {
  return a.date.localeCompare(b.date) || (a.exhibitNumber || "").localeCompare(b.exhibitNumber || "", undefined, { numeric: true });
}

function stageLabel(stage: AutopilotRun["stage"]): string {
  switch (stage) {
    case "inventory": return "Inventorying the case folder";
    case "reading": return "Reading evidence & auditing dates";
    case "proposals": return "Assembling proposals";
    case "ready": return "Ready for review";
    case "failed": return "Run failed";
    case "cancelled": return "Cancelled";
    default: return "Working";
  }
}

function confidenceTone(confidence: string): string {
  switch (confidence) {
    case "highest": return "bg-red-100 text-red-800";
    case "high": return "bg-orange-100 text-orange-800";
    case "medium-high": return "bg-emerald-100 text-emerald-800";
    case "medium": return "bg-cyan-100 text-cyan-800";
    case "low": return "bg-slate-200 text-slate-700";
    default: return "bg-slate-100 text-slate-500";
  }
}

interface Props {
  onNavigate: (page: PageId) => void;
}

export function AutopilotPage({ onNavigate }: Props) {
  const {
    folderPath,
    caseData,
    myRole,
    patchCase,
    createCaseTimeline,
  } = useCaseStore();
  const readOnly = myRole === "viewer";
  const moments = useMemo(() => caseData?.moments ?? [], [caseData?.moments]);
  const library = useMemo(() => caseData?.library ?? [], [caseData?.library]);
  const [runs, setRuns] = useState<AutopilotRun[]>([]);
  const [activeRun, setActiveRun] = useState<AutopilotRun | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"run" | "review" | "timelines">("run");
  const [selectedEvents, setSelectedEvents] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(100);
  const [approving, setApproving] = useState(false);

  const timelinePaths = useMemo(
    () => new Set(moments.map((moment) => pathKey(moment.filePath))),
    [moments],
  );

  const loadRuns = async () => {
    if (!folderPath) {
      setRuns([]);
      setActiveRun(null);
      return;
    }
    try {
      const loaded = await invoke<AutopilotRun[]>("list_autopilot_runs", { folderPath });
      setRuns(Array.isArray(loaded) ? loaded : []);
      if (!activeRun && loaded.length > 0) setActiveRun(loaded[0]);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    void loadRuns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPath]);

  const persist = async (run: AutopilotRun): Promise<void> => {
    if (!folderPath) return;
    try {
      await invoke("save_autopilot_run", {
        folderPath,
        runId: run.id,
        jsonContent: JSON.stringify(run),
      });
      setRuns((current) => [run, ...current.filter((item) => item.id !== run.id)]);
    } catch (err) {
      setError(`Could not save Autopilot run: ${String(err)}`);
    }
  };

  const startRun = async () => {
    if (!folderPath || readOnly || running) return;
    setRunning(true);
    setError(null);
    setSelectedEvents(new Set());
    setVisibleLimit(100);
    setTab("run");
    const now = new Date().toISOString();
    let run: AutopilotRun = {
      version: 1,
      id: `run-${Date.now()}`,
      createdAt: now,
      updatedAt: now,
      status: "running",
      stage: "inventory",
      progress: 2,
      stageLabel: stageLabel("inventory"),
      stats: { ...EMPTY_AUTOPILOT_STATS },
      events: [],
      issues: [],
      timelines: [],
      audit: [{ at: now, action: "autopilot:start" }],
    };
    setActiveRun(run);
    await persist(run);

    const push = async (patch: Partial<AutopilotRun>) => {
      run = { ...run, ...patch, updatedAt: new Date().toISOString() };
      setActiveRun(run);
      await persist(run);
    };

    try {
      let workingLibrary = library;
      if (workingLibrary.length === 0) {
        workingLibrary = await invoke<LibraryFile[]>("scan_library", {
          folderPath,
          includeSubfolders: true,
        });
        if (!Array.isArray(workingLibrary) || workingLibrary.length === 0) {
          throw new Error("No files were found in this case folder.");
        }
        await patchCase((current) => ({ ...current, library: workingLibrary }));
      }

      const targets = workingLibrary.filter((file) => !file.missing);
      const analyses = new Map<string, EvidenceAnalysis>();
      const chunkSize = 75;
      await push({
        progress: 6,
        stage: "reading",
        stageLabel: stageLabel("reading"),
        stats: { ...run.stats, documents: targets.length },
        audit: [...run.audit, { at: new Date().toISOString(), action: "autopilot:inventory", detail: `${targets.length} files` }],
      });

      for (let index = 0; index < targets.length; index += chunkSize) {
        const chunk = targets.slice(index, index + chunkSize);
        const paths = chunk.map((file) => file.relativePath);
        try {
          const results = await invoke<EvidenceAnalysis[]>("analyze_evidence", {
            folderPath,
            filesJson: JSON.stringify(paths),
            maxFiles: null,
          });
          for (const analysis of Array.isArray(results) ? results : []) {
            if (analysis.relativePath) analyses.set(pathKey(analysis.relativePath), analysis);
          }
        } catch (err) {
          run.issues.push({
            id: `issue-chunk-${index}`,
            kind: "no-analysis",
            severity: "medium",
            title: "Analysis chunk failed",
            detail: String(err),
            status: "open",
          });
        }
        const done = Math.min(targets.length, index + chunk.length);
        const progress = 8 + Math.round((done / Math.max(1, targets.length)) * 62);
        await push({
          progress,
          stage: "reading",
          stageLabel: `Reading evidence & auditing dates · ${done.toLocaleString()} / ${targets.length.toLocaleString()}`,
          stats: { ...run.stats, analyzed: analyses.size },
        });
      }

      // Persist analyses into the normal library so Documents/timeline benefits.
      const nextLibrary = workingLibrary.map((file) => {
        const analysis = analyses.get(pathKey(file.relativePath));
        return analysis ? { ...file, analysis } : file;
      });
      await patchCase((current) => ({ ...current, library: nextLibrary }));

      await push({
        progress: 74,
        stage: "proposals",
        stageLabel: stageLabel("proposals"),
        stats: { ...run.stats, analyzed: analyses.size },
      });

      const existingByPath = new Map(moments.map((moment) => [pathKey(moment.filePath), moment]));
      const events: AutopilotEventProposal[] = [];
      const issues: AutopilotIssue[] = [...run.issues];
      let counter = 0;
      for (const file of nextLibrary) {
        const key = pathKey(file.relativePath);
        const analysis = analyses.get(key) ?? file.analysis;
        if (!analysis) {
          issues.push({
            id: `issue-no-analysis-${counter}`,
            kind: "no-analysis",
            severity: "medium",
            title: "Could not analyze this document",
            detail: file.relativePath,
            documentPath: file.relativePath,
            status: "open",
          });
          continue;
        }
        const existing = existingByPath.get(key);
        const best = bestEvidenceDate(analysis);
        if (existing) {
          if (!existing.dateManual && best && best.date !== existing.date) {
            issues.push({
              id: `issue-existing-date-${counter}`,
              kind: "existing-date",
              severity: "medium",
              title: "Existing timeline date differs from evidence",
              detail: `${existing.title}: timeline ${existing.date} · proposed ${best.date} (${best.source})`,
              documentPath: file.relativePath,
              status: "open",
            });
          }
          continue;
        }
        if (!best) {
          issues.push({
            id: `issue-no-date-${counter}`,
            kind: "missing-date",
            severity: "high",
            title: "No usable date found",
            detail: file.relativePath,
            documentPath: file.relativePath,
            status: "open",
          });
          continue;
        }
        counter += 1;
        const reasons: string[] = [];
        if (analysis.redFlag) reasons.push("Forensic date red flag");
        if (best.confidence === "low" || best.confidence === "lowest" || best.confidence === "medium") {
          reasons.push(`${best.confidence} confidence — verify before approval`);
        }
        events.push({
          id: `event-${counter}`,
          kind: "event",
          documentPath: file.relativePath,
          fileName: file.fileName,
          fileType: file.fileType,
          title: titleFor(file.fileName),
          date: best.date,
          dateSource: best.source,
          confidence: best.confidence,
          reasons,
          status: "pending",
        });
        if (analysis.redFlag) {
          issues.push({
            id: `issue-red-flag-${counter}`,
            kind: "red-flag",
            severity: "high",
            title: "Forensic date red flag",
            detail: `${file.fileName}: ${analysis.flags.slice(0, 2).join(" · ") || "metadata/date mismatch"}`,
            documentPath: file.relativePath,
            status: "open",
          });
        }
        if (best.confidence === "low" || best.confidence === "lowest") {
          issues.push({
            id: `issue-low-confidence-${counter}`,
            kind: "low-confidence",
            severity: "medium",
            title: "Low-confidence timeline date",
            detail: `${file.fileName}: ${best.date} from ${best.source}`,
            documentPath: file.relativePath,
            status: "open",
          });
        }
        if (file.duplicateOf) {
          issues.push({
            id: `issue-duplicate-${counter}`,
            kind: "duplicate",
            severity: "low",
            title: "Duplicate exhibit",
            detail: `${file.fileName} duplicates ${file.duplicateOf}`,
            documentPath: file.relativePath,
            status: "open",
          });
        }
      }

      const timelines: AutopilotTimelineProposal[] = [];
      if (events.length > 0) {
        timelines.push({
          id: "timeline-master",
          name: "Master chronology",
          description: "Every proposed event, in date order.",
          kind: "master",
          eventIds: events.map((event) => event.id),
          status: "proposed",
        });
        const byWitness = new Map<string, AutopilotEventProposal[]>();
        for (const event of events) {
          const file = nextLibrary.find((item) => pathKey(item.relativePath) === pathKey(event.documentPath));
          const witness = file?.witness?.trim();
          if (!witness) continue;
          const list = byWitness.get(witness) ?? [];
          list.push(event);
          byWitness.set(witness, list);
        }
        for (const [witness, list] of byWitness) {
          if (list.length < 2) continue;
          timelines.push({
            id: `timeline-witness-${timelines.length}`,
            name: `Witness — ${witness}`,
            description: `Proposed chronology for ${witness}.`,
            kind: "witness",
            eventIds: list.map((event) => event.id),
            status: "proposed",
          });
        }
      }

      const stats: AutopilotStats = {
        documents: nextLibrary.length,
        analyzed: analyses.size,
        eventProposals: events.length,
        issues: issues.filter((issue) => issue.status === "open").length,
        proposedTimelines: timelines.length,
        existingMoments: existingByPath.size,
      };
      await push({
        status: "ready",
        stage: "ready",
        stageLabel: stageLabel("ready"),
        progress: 100,
        stats,
        events,
        issues,
        timelines,
        audit: [
          ...run.audit,
          { at: new Date().toISOString(), action: "autopilot:proposals", detail: `${events.length} events, ${timelines.length} timelines, ${issues.length} issues` },
        ],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      await push({
        status: "failed",
        stage: "failed",
        stageLabel: stageLabel("failed"),
        error: message,
        progress: 100,
        audit: [...run.audit, { at: new Date().toISOString(), action: "autopilot:failed", detail: message }],
      });
    } finally {
      setRunning(false);
    }
  };

  const toggleEvent = (id: string) => {
    setSelectedEvents((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const approveSelected = async () => {
    if (!activeRun || !folderPath || readOnly || selectedEvents.size === 0) return;
    setApproving(true);
    setError(null);
    try {
      const proposals = activeRun.events.filter(
        (event) => selectedEvents.has(event.id) && event.status === "pending",
      );
      if (proposals.length === 0) return;
      const newMoments: TimelineMoment[] = proposals.map((proposal) => {
        const file = library.find((item) => pathKey(item.relativePath) === pathKey(proposal.documentPath));
        return {
          id: newId(),
          exhibitNumber: file?.exhibitNumber?.trim() ?? "",
          date: proposal.date,
          title: proposal.title,
          filePath: proposal.documentPath,
          fileType: timelineFileType(file?.fileType),
          sticker: "none",
          highlights: [],
          summary: file?.notes?.trim() || undefined,
          tags: (file?.tags ?? []).length > 0 ? [...(file?.tags ?? [])] : undefined,
          witness: file?.witness,
          exhibitStatus: file?.exhibitStatus ?? "none",
        };
      });
      const idByProposal = new Map(proposals.map((proposal, index) => [proposal.id, newMoments[index].id]));
      await patchCase(
        (current) => ({
          ...current,
          moments: [...current.moments, ...newMoments].sort(sortMoments),
        }),
        {
          activity: {
            action: "autopilot:approve-events",
            detail: `${newMoments.length} proposed event(s) approved`,
          },
        },
      );
      const nextEvents = activeRun.events.map((event) =>
        idByProposal.has(event.id)
          ? { ...event, status: "approved" as const, approvedMomentId: idByProposal.get(event.id) }
          : event,
      );
      const nextRun: AutopilotRun = {
        ...activeRun,
        updatedAt: new Date().toISOString(),
        events: nextEvents,
        stats: {
          ...activeRun.stats,
          eventProposals: nextEvents.length,
          existingMoments: moments.length + newMoments.length,
        },
        audit: [
          ...activeRun.audit,
          { at: new Date().toISOString(), action: "autopilot:approve", detail: `${newMoments.length} event(s)` },
        ],
      };
      setActiveRun(nextRun);
      setSelectedEvents(new Set());
      await persist(nextRun);
      if (activeRun.issues.some((issue) => issue.status === "open")) {
        setTab("review");
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setApproving(false);
    }
  };

  const rejectSelected = async () => {
    if (!activeRun || selectedEvents.size === 0) return;
    const nextEvents = activeRun.events.map((event) =>
      selectedEvents.has(event.id) && event.status === "pending"
        ? { ...event, status: "rejected" as const }
        : event,
    );
    const nextRun: AutopilotRun = {
      ...activeRun,
      updatedAt: new Date().toISOString(),
      events: nextEvents,
      stats: {
        ...activeRun.stats,
        eventProposals: nextEvents.filter((event) => event.status !== "rejected").length,
      },
      audit: [...activeRun.audit, { at: new Date().toISOString(), action: "autopilot:reject", detail: `${selectedEvents.size} event(s)` }],
    };
    setActiveRun(nextRun);
    setSelectedEvents(new Set());
    await persist(nextRun);
  };

  const dismissIssue = async (issueId: string) => {
    if (!activeRun) return;
    const nextRun: AutopilotRun = {
      ...activeRun,
      updatedAt: new Date().toISOString(),
      issues: activeRun.issues.map((issue) =>
        issue.id === issueId ? { ...issue, status: "dismissed" as const } : issue,
      ),
      stats: {
        ...activeRun.stats,
        issues: activeRun.issues.filter((issue) => issue.status === "open" && issue.id !== issueId).length,
      },
      audit: [...activeRun.audit, { at: new Date().toISOString(), action: "autopilot:dismiss-issue", detail: issueId }],
    };
    setActiveRun(nextRun);
    await persist(nextRun);
  };

  const createProposedTimeline = async (proposal: AutopilotTimelineProposal) => {
    if (!activeRun || !folderPath || readOnly || proposal.status === "created") return;
    const momentIds = proposal.eventIds
      .map((eventId) => activeRun.events.find((event) => event.id === eventId)?.approvedMomentId)
      .filter((id): id is string => Boolean(id));
    if (momentIds.length === 0) {
      await showMessage("Approve at least one event in this timeline before creating it.", {
        title: "No approved events",
        kind: "info",
      }).catch(() => {});
      return;
    }
    const id = await createCaseTimeline(proposal.name, momentIds, proposal.description);
    const nextRun: AutopilotRun = {
      ...activeRun,
      updatedAt: new Date().toISOString(),
      timelines: activeRun.timelines.map((timeline) =>
        timeline.id === proposal.id
          ? { ...timeline, status: "created" as const, createdTimelineId: id }
          : timeline,
      ),
      audit: [...activeRun.audit, { at: new Date().toISOString(), action: "autopilot:create-timeline", detail: `${proposal.name}: ${momentIds.length} moments` }],
    };
    setActiveRun(nextRun);
    await persist(nextRun);
  };

  const allPending = activeRun?.events.filter((event) => event.status === "pending") ?? [];
  const filteredEvents = useMemo(() => {
    if (!activeRun) return [];
    const needle = query.trim().toLowerCase();
    return activeRun.events.filter((event) =>
      !needle ||
      [event.title, event.fileName, event.date, event.dateSource, event.confidence]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [activeRun, query]);
  const visibleEvents = filteredEvents.slice(0, visibleLimit);
  const openIssues = activeRun?.issues.filter((issue) => issue.status === "open") ?? [];
  const pendingTimelines = activeRun?.timelines.filter((timeline) => timeline.status === "proposed") ?? [];

  if (!folderPath) {
    return (
      <div className="flex-1 overflow-y-auto bg-slate-50 p-8">
        <div className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-8">
          <div className="text-[11px] font-black uppercase tracking-[0.2em] text-violet-600">Case Autopilot · Beta</div>
          <h1 className="mt-2 text-3xl font-black text-slate-900">Open a case folder first</h1>
          <p className="mt-2 text-sm text-slate-600">Autopilot works inside a normal LexChrono case folder. Open a folder, then return here to run the deterministic preparation pass.</p>
          <button type="button" onClick={() => onNavigate("home")} className="mt-5 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-bold text-white">Go to Home</button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50">
      <div className="mx-auto max-w-6xl space-y-4 p-4 sm:p-6">
        <header className="rounded-3xl border border-slate-200 bg-gradient-to-br from-slate-900 via-violet-950 to-slate-900 p-5 text-white shadow-sm sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="text-[10px] font-black uppercase tracking-[0.22em] text-violet-300">Case Autopilot · Deterministic Beta</div>
              <h1 className="mt-1 text-3xl font-black">Prepare the record.<br />You approve the result.</h1>
              <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">
                Autopilot inventories the folder, reads metadata and text, runs the forensic date audit and proposes events and timelines. Nothing is added to the case until you approve it.
                This build uses deterministic tools only — no model and no case data leaves this computer.
              </p>
            </div>
            <div className="flex flex-col items-end gap-2">
              <button
                type="button"
                onClick={() => void startRun()}
                disabled={running || readOnly}
                className="rounded-xl bg-violet-500 px-5 py-3 text-sm font-black text-white shadow-lg shadow-violet-950/40 hover:bg-violet-400 disabled:opacity-40"
              >
                {running ? "Running Autopilot…" : "▶ Run Case Autopilot"}
              </button>
              <span className="text-[10px] text-slate-400">{running ? activeRun?.stageLabel : "Existing workflow is unchanged"}</span>
            </div>
          </div>
          {running && activeRun && (
            <div className="mt-4">
              <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-violet-400 transition-all" style={{ width: `${activeRun.progress}%` }} />
              </div>
              <div className="mt-1 flex justify-between text-[10px] text-slate-400"><span>{activeRun.stageLabel}</span><span>{activeRun.progress}%</span></div>
            </div>
          )}
          {error && <div className="mt-3 rounded-xl border border-red-300 bg-red-950/50 px-3 py-2 text-xs text-red-200">{error}</div>}
        </header>

        <FocusedTimelineBuilder onNavigate={onNavigate} />

        <div className="flex flex-wrap items-center gap-2">
          {([["run", "Full case pass"], ["review", `Review (${allPending.length})`], ["timelines", `Proposed timelines (${pendingTimelines.length})`]] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`rounded-xl px-4 py-2 text-xs font-bold ${tab === id ? "bg-slate-900 text-white" : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"}`}
            >
              {label}
            </button>
          ))}
          {activeRun && (
            <span className={`ml-auto rounded-full px-3 py-1 text-[10px] font-bold ${activeRun.status === "ready" ? "bg-emerald-100 text-emerald-800" : activeRun.status === "failed" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-900"}`}>
              {activeRun.status.toUpperCase()} · {new Date(activeRun.updatedAt).toLocaleString()}
            </span>
          )}
        </div>

        {tab === "run" && (
          <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
            <div className="space-y-4">
              <section className="rounded-2xl border border-slate-200 bg-white p-5">
                <h2 className="text-sm font-bold text-slate-900">What this run does</h2>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {[
                    ["01", "Inventory", "Lists files, hashes and existing library state."],
                    ["02", "Read & audit", "Runs metadata/forensic analysis and the date engine."],
                    ["03", "Propose events", "Creates one event proposal per un-timelined document with a source and confidence."],
                    ["04", "Propose timelines", "Master chronology plus witness groupings where the data supports them."],
                    ["05", "Review", "Low-confidence dates, red flags, duplicates and existing-date differences."],
                    ["06", "Approve", "Only approved events become normal LexChrono moments."],
                  ].map(([n, title, text]) => (
                    <div key={n} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="font-mono text-[10px] text-violet-600">{n}</div>
                      <div className="mt-1 text-xs font-bold text-slate-900">{title}</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-slate-600">{text}</div>
                    </div>
                  ))}
                </div>
              </section>

              {activeRun ? (
                <section className="rounded-2xl border border-slate-200 bg-white p-5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-bold text-slate-900">Run summary</h2>
                    <span className="font-mono text-[10px] text-slate-400">{activeRun.id}</span>
                  </div>
                  <div className="mt-3 grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
                    {[
                      ["Documents", activeRun.stats.documents],
                      ["Analyzed", activeRun.stats.analyzed],
                      ["Proposed events", activeRun.stats.eventProposals],
                      ["Open issues", activeRun.stats.issues],
                      ["Timelines", activeRun.stats.proposedTimelines],
                      ["On timeline", activeRun.stats.existingMoments],
                    ].map(([label, value]) => (
                      <div key={String(label)} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                        <div className="text-xl font-black text-slate-900">{Number(value).toLocaleString()}</div>
                        <div className="text-[10px] text-slate-500">{label}</div>
                      </div>
                    ))}
                  </div>
                  {activeRun.status === "running" && (
                    <p className="mt-3 text-xs text-slate-500">You can continue using Documents or Timeline while this runs. The run is saved under <code className="rounded bg-slate-100 px-1">.lex_agents</code>.</p>
                  )}
                  {activeRun.status === "ready" && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" onClick={() => setTab("review")} className="rounded-xl bg-violet-600 px-4 py-2 text-xs font-bold text-white">Review {allPending.length} proposals</button>
                      <button type="button" onClick={() => setTab("timelines")} className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-700">Proposed timelines</button>
                      <button type="button" onClick={() => void loadRuns()} className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-700">Reload history</button>
                    </div>
                  )}
                </section>
              ) : (
                <section className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
                  <div className="text-3xl">🤖</div>
                  <h2 className="mt-2 text-base font-bold text-slate-900">No Autopilot run yet</h2>
                  <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Run the deterministic pass to produce a reviewable set of events, timelines and date issues. Your current timeline will not be changed.</p>
                </section>
              )}

              {activeRun && (
                <section className="rounded-2xl border border-slate-200 bg-white p-5">
                  <h2 className="text-sm font-bold text-slate-900">Audit trail</h2>
                  <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                    {[...activeRun.audit].reverse().map((entry, index) => (
                      <div key={`${entry.at}-${index}`} className="flex gap-2 text-[11px] text-slate-500">
                        <span className="w-28 shrink-0 font-mono">{new Date(entry.at).toLocaleTimeString()}</span>
                        <span className="font-semibold text-slate-700">{entry.action}</span>
                        {entry.detail && <span className="truncate">{entry.detail}</span>}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>

            <aside className="space-y-3">
              <section className="rounded-2xl border border-slate-200 bg-white p-4">
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">Run history</h2>
                <div className="mt-2 space-y-2">
                  {runs.length === 0 && <p className="text-xs text-slate-500">No saved runs.</p>}
                  {runs.map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => { setActiveRun(run); setTab("run"); }}
                      className={`w-full rounded-xl border p-2.5 text-left ${activeRun?.id === run.id ? "border-violet-400 bg-violet-50" : "border-slate-200 hover:bg-slate-50"}`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-slate-800"><span>{new Date(run.createdAt).toLocaleDateString()}</span><span>{run.status}</span></div>
                      <div className="mt-1 text-[10px] text-slate-500">{run.stats.eventProposals} events · {run.stats.issues} issues</div>
                    </button>
                  ))}
                </div>
              </section>
              <section className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-[11px] leading-relaxed text-amber-900">
                <b>Phase 1 — deterministic.</b> No external model is used. Event extraction is document-level and date confidence comes from the existing forensic engine. Citation-backed event extraction and model agents come next.
              </section>
            </aside>
          </div>
        )}

        {tab === "review" && activeRun && (
          <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
            <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-3">
                <h2 className="text-sm font-bold text-slate-900">Proposed events</h2>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">{allPending.length} pending</span>
                <input value={query} onChange={(event) => { setQuery(event.target.value); setVisibleLimit(100); }} placeholder="Filter events…" className="ml-auto w-48 rounded-lg border border-slate-300 px-2 py-1.5 text-xs" />
              </div>
              <div className="max-h-[58vh] overflow-y-auto divide-y divide-slate-100">
                {visibleEvents.map((event) => (
                  <div key={event.id} className="flex gap-3 px-4 py-3">
                    <input type="checkbox" checked={selectedEvents.has(event.id)} onChange={() => toggleEvent(event.id)} disabled={event.status !== "pending"} className="mt-1" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-slate-900">{event.title}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[9px] font-black uppercase ${confidenceTone(event.confidence)}`}>{event.confidence}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[9px] font-bold ${event.status === "approved" ? "bg-emerald-100 text-emerald-800" : event.status === "rejected" ? "bg-red-100 text-red-700" : "bg-slate-100 text-slate-600"}`}>{event.status}</span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">{event.documentPath}</div>
                      <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-slate-600">
                        <span><b>Date:</b> {event.date}</span>
                        <span><b>Source:</b> {event.dateSource}</span>
                        <span><b>Type:</b> {event.fileType}</span>
                      </div>
                      {event.reasons.length > 0 && <div className="mt-1 text-[10px] font-semibold text-amber-700">{event.reasons.join(" · ")}</div>}
                    </div>
                  </div>
                ))}
                {visibleEvents.length === 0 && <div className="p-8 text-center text-sm text-slate-500">No proposed events match.</div>}
              </div>
              {filteredEvents.length > visibleEvents.length && (
                <div className="border-t border-slate-200 p-3 text-center">
                  <button type="button" onClick={() => setVisibleLimit((limit) => limit + 200)} className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700">Show 200 more ({(filteredEvents.length - visibleEvents.length).toLocaleString()} remaining)</button>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 bg-slate-50 px-4 py-3">
                <button type="button" onClick={() => void approveSelected()} disabled={approving || readOnly || selectedEvents.size === 0} className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-40">{approving ? "Approving…" : `Approve selected (${selectedEvents.size})`}</button>
                <button type="button" onClick={() => void rejectSelected()} disabled={selectedEvents.size === 0} className="rounded-xl bg-slate-200 px-4 py-2 text-xs font-bold text-slate-700 disabled:opacity-40">Reject selected</button>
                <button type="button" onClick={() => setSelectedEvents(new Set(allPending.map((event) => event.id)))} className="ml-auto text-[11px] font-bold text-blue-700">Select all pending</button>
              </div>
            </section>

            <aside className="space-y-3">
              <section className="rounded-2xl border border-slate-200 bg-white p-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">Review issues</h2>
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">{openIssues.length}</span>
                </div>
                <div className="mt-2 space-y-2">
                  {openIssues.slice(0, 30).map((issue) => (
                    <div key={issue.id} className="rounded-xl border border-slate-200 p-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className={`h-2 w-2 rounded-full ${issue.severity === "high" ? "bg-red-500" : issue.severity === "medium" ? "bg-amber-500" : "bg-slate-400"}`} />
                        <span className="text-[11px] font-bold text-slate-800">{issue.title}</span>
                      </div>
                      <div className="mt-1 text-[10px] leading-relaxed text-slate-500">{issue.detail}</div>
                      <button type="button" onClick={() => void dismissIssue(issue.id)} className="mt-1.5 text-[10px] font-bold text-slate-500 hover:text-slate-800">Dismiss</button>
                    </div>
                  ))}
                  {openIssues.length === 0 && <p className="text-xs text-slate-500">No open issues.</p>}
                </div>
              </section>
            </aside>
          </div>
        )}

        {tab === "timelines" && activeRun && (
          <div className="grid gap-4 md:grid-cols-2">
            {activeRun.timelines.map((timeline) => {
              const approved = timeline.eventIds.filter((eventId) => activeRun.events.find((event) => event.id === eventId)?.approvedMomentId).length;
              return (
                <section key={timeline.id} className="rounded-2xl border border-slate-200 bg-white p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[10px] font-black uppercase tracking-wider text-violet-600">{timeline.kind} proposal</div>
                      <h2 className="mt-1 text-base font-bold text-slate-900">{timeline.name}</h2>
                      <p className="mt-0.5 text-xs text-slate-500">{timeline.description}</p>
                    </div>
                    <span className="rounded-full bg-slate-100 px-2 py-1 text-[10px] font-bold text-slate-600">{timeline.eventIds.length} events</span>
                  </div>
                  <div className="mt-3 flex items-center gap-2 text-[11px]">
                    <span className="text-slate-500">{approved} approved</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100"><div className="h-full rounded-full bg-emerald-500" style={{ width: `${timeline.eventIds.length ? (approved / timeline.eventIds.length) * 100 : 0}%` }} /></div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void createProposedTimeline(timeline)}
                    disabled={readOnly || approved === 0 || timeline.status === "created"}
                    className="mt-4 w-full rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white disabled:opacity-40"
                  >
                    {timeline.status === "created" ? "Timeline created" : `Create timeline (${approved} approved)`}
                  </button>
                  <p className="mt-2 text-[10px] text-slate-400">Approve events in Review, then create the timeline. It appears in the normal Timeline selector.</p>
                </section>
              );
            })}
            {activeRun.timelines.length === 0 && <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">No proposed timelines. Run Autopilot after adding documents.</div>}
          </div>
        )}
      </div>
    </div>
  );
}
