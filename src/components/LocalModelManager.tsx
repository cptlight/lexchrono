import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";

interface ModelOption {
  id: string;
  label: string;
  sizeMb: number;
  minRamGb: number;
  recommendedRamGb: number;
  quality: string;
  url: string;
  installed: boolean;
  selected: boolean;
  fitsResources: boolean;
}

interface ResourceReport {
  totalRamGb: number;
  availableRamGb: number;
  diskFreeGb: number;
  cpuCores: number;
  platform: string;
  recommendedModelId: string;
  warnings: string[];
}

interface Status {
  modelReady: boolean;
  modelBytes: number;
  modelTotal: number;
  binaryReady: boolean;
  serverReady: boolean;
  modelName: string;
  modelLicense: string;
  modelUrl: string;
  modelFolder: string;
  endpoint: string;
  selectedModelId: string;
  recommendedModelId: string;
  resources: ResourceReport;
  models: ModelOption[];
}

interface Progress {
  downloaded: number;
  total: number;
  percent: number;
  phase: string;
}

function formatSize(bytes: number): string {
  if (!bytes) return "0 MB";
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

export function LocalModelManager() {
  const [status, setStatus] = useState<Status | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const selectModel = async (modelId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await invoke<Status>("local_model_select_model", { modelId }));
      setNotice("Model selection updated. Download it if it is not already installed.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    try {
      setStatus(await invoke<Status>("local_model_status"));
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    void refresh();
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<Progress>("local-model-progress", (event) => {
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

  const download = async () => {
    setBusy(true);
    setError(null);
    setNotice("Downloading from the model publisher. If interrupted, pressing Download again resumes the file.");
    try {
      setStatus(await invoke<Status>("local_model_download"));
      setProgress(null);
      setNotice("Model downloaded. You can start it here or from Case Room.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await invoke<Status>("local_model_start"));
      setNotice("Local model is running on this computer.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await invoke("local_model_stop");
      await refresh();
      setNotice("Local model stopped.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const importModel = async () => {
    const selected = await open({
      multiple: false,
      directory: false,
      title: "Choose the downloaded Qwen3 GGUF model",
      filters: [{ name: "GGUF model", extensions: ["gguf"] }],
    }).catch(() => null);
    if (typeof selected !== "string") return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await invoke<Status>("local_model_import", { sourcePath: selected }));
      setNotice("Model verified and installed.");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyUrl = async () => {
    if (!status?.modelUrl) return;
    try {
      await navigator.clipboard.writeText(status.modelUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const percent = progress?.percent ?? (status && status.modelTotal > 0 ? Math.min(100, (status.modelBytes / status.modelTotal) * 100) : 0);

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[0.18em] text-violet-700">Free local model</div>
          <h2 className="mt-1 text-lg font-black text-slate-900">Case Room AI</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            The installer contains the CPU runtime but not the model weights. The resource check below recommends the smallest model that fits this computer; download it once and it runs entirely on this computer.
          </p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-wider ${status?.serverReady ? "bg-emerald-100 text-emerald-800" : status?.modelReady ? "bg-blue-100 text-blue-800" : "bg-slate-100 text-slate-600"}`}>
          {status?.serverReady ? "Running locally" : status?.modelReady ? "Installed · not running" : "Not downloaded"}
        </span>
      </div>

      {status?.resources && (
        <div className="mt-3 grid gap-2 sm:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2"><div className="text-[9px] font-black uppercase tracking-wider text-slate-400">Memory</div><div className="text-sm font-bold text-slate-800">{status.resources.totalRamGb.toFixed(0)} GB</div><div className="text-[10px] text-slate-500">{status.resources.availableRamGb.toFixed(1)} GB free</div></div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2"><div className="text-[9px] font-black uppercase tracking-wider text-slate-400">CPU</div><div className="text-sm font-bold text-slate-800">{status.resources.cpuCores} cores</div><div className="text-[10px] text-slate-500">CPU inference</div></div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2"><div className="text-[9px] font-black uppercase tracking-wider text-slate-400">Disk free</div><div className="text-sm font-bold text-slate-800">{status.resources.diskFreeGb.toFixed(1)} GB</div><div className="text-[10px] text-slate-500">model folder</div></div>
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-2"><div className="text-[9px] font-black uppercase tracking-wider text-emerald-700">Recommended</div><div className="text-sm font-bold text-emerald-900">{status.models.find((model) => model.id === status.recommendedModelId)?.label ?? "—"}</div><div className="text-[10px] text-emerald-700">matched to this PC</div></div>
        </div>
      )}
      {status?.resources?.warnings?.length ? <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{status.resources.warnings.join(" ")}</div> : null}

      <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
        <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">Model for this computer</label>
        <select value={status?.selectedModelId ?? "qwen3-1.7b"} onChange={(event) => void selectModel(event.target.value)} disabled={busy} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800">
          {(status?.models ?? []).map((model) => (
            <option key={model.id} value={model.id}>{model.label} — {model.sizeMb} MB{model.id === status?.recommendedModelId ? " · recommended" : ""}{model.installed ? " · installed" : ""}</option>
          ))}
        </select>
        {status?.models.find((model) => model.id === status?.selectedModelId) && (() => {
          const selected = status.models.find((model) => model.id === status.selectedModelId)!;
          return (
            <div className="mt-2 text-[11px] leading-relaxed text-slate-600">
              <div><b className="text-slate-800">{selected.label}</b> · {selected.quality}</div>
              <div>Needs {selected.minRamGb} GB RAM minimum; recommended with {selected.recommendedRamGb} GB RAM. Size: {selected.sizeMb} MB.</div>
              {!selected.fitsResources && <div className="mt-1 font-bold text-rose-700">This model is larger than the currently available memory/disk. Choose the recommended model unless you accept slower performance.</div>}
            </div>
          );
        })()}
      </div>

      {!status?.binaryReady && <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">The model runtime is missing from this build. Reinstall LexChrono.</div>}
      {progress && !status?.modelReady && (
        <div className="mt-3">
          <div className="flex justify-between text-[11px] font-bold text-slate-600"><span>{progress.phase === "ready" ? "Download complete" : "Downloading model…"}</span><span>{Math.round(progress.percent)}%</span></div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-violet-100"><div className="h-full rounded-full bg-violet-600 transition-all" style={{ width: `${Math.max(1, percent)}%` }} /></div>
        </div>
      )}
      {!progress && status?.modelReady && !status?.serverReady && <div className="mt-3 text-xs text-slate-500">Installed: {formatSize(status.modelBytes)} of {formatSize(status.modelTotal)}.</div>}

      <div className="mt-3 flex flex-wrap gap-2">
        {!status?.modelReady && <button onClick={() => void download()} disabled={busy || !status?.binaryReady} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-black text-white hover:bg-violet-700 disabled:opacity-40">{busy ? "Working…" : progress ? "Resume download" : "Download free model"}</button>}
        {status?.modelReady && !status?.serverReady && <button onClick={() => void start()} disabled={busy} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-black text-white disabled:opacity-40">{busy ? "Starting…" : "Start model"}</button>}
        {status?.serverReady && <button onClick={() => void stop()} disabled={busy} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Stop model</button>}
        <button onClick={() => void importModel()} disabled={busy || !status?.binaryReady} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">{busy ? "Working…" : "Import downloaded GGUF"}</button>
        <button onClick={() => void refresh()} disabled={busy} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">Refresh</button>
        <button onClick={() => void copyUrl()} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">{copied ? "Copied" : "Copy model source URL"}</button>
      </div>

      {status?.modelFolder && <p className="mt-2 break-all text-[10px] text-slate-400">Model folder: {status.modelFolder}</p>}
      {notice && <div className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}
      {error && <div className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800">{error}</div>}
      <p className="mt-2 text-[10px] leading-relaxed text-slate-400">No case data is sent during download. Direct URL: {status?.modelUrl ?? "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF"}</p>
    </div>
  );
}
