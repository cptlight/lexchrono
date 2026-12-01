import { useState } from "react";

interface Props {
  initialName: string;
  onSubmit: (name: string) => void;
}

/**
 * First-run identity prompt. The display name is stored locally (no account)
 * and labels this editor's changes and presence for co-counsel.
 */
export function EditorProfileDialog({ initialName, onSubmit }: Props) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();

  const submit = () => {
    if (!trimmed) {
      setError("Enter a name before continuing — co-counsel will see it next to your edits.");
      return;
    }
    setError(null);
    onSubmit(trimmed);
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="bg-white rounded-2xl p-8 max-w-md w-full shadow-2xl"
      >
        <h2 className="text-2xl font-bold mb-2">Your name for this case</h2>
        <p className="text-slate-600 text-sm leading-relaxed mb-6">
          This name labels your edits and tells co-counsel who is online in the shared case folder. It is stored
          locally on this machine — no account or sign-in.
        </p>

        <label htmlFor="editor-profile-name" className="block text-sm font-semibold mb-1">
          Display name
        </label>
        <input
          id="editor-profile-name"
          autoFocus
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError(null);
          }}
          maxLength={60}
          placeholder="e.g. Jordan Lee"
          aria-invalid={error !== null}
          className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
        />

        {error ? (
          <div className="text-red-600 text-sm mt-2">{error}</div>
        ) : (
          <div className="text-xs text-slate-500 mt-2">Required — at least one character.</div>
        )}

        <button
          type="submit"
          disabled={!trimmed}
          title={trimmed ? "Continue with this name" : "Enter a display name to continue"}
          className="mt-6 w-full px-6 py-3 rounded-xl bg-blue-600 text-white font-bold disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Continue
        </button>

        <p className="text-xs text-slate-500 mt-4">You can change this later in Share / Roles.</p>
      </form>
    </div>
  );
}
