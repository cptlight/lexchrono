import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { useCaseStore } from "../store/useCaseStore";
import { newId } from "../utils/uuid";
import type { StickerColor, TimelineMoment } from "../types/schema";

interface Props {
  existing: TimelineMoment | null;
  onClose: () => void;
}

const VIDEO_EXTS = ["mp4", "mov", "webm", "m4v"];

/** Strip the case-folder prefix from an absolute path and normalise separators. */
function toRelativePath(absolutePath: string, folderPath: string | null): string {
  let rel = absolutePath;
  if (folderPath) {
    const base = folderPath.replace(/[\\/]+$/, "");
    if (rel === base) rel = "";
    else if (rel.startsWith(base + "/") || rel.startsWith(base + "\\")) rel = rel.slice(base.length + 1);
    else if (rel.startsWith(base)) rel = rel.slice(base.length);
  }
  return rel.replace(/\\/g, "/").replace(/^\/+/, "");
}

/** Cross-platform basename (works for both / and \ separators). */
function baseName(p: string): string {
  return p.replace(/\\/g, "/").replace(/^.*\//, "");
}

export function MomentEditor({ existing, onClose }: Props) {
  const { addMoment, replaceMoment, folderPath, salt } = useCaseStore();
  const [ex, setEx] = useState(existing?.exhibitNumber ?? "");
  const [date, setDate] = useState(existing?.date ?? new Date().toISOString().slice(0, 10));
  const [title, setTitle] = useState(existing?.title ?? "");
  const [filePath, setFilePath] = useState(existing?.filePath ?? "");
  const [fileType, setFileType] = useState<TimelineMoment["fileType"]>(existing?.fileType ?? "pdf");
  const [sticker, setSticker] = useState<StickerColor>(existing?.sticker ?? "none");
  const [presenterNotes, setPresenterNotes] = useState(existing?.presenterNotes ?? "");
  const [notes, setNotes] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Pick an exhibit file, storing a folder-relative path and guessing the date.
  const pickFile = async () => {
    if (!folderPath) {
      setError("Open a case folder before choosing an exhibit file.");
      return;
    }
    try {
      const picked = await open({ multiple: false, title: "Choose exhibit file" });
      if (typeof picked !== "string") return;
      const rel = toRelativePath(picked, folderPath);
      if (!rel) return;

      setFilePath(rel);
      const ext = rel.split(".").pop()?.toLowerCase() ?? "";
      if (ext === "pdf") setFileType("pdf");
      else if (VIDEO_EXTS.includes(ext)) setFileType("video");
      else setFileType("image");

      const guess = await invoke<string | null>("guess_date_from_file", {
        folderPath,
        filename: rel,
      }).catch(() => null);
      if (guess) setDate(guess);
      if (!title.trim()) {
        setTitle(
          baseName(rel)
            .replace(/\.[^.]+$/, "")
            .replace(/[_-]+/g, " ")
            .trim()
        );
      }
    } catch (err) {
      setError(`Could not read that file: ${String(err)}`);
    }
  };

  // Decrypt notes on demand. Plaintext only ever lives in component state.
  const unlockNotes = async () => {
    if (!existing?.privateNotesEnc || !salt) return;
    if (!passphrase.trim()) {
      setError("Enter the passphrase to unlock notes.");
      return;
    }
    setError(null);
    try {
      const plaintext = await invoke<string>("decrypt_notes", {
        ciphertextB64: existing.privateNotesEnc,
        ivB64: existing.privateNotesIv ?? "",
        saltB64: salt,
        passphrase,
      });
      setNotes(plaintext);
    } catch (err) {
      setError(`Could not unlock notes: ${String(err)}`);
    }
  };

  const save = async () => {
    if (!folderPath) {
      setError("Open a case folder first.");
      return;
    }
    setError(null);

    // Preserve existing ciphertext by default. Only replace it when the user has
    // actually typed plaintext (i.e. after unlocking or adding notes).
    let privateNotesEnc = existing?.privateNotesEnc;
    let privateNotesIv = existing?.privateNotesIv;

    if (notes.trim()) {
      if (!passphrase.trim()) {
        setError("Enter a passphrase to encrypt your private notes.");
        return;
      }
      if (!salt) {
        setError("Encryption salt is unavailable; reopen the case folder.");
        return;
      }
      try {
        const [ct, iv] = await invoke<[string, string]>("encrypt_notes", {
          passphrase,
          plaintext: notes,
          saltB64: salt,
        });
        privateNotesEnc = ct;
        privateNotesIv = iv;
      } catch (err) {
        setError(String(err));
        return;
      }
    }

    const moment: TimelineMoment = {
      id: existing?.id ?? newId(),
      exhibitNumber: ex.trim(),
      date,
      title: title.trim(),
      filePath,
      fileType,
      sticker,
      privateNotesEnc,
      privateNotesIv,
      highlights: existing?.highlights ?? [],
      presenterNotes: presenterNotes.trim() || undefined,
      dateManual: existing?.dateManual || (existing ? date !== existing.date : false),
      tags: existing?.tags,
      witness: existing?.witness,
      exhibitStatus: existing?.exhibitStatus,
      annotations: existing?.annotations,
      evidencePaths: existing?.evidencePaths,
      summary: existing?.summary,
    };

    if (existing) await replaceMoment(existing.id, moment);
    else await addMoment(moment);
    onClose();
  };

  const hasStoredNotes = Boolean(existing?.privateNotesEnc);

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <div className="bg-white rounded-2xl p-8 max-w-2xl w-full shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-2xl font-bold mb-6">{existing ? "Edit" : "Add"} Moment</h2>
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-semibold mb-1">Exhibit #</label>
              <input
                value={ex}
                onChange={(e) => setEx(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg"
                placeholder="14 or A"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold mb-1">Date</label>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold mb-1">Sticker</label>
              <select
                value={sticker}
                onChange={(e) => setSticker(e.target.value as StickerColor)}
                className="w-full px-3 py-2 border rounded-lg"
              >
                <option value="none">None</option>
                <option value="red">Red</option>
                <option value="yellow">Yellow</option>
                <option value="green">Green</option>
                <option value="blue">Blue</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-sm font-semibold mb-1">Title</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg"
              placeholder="Plain-English headline"
            />
          </div>

          <div>
            <label className="block text-sm font-semibold mb-1">File</label>
            <div className="flex gap-2">
              <input
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                className="flex-1 px-3 py-2 border rounded-lg bg-slate-50"
                placeholder="Relative file path"
              />
              <button
                onClick={() => void pickFile()}
                className="px-4 py-2 bg-slate-800 text-white rounded-lg font-semibold"
              >
                Browse
              </button>
            </div>
            <div className="text-xs text-slate-500 mt-1">Detected type: {fileType}</div>
          </div>

          <div>
            <label className="block text-sm font-semibold mb-1">
              Presenter notes (only you see these — never shown to the jury)
            </label>
            <textarea
              value={presenterNotes}
              onChange={(e) => setPresenterNotes(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg h-20"
              placeholder="Key points to say while this exhibit is on screen"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-sm font-semibold">
                🔒 Private Notes (encrypted; only visible when you unlock)
              </label>
              {hasStoredNotes && (
                <button
                  type="button"
                  onClick={() => void unlockNotes()}
                  className="px-3 py-1 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 text-xs font-bold"
                >
                  Unlock notes
                </button>
              )}
            </div>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg h-24"
              placeholder={
                hasStoredNotes
                  ? "Encrypted notes on file. Enter the passphrase and click Unlock notes to view or edit them."
                  : "Notes you'd write for yourself — jury can never see these."
              }
            />
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg mt-2"
              placeholder={hasStoredNotes ? "Passphrase to unlock / re-encrypt notes" : "Passphrase to encrypt notes"}
            />
            {hasStoredNotes && notes === "" && (
              <div className="text-xs text-amber-700 mt-1">
                Existing encrypted notes are kept unless you unlock and replace them.
              </div>
            )}
          </div>

          {error && <div className="text-red-600 text-sm">{error}</div>}
        </div>

        <div className="flex justify-end gap-3 mt-8">
          <button onClick={onClose} className="px-5 py-3 rounded-xl bg-slate-200 font-semibold">
            Cancel
          </button>
          <button
            onClick={() => void save()}
            className="px-6 py-3 rounded-xl bg-blue-600 text-white font-bold"
          >
            {existing ? "Save" : "Add Moment"}
          </button>
        </div>
      </div>
    </div>
  );
}
