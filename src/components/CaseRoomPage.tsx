import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { DocumentStage } from "./DocumentStage";
import type { LibraryFile, SearchHit, TimelineMoment } from "../types/schema";
import { hashMapForLibrary } from "../utils/dedupeMoments";
import type { PageId } from "../types/navigation";

type AgentId = "lead" | "scout" | "chronologist" | "theorist" | "verifier";
type Tab = "review" | "requests";
type ActionKind = "timeline" | "presentation" | "report";

interface Agent {
  id: AgentId;
  name: string;
  role: string;
  icon: string;
  task: string;
}

const AGENTS: Agent[] = [
  { id: "lead", name: "Lead Detective", role: "Orchestrates the review", icon: "🎯", task: "Read the source list. Decide what matters, identify the three questions the team must answer, and assign the next steps. Do not state facts that are not in the sources." },
  { id: "scout", name: "Evidence Scout", role: "Finds the evidence", icon: "🔎", task: "Find the strongest documents and passages for the focus. List what each one proves and what is still missing. Prefer direct quotations." },
  { id: "chronologist", name: "Chronologist", role: "Builds the order", icon: "🕘", task: "Propose a chronological sequence using only dates that appear in the sources. Flag conflicting, missing or unreliable dates. Do not invent a date." },
  { id: "theorist", name: "Case Theorist", role: "Tests the story", icon: "🧩", task: "Offer two competing explanations of the evidence. Label every explanation as HYPOTHESIS. Identify contradictions, gaps and documents that would confirm or defeat each explanation." },
  { id: "verifier", name: "Verifier", role: "Challenges every claim", icon: "🛡️", task: "Audit the prior agent notes against the sources. Separate supported findings from unsupported statements. Reject overreach, invented facts, wrong dates and uncited conclusions. End with the safest next action." },
];

interface LocalModelStatus {
  modelReady: boolean;
  modelBytes: number;
  modelTotal: number;
  binaryReady: boolean;
  serverReady: boolean;
  modelName: string;
  modelLicense: string;
  endpoint: string;
  selectedModelId?: string;
  recommendedModelId?: string;
  modelUrl?: string;
  modelFolder?: string;
  models?: Array<{ id: string; label: string; sizeMb: number; minRamGb: number; recommendedRamGb: number; quality: string; url: string; installed: boolean; selected: boolean; fitsResources: boolean }>;
  resources?: { totalRamGb: number; availableRamGb: number; diskFreeGb: number; cpuCores: number; platform: string; recommendedModelId: string; warnings: string[] };
}

interface DownloadProgress {
  downloaded: number;
  total: number;
  percent: number;
  phase: string;
}

interface SourceCard {
  id: string;
  path: string;
  snippet: string;
  fullText?: string;
  file?: LibraryFile;
}

interface RoomMessage {
  id: string;
  agent: AgentId;
  text: string;
  sourceIds: string[];
  at: string;
}

interface ActionOutput {
  kind: ActionKind;
  title: string;
  text: string;
  savedPath?: string;
}

type TaskStatus = "pending" | "running" | "done" | "blocked";

interface RoomTask {
  agent: AgentId;
  status: TaskStatus;
  dependsOn: AgentId[];
  sourceIds: string[];
  startedAt?: string;
  finishedAt?: string;
}

interface ResearchHit {
  title: string;
  authors: string;
  year?: number;
  venue: string;
  doi?: string;
  url?: string;
  abstractText: string;
  citedBy: number;
  source: string;
}

const formatModelMb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;

const INITIAL_TASKS: RoomTask[] = AGENTS.map((agent) => ({
  agent: agent.id,
  status: "pending",
  dependsOn: agent.id === "verifier" ? ["lead", "scout", "chronologist", "theorist"] : [],
  sourceIds: [],
}));
const EMPTY_COMPLETION = "The agent returned no text. Try again with a narrower focus.";

const ACTION_META: Record<ActionKind, { label: string; title: string; instruction: string }> = {
  timeline: {
    label: "Timeline proposal",
    title: "Proposed chronology from Case Room",
    instruction: "Create a proposed chronology from the sources. Use a markdown table with Date | Proposed event | Source | Confidence. Include only dates present in the sources, mark undated material, and flag conflicts. Label it a proposal for human review; do not claim it is final.",
  },
  presentation: {
    label: "Presentation outline",
    title: "Presentation outline from Case Room",
    instruction: "Create a six-slide courtroom presentation outline based only on the sources. For each slide give a title, three bullet points and the source citations. Include one slide that fairly presents contrary evidence or gaps. No names, facts or quotations that are not in the sources.",
  },
  report: {
    label: "Summary report",
    title: "Case Room summary report",
    instruction: "Write a concise case-preparation report: (1) question reviewed, (2) supported findings with citations, (3) evidence that cuts the other way, (4) gaps and unreliable dates, (5) recommended next evidence requests. Use headings and cite every factual sentence. This is a draft work product, not a legal opinion.",
  },
};

function agentFor(id: AgentId): Agent {
  return AGENTS.find((agent) => agent.id === id) ?? AGENTS[0];
}

function sourceContext(sources: SourceCard[]): string {
  return sources
    .map((source) => {
      const body = (source.fullText || source.snippet).replace(/\s+/g, " ").trim().slice(0, 3000);
      return `[${source.id}] ${source.path}\n${body}`;
    })
    .join("\n\n");
}

function buildPrompt(agent: Agent, focus: string, sources: SourceCard[], previous: RoomMessage[], guidance: string[]): string {
  const prior = agent.id === "verifier" && previous.length > 0
    ? `\n\nPRIOR AGENT NOTES TO AUDIT:\n${previous.map((message) => `${agentFor(message.agent).name}: ${message.text}`).join("\n\n").slice(0, 5000)}`
    : "";
  const direction = guidance.length > 0
    ? `\n\nUSER DIRECTION FOR THIS PASS:\n${guidance.map((note, index) => `${index + 1}. ${note}`).join("\n")}`
    : "";
  return `You are the ${agent.name} in LexChrono Case Room, a legal case-preparation team.
You are working only from the supplied source extracts below.

RULES:
- Every factual sentence must cite a source as [S1], [S2], etc.
- Never invent a person, document, date, quotation or event.
- If the sources do not support something, write: "Not in sources."
- Separate FACTS from HYPOTHESES.
- Be concise: at most 140 words.
- Do not give legal advice or a legal conclusion.

FOCUS: ${focus}
${direction}

SOURCES:
${sourceContext(sources)}

YOUR TASK:
${agent.task}${prior}`;
}

function buildActionPrompt(kind: ActionKind, sources: SourceCard[], previous: RoomMessage[], focus: string): string {
  return `You are the Case Room lead preparing a draft work product for a legal team.
Use only the supplied evidence sources. Every factual statement must cite [S1], [S2], etc. Never invent a name, document, date, quotation or event. If it is not in the sources, say "Not in sources." Keep it clearly labelled as a draft for human review.

FOCUS: ${focus}

CASE ROOM NOTES:
${previous.map((message) => `${agentFor(message.agent).name}: ${message.text}`).join("\n\n").slice(0, 5000)}

SOURCES:
${sourceContext(sources)}

TASK:
${ACTION_META[kind].instruction}`;
}

function momentForSource(source: SourceCard): TimelineMoment {
  const file = source.file;
  return {
    id: `caseroom-${source.id}-${source.path}`,
    exhibitNumber: file?.exhibitNumber ?? "",
    date: file?.dateOverride ?? "",
    title: file?.fileName ?? source.path.split(/[\\/]/).pop() ?? "Document",
    filePath: source.path,
    fileType: (file?.fileType as TimelineMoment["fileType"]) ?? "other",
    sticker: "none",
    highlights: [],
  };
}

function EvidenceInspect({ source, onClose }: { source: SourceCard; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[95] flex flex-col bg-slate-950/80 p-4" role="dialog" aria-modal="true">
      <div className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 text-slate-100 shadow-2xl">
        <div className="flex items-center gap-3 border-b border-slate-700 px-4 py-3">
          <div className="min-w-0">
            <div className="text-[10px] font-black uppercase tracking-[0.16em] text-violet-300">Evidence inspected by the room</div>
            <div className="truncate text-sm font-bold">{source.path}</div>
          </div>
          <span className="ml-auto rounded bg-slate-800 px-2 py-1 text-[10px] font-bold text-slate-300">[{source.id}]</span>
          <button onClick={onClose} className="rounded-lg bg-white px-3 py-1.5 text-xs font-black text-slate-900">Close</button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-slate-100 p-3 text-slate-900">
          <DocumentStage moment={momentForSource(source)} isPresenter={false} showAnnotations={false} />
        </div>
        <div className="max-h-28 overflow-auto border-t border-slate-700 bg-slate-950 px-4 py-2 text-[11px] leading-relaxed text-slate-300">
          <b className="text-slate-100">Extract used by the agents:</b> {source.snippet}
        </div>
      </div>
    </div>
  );
}

export function CaseRoomPage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  const { folderPath, caseData, patchCase } = useCaseStore();
  const [tab, setTab] = useState<Tab>("review");
  const [status, setStatus] = useState<LocalModelStatus | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [activeAgent, setActiveAgent] = useState<AgentId | null>(null);
  const [activity, setActivity] = useState("");
  const [focus, setFocus] = useState("");
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [sources, setSources] = useState<SourceCard[]>([]);
  const [steerInput, setSteerInput] = useState("");
  const [tasks, setTasks] = useState<RoomTask[]>(INITIAL_TASKS);
  const [steerNotes, setSteerNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<SourceCard | null>(null);
  const [actionOutput, setActionOutput] = useState<ActionOutput | null>(null);
  const [actionBusy, setActionBusy] = useState<ActionKind | null>(null);
  const [savedAction, setSavedAction] = useState<string | null>(null);
  const pauseRef = useRef(false);
  const stopRef = useRef(false);
  const resumeRef = useRef<null | (() => void)>(null);
  const steerRef = useRef<string[]>([]);

  const [requestFocus, setRequestFocus] = useState("");
  const [requestDraft, setRequestDraft] = useState<string | null>(null);
  const [requestBusy, setRequestBusy] = useState(false);
  const [researchQuery, setResearchQuery] = useState("");
  const [researchHits, setResearchHits] = useState<ResearchHit[]>([]);
  const [researching, setResearching] = useState(false);
  const [researchError, setResearchError] = useState<string | null>(null);
  const [externalUrl, setExternalUrl] = useState("");
  const [externalBusy, setExternalBusy] = useState(false);
  const [externalNotice, setExternalNotice] = useState<string | null>(null);

  const library = useMemo(() => caseData?.library ?? [], [caseData?.library]);
  const libraryCount = library.length;
  const indexedCount = useMemo(() => library.filter((file) => file.indexed).length, [library]);
  const roomKey = folderPath ? `lex_caseroom_${folderPath}` : "";

  const refreshStatus = async () => {
    try {
      setStatus(await invoke<LocalModelStatus>("local_model_status"));
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => { void refreshStatus(); }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<DownloadProgress>("local-model-progress", (event) => {
      if (!disposed) setProgress(event.payload);
    }).then((fn) => {
      unlisten = fn;
      if (disposed) fn();
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!roomKey) {
      setMessages([]);
      setSources([]);
      setTasks(INITIAL_TASKS);
      return;
    }
    try {
      const raw = localStorage.getItem(roomKey);
      if (!raw) {
        setMessages([]);
        setSources([]);
        return;
      }
      const saved = JSON.parse(raw) as { messages?: RoomMessage[]; sources?: SourceCard[]; tasks?: RoomTask[] };
      setMessages(Array.isArray(saved.messages) ? saved.messages : []);
      setSources(Array.isArray(saved.sources) ? saved.sources : []);
      setTasks(Array.isArray(saved.tasks) && saved.tasks.length > 0 ? saved.tasks : INITIAL_TASKS);
    } catch {
      setMessages([]);
      setSources([]);
    }
  }, [roomKey]);

  useEffect(() => {
    if (!roomKey) return;
    try {
      localStorage.setItem(roomKey, JSON.stringify({ messages, sources, tasks }));
    } catch {
      /* room history is a convenience only */
    }
  }, [messages, sources, tasks, roomKey]);

  const downloadModel = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await invoke<LocalModelStatus>("local_model_download"));
      setProgress(null);
      setNotice("Model downloaded. Starting the local runtime…");
      setStarting(true);
      setStatus(await invoke<LocalModelStatus>("local_model_start"));
      setNotice("Model downloaded, verified and running. Case Room is ready for detective work.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
      setStarting(false);
    }
  };

  const startModel = async (): Promise<LocalModelStatus> => {
    setStarting(true);
    setError(null);
    try {
      const next = await invoke<LocalModelStatus>("local_model_start");
      setStatus(next);
      setNotice("Local model ready. Case contents stay on this computer.");
      return next;
    } catch (err) {
      setError(String(err));
      throw err;
    } finally {
      setStarting(false);
    }
  };

  const selectCaseRoomModel = async (modelId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await invoke<LocalModelStatus>("local_model_select_model", { modelId }));
      setProgress(null);
      setNotice("Model selected. Download it if it is not already installed.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const gatherSources = async (focusText: string): Promise<SourceCard[]> => {
    if (!folderPath) return [];
    const queries = [focusText, "date", "timeline", "record", "document", "correspondence", "meeting", "report"].filter((query) => query.trim().length > 0);
    const batches = await Promise.all(queries.map((query) => invoke<SearchHit[]>("search_library", { folderPath, query, limit: 5 }).catch(() => [])));
    const hashes = hashMapForLibrary(library);
    const seen = new Set<string>();
    const results: SourceCard[] = [];
    for (const batch of batches) {
      for (const hit of batch) {
        const normalized = hit.relativePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
        const key = hashes.get(normalized) ?? `path:${normalized}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const file = library.find((item) => item.relativePath.replace(/\\/g, "/").toLowerCase() === hit.relativePath.replace(/\\/g, "/").toLowerCase());
        results.push({
          id: `S${results.length + 1}`,
          path: hit.relativePath,
          snippet: hit.snippet,
          file,
        });
        if (results.length >= 10) break;
      }
      if (results.length >= 10) break;
    }

    const uniquePaths = Array.from(new Set(results.map((source) => source.path))).slice(0, 5);
    const fullTexts = await Promise.all(uniquePaths.map(async (relativePath) => {
      try {
        const text = await invoke<string>("extract_document_text", { folderPath, relativePath });
        return [relativePath, text.slice(0, 5000)] as const;
      } catch {
        return [relativePath, ""] as const;
      }
    }));
    const byPath = new Map(fullTexts);
    return results.map((source) => ({ ...source, fullText: byPath.get(source.path) || undefined }));
  };

  const sendDirection = () => {
    const text = steerInput.trim();
    if (!text) return;
    const next = [...steerNotes, text];
    setSteerNotes(next);
    steerRef.current = next;
    setSteerInput("");
  };

  const waitIfPaused = async () => {
    if (!pauseRef.current) return;
    setPaused(true);
    await new Promise<void>((resolve) => {
      resumeRef.current = () => {
        setPaused(false);
        resolve();
      };
    });
  };

  const pauseAgents = () => {
    pauseRef.current = true;
    setNotice("The room will pause after the current agent finishes.");
  };

  const resumeAgents = () => {
    pauseRef.current = false;
    resumeRef.current?.();
    resumeRef.current = null;
    setPaused(false);
    setNotice(null);
  };

  const stopAgents = () => {
    stopRef.current = true;
    pauseRef.current = false;
    resumeRef.current?.();
    resumeRef.current = null;
    setPaused(false);
    setNotice("Stopping after the current agent.");
  };

  const runReview = async () => {
    if (!folderPath) {
      setError("Open a case folder first.");
      return;
    }
    setRunning(true);
    setError(null);
    setNotice(null);
    setMessages([]);
    setSources([]);
    setActionOutput(null);
    setSavedAction(null);
    setSteerNotes([]);
    setTasks(INITIAL_TASKS);
    steerRef.current = [];
    stopRef.current = false;
    pauseRef.current = false;
    setActiveAgent(null);
    try {
      let current = status;
      if (!current?.serverReady) {
        setActivity("Starting the local model…");
        current = await startModel();
      }
      if (!current?.serverReady) throw new Error("The local model is not running.");

      const query = focus.trim() || "important evidence and chronology";
      setActivity("Searching the indexed record…");
      const gathered = await gatherSources(query);
      if (gathered.length === 0) {
        throw new Error("No indexed text matched this case. Open Documents and run Index all / Extract text first, then return here.");
      }
      setSources(gathered);

      let history: RoomMessage[] = [];
      for (const agent of AGENTS) {
        if (stopRef.current) break;
        await waitIfPaused();
        if (stopRef.current) break;
        const startedAt = new Date().toISOString();
        setTasks((current) => current.map((task) => task.agent === agent.id ? { ...task, status: "running", startedAt } : task));
        setActiveAgent(agent.id);
        setActivity(`Reading ${gathered.length} source extracts and drafting…`);
        const text = await invoke<string>("ai_generate", {
          endpoint: current.endpoint,
          apiKey: "",
          model: "lexchrono-local",
          prompt: buildPrompt(agent, query, gathered, history, steerRef.current),
          thinking: false,
          maxTokens: 180,
        });
        const message: RoomMessage = {
          id: `${Date.now()}-${agent.id}`,
          agent: agent.id,
          text: text.trim() || EMPTY_COMPLETION,
          sourceIds: Array.from(new Set(text.match(/\[S\d+\]/g) ?? [])).map((id) => id.slice(1, -1)),
          at: new Date().toISOString(),
        };
        history = [...history, message];
        setMessages(history);
        const sourceIds = message.sourceIds;
        setTasks((current) => current.map((task) => task.agent === agent.id ? { ...task, status: "done", sourceIds, finishedAt: new Date().toISOString() } : task));
        setActivity("");
        if (stopRef.current) break;
        await waitIfPaused();
      }
      setActiveAgent(null);
      setActivity("");
      setTasks((current) => current.map((task) => task.status === "running" ? { ...task, status: stopRef.current ? "blocked" : "blocked" } : task));
      setNotice(stopRef.current ? "Review stopped. Your notes and citations are preserved." : "Review complete. Check every finding against its cited source before using it.");
    } catch (err) {
      setTasks((current) => current.map((task) => task.status === "running" ? { ...task, status: "blocked" } : task));
      setError(String(err));
    } finally {
      setRunning(false);
      setActiveAgent(null);
      setActivity("");
      setStarting(false);
    }
  };

  const runAction = async (kind: ActionKind) => {
    if (!folderPath || sources.length === 0) return;
    setActionBusy(kind);
    setError(null);
    try {
      let current = status;
      if (!current?.serverReady) current = await startModel();
      const text = await invoke<string>("ai_generate", {
        endpoint: current.endpoint,
        apiKey: "",
        model: "lexchrono-local",
        prompt: buildActionPrompt(kind, sources, messages, focus.trim() || "the case record"),
        thinking: false,
        maxTokens: 500,
      });
      setActionOutput({ kind, title: ACTION_META[kind].title, text: text.trim() || EMPTY_COMPLETION });
      setSavedAction(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setActionBusy(null);
    }
  };

  const saveAction = async () => {
    if (!folderPath || !actionOutput) return;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const destinationPath = `${folderPath.replace(/[\\/]+$/, "")}/.lex_agents/CaseRoom-${actionOutput.kind}-${stamp}.md`;
      const saved = await invoke<string>("save_export_text", {
        destinationPath,
        content: `# ${actionOutput.title}\n\n${actionOutput.text}\n\n---\nGenerated by Case Room. Review all citations before use.\n`,
      });
      setSavedAction(saved);
    } catch (err) {
      setError(String(err));
    }
  };

  const draftExpertRequest = async () => {
    if (!requestFocus.trim()) return;
    setRequestBusy(true);
    setResearchError(null);
    try {
      let current = status;
      if (!current?.serverReady) current = await startModel();
      const text = await invoke<string>("ai_generate", {
        endpoint: current.endpoint,
        apiKey: "",
        model: "lexchrono-local",
        prompt: `You are an evidence strategist preparing a request for expert or supplementary evidence. Do not name or invent any expert. Do not give legal advice. Produce: (1) the technical discipline needed, (2) eight precise questions to put to the expert, (3) relevant standards or tests to ask about, (4) what documents or samples the expert would need, (5) evidence that could support the defence and evidence that could cut against it. Topic: ${requestFocus.trim()}. Keep it under 350 words.`,
        thinking: false,
        maxTokens: 600,
      });
      setRequestDraft(text.trim() || EMPTY_COMPLETION);
    } catch (err) {
      setResearchError(String(err));
    } finally {
      setRequestBusy(false);
    }
  };

  const saveRequestMemo = async () => {
    if (!folderPath || !requestDraft) return;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const saved = await invoke<string>("save_export_text", {
        destinationPath: `${folderPath.replace(/[\\/]+$/, "")}/.lex_agents/Expert-evidence-request-${stamp}.md`,
        content: `# Expert evidence request\n\nTopic: ${requestFocus.trim()}\n\n${requestDraft}\n\n---\nDraft prepared by Case Room. Verify all standards, sources and expert credentials.\n`,
      });
      setExternalNotice(`Saved request memo: ${saved}`);
    } catch (err) {
      setResearchError(String(err));
    }
  };

  const searchResearch = async () => {
    if (!researchQuery.trim()) return;
    setResearching(true);
    setResearchError(null);
    setResearchHits([]);
    try {
      const hits = await invoke<ResearchHit[]>("research_search", { query: researchQuery.trim(), limit: 10 });
      setResearchHits(hits);
      if (hits.length === 0) setResearchError("No public research matched those terms. Try broader technical wording.");
    } catch (err) {
      setResearchError(String(err));
    } finally {
      setResearching(false);
    }
  };

  const saveResearchMemo = async () => {
    if (!folderPath || researchHits.length === 0) return;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const lines = researchHits.map((hit, index) => `${index + 1}. ${hit.title}${hit.year ? ` (${hit.year})` : ""}${hit.authors ? ` — ${hit.authors}` : ""}${hit.doi ? ` — doi:${hit.doi}` : ""}\n   ${hit.url ?? ""}\n   ${hit.abstractText}`).join("\n\n");
      const saved = await invoke<string>("save_export_text", {
        destinationPath: `${folderPath.replace(/[\\/]+$/, "")}/.lex_agents/Public-research-${stamp}.md`,
        content: `# Public research leads\n\nQuery: ${researchQuery.trim()}\n\n${lines}\n\n---\nPublic bibliographic leads only, not admitted evidence. Verify methodology, currency and admissibility with counsel and a qualified expert.\n`,
      });
      setExternalNotice(`Saved research memo: ${saved}`);
    } catch (err) {
      setResearchError(String(err));
    }
  };

  const refreshLibrary = async () => {
    if (!folderPath) return;
    try {
      const scanned = await invoke<LibraryFile[]>("scan_library", { folderPath, includeSubfolders: true });
      await patchCase((current) => ({ ...current, library: scanned }));
    } catch (err) {
      setResearchError(String(err));
    }
  };

  const addExternal = async (localPath?: string) => {
    if (!folderPath) return;
    if (!localPath && !externalUrl.trim()) return;
    setExternalBusy(true);
    setExternalNotice(null);
    try {
      const rel = await invoke<string>("caseroom_import_external", {
        folderPath,
        url: localPath ? null : externalUrl.trim(),
        localPath: localPath ?? null,
      });
      await refreshLibrary();
      setExternalNotice(`Added to the case folder: ${rel}. It is now in Documents and can be indexed.`);
      setExternalUrl("");
    } catch (err) {
      setExternalNotice(String(err));
    } finally {
      setExternalBusy(false);
    }
  };

  const chooseLocalEvidence = async () => {
    const selected = await open({ multiple: false, directory: false, title: "Attach supporting evidence or expert material" });
    if (typeof selected === "string") await addExternal(selected);
  };

  const modelReady = Boolean(status?.modelReady);
  const serverReady = Boolean(status?.serverReady);
  const canRun = Boolean(folderPath) && modelReady && !running;

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-50">
      <div className="border-b border-slate-200 bg-white px-6 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-black tracking-tight text-slate-900">Case Room</h1>
              <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-violet-700">Beta</span>
              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-emerald-700">Local &amp; private</span>
            </div>
            <p className="mt-1 max-w-3xl text-sm text-slate-600">Five agents review the same evidence, disagree, and leave a citation trail. You can steer them, inspect every cited document, and turn findings into a draft timeline, presentation or report.</p>
          </div>
          <div className="flex gap-2">
            <button onClick={() => void startModel()} disabled={starting || !modelReady} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40">{starting ? "Starting…" : serverReady ? "Model running" : "Start local model"}</button>
            <button onClick={() => onNavigate("documents")} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">Open documents</button>
          </div>
        </div>
        <div className="mt-3 flex gap-2 border-b border-slate-100">
          {([["review", "Review room"], ["requests", "Evidence Requests"]] as const).map(([id, label]) => (
            <button key={id} onClick={() => setTab(id)} className={`border-b-2 px-3 py-2 text-xs font-black ${tab === id ? "border-violet-600 text-violet-700" : "border-transparent text-slate-500 hover:text-slate-800"}`}>{label}</button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-6xl space-y-4">
          {!modelReady && (
            <div className="rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50 to-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="text-[10px] font-black uppercase tracking-[0.18em] text-violet-700">Local model · resource checked</div>
                  <h2 className="mt-1 font-serif text-2xl font-bold text-slate-900">Give the Case Room a free local brain.</h2>
                  <p className="mt-1 max-w-2xl text-sm text-slate-600">Unsloth publishes the free Apache-2.0 models. LexChrono checks this computer, recommends the best fit, downloads it, verifies the SHA-256 and wires it into the room.</p>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                  <div className="text-[9px] font-black uppercase tracking-wider text-emerald-700">Recommended for this PC</div>
                  <div className="mt-0.5 font-black">{status?.models?.find((model) => model.id === status.recommendedModelId)?.label ?? "Checking resources…"}</div>
                </div>
              </div>

              {status?.resources && (
                <div className="mt-4 grid grid-cols-2 gap-2 text-[10px] text-slate-600 sm:grid-cols-4">
                  <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5"><b className="block text-slate-800">{status.resources.totalRamGb.toFixed(0)} GB RAM</b>{status.resources.availableRamGb.toFixed(1)} GB available</div>
                  <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5"><b className="block text-slate-800">{status.resources.cpuCores} CPU cores</b>CPU inference</div>
                  <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5"><b className="block text-slate-800">{status.resources.diskFreeGb.toFixed(1)} GB disk</b>free space</div>
                  <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5"><b className="block text-slate-800">Select a model</b>then download</div>
                </div>
              )}
              {status?.resources?.warnings?.length ? <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{status.resources.warnings.join(" ")}</div> : null}

              <div className="mt-3 grid gap-2 md:grid-cols-3">
                {(status?.models ?? []).map((model) => {
                  const selected = model.id === status?.selectedModelId;
                  const recommended = model.id === status?.recommendedModelId;
                  return (
                    <button key={model.id} type="button" onClick={() => void selectCaseRoomModel(model.id)} disabled={busy} className={`rounded-xl border p-3 text-left transition ${selected ? "border-violet-500 bg-white ring-2 ring-violet-100" : "border-slate-200 bg-white/70 hover:border-violet-300"}`}>
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-black text-slate-900">{model.label}</span>
                        {recommended && <span className="rounded bg-emerald-100 px-1 py-0.5 text-[8px] font-black uppercase text-emerald-700">Recommended</span>}
                      </div>
                      <div className="mt-1 text-[10px] leading-snug text-slate-500">{model.quality}</div>
                      <div className="mt-2 text-[10px] font-semibold text-slate-600">{model.sizeMb} MB · needs {model.minRamGb} GB RAM</div>
                      <div className={`mt-1 text-[10px] font-bold ${model.installed ? "text-emerald-700" : model.fitsResources ? "text-slate-500" : "text-rose-700"}`}>{model.installed ? "✓ Installed" : model.fitsResources ? "Fits this computer" : "Resource warning"}</div>
                    </button>
                  );
                })}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button onClick={() => void downloadModel()} disabled={busy || !status?.binaryReady} className="rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-black text-white shadow-sm hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50">{busy ? "Downloading…" : progress ? "Resume download" : "Download selected model"}</button>
                <button onClick={() => { if (status?.modelUrl) void navigator.clipboard.writeText(status.modelUrl); }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-blue-700">Copy Unsloth model URL</button>
                <button onClick={() => onNavigate("settings")} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Manage / import GGUF</button>
              </div>
              {!status?.binaryReady && <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">The local runtime is missing from this build. Reinstall LexChrono.</p>}
              {progress && (
                <div className="mt-4">
                  <div className="flex justify-between text-[11px] font-bold text-slate-600"><span>{progress.phase === "ready" ? "Download complete · starting model" : "Downloading model…"}</span><span>{Math.round(progress.percent)}%</span></div>
                  <div className="mt-1 h-2 overflow-hidden rounded-full bg-violet-100"><div className="h-full rounded-full bg-violet-600 transition-all" style={{ width: `${Math.max(1, progress.percent)}%` }} /></div>
                </div>
              )}
            </div>
          )}

          {modelReady && (
            <div className={`rounded-xl border px-4 py-3 text-sm ${serverReady ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-blue-200 bg-blue-50 text-blue-900"}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div><b>{serverReady ? "Model ready." : "Model installed."}</b> {status?.modelName} · {formatModelMb(status?.modelTotal ?? 0)} · {status?.modelLicense ?? "Apache-2.0"}. {serverReady ? "The five agents can now work." : "Start it to load the local runtime."}</div>
                {!serverReady && <button onClick={() => void startModel()} disabled={starting} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white disabled:opacity-40">{starting ? "Starting…" : "Start model now"}</button>}
              </div>
            </div>
          )}

          {modelReady && !serverReady && <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">Model downloaded. Click <b>Start local model</b> to load it. First load can take a minute on a CPU-only machine.</div>}
          {error && <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-800">{error}</div>}
          {notice && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>}

          {tab === "review" ? (
            <>
              <div className="rounded-2xl border border-slate-200 bg-white p-5">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <label className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">What should the team investigate?</label>
                    <textarea value={focus} onChange={(event) => setFocus(event.target.value)} rows={2} placeholder="Describe the issue, event, period or question. Leave blank for a general chronology review." className="mt-1 w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-100" />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {!running ? (
                      <button onClick={() => void runReview()} disabled={!canRun} className="rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-black text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40">Run case review</button>
                    ) : (
                      <>
                        {paused ? <button onClick={resumeAgents} className="rounded-lg bg-emerald-600 px-3 py-2.5 text-xs font-black text-white">Resume</button> : <button onClick={pauseAgents} className="rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-xs font-black text-slate-700">Pause after agent</button>}
                        <button onClick={stopAgents} className="rounded-lg bg-rose-600 px-3 py-2.5 text-xs font-black text-white">Stop</button>
                      </>
                    )}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-slate-500"><span>{libraryCount} files in case</span><span>·</span><span>{indexedCount} indexed</span><span>·</span><span>Sources are quoted, never invented</span></div>
                {libraryCount > 0 && indexedCount === 0 && <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">No text has been indexed yet. Open <button onClick={() => onNavigate("documents")} className="font-bold underline">Documents</button> and run <b>Index all / Extract text</b>.</div>}
              </div>

              <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
                <div className="space-y-2">
                  <div className="flex items-center justify-between px-1 text-[10px] font-black uppercase tracking-[0.14em] text-slate-500"><span>Run ledger</span><span>{tasks.filter((task) => task.status === "done").length}/{tasks.length}</span></div>
                  {AGENTS.map((agent) => {
                    const task = tasks.find((item) => item.agent === agent.id) ?? INITIAL_TASKS.find((item) => item.agent === agent.id)!;
                    const active = task.status === "running";
                    const tone = task.status === "done" ? "border-emerald-200 bg-emerald-50" : task.status === "running" ? "border-violet-400 bg-violet-50" : task.status === "blocked" ? "border-amber-200 bg-amber-50" : "border-slate-200 bg-white";
                    return (
                      <div key={agent.id} className={`rounded-xl border p-3 transition ${tone}`}>
                        <div className="flex items-start gap-2"><span className="text-lg">{agent.icon}</span><div className="min-w-0 flex-1"><div className="flex items-center gap-1.5"><span className="text-xs font-black text-slate-900">{agent.name}</span>{agent.id === "verifier" && <span className="rounded bg-slate-900 px-1 py-0.5 text-[7px] font-black uppercase tracking-wider text-white">Gate</span>}</div><div className="text-[10px] text-slate-500">{agent.role}</div><div className="mt-1 text-[9px] font-semibold text-slate-500">{task.status === "done" ? `✓ ${task.sourceIds.length} cited source${task.sourceIds.length === 1 ? "" : "s"}` : task.status === "running" ? "working…" : task.status === "blocked" ? "needs review" : task.dependsOn.length > 0 ? `after ${task.dependsOn.length} specialists` : "queued"}</div></div><span className={`mt-1 h-2 w-2 rounded-full ${task.status === "done" ? "bg-emerald-500" : active ? "animate-pulse bg-violet-500" : task.status === "blocked" ? "bg-amber-500" : "bg-slate-300"}`} /></div>
                      </div>
                    );
                  })}
                  <div className="rounded-xl border border-slate-200 bg-slate-100 p-3 text-[10px] leading-relaxed text-slate-500"><b>Internal task ledger.</b> Each role is a bead with a dependency gate; the Verifier cannot clear until the four specialist notes exist. One local model plays all five roles.</div>
                </div>

                <div className="min-h-[420px] rounded-2xl border border-slate-200 bg-white">
                  <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
                    <div><div className="text-xs font-black uppercase tracking-[0.14em] text-slate-500">Case Room stream</div><div className="text-[11px] text-slate-500">{activity || "Every claim must point to a source."}</div></div>
                    <div className="flex items-center gap-2"><span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-500">{messages.length} notes</span>{messages.length > 0 && <button onClick={() => { setMessages([]); setSources([]); setSteerNotes([]); steerRef.current = []; setTasks(INITIAL_TASKS); }} className="text-[10px] font-bold text-slate-400 hover:text-rose-600">Clear</button>}</div>
                  </div>
                  <div className="max-h-[620px] space-y-3 overflow-y-auto p-4">
                    {steerNotes.length > 0 && <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900"><b>Your directions:</b> {steerNotes.map((note, index) => <span key={`${note}-${index}`} className="ml-1 inline-block rounded bg-white px-1.5 py-0.5">{note}</span>)}</div>}
                    {messages.length === 0 && !running && <div className="flex h-[330px] flex-col items-center justify-center text-center"><div className="text-4xl">🕵️</div><p className="mt-3 max-w-sm text-sm text-slate-600">The room is empty. Set a focus, then let the Lead Detective and specialists review the evidence. You can inspect any cited source and steer the next agent.</p><p className="mt-2 text-[11px] text-slate-400">No source, no claim. No approval, no timeline change.</p></div>}
                    {running && activeAgent && <div className="rounded-xl border border-violet-200 bg-violet-50 px-4 py-3 text-sm text-violet-800"><b>{agentFor(activeAgent).name}</b> is reading the source extracts and drafting. You can add a direction below; it reaches the next agent.</div>}
                    {messages.map((message) => {
                      const agent = agentFor(message.agent);
                      return (
                        <article key={message.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                          <div className="flex items-center gap-2"><span>{agent.icon}</span><span className="text-xs font-black text-slate-900">{agent.name}</span><span className="text-[10px] text-slate-400">{agent.role}</span><span className="ml-auto text-[10px] text-slate-400">{new Date(message.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div>
                          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">{message.text}</p>
                          {message.sourceIds.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{message.sourceIds.map((id) => <button key={id} onClick={() => { const source = sources.find((item) => item.id === id); if (source) setInspecting(source); }} className="rounded bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-600 ring-1 ring-slate-200 hover:bg-violet-50 hover:text-violet-700">{id} · inspect</button>)}</div>}
                        </article>
                      );
                    })}
                  </div>
                  <div className="border-t border-slate-200 p-3">
                    <div className="flex gap-2"><input value={steerInput} onChange={(event) => setSteerInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") sendDirection(); }} placeholder={running ? "Steer the next agent — e.g. “focus on the 2021 dates”" : "Add a direction for the next run"} className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-violet-500" /><button onClick={sendDirection} disabled={!steerInput.trim()} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-black text-white disabled:opacity-40">Send direction</button></div>
                    <p className="mt-1 text-[10px] text-slate-400">Private model reasoning is not exposed as a raw chain of thought; you see source activity, notes and citations, and can redirect the next agent.</p>
                  </div>
                </div>
              </div>

              {sources.length > 0 && <div className="rounded-2xl border border-slate-200 bg-white p-4"><div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">Sources used by the room — click to inspect the actual document</div><div className="mt-2 grid gap-2 md:grid-cols-2">{sources.map((source) => <button key={source.id} onClick={() => setInspecting(source)} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-left hover:border-violet-300 hover:bg-violet-50"><div className="flex gap-2 text-[11px] font-bold text-slate-800"><span className="text-violet-600">[{source.id}]</span><span className="truncate">{source.path}</span><span className="ml-auto text-[9px] text-slate-400">{source.fullText ? "text read" : "snippet"}</span></div><p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-slate-500">{source.snippet}</p></button>)}</div></div>}

              {messages.length > 0 && <div className="rounded-2xl border border-slate-200 bg-white p-4"><div className="flex flex-wrap items-center justify-between gap-2"><div><div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">Turn findings into work product</div><div className="text-[11px] text-slate-500">Draft only. Every output cites sources and is saved for human review.</div></div><div className="flex flex-wrap gap-2">{(Object.keys(ACTION_META) as ActionKind[]).map((kind) => <button key={kind} onClick={() => void runAction(kind)} disabled={Boolean(actionBusy)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40">{actionBusy === kind ? "Drafting…" : ACTION_META[kind].label}</button>)}</div></div>{actionOutput && <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-4"><div className="text-xs font-black text-slate-900">{actionOutput.title}</div><pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-700">{actionOutput.text}</pre><div className="mt-3 flex flex-wrap items-center gap-2"><button onClick={() => void saveAction()} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white">Save to case folder</button><button onClick={() => onNavigate(actionOutput.kind === "presentation" ? "present" : "timeline")} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Open {actionOutput.kind === "presentation" ? "Present" : "Timeline"}</button>{savedAction && <span className="text-[10px] text-emerald-700">Saved: {savedAction}</span>}</div></div>}</div>}
            </>
          ) : (
            <div className="space-y-4">
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                <b>Evidence Requests</b> is for supplementary or expert evidence. The Case Room can draft the request and search public bibliographic leads; it cannot invent an expert, certify a source, or treat a research abstract as admitted evidence. You choose every external source and add it to the case.
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="rounded-2xl border border-slate-200 bg-white p-5">
                  <div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">1 · Define the missing expertise</div>
                  <textarea value={requestFocus} onChange={(event) => setRequestFocus(event.target.value)} rows={3} placeholder="Example: reliability and limits of firearm/ballistics comparison evidence" className="mt-2 w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-violet-500" />
                  <div className="mt-2 flex flex-wrap gap-2"><button onClick={() => void draftExpertRequest()} disabled={requestBusy || !requestFocus.trim()} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-black text-white disabled:opacity-40">{requestBusy ? "Drafting…" : "Draft expert request"}</button>{requestDraft && <button onClick={() => void saveRequestMemo()} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700">Save request memo</button>}</div>
                  {requestDraft && <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700">{requestDraft}</pre>}
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-5">
                  <div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">2 · Search public research leads</div>
                  <div className="mt-2 flex gap-2"><input value={researchQuery} onChange={(event) => setResearchQuery(event.target.value)} placeholder="Technical topic only — no names or privileged facts" className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-violet-500" /><button onClick={() => void searchResearch()} disabled={researching || !researchQuery.trim()} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white disabled:opacity-40">{researching ? "Searching…" : "Search OpenAlex"}</button></div>
                  <p className="mt-1 text-[10px] text-slate-500">Sends only the technical query to OpenAlex. Do not put witness, party or case names in this field.</p>
                  {researchError && <p className="mt-2 text-xs font-semibold text-rose-700">{researchError}</p>}
                  {researchHits.length > 0 && <div className="mt-3 max-h-72 space-y-2 overflow-y-auto">{researchHits.map((hit, index) => <div key={`${hit.doi}-${index}`} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5"><div className="text-xs font-bold text-slate-800">{hit.title}</div><div className="text-[10px] text-slate-500">{hit.year ?? "—"} · {hit.authors || "Authors not listed"} · {hit.venue || "Venue not listed"} · {hit.citedBy} citations</div>{hit.url && <a href={hit.url} target="_blank" rel="noreferrer" className="mt-1 inline-block text-[10px] font-bold text-violet-700 underline">Open source</a>}</div>)}</div>}
                  {researchHits.length > 0 && <button onClick={() => void saveResearchMemo()} className="mt-2 rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700">Save research memo</button>}
                </div>
              </div>
              <div className="rounded-2xl border border-slate-200 bg-white p-5">
                <div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">3 · Add approved evidence to the case</div>
                <p className="mt-1 text-xs text-slate-500">Paste a public or expert-document URL, or attach a local report, video or dataset. It is copied into <b>Evidence Requests/</b> inside the case folder, then rescanned. Nothing is downloaded without this click.</p>
                <div className="mt-2 flex flex-wrap gap-2"><input value={externalUrl} onChange={(event) => setExternalUrl(event.target.value)} placeholder="https://… (PDF, report, video or dataset)" className="min-w-[260px] flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-violet-500" /><button onClick={() => void addExternal()} disabled={externalBusy || !externalUrl.trim()} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-black text-white disabled:opacity-40">{externalBusy ? "Adding…" : "Download to case"}</button><button onClick={() => void chooseLocalEvidence()} disabled={externalBusy} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700">Attach local file / video</button></div>
                {externalNotice && <p className="mt-2 text-xs font-semibold text-emerald-700">{externalNotice}</p>}
              </div>
            </div>
          )}
        </div>
      </div>

      {inspecting && <EvidenceInspect source={inspecting} onClose={() => setInspecting(null)} />}
    </div>
  );
}
