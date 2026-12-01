import { useEffect, useState } from "react";

const CHECKLIST = [
  "I opened the audience window and confirmed it is showing the exhibit.",
  "I will share the LexChrono audience window — not the whole desktop or control window.",
  "Do Not Disturb and notifications are on.",
  "The audience sees the correct monitor/window and the correct 16:9 frame.",
  "I tested Blank Screen and the red Exit before joining the hearing.",
];

export function ShareOnlinePanel({
  open,
  previewConnected,
  onOpenAudience,
  onClose,
}: {
  open: boolean;
  previewConnected: boolean;
  onOpenAudience: () => void;
  onClose: () => void;
}) {
  const [checks, setChecks] = useState<boolean[]>(() => CHECKLIST.map(() => false));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setChecks(CHECKLIST.map(() => false));
      setCopied(false);
    }
  }, [open]);

  if (!open) return null;

  const copyInstructions = async () => {
    const instructions = [
      "LexChrono online presentation",
      "",
      "1. Open the audience window in LexChrono.",
      "2. In Zoom / Teams / Webex choose Share Screen, then Window.",
      "3. Choose the window titled “LexChrono — Audience (share this window)”.",
      "4. Do not share the LexChrono control window or the entire desktop.",
      "5. Keep the control window on your private screen.",
      "6. Use Blank Screen when you need to stop showing the exhibit.",
      "7. The audience should never see case lists, notes or notifications.",
    ].join("\n");
    try {
      await navigator.clipboard.writeText(instructions);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <div className="text-[10px] font-black uppercase tracking-[0.16em] text-blue-600">Online presentation</div>
            <h2 className="mt-1 text-lg font-black text-slate-900">Share the audience window — not your desktop</h2>
            <p className="mt-1 text-xs text-slate-500">Works with Zoom, Microsoft Teams, Webex and Google Meet. No account or upload required.</p>
          </div>
          <button onClick={onClose} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="space-y-4 px-5 py-4">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-black text-blue-950">{previewConnected ? "Audience window is open" : "Open the clean audience window"}</div>
              <div className="mt-0.5 text-xs text-blue-800">It has no sidebar, case list or controls. Only this window should be shared.</div>
            </div>
            <button onClick={onOpenAudience} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-black text-white hover:bg-blue-700">{previewConnected ? "Reopen audience" : "Open audience window"}</button>
          </div>

          <ol className="space-y-2 text-sm text-slate-700">
            <li><b>1.</b> Open the audience window.</li>
            <li><b>2.</b> In Zoom or Teams choose <b>Share Screen → Window</b>.</li>
            <li><b>3.</b> Select <b>“LexChrono — Audience (share this window)”</b>.</li>
            <li><b>4.</b> Keep the control window private on your screen.</li>
            <li><b>5.</b> Use <b>Blank Screen</b> or the red <b>Exit</b> at the end.</li>
          </ol>

          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
            <div className="text-[10px] font-black uppercase tracking-[0.14em] text-amber-800">Pre-share checklist</div>
            <div className="mt-2 space-y-1.5">
              {CHECKLIST.map((item, index) => (
                <label key={item} className="flex items-start gap-2 text-xs leading-relaxed text-amber-950">
                  <input type="checkbox" checked={checks[index]} onChange={(event) => setChecks((current) => current.map((value, position) => position === index ? event.target.checked : value))} className="mt-0.5" />
                  <span>{item}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button onClick={() => void copyInstructions()} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700">{copied ? "Copied" : "Copy Zoom instructions"}</button>
            <span className="text-[10px] text-slate-500">{checks.filter(Boolean).length} of {CHECKLIST.length} checks complete</span>
          </div>
        </div>
        <div className="flex justify-end border-t border-slate-200 px-5 py-3">
          <button onClick={onClose} className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-black text-white">Done</button>
        </div>
      </div>
    </div>
  );
}
