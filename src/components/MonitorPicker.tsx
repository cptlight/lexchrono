import { useState } from "react";
import type { MonitorInfo } from "../types/schema";

interface Props {
  monitors: MonitorInfo[];
  onConfirm: (index: number) => void;
  onCancel: () => void;
}

export function MonitorPicker({ monitors, onConfirm, onCancel }: Props) {
  const [selected, setSelected] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("lex_stage_monitor");
      const parsed = saved ? parseInt(saved, 10) : NaN;
      if (Number.isInteger(parsed) && monitors.some((m) => m.index === parsed)) return parsed;
    } catch {
      /* localStorage unavailable */
    }
    const nonPrimary = monitors.findIndex((m) => !m.isPrimary);
    return nonPrimary >= 0 ? nonPrimary : 0;
  });

  const confirm = () => {
    try {
      localStorage.setItem("lex_stage_monitor", String(selected));
    } catch {
      /* ignore persistence failure — the stage still launches */
    }
    onConfirm(selected);
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-8">
      <div className="bg-white rounded-2xl p-8 max-w-xl w-full shadow-2xl">
        <h2 className="text-2xl font-bold mb-2">Choose Jury Display</h2>
        <p className="text-slate-600 mb-6">
          This is where the jury will see exhibits. The control window stays on your laptop.
        </p>
        <div className="space-y-3">
          {monitors.map((m) => (
            <button
              key={m.index}
              onClick={() => setSelected(m.index)}
              className={`w-full text-left px-5 py-4 rounded-xl border-2 transition ${
                selected === m.index
                  ? "border-blue-600 bg-blue-50"
                  : "border-slate-200 hover:border-slate-400"
              }`}
            >
              <div className="font-bold text-lg">
                {m.name} {m.isPrimary && <span className="text-xs text-slate-500">(primary)</span>}
              </div>
              <div className="text-sm text-slate-500">
                {m.width} × {m.height}
              </div>
            </button>
          ))}
        </div>
        <div className="flex justify-end gap-3 mt-8">
          <button onClick={onCancel} className="px-5 py-3 rounded-xl bg-slate-200 font-semibold">
            Cancel
          </button>
          <button onClick={confirm} className="px-6 py-3 rounded-xl bg-blue-600 text-white font-bold">
            Start Presenting
          </button>
        </div>
      </div>
    </div>
  );
}
