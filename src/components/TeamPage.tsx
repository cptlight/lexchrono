import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useCaseStore } from "../store/useCaseStore";
import type { ActivityEntry, CaseComment, CaseRoles, MemberRole } from "../types/schema";
import { newId } from "../utils/uuid";
import { exportActivityCsv } from "../utils/exporters";

const ONLINE_WINDOW_MS = 15_000;

const ROLE_DESCRIPTIONS: Record<MemberRole, string> = {
  owner: "Full control, including roles and merging.",
  editor: "Can change the timeline, documents, and comments.",
  viewer: "Read-only: can look and export, cannot change the case.",
};

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return `${parts[0].charAt(0)}${parts[parts.length - 1].charAt(0)}`.toUpperCase();
}

function formatStamp(iso: string | undefined): string {
  if (!iso) return "Unknown time";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isOnline(lastSeenMs: number): boolean {
  return Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs < ONLINE_WINDOW_MS;
}

interface MemberRow {
  editorId: string;
  name: string;
  role: MemberRole;
  isOwner: boolean;
  isSelf: boolean;
  online: boolean;
  presenting: boolean;
}

function parseActivity(raw: unknown): ActivityEntry[] {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? (value as ActivityEntry[]) : [];
}

export function TeamPage() {
  const {
    folderPath,
    caseData,
    editor,
    myRole,
    caseRoles,
    presence,
    setEditorName,
    saveRoles,
    patchCase,
    refreshPresence,
  } = useCaseStore();

  const readOnly = myRole === "viewer";
  const isOwner = Boolean(caseRoles && caseRoles.ownerId === editor.id) || myRole === "owner";

  // --- profile ---------------------------------------------------------
  const [nameDraft, setNameDraft] = useState(editor.name);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameStatus, setNameStatus] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => {
    setNameDraft(editor.name);
  }, [editor.name]);

  const saveName = async () => {
    const next = nameDraft.trim();
    if (!next) {
      setNameError("Enter the name you want co-counsel to see.");
      return;
    }
    setNameBusy(true);
    setNameError(null);
    setNameStatus(null);
    try {
      await setEditorName(next);
      setNameStatus("Your display name was updated for everyone sharing this folder.");
    } catch (err) {
      setNameError(`Could not update your name: ${describeError(err)}`);
    } finally {
      setNameBusy(false);
    }
  };

  // --- members / roles ------------------------------------------------
  const memberRows = useMemo<MemberRow[]>(() => {
    const rows = new Map<string, MemberRow>();
    const ownerId = caseRoles?.ownerId ?? editor.id;

    const addRow = (
      editorId: string,
      name: string,
      role: MemberRole,
      online: boolean,
      presenting: boolean,
    ) => {
      if (!editorId || rows.has(editorId)) return;
      rows.set(editorId, {
        editorId,
        name: name.trim() || "Co-counsel",
        role,
        isOwner: editorId === ownerId,
        isSelf: editorId === editor.id,
        online,
        presenting,
      });
    };

    for (const person of presence) {
      addRow(
        person.editorId,
        person.editorName,
        person.editorId === ownerId
          ? "owner"
          : (caseRoles?.members.find((member) => member.editorId === person.editorId)?.role ??
              "viewer"),
        isOnline(person.lastSeenMs),
        Boolean(person.isPresenting),
      );
    }
    for (const member of caseRoles?.members ?? []) {
      addRow(member.editorId, member.name, member.role, false, false);
    }
    addRow(
      ownerId,
      editor.id === ownerId ? editor.name || "Owner" : "Case owner",
      "owner",
      false,
      false,
    );
    addRow(editor.id, editor.name || "Co-counsel", isOwner ? "owner" : myRole, false, false);

    const ordering: Record<MemberRole, number> = { owner: 0, editor: 1, viewer: 2 };
    return [...rows.values()].sort(
      (a, b) => ordering[a.role] - ordering[b.role] || a.name.localeCompare(b.name),
    );
  }, [caseRoles, presence, editor.id, editor.name, isOwner, myRole]);

  const [roleDrafts, setRoleDrafts] = useState<Record<string, MemberRole>>({});
  const [rolesBusy, setRolesBusy] = useState(false);

  const rolesSignature = caseRoles
    ? `${caseRoles.ownerId}:${caseRoles.members
        .map((member) => `${member.editorId}=${member.role}`)
        .join(",")}`
    : "";
  useEffect(() => {
    setRoleDrafts({});
  }, [rolesSignature]);
  const [rolesStatus, setRolesStatus] = useState<string | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);

  const roleForRow = (row: MemberRow): MemberRole => roleDrafts[row.editorId] ?? row.role;

  const saveTeamRoles = async () => {
    if (!caseRoles || !isOwner) return;
    setRolesBusy(true);
    setRolesError(null);
    setRolesStatus(null);
    try {
      const roles: CaseRoles = {
        version: "1.0",
        ownerId: caseRoles.ownerId,
        members: memberRows
          .filter((row) => !row.isOwner)
          .map((row) => ({
            editorId: row.editorId,
            name: row.name,
            role: roleForRow(row),
          })),
      };
      await saveRoles(roles);
      setRoleDrafts({});
      setRolesStatus("Roles saved. Everyone in the shared folder gets the new permissions.");
    } catch (err) {
      setRolesError(`Could not save roles: ${describeError(err)}`);
    } finally {
      setRolesBusy(false);
    }
  };

  // --- comments -------------------------------------------------------
  const [commentType, setCommentType] = useState<CaseComment["targetType"]>("case");
  const [commentTargetId, setCommentTargetId] = useState("");
  const [commentBody, setCommentBody] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [commentStatus, setCommentStatus] = useState<string | null>(null);

  const commentTargets = useMemo(() => {
    if (commentType === "moment") {
      return (caseData?.moments ?? []).map((moment) => ({
        id: moment.id,
        label: `Exhibit ${moment.exhibitNumber || "?"} — ${moment.title || "untitled"}`,
      }));
    }
    if (commentType === "document") {
      return (caseData?.library ?? []).map((file) => ({
        id: file.relativePath,
        label: file.fileName,
      }));
    }
    return [];
  }, [commentType, caseData]);

  const momentById = useMemo(() => {
    const map = new Map<string, string>();
    for (const moment of caseData?.moments ?? []) {
      map.set(moment.id, `Exhibit ${moment.exhibitNumber || "?"}`);
    }
    return map;
  }, [caseData]);

  const commentTargetLabel = (comment: CaseComment): string => {
    if (comment.targetType === "case") return "Whole case";
    if (comment.targetType === "moment") {
      return momentById.get(comment.targetId) ?? "Moment";
    }
    const file = (caseData?.library ?? []).find(
      (entry) => entry.relativePath === comment.targetId,
    );
    return file?.fileName ?? "Document";
  };

  const comments = [...(caseData?.comments ?? [])].sort((a, b) =>
    (b.createdAt || "").localeCompare(a.createdAt || ""),
  );

  const addComment = async () => {
    if (!caseData || readOnly || commentBusy) return;
    const body = commentBody.trim();
    if (!body) {
      setCommentError("Write a comment first.");
      return;
    }
    if (commentType !== "case" && !commentTargetId) {
      setCommentError(
        commentTargets.length === 0
          ? `There are no ${commentType === "moment" ? "moments" : "documents"} to comment on yet.`
          : `Choose a ${commentType} to comment on.`,
      );
      return;
    }
    setCommentBusy(true);
    setCommentError(null);
    setCommentStatus(null);
    const targetId = commentType === "case" ? "case" : commentTargetId;
    try {
      const comment: CaseComment = {
        id: newId(),
        targetType: commentType,
        targetId,
        authorId: editor.id,
        author: editor.name.trim() || "Co-counsel",
        createdAt: new Date().toISOString(),
        body,
        resolved: false,
      };
      await patchCase(
        (current) => ({ ...current, comments: [...(current.comments ?? []), comment] }),
        {
          activity: {
            action: "comment:add",
            detail: body.slice(0, 120),
            target: targetId,
          },
        },
      );
      setCommentBody("");
      setCommentStatus("Comment added.");
    } catch (err) {
      setCommentError(`Could not add the comment: ${describeError(err)}`);
    } finally {
      setCommentBusy(false);
    }
  };

  const toggleResolved = async (comment: CaseComment) => {
    if (readOnly || commentBusy) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await patchCase(
        (current) => ({
          ...current,
          comments: (current.comments ?? []).map((entry) =>
            entry.id === comment.id ? { ...entry, resolved: !entry.resolved } : entry,
          ),
        }),
        {
          activity: {
            action: comment.resolved ? "comment:reopen" : "comment:resolve",
            detail: comment.body.slice(0, 120),
            target: comment.targetId,
          },
        },
      );
    } catch (err) {
      setCommentError(`Could not update the comment: ${describeError(err)}`);
    } finally {
      setCommentBusy(false);
    }
  };

  const deleteComment = async (comment: CaseComment) => {
    if (readOnly || commentBusy) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await patchCase(
        (current) => ({
          ...current,
          comments: (current.comments ?? []).filter((entry) => entry.id !== comment.id),
        }),
        {
          activity: {
            action: "comment:delete",
            detail: comment.body.slice(0, 120),
            target: comment.targetId,
          },
        },
      );
    } catch (err) {
      setCommentError(`Could not delete the comment: ${describeError(err)}`);
    } finally {
      setCommentBusy(false);
    }
  };

  // --- activity -------------------------------------------------------
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [activityCsvBusy, setActivityCsvBusy] = useState(false);
  const [activityStatus, setActivityStatus] = useState<string | null>(null);

  const loadActivity = useCallback(async () => {
    if (!folderPath) {
      setActivity([]);
      setActivityError(null);
      return;
    }
    setActivityLoading(true);
    setActivityError(null);
    try {
      const raw = await invoke<unknown>("read_activity", { folderPath });
      const entries = parseActivity(raw).sort((a, b) => (b.at || "").localeCompare(a.at || ""));
      setActivity(entries);
    } catch (err) {
      setActivity([]);
      setActivityError(`Activity log unavailable: ${describeError(err)}`);
    } finally {
      setActivityLoading(false);
    }
  }, [folderPath]);

  useEffect(() => {
    void loadActivity();
  }, [loadActivity]);

  const exportActivity = async () => {
    if (activity.length === 0 || activityCsvBusy) return;
    setActivityCsvBusy(true);
    setActivityStatus(null);
    try {
      const path = await exportActivityCsv(activity);
      if (path) setActivityStatus(`Activity log saved to ${path}`);
    } catch (err) {
      setActivityError(`Could not export the activity log: ${describeError(err)}`);
    } finally {
      setActivityCsvBusy(false);
    }
  };

  const refreshTeam = async () => {
    setActivityStatus(null);
    try {
      await refreshPresence();
    } catch {
      /* presence is best-effort */
    }
    await loadActivity();
  };

  const [presenceBusy, setPresenceBusy] = useState(false);
  const refreshTeamAndPresence = async () => {
    setPresenceBusy(true);
    try {
      await refreshTeam();
    } finally {
      setPresenceBusy(false);
    }
  };


  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <div className="max-w-6xl mx-auto p-6 lg:p-8 space-y-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-3xl font-black text-slate-900">Team</h1>
            <p className="text-sm text-slate-500 mt-1 max-w-2xl">
              Everyone who can open this shared case folder. Coordinate edits, leave comments, and
              review recent activity.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshTeamAndPresence()}
              disabled={!folderPath || presenceBusy}
              className="px-4 py-2.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-sm font-bold text-slate-700 shadow-sm disabled:opacity-40"
            >
              {presenceBusy ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </header>

        {!folderPath && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-900">
            <span className="font-bold">Open a case folder</span> to see teammates, roles, and
            shared activity. Your display name can still be set below.
          </div>
        )}

        <div className="grid gap-5 xl:grid-cols-3">
          <div className="xl:col-span-2 space-y-5">
            {/* Profile ------------------------------------------------- */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <h2 className="text-xl font-bold text-slate-900">Your profile</h2>
              <p className="text-sm text-slate-500 mt-1">
                This name labels your edits, comments, and presence for co-counsel.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  placeholder="Your name"
                  aria-label="Your display name"
                  disabled={nameBusy}
                  className="flex-1 min-w-[220px] px-3 py-2.5 border border-slate-300 rounded-xl text-base"
                />
                <button
                  type="button"
                  onClick={() => void saveName()}
                  disabled={nameBusy || !nameDraft.trim()}
                  className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm disabled:opacity-40"
                >
                  {nameBusy ? "Saving…" : "Save name"}
                </button>
              </div>
              <div className="mt-2 text-xs text-slate-500">
                Your role on this case:{" "}
                <span className="font-bold uppercase text-slate-700">{myRole}</span>
                {readOnly ? " — you can read and export, but not change the case." : ""}
              </div>
              {nameStatus && <div className="mt-2 text-sm text-emerald-700">{nameStatus}</div>}
              {nameError && (
                <div role="alert" className="mt-2 text-sm text-red-600">
                  {nameError}
                </div>
              )}
            </section>

            {/* Members and roles --------------------------------------- */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-xl font-bold text-slate-900">People &amp; roles</h2>
                  <p className="text-sm text-slate-500 mt-1">
                    Owner, editors, and viewers in this shared folder.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void saveTeamRoles()}
                  disabled={rolesBusy || !isOwner || !caseRoles}
                  title={isOwner ? "Save role changes" : "Only the case owner can change roles"}
                  className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-40"
                >
                  {rolesBusy ? "Saving…" : "Save roles"}
                </button>
              </div>

              {!caseRoles ? (
                <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
                  Open a case folder to load its members and roles.
                </div>
              ) : (
                <ul className="mt-4 divide-y divide-slate-100">
                  {memberRows.map((row) => (
                    <li key={row.editorId} className="py-3 flex flex-wrap items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-slate-800 text-sm font-bold text-white">
                        {initials(row.name)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-900 truncate">{row.name}</span>
                          {row.isSelf && (
                            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold uppercase text-blue-800">
                              You
                            </span>
                          )}
                          {row.isOwner && (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-800">
                              Owner
                            </span>
                          )}
                          {row.online && (
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-800">
                              Online
                            </span>
                          )}
                          {row.presenting && (
                            <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase text-red-800">
                              Presenting
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500">
                          {ROLE_DESCRIPTIONS[roleForRow(row)]}
                        </div>
                      </div>
                      {row.isOwner ? (
                        <span className="px-3 py-2 rounded-xl bg-slate-100 text-sm font-bold text-slate-600">
                          Owner
                        </span>
                      ) : (
                        <select
                          value={roleForRow(row)}
                          onChange={(event) =>
                            setRoleDrafts((current) => ({
                              ...current,
                              [row.editorId]: event.target.value as MemberRole,
                            }))
                          }
                          disabled={!isOwner || rolesBusy}
                          aria-label={`Role for ${row.name}`}
                          className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold disabled:opacity-50"
                        >
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                        </select>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {caseRoles && !isOwner && (
                <div className="mt-3 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-xs text-slate-600">
                  Only the case owner can change roles. Ask the owner if you need different access.
                </div>
              )}
              {rolesStatus && <div className="mt-3 text-sm text-emerald-700">{rolesStatus}</div>}
              {rolesError && (
                <div role="alert" className="mt-3 text-sm text-red-600">
                  {rolesError}
                </div>
              )}
            </section>

            {/* Comments ------------------------------------------------- */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <h2 className="text-xl font-bold text-slate-900">Comments</h2>
              <p className="text-sm text-slate-500 mt-1">
                Leave notes for co-counsel on the whole case, a moment, or a document.
              </p>

              {readOnly ? (
                <div className="mt-3 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-xs text-slate-600">
                  Viewers can read comments but cannot add or change them.
                </div>
              ) : (
                <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <div className="flex flex-wrap gap-2">
                    <select
                      value={commentType}
                      onChange={(event) => {
                        setCommentType(event.target.value as CaseComment["targetType"]);
                        setCommentTargetId("");
                      }}
                      aria-label="Comment target type"
                      className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold"
                    >
                      <option value="case">Whole case</option>
                      <option value="moment">A timeline moment</option>
                      <option value="document">A document</option>
                    </select>
                    {commentType !== "case" && (
                      <select
                        value={commentTargetId}
                        onChange={(event) => setCommentTargetId(event.target.value)}
                        aria-label="Comment target"
                        className="flex-1 min-w-[200px] px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm"
                      >
                        <option value="">
                          {commentTargets.length === 0
                            ? `No ${commentType === "moment" ? "moments" : "documents"} yet`
                            : `Choose a ${commentType}…`}
                        </option>
                        {commentTargets.map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <textarea
                    value={commentBody}
                    onChange={(event) => setCommentBody(event.target.value)}
                    rows={3}
                    placeholder="Write a comment…"
                    aria-label="Comment text"
                    disabled={commentBusy || !caseData}
                    className="mt-2 w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm resize-y"
                  />
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-xs text-slate-500">
                      Comments are saved in the shared case file.
                    </span>
                    <button
                      type="button"
                      onClick={() => void addComment()}
                      disabled={commentBusy || !caseData || !commentBody.trim()}
                      className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-40"
                    >
                      {commentBusy ? "Saving…" : "Add comment"}
                    </button>
                  </div>
                </div>
              )}

              {commentStatus && <div className="mt-3 text-sm text-emerald-700">{commentStatus}</div>}
              {commentError && (
                <div role="alert" className="mt-3 text-sm text-red-600">
                  {commentError}
                </div>
              )}

              {comments.length === 0 ? (
                <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
                  No comments yet.
                </div>
              ) : (
                <ul className="mt-4 space-y-2">
                  {comments.map((comment) => (
                    <li
                      key={comment.id}
                      className={`rounded-xl border px-4 py-3 ${
                        comment.resolved
                          ? "border-slate-100 bg-slate-50 text-slate-500"
                          : "border-slate-200 bg-white"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-bold text-slate-800">{comment.author}</span>
                        <span className="text-slate-400">
                          {formatStamp(comment.createdAt)}
                        </span>
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 font-semibold text-slate-600">
                          {commentTargetLabel(comment)}
                        </span>
                        {comment.resolved && (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-bold uppercase text-emerald-800">
                            Resolved
                          </span>
                        )}
                      </div>
                      <p className="mt-1.5 text-sm whitespace-pre-wrap break-words">{comment.body}</p>
                      {!readOnly && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => void toggleResolved(comment)}
                            disabled={commentBusy}
                            className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 disabled:opacity-40"
                          >
                            {comment.resolved ? "Reopen" : "Resolve"}
                          </button>
                          <button
                            type="button"
                            onClick={() => void deleteComment(comment)}
                            disabled={commentBusy}
                            className="px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-xs font-bold text-red-700 disabled:opacity-40"
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* Right column ---------------------------------------------- */}
          <div className="space-y-5">
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm flex flex-col">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-xl font-bold text-slate-900">Recent activity</h2>
                  <p className="text-sm text-slate-500 mt-1">
                    Newest first, kept in the shared folder.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshTeamAndPresence()}
                  disabled={!folderPath || activityLoading}
                  className="px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 disabled:opacity-40"
                >
                  Refresh
                </button>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void exportActivity()}
                  disabled={activity.length === 0 || activityCsvBusy}
                  className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-bold text-slate-700 disabled:opacity-40"
                >
                  {activityCsvBusy ? "Working…" : "Export CSV"}
                </button>
                {activityStatus && (
                  <span className="text-[11px] text-emerald-700 break-all">{activityStatus}</span>
                )}
              </div>

              {activityError && (
                <div role="alert" className="mt-3 text-sm text-red-600">
                  {activityError}
                </div>
              )}

              {activityLoading ? (
                <div className="mt-4 flex items-center gap-2 text-sm text-slate-500">
                  <span
                    className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600"
                    aria-hidden="true"
                  />
                  Loading activity…
                </div>
              ) : activity.length === 0 ? (
                <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
                  No activity recorded yet.
                </div>
              ) : (
                <ul className="mt-3 space-y-2 max-h-[420px] overflow-y-auto pr-1">
                  {activity.slice(0, 100).map((entry) => (
                    <li key={entry.id} className="rounded-xl bg-slate-50 px-3 py-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-bold text-slate-800 truncate">
                          {entry.editorName || "Co-counsel"}
                        </span>
                        <span className="text-[10px] text-slate-400 shrink-0">
                          {formatStamp(entry.at)}
                        </span>
                      </div>
                      <div className="text-xs text-slate-600 mt-0.5 break-words">
                        <span className="font-semibold text-slate-700">
                          {entry.action.replace(/[:]/g, " · ")}
                        </span>
                        {entry.detail ? (
                          <span className="text-slate-500"> — {entry.detail}</span>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="rounded-2xl border border-blue-200 bg-blue-50 p-5">
              <h2 className="text-lg font-bold text-blue-950">How sharing works</h2>
              <ul className="mt-2 space-y-2 text-sm text-blue-900">
                <li>
                  <span className="font-bold">There is no cloud account.</span> LexChrono shares a
                  case by sharing its folder (Google Drive, OneDrive, or a network drive).
                </li>
                <li>
                  <span className="font-bold">Roles are local-trust.</span> They prevent accidental
                  edits in the app, but they are not a security boundary — anyone who can open the
                  folder can read the case files.
                </li>
                <li>
                  Edit one case from one computer at a time when possible. The app merges changes,
                  but simultaneous offline edits can create conflicts.
                </li>
              </ul>
            </section>
          </div>
        </div>

      </div>
    </div>
  );
}
