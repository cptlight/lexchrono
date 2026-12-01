import type { MemberRole, PresenceInfo } from "../types/schema";

interface Props {
  presence: PresenceInfo[];
  selfId: string;
  myRole: MemberRole | string;
  onOpenRoles: () => void;
}

/** Derive up to two initials from a display name ("Jordan Lee" -> "JL"). */
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return `${parts[0].charAt(0)}${parts[parts.length - 1].charAt(0)}`.toUpperCase();
}

/**
 * Compact presence cluster for the top bar: "You" plus co-counsel currently in
 * the shared case folder, the presenting badge, a read-only badge for viewers,
 * and the entry point to the Share / Roles dialog.
 */
export function PresenceBar({ presence, selfId, myRole, onOpenRoles }: Props) {
  const self = presence.find((editor) => editor.editorId === selfId) ?? null;
  const others = presence
    .filter((editor) => editor.editorId !== selfId)
    .sort((a, b) => a.editorName.localeCompare(b.editorName));
  const presenters = presence.filter((editor) => editor.isPresenting);
  const presenterNames = presenters.map((editor) => editor.editorName).join(", ");
  const readOnly = myRole === "viewer";

  return (
    <div className="flex items-center gap-2">
      <span className="text-xs font-semibold text-slate-600" title={self ? `You — ${self.editorName}` : "You"}>
        You
      </span>
      <span
        className={`relative flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold text-white ring-2 ring-white ${
          self?.isPresenting ? "bg-amber-600" : "bg-slate-900"
        }`}
        title={self ? `${self.editorName} (you)${self.isPresenting ? " — presenting" : " — online"}` : "You — online"}
      >
        {initials(self?.editorName ?? "You")}
        <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white" title="Online" />
      </span>

      {others.map((editor) => (
        <span
          key={editor.editorId}
          className={`relative flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold text-white ring-2 ring-white ${
            editor.isPresenting ? "bg-amber-600" : "bg-slate-600"
          }`}
          title={`${editor.editorName}${editor.isPresenting ? " (presenting)" : ""} — online`}
        >
          {initials(editor.editorName)}
          <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white" title="Online" />
        </span>
      ))}

      {others.length === 0 && (
        <span className="text-xs italic text-slate-500" title="No co-counsel is online in this case folder right now">
          Only you
        </span>
      )}

      {presenters.length > 0 && (
        <span
          className="px-2 py-1 rounded-lg bg-amber-100 text-amber-900 text-xs font-bold"
          title={`${presenterNames} ${presenters.length === 1 ? "is" : "are"} presenting to the jury screen`}
        >
          🎤 presenting
        </span>
      )}

      {readOnly && (
        <span
          className="px-2 py-1 rounded-lg bg-slate-200 text-slate-700 text-xs font-bold"
          title="You have read-only access to this case — ask the owner for editor access"
        >
          read-only
        </span>
      )}

      <button
        type="button"
        onClick={onOpenRoles}
        title="Share this case and manage who can edit it"
        className="px-3 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 text-sm font-semibold"
      >
        Share / Roles
      </button>
    </div>
  );
}
