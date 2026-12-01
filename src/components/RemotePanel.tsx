import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useCaseStore } from "../store/useCaseStore";
import type { RemoteInfo } from "../types/schema";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function normaliseRemote(value: unknown): RemoteInfo | null {
  if (!value || typeof value !== "object") return null;
  const info = value as Partial<RemoteInfo>;
  if (typeof info.url !== "string" || !info.url) return null;
  return {
    url: info.url,
    token: typeof info.token === "string" ? info.token : "",
    port: typeof info.port === "number" ? info.port : 0,
  };
}

/**
 * LAN tablet remote: a tiny HTTP server in the Rust backend that serves big
 * buttons to a phone on the same Wi-Fi network. The panel only starts/stops it
 * and shows the URL — commands arrive in the store as "remote-command" events.
 */
export function RemotePanel() {
  const folderPath = useCaseStore((state) => state.folderPath);
  const [info, setInfo] = useState<RemoteInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const status = await invoke<unknown>("remote_status");
      setInfo(normaliseRemote(status));
    } catch {
      /* remote module may be unavailable — leave the panel in its local state */
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => {
      clearInterval(timer);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    };
  }, [refresh]);

  const start = async () => {
    if (!folderPath) {
      setError("Open a case folder first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const started = await invoke<unknown>("remote_start", { folderPath });
      const parsed = normaliseRemote(started);
      if (!parsed) throw new Error("The remote server did not return a URL.");
      setInfo(parsed);
    } catch (err) {
      setError(`Could not start the remote: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke<void>("remote_stop");
      setInfo(null);
    } catch (err) {
      setError(`Could not stop the remote: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!info) return;
    const ok = await copyText(info.url);
    if (!ok) {
      setError("Could not copy — select the URL and copy it manually.");
      return;
    }
    setError(null);
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 1800);
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900 p-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
          📱 Phone remote
        </h3>
        <span
          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
            info ? "bg-emerald-500 text-slate-950" : "bg-slate-800 text-slate-400"
          }`}
        >
          {info ? "RUNNING" : "OFF"}
        </span>
      </div>

      {!info ? (
        <>
          <p className="mb-2 text-[11px] leading-relaxed text-slate-400">
            Control next / previous / blank screen / pages / video from a phone on the same Wi-Fi.
          </p>
          <button
            type="button"
            onClick={() => void start()}
            disabled={busy || !folderPath}
            className="w-full rounded-xl bg-blue-600 px-3 py-2 text-sm font-bold text-white hover:bg-blue-500 disabled:opacity-40"
          >
            {busy ? "Starting…" : "▶ Start phone remote"}
          </button>
        </>
      ) : (
        <div className="space-y-2">
          <div className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-2">
            <div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Open on your phone</div>
            <div className="break-all font-mono text-[11px] text-emerald-300">{info.url}</div>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void copy()}
              className="flex-1 rounded-lg bg-slate-800 px-2 py-2 text-xs font-bold text-slate-100 hover:bg-slate-700"
            >
              {copied ? "✅ Copied" : "📋 Copy URL"}
            </button>
            <button
              type="button"
              onClick={() => void stop()}
              disabled={busy}
              className="flex-1 rounded-lg bg-red-700 px-2 py-2 text-xs font-bold text-white hover:bg-red-600 disabled:opacity-40"
            >
              {busy ? "Stopping…" : "■ Stop"}
            </button>
          </div>
          <p className="text-[10px] leading-relaxed text-slate-500">
            Both devices must be on the same network. The remote only works while this window is open.
          </p>
        </div>
      )}

      {error && <div className="mt-2 text-[11px] text-red-400">{error}</div>}
    </section>
  );
}
