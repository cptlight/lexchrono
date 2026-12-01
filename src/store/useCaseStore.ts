import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  CaseRoles,
  CaseTimeline,
  CaseTimelineGroup,
  ConflictInfo,
  CourtroomLiveState,
  DraftMoment,
  EditorProfile,
  MemberRole,
  MergeResult,
  PresenceInfo,
  PresentationLayout,
  TimelineMoment,
  TranscriptDoc,
  TranscriptMeta,
} from "../types/schema";
import { createRafBroadcaster } from "../utils/broadcastThrottle";
import { newId } from "../utils/uuid";
import { syncMomentDatesFromLibrary } from "../utils/evidenceDate";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";
import { effectiveTimelineMomentIds, timelineDescendants } from "../utils/timelines";

export type SyncStatus = "idle" | "saving" | "saved" | "merged" | "dirty" | "error";

interface State {
  folderPath: string | null;
  salt: string | null;
  caseData: CaseTimeline | null;
  /** Last JSON known to be on disk and free of local changes ("merge base"). */
  baseJson: string | null;
  undoStack: string[];
  canUndo: boolean;
  courtroom: CourtroomLiveState;
  stageConnected: boolean;
  /** True while the resizable rehearsal/preview window is open. */
  previewConnected: boolean;

  // Local identity + collaboration
  editor: EditorProfile;
  caseRoles: CaseRoles | null;
  myRole: MemberRole;
  syncStatus: SyncStatus;
  lastSavedAt: number | null;
  lastError: string | null;
  conflicts: ConflictInfo[];
  presence: PresenceInfo[];

  // Folder + persistence
  openFolder: (p: string) => Promise<void>;
  closeFolder: () => Promise<void>;
  save: () => Promise<void>;
  setEditorName: (name: string) => Promise<void>;
  addMoment: (m: TimelineMoment) => Promise<void>;
  addMomentsBulk: (drafts: DraftMoment[]) => Promise<void>;
  replaceMoment: (id: string, m: TimelineMoment) => Promise<void>;
  deleteMoment: (id: string) => Promise<void>;
  undoLastChange: () => Promise<void>;
  setCaseTitle: (t: string) => Promise<void>;

  // Collaboration
  resolveConflict: (momentId: string, choice: "mine" | "theirs" | "both") => Promise<void>;
  saveRoles: (roles: CaseRoles) => Promise<void>;
  refreshPresence: () => Promise<void>;

  // Courtroom
  startCourtroomMode: (monitorIndex: number) => Promise<void>;
  enterPresentation: () => Promise<void>;
  exitCourtroomMode: () => Promise<void>;
  openPreview: () => Promise<void>;
  closePreview: () => Promise<void>;
  updateCourtroom: (patch: Partial<CourtroomLiveState>) => void;
  stepTimeline: (dir: -1 | 1) => void;
  jumpToExhibit: (exNum: string) => void;

  // v2: generic case editing + libraries/transcripts/logs
  patchCase: (
    updater: (caseData: CaseTimeline) => CaseTimeline,
    options?: { save?: boolean; activity?: { action: string; detail?: string; target?: string } },
  ) => Promise<void>;
  appendActivity: (action: string, detail?: string, target?: string) => Promise<void>;
  logPresentation: (type: string, detail?: string) => Promise<void>;
  loadTranscript: (id: string) => Promise<TranscriptDoc>;
  saveTranscriptDoc: (doc: TranscriptDoc) => Promise<void>;
  deleteTranscript: (id: string) => Promise<void>;
  refreshTranscripts: () => Promise<void>;
  setPresentationLayout: (layout: PresentationLayout) => void;
  saveMomentAnnotations: (momentId: string, annotations: TimelineMoment["annotations"]) => Promise<void>;
  /** Re-date and re-sort timeline moments from the latest evidence metadata/OCR. */
  syncTimelineDatesFromEvidence: () => Promise<number>;
  createCaseTimeline: (name: string, momentIds?: string[], description?: string, parentId?: string | null) => Promise<string>;
  updateCaseTimeline: (id: string, patch: Partial<Pick<CaseTimelineGroup, "name" | "description" | "momentIds" | "color" | "parentId">>) => Promise<void>;
  deleteCaseTimeline: (id: string) => Promise<void>;
  setPresentationTimeline: (id: string | null) => void;
  /** Merge duplicate document moments and repair custom timelines. */
  dedupeTimelineMoments: () => Promise<{ removed: number; duplicateFiles: number }>;

  // Wiring
  initListeners: () => Promise<void>;
  broadcastCaseToStage: () => Promise<void>;
  exportFallbackDeck: () => Promise<void>;
  exportCaseBundle: (destinationPath: string) => Promise<string>;
}

const EDITOR_KEY = "lex_editor_profile";
const EMPTY_NAME = "Co-counsel";

const emptyLive: CourtroomLiveState = {
  isPresenting: false,
  isBlackout: false,
  activeMomentId: null,
  currentPage: 0,
  videoTimestampMs: 0,
  isVideoPlaying: false,
  popoutBox: null,
  laserPoint: null,
  liveInkStrokes: [],
  layout: "single",
  secondaryMomentId: null,
  secondaryPage: 0,
  transcriptId: null,
  activeClip: null,
  showAnnotations: true,
  overlayTitle: true,
  overlayTitleText: "",
  spotlight: null,
  magnifier: null,
  laserTrail: [],
  whiteboard: false,
  timer: null,
};

function loadEditor(): EditorProfile {
  try {
    const raw = localStorage.getItem(EDITOR_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as EditorProfile;
      if (parsed && typeof parsed.id === "string" && parsed.id && typeof parsed.name === "string") {
        return parsed;
      }
    }
  } catch {
    /* fall through to a fresh profile */
  }
  const profile: EditorProfile = { id: newId(), name: "" };
  try {
    localStorage.setItem(EDITOR_KEY, JSON.stringify(profile));
  } catch {
    /* localStorage unavailable — identity lives for this session only */
  }
  return profile;
}

function persistEditor(profile: EditorProfile): void {
  try {
    localStorage.setItem(EDITOR_KEY, JSON.stringify(profile));
  } catch {
    /* ignore */
  }
}

function roleFor(roles: CaseRoles | null, editorId: string): MemberRole {
  if (!roles) return "editor";
  if (roles.ownerId === editorId) return "owner";
  return roles.members.find((m) => m.editorId === editorId)?.role ?? "viewer";
}

const sortMoments = (a: TimelineMoment, b: TimelineMoment): number => a.date.localeCompare(b.date);
const nowIso = (): string => new Date().toISOString();
const safeName = (name: string): string => (name.trim() ? name.trim() : EMPTY_NAME);

/** Stamp a moment with the current editor + edit time. */
function stampMoment(moment: TimelineMoment, editorName: string): TimelineMoment {
  return { ...moment, updatedAt: nowIso(), updatedBy: safeName(editorName) };
}

function stampCase(c: CaseTimeline, editorName: string): CaseTimeline {
  return {
    ...c,
    version: "1.3",
    createdAt: c.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    updatedBy: safeName(editorName),
  };
}

const stageBroadcast = createRafBroadcaster<string>((json) => {
  void invoke<void>("broadcast_stage_state", { stateJson: json }).catch(() => undefined);
});

function momentsForCourtroom(
  caseData: CaseTimeline | null,
  courtroom: CourtroomLiveState,
): TimelineMoment[] {
  if (!caseData) return [];
  const unique = dedupeDocumentMoments(caseData.moments, caseData.timelines, hashMapForLibrary(caseData.library)).moments;
  const group = caseData.timelines?.find((item) => item.id === courtroom.timelineId);
  if (!group) return unique;
  const ids = new Set(effectiveTimelineMomentIds(caseData.timelines, group));
  return unique.filter((moment) => ids.has(moment.id));
}

/** Unique timeline moment IDs, preserving order and distinct events. */
function uniqueMomentIds(caseData: CaseTimeline, ids: string[]): string[] {
  const moments = new Set(caseData.moments.map((moment) => moment.id));
  return Array.from(new Set(ids.filter((id) => moments.has(id))));
}

/** Send the active transcript document to the stage/preview display windows. */
async function pushTranscriptToDisplay(): Promise<void> {
  const { folderPath, courtroom } = useCaseStore.getState();
  if (!folderPath || !courtroom.transcriptId) return;
  try {
    const doc = await invoke<TranscriptDoc>("load_transcript", {
      folderPath,
      id: courtroom.transcriptId,
    });
    await invoke<void>("emit_transcript_to_stage", {
      transcriptJson: JSON.stringify(doc),
    });
  } catch {
    /* the display simply stays without a transcript */
  }
}

let listenersInitialized = false;
let presenceTimer: ReturnType<typeof setInterval> | null = null;

function startPresenceLoop(): void {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(() => {
    void useCaseStore.getState().refreshPresence();
  }, 5000);
}

function stopPresenceLoop(): void {
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
}

export const useCaseStore = create<State>((set, get) => {
  /** Merge-and-write the given local JSON, keeping `stack` as the undo history. */
  const persistCase = async (localJson: string, stack: string[]): Promise<MergeResult> => {
    const { folderPath, baseJson, editor } = get();
    if (!folderPath) throw new Error("Open a case folder first.");
    set({ syncStatus: "saving", lastError: null });
    try {
      const result = await invoke<MergeResult>("save_case_merged", {
        folderPath,
        baseJson: baseJson ?? "",
        localJson,
        editorId: editor.id,
        editorName: safeName(editor.name),
      });
      const merged = JSON.parse(result.json) as CaseTimeline;
      const hadSavedBefore = get().lastSavedAt !== null;
      let nextStack = [...stack, result.json];
      if (nextStack.length > 30) nextStack = nextStack.slice(-30);
      if (nextStack.length > 1 && nextStack[nextStack.length - 2] === result.json) {
        nextStack = nextStack.slice(0, -1);
      }
      set({
        caseData: merged,
        baseJson: result.json,
        undoStack: nextStack,
        canUndo: nextStack.length > 1,
        syncStatus:
          result.conflicts.length > 0
            ? "merged"
            : result.mergedFromRemote > 0 && hadSavedBefore
              ? "merged"
              : "saved",
        lastSavedAt: Date.now(),
        lastError: null,
        conflicts: result.conflicts,
        myRole: (result.role as MemberRole) ?? get().myRole,
      });
      await get().broadcastCaseToStage();
      return result;
    } catch (err) {
      const message = String(err);
      set({ syncStatus: "error", lastError: message });
      throw err;
    }
  };

  return {
    folderPath: null,
    salt: null,
    caseData: null,
    baseJson: null,
    undoStack: [],
    canUndo: false,
    courtroom: emptyLive,
    stageConnected: false,
    previewConnected: false,

    editor: loadEditor(),
    caseRoles: null,
    myRole: "editor",
    syncStatus: "idle",
    lastSavedAt: null,
    lastError: null,
    conflicts: [],
    presence: [],

    setEditorName: async (name) => {
      const editor: EditorProfile = { ...get().editor, name: name.trim() };
      persistEditor(editor);
      set({ editor });
      const { folderPath } = get();
      if (folderPath) {
        try {
          const roles = await invoke<CaseRoles>("load_case_roles", {
            folderPath,
            editorId: editor.id,
            editorName: safeName(editor.name),
          });
          set({ caseRoles: roles, myRole: roleFor(roles, editor.id) });
          await get().refreshPresence();
        } catch {
          /* identity still applies locally */
        }
      }
    },

    openFolder: async (p) => {
      // Make sure we have an identity before joining/creating the case roles.
      const editor = get().editor;
      const raw = await invoke<string>("load_or_init_case", { folderPath: p });
      const parsed = JSON.parse(raw) as CaseTimeline;
      let salt = localStorage.getItem(`lex_salt_${p}`);
      if (!salt) {
        salt = await invoke<string>("new_salt");
        localStorage.setItem(`lex_salt_${p}`, salt);
      }

      let roles: CaseRoles | null = null;
      try {
        roles = await invoke<CaseRoles>("load_case_roles", {
          folderPath: p,
          editorId: editor.id,
          editorName: safeName(editor.name),
        });
      } catch {
        roles = null;
      }

      set({
        folderPath: p,
        caseData: parsed,
        baseJson: raw,
        salt,
        undoStack: [raw],
        canUndo: false,
        caseRoles: roles,
        myRole: roleFor(roles, editor.id),
        conflicts: [],
        presence: [],
        syncStatus: "idle",
        lastSavedAt: null,
        lastError: null,
      });
      await invoke<void>("start_folder_watcher", { folderPath: p });
      try {
        localStorage.setItem("lex_last_folder", p);
      } catch {
        /* ignore */
      }
      startPresenceLoop();
      await get().refreshPresence();
    },

    closeFolder: async () => {
      stopPresenceLoop();
      await invoke<void>("close_preview_window").catch(() => undefined);
      await invoke<void>("stop_folder_watcher").catch(() => undefined);
      set({
        folderPath: null,
        caseData: null,
        baseJson: null,
        salt: null,
        undoStack: [],
        canUndo: false,
        caseRoles: null,
        myRole: "editor",
        conflicts: [],
        presence: [],
        syncStatus: "idle",
        lastSavedAt: null,
        lastError: null,
        courtroom: emptyLive,
        stageConnected: false,
        previewConnected: false,
      });
    },

    save: async () => {
      const { folderPath, caseData, editor, myRole, undoStack } = get();
      if (!folderPath || !caseData) return;
      if (myRole === "viewer") {
        set({ syncStatus: "error", lastError: "This case is read-only for your profile (viewer role)." });
        return;
      }
      const local = JSON.stringify(stampCase(caseData, editor.name));
      await persistCase(local, undoStack);
    },

    addMoment: async (m) => {
      if (get().myRole === "viewer") return;
      const { caseData, editor } = get();
      if (!caseData) return;
      const hashes = hashMapForLibrary(caseData.library);
      const candidateKey = hashes.get(m.filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()) ?? `path:${m.filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()}`;
      const existingKey = (moment: TimelineMoment) => hashes.get(moment.filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()) ?? `path:${moment.filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()}`;
      if (caseData.moments.some((moment) => existingKey(moment) === candidateKey)) return;
      const moments = [...caseData.moments, stampMoment(m, editor.name)].sort(sortMoments);
      set({ caseData: { ...caseData, moments }, syncStatus: "dirty" });
      await get().save();
    },

    addMomentsBulk: async (drafts) => {
      if (get().myRole === "viewer") return;
      const { caseData, editor } = get();
      if (!caseData) return;
      const today = new Date().toISOString().slice(0, 10);
      const created: TimelineMoment[] = drafts.map((draft) => ({
        id: newId(),
        exhibitNumber: draft.exhibitNumber.trim(),
        date: draft.date || today,
        title: draft.title.trim() || draft.fileName,
        filePath: draft.relativePath,
        fileType: draft.fileType === "pdf" ? "pdf" : "image",
        sticker: "none",
        highlights: [],
        summary: draft.summary || undefined,
        updatedAt: nowIso(),
        updatedBy: safeName(editor.name),
      }));
      const hashes = hashMapForLibrary(caseData.library);
      const identity = (path: string) => hashes.get(path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()) ?? `path:${path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()}`;
      const existing = new Set(caseData.moments.map((m) => identity(m.filePath)));
      const fresh = created.filter((m) => {
        const key = identity(m.filePath);
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      });
      if (fresh.length === 0) return;
      set({
        caseData: { ...caseData, moments: [...caseData.moments, ...fresh].sort(sortMoments) },
        syncStatus: "dirty",
      });
      await get().save();
    },

    replaceMoment: async (id, m) => {
      if (get().myRole === "viewer") return;
      const { caseData, editor } = get();
      if (!caseData) return;
      const moments = caseData.moments
        .map((x) => (x.id === id ? stampMoment(m, editor.name) : x))
        .sort(sortMoments);
      set({ caseData: { ...caseData, moments }, syncStatus: "dirty" });
      await get().save();
    },

    deleteMoment: async (id) => {
      if (get().myRole === "viewer") return;
      const { caseData } = get();
      if (!caseData) return;
      const deletedMoments = { ...(caseData.deletedMoments ?? {}), [id]: nowIso() };
      set({
        caseData: {
          ...caseData,
          deletedMoments,
          moments: caseData.moments.filter((x) => x.id !== id),
        },
        syncStatus: "dirty",
      });
      await get().save();
    },

    undoLastChange: async () => {
      const { undoStack, caseData, folderPath, myRole } = get();
      if (!folderPath || !caseData || myRole === "viewer" || undoStack.length < 2) return;
      const restored = undoStack[undoStack.length - 2];
      const trimmedStack = undoStack.slice(0, -1);
      set({
        caseData: JSON.parse(restored) as CaseTimeline,
        syncStatus: "dirty",
      });
      await persistCase(restored, trimmedStack);
    },

    setCaseTitle: async (t) => {
      if (get().myRole === "viewer") return;
      const { caseData } = get();
      if (!caseData) return;
      set({ caseData: { ...caseData, caseTitle: t }, syncStatus: "dirty" });
      await get().save();
    },

    resolveConflict: async (momentId, choice) => {
      const { conflicts, caseData, editor } = get();
      if (!caseData) return;
      const conflict = conflicts.find((c) => c.momentId === momentId);
      const remaining = conflicts.filter((c) => c.momentId !== momentId);
      if (!conflict) {
        set({ conflicts: remaining });
        return;
      }
      const remote = conflict.remoteJson ? (JSON.parse(conflict.remoteJson) as TimelineMoment) : null;
      const local = conflict.localJson ? (JSON.parse(conflict.localJson) as TimelineMoment) : null;
      let moments = [...caseData.moments];

      if (choice === "theirs") {
        if (remote) {
          moments = moments.filter((m) => m.id !== momentId);
          moments.push(stampMoment(remote, editor.name));
          moments.sort(sortMoments);
        } else {
          moments = moments.filter((m) => m.id !== momentId);
        }
      } else if (choice === "both") {
        const source = remote ?? local;
        if (source) {
          const copy: TimelineMoment = {
            ...source,
            id: newId(),
            title: `${source.title} (conflict copy)`,
            updatedAt: nowIso(),
            updatedBy: safeName(editor.name),
          };
          moments.push(copy);
          moments.sort(sortMoments);
        }
      } else if (local && !moments.some((m) => m.id === momentId)) {
        moments.push(local);
        moments.sort(sortMoments);
      }

      set({ caseData: { ...caseData, moments }, conflicts: remaining, syncStatus: "dirty" });
      await get().save();
    },

    saveRoles: async (roles) => {
      const { folderPath, editor } = get();
      if (!folderPath) return;
      await invoke<void>("save_case_roles", {
        folderPath,
        rolesJson: JSON.stringify(roles),
        editorId: editor.id,
      });
      const fresh = await invoke<CaseRoles>("load_case_roles", {
        folderPath,
        editorId: editor.id,
        editorName: safeName(editor.name),
      });
      set({ caseRoles: fresh, myRole: roleFor(fresh, editor.id) });
    },

    refreshPresence: async () => {
      const { folderPath, editor, courtroom } = get();
      if (!folderPath) return;
      try {
        await invoke<void>("write_presence", {
          folderPath,
          presenceJson: JSON.stringify({
            editorId: editor.id,
            editorName: safeName(editor.name),
            lastSeenMs: Date.now(),
            activeMomentId: courtroom.activeMomentId,
            isPresenting: courtroom.isPresenting,
          }),
        });
        const presence = await invoke<PresenceInfo[]>("list_presence", { folderPath });
        set({ presence });
      } catch {
        /* presence is best-effort */
      }
    },

    patchCase: async (updater, options) => {
      const { caseData, editor } = get();
      if (!caseData) return;
      const next = updater(caseData);
      set({ caseData: next, syncStatus: "dirty" });
      if (options?.save !== false) await get().save();
      if (options?.activity) {
        await get().appendActivity(options.activity.action, options.activity.detail, options.activity.target);
      }
    },

    appendActivity: async (action, detail, target) => {
      const { folderPath, editor } = get();
      if (!folderPath) return;
      const entry = {
        id: newId(),
        at: nowIso(),
        editorId: editor.id,
        editorName: safeName(editor.name),
        action,
        detail,
        target,
      };
      await invoke<void>("append_activity", {
        folderPath,
        entryJson: JSON.stringify(entry),
      }).catch(() => undefined);
    },

    logPresentation: async (type, detail) => {
      const { caseData, courtroom, editor } = get();
      if (!caseData || !courtroom.isPresenting) return;
      const active = caseData.moments.find((m) => m.id === courtroom.activeMomentId);
      const log = caseData.presentationLog ?? [];
      const event = {
        id: newId(),
        at: nowIso(),
        sessionId: `${editor.id}-${caseData.createdAt ?? "session"}`,
        type,
        momentId: active?.id,
        exhibitNumber: active?.exhibitNumber,
        page: courtroom.currentPage,
        detail,
      };
      await get().patchCase(
        (current) => ({
          ...current,
          presentationLog: [...(current.presentationLog ?? []), event].slice(-1000),
        }),
        { activity: { action: `present:${type}`, detail: active?.exhibitNumber } },
      );
    },

    loadTranscript: async (id) => {
      const { folderPath } = get();
      if (!folderPath) throw new Error("Open a case folder first.");
      return invoke<TranscriptDoc>("load_transcript", { folderPath, id });
    },

    saveTranscriptDoc: async (doc) => {
      const { folderPath } = get();
      if (!folderPath) return;
      await invoke<void>("save_transcript", { folderPath, docJson: JSON.stringify(doc) });
      const meta: TranscriptMeta = {
        id: doc.id,
        name: doc.name,
        fileName: doc.fileName,
        filePath: doc.filePath,
        videoPath: doc.videoPath,
        importedAt: doc.importedAt,
        pageCount: doc.pages.length,
        lineCount: doc.pages.reduce((sum, page) => sum + page.lines.length, 0),
        designations: doc.designations,
      };
      await get().patchCase(
        (current) => ({
          ...current,
          transcriptIndex: [meta, ...(current.transcriptIndex ?? []).filter((t) => t.id !== meta.id)],
        }),
        { activity: { action: "transcript:save", detail: doc.name } },
      );
    },

    deleteTranscript: async (id) => {
      const { folderPath } = get();
      if (!folderPath) return;
      await invoke<void>("delete_transcript", { folderPath, id });
      await get().patchCase(
        (current) => ({
          ...current,
          transcriptIndex: (current.transcriptIndex ?? []).filter((t) => t.id !== id),
        }),
        { activity: { action: "transcript:delete", detail: id } },
      );
    },

    refreshTranscripts: async () => {
      const { folderPath } = get();
      if (!folderPath) return;
      const docs = await invoke<TranscriptDoc[]>("list_transcripts", { folderPath });
      const metas: TranscriptMeta[] = docs.map((doc) => ({
        id: doc.id,
        name: doc.name,
        fileName: doc.fileName,
        filePath: doc.filePath,
        videoPath: doc.videoPath,
        importedAt: doc.importedAt,
        pageCount: doc.pages.length,
        lineCount: doc.pages.reduce((sum, page) => sum + page.lines.length, 0),
        designations: doc.designations,
      }));
      await get().patchCase((current) => ({ ...current, transcriptIndex: metas }), { save: true });
    },

    setPresentationLayout: (layout) => {
      const patch: Partial<CourtroomLiveState> = {
        layout,
        secondaryMomentId: layout === "single" ? null : get().courtroom.secondaryMomentId,
        activeClip: null,
        whiteboard: false,
        spotlight: null,
        magnifier: null,
      };
      get().updateCourtroom(patch);
    },

    saveMomentAnnotations: async (momentId, annotations) => {
      await get().patchCase(
        (current) => ({
          ...current,
          moments: current.moments.map((moment) =>
            moment.id === momentId ? { ...moment, annotations: annotations ?? [] } : moment,
          ),
        }),
        { activity: { action: "annotations:save", detail: momentId, target: momentId } },
      );
    },

    syncTimelineDatesFromEvidence: async () => {
      const { caseData } = get();
      if (!caseData) return 0;
      const { moments, updated } = syncMomentDatesFromLibrary(caseData.moments, caseData.library);
      if (updated > 0) {
        set({ caseData: { ...caseData, moments }, syncStatus: "dirty" });
        await get().save();
      }
      return updated;
    },

    createCaseTimeline: async (name, momentIds = [], description, parentId = null) => {
      const { caseData } = get();
      if (!caseData) return "";
      const cleanedName = name.trim() || "Untitled timeline";
      const cleanedIds = uniqueMomentIds(caseData, momentIds);
      if (parentId && !(caseData.timelines ?? []).some((group) => group.id === parentId)) {
        throw new Error("The selected parent timeline no longer exists.");
      }
      const existing = (caseData.timelines ?? []).find(
        (group) =>
          group.name.trim().toLowerCase() === cleanedName.toLowerCase() &&
          (group.parentId ?? null) === (parentId ?? null) &&
          group.momentIds.length === cleanedIds.length &&
          cleanedIds.every((momentId) => group.momentIds.includes(momentId)),
      );
      if (existing) return existing.id;
      const id = newId();
      const now = new Date().toISOString();
      const group: CaseTimelineGroup = {
        id,
        name: cleanedName,
        description: description?.trim() || undefined,
        momentIds: cleanedIds,
        parentId: parentId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      await get().patchCase((current) => ({
        ...current,
        timelines: [...(current.timelines ?? []), group],
      }), { activity: { action: "timeline:group-create", detail: group.name, target: id } });
      return id;
    },

    updateCaseTimeline: async (id, patch) => {
      if (patch.parentId) {
        const currentCase = get().caseData;
        if (!currentCase) return;
        const descendants = new Set(timelineDescendants(currentCase.timelines, id).map((group) => group.id));
        if (patch.parentId === id || descendants.has(patch.parentId)) {
          throw new Error("A timeline cannot be nested inside itself or one of its children.");
        }
      }
      await get().patchCase((current) => ({
        ...current,
        timelines: (current.timelines ?? []).map((group) =>
          group.id === id
            ? {
                ...group,
                ...patch,
                name: patch.name?.trim() || group.name,
                momentIds: patch.momentIds ? uniqueMomentIds(current, patch.momentIds) : group.momentIds,
                parentId: patch.parentId !== undefined ? patch.parentId : group.parentId,
                updatedAt: new Date().toISOString(),
              }
            : group,
        ),
      }), { activity: { action: "timeline:group-update", detail: patch.name, target: id } });
    },

    deleteCaseTimeline: async (id) => {
      await get().patchCase((current) => ({
        ...current,
        timelines: (current.timelines ?? [])
          .filter((group) => group.id !== id)
          .map((group) => group.parentId === id ? { ...group, parentId: null } : group),
      }), { activity: { action: "timeline:group-delete", target: id } });
      if (get().courtroom.timelineId === id) {
        get().setPresentationTimeline(null);
      }
    },

    setPresentationTimeline: (id) => {
      const { caseData, courtroom } = get();
      if (!caseData) return;
      const group = id ? caseData.timelines?.find((item) => item.id === id) : null;
      const pool = group
        ? caseData.moments.filter((moment) => group.momentIds.includes(moment.id))
        : caseData.moments;
      get().updateCourtroom({
        timelineId: id,
        activeMomentId: pool[0]?.id ?? null,
        currentPage: 0,
        isBlackout: false,
        popoutBox: null,
      });
      void get().logPresentation("timeline-select", group?.name ?? "All evidence");
    },

    enterPresentation: async () => {
      const { caseData, courtroom } = get();
      if (!caseData) return;
      if (!courtroom.isPresenting) {
        const first = caseData.moments[0]?.id ?? null;
        set({
          courtroom: {
            ...emptyLive,
            isPresenting: true,
            activeMomentId: first,
            secondaryMomentId: caseData.moments[1]?.id ?? null,
          },
        });
        await get().broadcastCaseToStage();
        await invoke<void>("broadcast_stage_state", {
          stateJson: JSON.stringify(get().courtroom),
        }).catch(() => undefined);
      }
    },

    startCourtroomMode: async (monitorIndex) => {
      await invoke<boolean>("launch_courtroom_stage", { monitorIndex });
      const current = get().courtroom;
      const first = get().caseData?.moments[0]?.id ?? null;
      set({
        stageConnected: true,
        // Keep any armed layout/transcript/clip/timer/selection from rehearsal.
        courtroom: {
          ...current,
          isPresenting: true,
          activeMomentId: current.activeMomentId ?? first,
        },
      });
      await get().broadcastCaseToStage();
      stageBroadcast(JSON.stringify(get().courtroom));
    },

    exitCourtroomMode: async () => {
      await invoke<void>("remote_stop").catch(() => undefined);
      await invoke<void>("close_courtroom_stage").catch(() => undefined);
      await invoke<void>("close_preview_window").catch(() => undefined);
      set({ stageConnected: false, previewConnected: false, courtroom: emptyLive });
    },

    openPreview: async () => {
      if (!get().folderPath) return;
      await invoke<boolean>("launch_preview_window");
      set({ previewConnected: true });
      if (!get().courtroom.isPresenting) {
        const first = get().caseData?.moments[0]?.id ?? null;
        set({ courtroom: { ...emptyLive, isPresenting: true, activeMomentId: first } });
      }
      await get().broadcastCaseToStage();
      stageBroadcast(JSON.stringify(get().courtroom));
    },

    closePreview: async () => {
      await invoke<void>("close_preview_window").catch(() => undefined);
      set({ previewConnected: false });
      // If the real jury stage is not running, closing the only presentation
      // window ends rehearsal and returns the app to the timeline.
      if (!get().stageConnected) set({ courtroom: emptyLive });
    },

    updateCourtroom: (patch) => {
      const next: CourtroomLiveState = { ...get().courtroom, ...patch };
      set({ courtroom: next });
      stageBroadcast(JSON.stringify(next));
      if (Object.prototype.hasOwnProperty.call(patch, "transcriptId")) {
        void pushTranscriptToDisplay();
      }
    },

    stepTimeline: (dir) => {
      const { caseData, courtroom } = get();
      if (!caseData) return;
      const pool = momentsForCourtroom(caseData, courtroom);
      const idx = pool.findIndex((m) => m.id === courtroom.activeMomentId);
      const base = idx < 0 ? (dir > 0 ? -1 : 0) : idx;
      const target = Math.max(0, Math.min(pool.length - 1, base + dir));
      const m = pool[target];
      if (m) {
        get().updateCourtroom({
          activeMomentId: m.id,
          currentPage: 0,
          popoutBox: null,
          liveInkStrokes: [],
          laserPoint: null,
        });
      }
    },

    jumpToExhibit: (ex) => {
      const { caseData, courtroom } = get();
      if (!caseData) return;
      const normalize = (value: string): string => value.trim().toLowerCase().replace(/^0+(?=\d)/, "");
      const wanted = normalize(ex);
      const m = momentsForCourtroom(caseData, courtroom).find((moment) => normalize(moment.exhibitNumber) === wanted);
      if (m) {
        get().updateCourtroom({
          activeMomentId: m.id,
          currentPage: 0,
          popoutBox: null,
          liveInkStrokes: [],
          laserPoint: null,
        });
      }
    },

    dedupeTimelineMoments: async () => {
      const { caseData, courtroom } = get();
      if (!caseData) return { removed: 0, duplicateFiles: 0 };
      const result = dedupeDocumentMoments(caseData.moments, caseData.timelines, hashMapForLibrary(caseData.library));
      if (result.removed === 0) return { removed: 0, duplicateFiles: 0 };
      await get().patchCase((current) => ({
        ...current,
        moments: result.moments,
        timelines: result.timelines,
      }), {
        activity: {
          action: "timeline:dedupe-moments",
          detail: `${result.removed} duplicate event cop${result.removed === 1 ? "y" : "ies"} merged across ${result.duplicateFiles} group(s)`,
        },
      });
      const nextActive = courtroom.activeMomentId
        ? result.idMap.get(courtroom.activeMomentId) ?? (result.moments.some((m) => m.id === courtroom.activeMomentId) ? courtroom.activeMomentId : null)
        : null;
      const nextSecondary = courtroom.secondaryMomentId
        ? result.idMap.get(courtroom.secondaryMomentId) ?? (result.moments.some((m) => m.id === courtroom.secondaryMomentId) ? courtroom.secondaryMomentId : null)
        : null;
      if (nextActive !== courtroom.activeMomentId || nextSecondary !== courtroom.secondaryMomentId) {
        get().updateCourtroom({ activeMomentId: nextActive, secondaryMomentId: nextSecondary });
      }
      return { removed: result.removed, duplicateFiles: result.duplicateFiles };
    },

    initListeners: async () => {
      if (listenersInitialized) return;
      listenersInitialized = true;

      await listen<null>("external-timeline-updated", async () => {
        const { folderPath, baseJson, caseData, editor } = get();
        if (!folderPath || !caseData) return;
        try {
          const result = await invoke<MergeResult>("read_and_merge_case", {
            folderPath,
            baseJson: baseJson ?? "",
            localJson: JSON.stringify(caseData),
            editorId: editor.id,
            editorName: safeName(editor.name),
          });
          const merged = JSON.parse(result.json) as CaseTimeline;
          set({
            caseData: merged,
            conflicts: result.conflicts,
            myRole: (result.role as MemberRole) ?? get().myRole,
          });
          if (result.mergedFromRemote > 0 || result.conflicts.length > 0) {
            // Persist the merged view so both sides converge; this also refreshes
            // the merge base. The follow-up watcher echo is a no-op.
            await get().save();
            set({ syncStatus: "merged" });
          }
          await get().broadcastCaseToStage();
        } catch {
          /* another writer may be mid-rename; the next watcher/poll tick retries */
        }
      });

      await listen<null>("stage-closed", () => set({ stageConnected: false }));

      await listen<null>("stage-ready", async () => {
        void pushTranscriptToDisplay();
        set({ stageConnected: true });
        await get().broadcastCaseToStage();
        // Immediate sync: do not wait for a rAF tick that may be throttled
        // while a display window owns the foreground.
        await invoke<void>("broadcast_stage_state", {
          stateJson: JSON.stringify(get().courtroom),
        }).catch(() => undefined);
        stageBroadcast(JSON.stringify(get().courtroom));
      });

      await listen<null>("preview-ready", async () => {
        void pushTranscriptToDisplay();
        set({ previewConnected: true });
        if (!get().courtroom.isPresenting) {
          const first = get().caseData?.moments[0]?.id ?? null;
          set({ courtroom: { ...emptyLive, isPresenting: true, activeMomentId: first } });
        }
        await get().broadcastCaseToStage();
        await invoke<void>("broadcast_stage_state", {
          stateJson: JSON.stringify(get().courtroom),
        }).catch(() => undefined);
        stageBroadcast(JSON.stringify(get().courtroom));
      });

      // Preview-only interaction: clicking a chronology entry in the preview
      // window expands that moment into the live presentation state.
      await listen<string>("preview-select-moment", (event) => {
        const id = typeof event.payload === "string" ? event.payload : "";
        const exists = get().caseData?.moments.some((m) => m.id === id) ?? false;
        if (!exists || id === get().courtroom.activeMomentId) return;
        get().updateCourtroom({
          activeMomentId: id,
          currentPage: 0,
          popoutBox: null,
          liveInkStrokes: [],
          laserPoint: null,
        });
      });

      // LAN tablet remote commands (served by the Rust remote module).
      await listen<string>("remote-command", (event) => {
        const state = get();
        switch (event.payload) {
          case "prev":
            state.stepTimeline(-1);
            break;
          case "next":
            state.stepTimeline(1);
            break;
          case "blank":
            state.updateCourtroom({ isBlackout: !state.courtroom.isBlackout });
            break;
          case "pageprev":
            state.updateCourtroom({ currentPage: Math.max(0, state.courtroom.currentPage - 1) });
            break;
          case "pagenext":
            state.updateCourtroom({ currentPage: state.courtroom.currentPage + 1 });
            break;
          case "playpause":
            state.updateCourtroom({ isVideoPlaying: !state.courtroom.isVideoPlaying });
            break;
          case "exit":
            void state.exitCourtroomMode();
            break;
          default:
            break;
        }
      });

      await listen<null>("preview-closed", () => {
        set({ previewConnected: false });
        if (!get().stageConnected) set({ courtroom: emptyLive });
      });
    },

    broadcastCaseToStage: async () => {
      const { caseData } = get();
      if (!caseData) return;
      await invoke<void>("emit_full_case_to_stage", { caseJson: JSON.stringify(caseData) });
    },

    exportFallbackDeck: async () => {
      const { caseData, folderPath } = get();
      if (!caseData || !folderPath) return;
      const { buildFallbackDeck } = await import("../utils/exportFallback");
      await buildFallbackDeck(caseData, folderPath);
    },

    exportCaseBundle: async (destinationPath) => {
      const { caseData, folderPath, editor } = get();
      if (!caseData || !folderPath) throw new Error("Open a case folder first.");
      return invoke<string>("export_case_bundle", {
        folderPath,
        destinationPath,
        caseJson: JSON.stringify(caseData),
        editorName: safeName(editor.name),
      });
    },
  };
});
