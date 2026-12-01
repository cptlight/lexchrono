import { open, message as showMessage } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import { BrandMasthead } from "./Brand";

export function WelcomeDropZone() {
  const { openFolder } = useCaseStore();

  const pick = async () => {
    try {
      const p = await open({
        directory: true,
        multiple: false,
        title: "Choose Case Folder (Local / Google Drive / OneDrive)",
      });
      if (typeof p === "string") await openFolder(p);
    } catch (err) {
      await showMessage(`Could not open the case folder: ${String(err)}`, {
        title: "Open Folder failed",
        kind: "error",
      }).catch(() => {});
    }
  };

  return (
    <div className="flex-1 flex items-center justify-center p-12">
      <div className="max-w-2xl text-center space-y-6">
        <BrandMasthead size={88} />
        <h1 className="text-4xl font-bold text-slate-800">Welcome to LexChrono</h1>
        <p className="text-lg text-slate-600">
          Pick a folder for your case. It can be on your computer, in Google Drive, or in
          OneDrive — LexChrono works entirely offline and syncs through whatever folder you choose.
        </p>
        <button
          onClick={pick}
          className="px-8 py-4 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xl font-bold shadow-lg"
        >
          📁 Choose Case Folder
        </button>
        <p className="text-sm text-slate-500">
          A <code className="px-1 bg-slate-100 rounded">timeline.lex.json</code> file will be created in
          that folder if one does not exist. Every change snapshots to <code>.lex_history/</code>.
        </p>
      </div>
    </div>
  );
}
