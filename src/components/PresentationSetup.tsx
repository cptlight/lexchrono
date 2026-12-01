import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { MonitorInfo } from "../types/schema";

interface Props {
  folderPath: string | null;
  onClose: () => void;
  onStartStage: (monitorIndex: number) => Promise<void>;
  onStartPreview: () => Promise<void>;
}

type Mode = "display" | "rehearsal";

type ConnectionId =
  | "hdmi"
  | "displayport"
  | "usbc"
  | "vga"
  | "dvi"
  | "airplay"
  | "miracast"
  | "cast"
  | "wireless-hdmi";

interface Connection {
  id: ConnectionId;
  label: string;
  icon: string;
  kind: "Wired" | "Wireless";
  detail: string;
}

const CONNECTIONS: Connection[] = [
  { id: "hdmi", label: "HDMI", icon: "🔌", kind: "Wired", detail: "The standard for TVs, projectors and courtroom monitors." },
  { id: "displayport", label: "DisplayPort", icon: "🖥️", kind: "Wired", detail: "Common on monitors, projectors and docking stations." },
  { id: "usbc", label: "USB‑C / Thunderbolt", icon: "⚡", kind: "Wired", detail: "Modern laptops, USB‑C monitors, docks and adapters." },
  { id: "vga", label: "VGA", icon: "🔵", kind: "Wired", detail: "Older projectors and courtroom AV desks; use an adapter if needed." },
  { id: "dvi", label: "DVI", icon: "⬜", kind: "Wired", detail: "Older monitors and fixed-installation projectors." },
  { id: "airplay", label: "AirPlay", icon: "📡", kind: "Wireless", detail: "Apple TV, supported smart TVs and AirPlay receivers." },
  { id: "miracast", label: "Miracast", icon: "📶", kind: "Wireless", detail: "Windows wireless displays, Surface, Android and Miracast adapters." },
  { id: "cast", label: "Google Cast / Chromecast", icon: "📺", kind: "Wireless", detail: "Chromecast, Google TV and Cast-enabled displays." },
  { id: "wireless-hdmi", label: "Wireless HDMI kit", icon: "🎛️", kind: "Wireless", detail: "A transmitter/receiver pair that presents itself as a normal HDMI display." },
];

type DisplayMode = "extended" | "mirrored" | "second";
type OutputType = "projector" | "tv" | "monitor" | "ledwall" | "other";

const OUTPUTS: Array<{ id: OutputType; label: string }> = [
  { id: "projector", label: "Projector" },
  { id: "tv", label: "TV / display panel" },
  { id: "monitor", label: "External monitor" },
  { id: "ledwall", label: "LED wall / video wall" },
  { id: "other", label: "Other display" },
];

const DISPLAY_MODES: Array<{ id: DisplayMode; label: string; detail: string }> = [
  { id: "extended", label: "Extended", detail: "Recommended: control panel on this screen, jury display on the second screen." },
  { id: "mirrored", label: "Mirrored", detail: "The second screen duplicates this screen. Your notes and timeline would be visible to the jury." },
  { id: "second", label: "Second screen only", detail: "This laptop screen turns off; only the external display is active." },
];

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

function setupSteps(connection: Connection, mode: DisplayMode): string[] {
  const platform = isMac ? "macOS" : isWindows ? "Windows" : "this system";
  const wired = connection.kind === "Wired";
  const steps: string[] = [];
  if (connection.id === "airplay") {
    steps.push("Connect the Apple TV / AirPlay display to the same network (or use a USB‑C to HDMI adapter).");
    steps.push(isMac ? "Control Center → Screen Mirroring → choose the display → “Use as Separate Display”." : "Use the AirPlay receiver software / display’s AirPlay input.");
  } else if (connection.id === "miracast") {
    steps.push("Turn on wireless display on the TV/projector or plug in the Miracast adapter.");
    steps.push(isWindows ? "Press Win + K → select the wireless display → choose Extend." : "Use the display’s Miracast/Wi‑Fi Display input and pair the computer.");
  } else if (connection.id === "cast") {
    steps.push("Connect the Chromecast / Google TV device to the display and the same network.");
    steps.push("Chrome → Cast → Cast desktop/tab to the device, or use the display’s Cast input. Once it appears as a display, select it below.");
  } else if (connection.id === "wireless-hdmi") {
    steps.push("Connect the wireless HDMI receiver to the projector/TV and pair its transmitter to this computer.");
    steps.push("Wait until the receiver appears as a display in the operating system, then select it below.");
  } else {
    steps.push(`Connect the ${connection.label} cable${wired ? " (use the appropriate adapter if this computer lacks that port)" : ""}.`);
    steps.push(`${platform}: open display settings and confirm the ${connection.label} display is detected.`);
  }
  if (mode === "extended") {
    steps.push(isMac ? "System Settings → Displays → “Use as Extended display”." : isWindows ? "Press Win + P → Extend." : "Set the display to Extended, not Mirrored.");
  } else if (mode === "mirrored") {
    steps.push(isMac ? "System Settings → Displays → “Mirror”." : isWindows ? "Press Win + P → Duplicate." : "Set the display to Mirrored/Duplicate.");
  } else {
    steps.push(isMac ? "System Settings → Displays → “Use as Separate Display”, then choose the external display as the main display if needed." : isWindows ? "Press Win + P → Second screen only." : "Choose second-screen-only mode in display settings.");
  }
  steps.push("Return to this window, select the display below, then choose Start jury display.");
  return steps;
}

export function PresentationSetup({ folderPath, onClose, onStartStage, onStartPreview }: Props) {
  const [mode, setMode] = useState<Mode>("display");
  const [connectionId, setConnectionId] = useState<ConnectionId>("hdmi");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("extended");
  const [outputType, setOutputType] = useState<OutputType>("projector");
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const connection = CONNECTIONS.find((item) => item.id === connectionId) ?? CONNECTIONS[0];
  const external = monitors.filter((monitor) => monitor.index !== 0);
  const steps = useMemo(() => setupSteps(connection, displayMode), [connection, displayMode]);
  const platformName = isMac ? "macOS" : isWindows ? "Windows" : "Your operating system";

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await invoke<MonitorInfo[]>("list_monitors");
        if (!alive) return;
        setMonitors(list);
        setSelected((list.find((monitor) => monitor.index !== 0) ?? list[0])?.index ?? null);
      } catch (err) {
        if (alive) setError(`Could not list displays: ${String(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const refreshDisplays = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = await invoke<MonitorInfo[]>("list_monitors");
      setMonitors(list);
      if (!list.some((monitor) => monitor.index === selected)) {
        setSelected((list.find((monitor) => monitor.index !== 0) ?? list[0])?.index ?? null);
      }
    } catch (err) {
      setError(`Could not list displays: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const startStage = async () => {
    if (selected === null) return;
    setBusy(true);
    setError(null);
    try {
      await onStartStage(selected);
      onClose();
    } catch (err) {
      setError(`Could not start the jury display: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Present to court</h2>
            <p className="text-xs text-slate-500">Connect a display, choose how it is arranged, then launch the jury view.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button>
        </header>

        <div className="flex gap-2 border-b border-slate-200 px-6 py-3">
          <button
            type="button"
            onClick={() => setMode("display")}
            className={`flex-1 rounded-xl border px-3 py-2 text-left text-xs font-semibold ${mode === "display" ? "border-emerald-500 bg-emerald-50 text-emerald-900" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`}
          >
            🖥️ Projector / TV / external display
          </button>
          <button
            type="button"
            onClick={() => setMode("rehearsal")}
            className={`flex-1 rounded-xl border px-3 py-2 text-left text-xs font-semibold ${mode === "rehearsal" ? "border-indigo-500 bg-indigo-50 text-indigo-900" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`}
          >
            👁 Rehearse on this computer
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {mode === "display" && (
            <div className="space-y-5">
              <div>
                <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">Connection method</div>
                <div className="grid gap-2 sm:grid-cols-3">
                  {CONNECTIONS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setConnectionId(item.id)}
                      className={`rounded-xl border p-2.5 text-left text-xs transition ${connectionId === item.id ? "border-emerald-500 bg-emerald-50 ring-1 ring-emerald-200" : "border-slate-200 hover:bg-slate-50"}`}
                    >
                      <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                        <span>{item.icon}</span>
                        <span>{item.label}</span>
                      </div>
                      <div className="mt-0.5 text-[10px] text-slate-500">{item.kind} · {item.detail}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">Display mode</div>
                  <div className="space-y-1.5">
                    {DISPLAY_MODES.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setDisplayMode(item.id)}
                        className={`w-full rounded-xl border px-3 py-2 text-left text-xs ${displayMode === item.id ? "border-blue-500 bg-blue-50 text-blue-900" : "border-slate-200 text-slate-700 hover:bg-slate-50"}`}
                      >
                        <span className="font-semibold">{item.label}</span>
                        <span className="mt-0.5 block text-[10px] text-slate-500">{item.detail}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">What is on the other end?</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {OUTPUTS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setOutputType(item.id)}
                        className={`rounded-lg border px-2 py-2 text-[11px] font-semibold ${outputType === item.id ? "border-slate-700 bg-slate-900 text-white" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] leading-relaxed text-slate-600">
                    <div className="font-semibold text-slate-800">{platformName} steps</div>
                    <ol className="mt-1 list-decimal space-y-1 pl-4">
                      {steps.map((step) => <li key={step}>{step}</li>)}
                    </ol>
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Detected displays</div>
                  <button type="button" onClick={() => void refreshDisplays()} disabled={busy} className="rounded-lg border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50">
                    ↻ Refresh
                  </button>
                </div>
                <div className="mb-2 flex flex-wrap gap-1.5 text-[10px]">
                  <span className={`rounded-full px-2.5 py-1 font-semibold ${external.length > 0 ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-900"}`}>
                    {external.length > 0 ? `${external.length} external display${external.length === 1 ? "" : "s"} detected` : "No external display detected yet"}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 font-semibold text-slate-600">{connection.label}</span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 font-semibold text-slate-600">{connection.kind}</span>
                </div>
                {monitors.length > 0 ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {monitors.map((monitor) => (
                      <button
                        key={monitor.index}
                        type="button"
                        onClick={() => setSelected(monitor.index)}
                        className={`rounded-xl border p-3 text-left text-sm ${selected === monitor.index ? "border-blue-500 bg-blue-50 ring-1 ring-blue-200" : "border-slate-200 hover:bg-slate-50"}`}
                      >
                        <div className="font-semibold text-slate-900">{monitor.index === 0 ? "Main / built-in display" : `External display ${monitor.index + 1}`}</div>
                        <div className="mt-1 text-[11px] text-slate-500">{monitor.width} × {monitor.height}{monitor.isPrimary ? " · primary" : ""}</div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                    No display has appeared yet. Connect the cable / pair the wireless display, set it to Extended,
                    then press Refresh. On Windows, Win + P → Extend. On macOS, System Settings → Displays.
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-600">
                <strong className="text-slate-800">Note:</strong> the jury window always opens borderless on the selected display.
                Pick <strong>Extended</strong> for the safe setup: your control window remains on this screen and the jury
                sees only the exhibit. Mirrored mode would show your timeline, notes and controls to the jury.
              </div>
            </div>
          )}

          {mode === "rehearsal" && (
            <div className="space-y-4">
              <p className="text-sm text-slate-600">
                Open a resizable rehearsal window that mirrors exactly what the jury display will show — blackout,
                page turns, video, annotations and the ghost chronology. Nothing is sent to another display.
              </p>
              <button type="button" onClick={() => { void onStartPreview(); onClose(); }} className="w-full rounded-xl bg-indigo-600 px-4 py-3 text-sm font-bold text-white hover:bg-indigo-500">
                Open rehearsal preview
              </button>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-600">
                With only one screen, use Preview and keep this control window visible; the preview can be resized
                and moved, but it is not a separate jury output.
              </div>
            </div>
          )}

          {error && <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
        </div>

        <footer className="flex items-center justify-between border-t border-slate-200 px-6 py-3">
          <button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
          {mode === "display" && (
            <button
              type="button"
              onClick={() => void startStage()}
              disabled={busy || selected === null}
              className="rounded-xl bg-emerald-600 px-5 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              {busy ? "Opening…" : "Start jury display"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
