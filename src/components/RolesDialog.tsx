import { useEffect, useState } from "react";
import type { CaseMember, CaseRoles, MemberRole, PresenceInfo } from "../types/schema";

interface Props {
  roles: CaseRoles;
  presence: PresenceInfo[];
  selfId: string;
  onSave: (roles: CaseRoles) => Promise<void>;
  onClose: () => void;
}

interface Draft {
  ownerId: string;
  members: CaseMember[];
  presenceOnlyIds: Set<string>;
}

/** Exactly one owner: the owner id wins, any other stale "owner" becomes editor. */
function normalizeMember(member: CaseMember, ownerId: string): CaseMember {
  const role: MemberRole =
    member.editorId === ownerId ? "owner" : member.role === "owner" ? "editor" : member.role;
  return { ...member, role };
}

/** Copy roles into editable state; online-but-unknown editors join as viewers. */
function buildDraft(roles: CaseRoles, presence: PresenceInfo[], selfId: string): Draft {
  const members = roles.members.map((member) => ({ ...member }));
  const known = new Set(members.map((member) => member.editorId));

  // Defensive: the owner should always be listed, even if the file is odd.
  if (!known.has(roles.ownerId)) {
    members.unshift({
      editorId: roles.ownerId,
      name: roles.ownerId === selfId ? "You" : roles.ownerId,
      role: "owner",
      addedAt: new Date().toISOString(),
    });
    known.add(roles.ownerId);
  }

  const presenceOnlyIds = new Set<string>();
  for (const editor of presence) {
    if (known.has(editor.editorId)) continue;
    known.add(editor.editorId);
    presenceOnlyIds.add(editor.editorId);
    members.push({
      editorId: editor.editorId,
      name: editor.editorName,
      role: "viewer",
      addedAt: new Date().toISOString(),
    });
  }

  return {
    ownerId: roles.ownerId,
    members: members.map((member) => normalizeMember(member, roles.ownerId)),
    presenceOnlyIds,
  };
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return `${parts[0].charAt(0)}${parts[parts.length - 1].charAt(0)}`.toUpperCase();
}

/**
 * Share / roles editor. Collaboration happens through a shared case folder
 * (Google Drive, OneDrive, …); this dialog only edits the local role list and
 * hands it back to the parent to persist.
 */
export function RolesDialog({ roles, presence, selfId, onSave, onClose }: Props) {
  const [draft, setDraft] = useState<Draft>(() => buildDraft(roles, presence, selfId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { ownerId, members, presenceOnlyIds } = draft;

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [busy, onClose]);

  const presenceById = new Map<string, PresenceInfo>(
    presence.map((editor): [string, PresenceInfo] => [editor.editorId, editor])
  );

  /**
   * Change one member's role. Because the owner row itself is locked, the only
   * way to hand over ownership is to set "owner" on another member; the current
   * owner is then demoted to editor.
   */
  const changeRole = (editorId: string, role: MemberRole) => {
    setDraft((previous) => {
      const nextOwnerId = role === "owner" ? editorId : previous.ownerId;
      const nextMembers = previous.members.map((member) => {
        if (member.editorId === editorId) return { ...member, role };
        if (member.editorId === previous.ownerId && nextOwnerId !== previous.ownerId) {
          return { ...member, role: "editor" as MemberRole };
        }
        return member;
      });
      return {
        ...previous,
        ownerId: nextOwnerId,
        members: nextMembers.map((member) => normalizeMember(member, nextOwnerId)),
      };
    });
    setError(null);
  };

  const removeMember = (editorId: string) => {
    setDraft((previous) => ({
      ...previous,
      members: previous.members.filter((member) => member.editorId !== editorId),
    }));
    setError(null);
  };

  const orderedMembers = [...members].sort((a, b) => {
    if (a.editorId === ownerId) return -1;
    if (b.editorId === ownerId) return 1;
    return 0;
  });

  const submit = async () => {
    if (busy) return;
    setError(null);
    const payload: CaseRoles = {
      version: roles.version,
      ownerId,
      members: members.map((member) => normalizeMember(member, ownerId)),
    };
    setBusy(true);
    try {
      await onSave(payload);
      onClose();
    } catch (err) {
      setError(`Could not save roles: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <div className="bg-white rounded-2xl p-8 max-w-2xl w-full shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-2xl font-bold mb-2">Share this case</h2>
        <p className="text-slate-600 text-sm leading-relaxed">
          Collaboration works through a shared folder. Put the case folder in Google Drive, OneDrive, or another
          synced drive and have co-counsel open the same folder with LexChrono — saves merge automatically. Only the
          owner can change these roles.
        </p>

        <div className="mt-4 rounded-xl bg-blue-50 border border-blue-200 px-4 py-3 text-xs leading-relaxed text-blue-900">
          Names are stored locally in the case folder — there are no accounts or servers. Role changes apply the next
          time the case is saved.
        </div>

        <div className="flex items-center justify-between mt-6 mb-2">
          <h3 className="text-xs uppercase tracking-wider text-slate-500 font-bold">Members</h3>
          <span className="text-xs text-slate-500">
            {members.length} member{members.length === 1 ? "" : "s"}
          </span>
        </div>

        <div className="space-y-2">
          {orderedMembers.map((member) => {
            const online = presenceById.get(member.editorId);
            const isOwner = member.editorId === ownerId;
            const isSelf = member.editorId === selfId;
            // The owner row is fixed, and nobody can change or remove their own row.
            const roleLocked = isOwner || isSelf;

            return (
              <div
                key={member.editorId}
                className={`flex items-center gap-3 rounded-xl border px-3 py-3 ${
                  isSelf ? "border-blue-200 bg-blue-50/60" : "border-slate-200 bg-white"
                }`}
              >
                <span
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-bold text-white ${
                    isOwner ? "bg-amber-600" : "bg-slate-700"
                  }`}
                  title={`${member.name}${isSelf ? " (you)" : ""}`}
                >
                  {initials(member.name)}
                  {online && (
                    <span
                      className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white"
                      title="Online now"
                    />
                  )}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="truncate font-semibold text-slate-800">{member.name}</span>
                    {isSelf && (
                      <span className="text-[11px] font-bold uppercase tracking-wide text-blue-700">you</span>
                    )}
                    {isOwner && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-900">
                        owner
                      </span>
                    )}
                    {online && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700"
                        title={`Last heartbeat at ${new Date(online.lastSeenMs).toLocaleTimeString()}`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        online
                      </span>
                    )}
                    {presenceOnlyIds.has(member.editorId) && (
                      <span
                        className="text-[11px] font-semibold text-blue-700"
                        title="Detected in the case folder but not yet in the saved role list — added as a viewer"
                      >
                        joined this session
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500">
                    {member.role === "owner"
                      ? "Full control — only the owner can change roles"
                      : member.role === "editor"
                        ? "Can edit the timeline and exhibits"
                        : "Read-only access"}
                  </div>
                </div>

                {roleLocked ? (
                  <select
                    disabled
                    value={member.role}
                    title={
                      isOwner
                        ? "The case owner is fixed; to hand over ownership, set another member to Owner"
                        : "You cannot change your own role here"
                    }
                    className="cursor-not-allowed rounded-lg border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm font-semibold text-slate-500"
                  >
                    <option value={member.role}>
                      {member.role === "owner" ? "Owner 🔒" : member.role === "editor" ? "Editor" : "Viewer"}
                    </option>
                  </select>
                ) : (
                  <select
                    value={member.role}
                    onChange={(event) => changeRole(member.editorId, event.target.value as MemberRole)}
                    disabled={busy}
                    title={`Change ${member.name}'s role`}
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm font-semibold text-slate-700 disabled:opacity-40"
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                    <option value="owner">Owner</option>
                  </select>
                )}

                {!roleLocked && (
                  <button
                    type="button"
                    onClick={() => removeMember(member.editorId)}
                    disabled={busy}
                    title={`Remove ${member.name} from this case`}
                    aria-label={`Remove ${member.name}`}
                    className="rounded-lg px-2 py-1 text-lg leading-none text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <p className="mt-3 text-xs text-slate-500">
          People who are online but not in the saved list are added as viewers when you save.
        </p>

        {error && (
          <div className="mt-4 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        <div className="flex justify-end gap-3 mt-8">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            title="Discard role changes"
            className="px-5 py-3 rounded-xl bg-slate-200 font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy}
            title="Save these roles to the shared case folder"
            className="px-6 py-3 rounded-xl bg-blue-600 text-white font-bold disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy ? "Saving…" : "Save roles"}
          </button>
        </div>
      </div>
    </div>
  );
}
