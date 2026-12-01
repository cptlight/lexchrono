import type { ReferenceSettings, DisplaySettings } from "./TimelineReferenceViews";

interface StyleProps {
  layout: "vertical" | "horizontal" | "log" | "river" | "ribbon";
  settings: ReferenceSettings;
  onChange: (next: ReferenceSettings) => void;
  onClose: () => void;
}

interface FiltersProps {
  tags: string[];
  tagFilters: string[];
  source: "all" | "with" | "without";
  from: string;
  to: string;
  onTags: (tags: string[]) => void;
  onSource: (source: "all" | "with" | "without") => void;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
  onClear: () => void;
  onClose: () => void;
}

const PANEL = "w-[400px] max-h-[86vh] overflow-y-auto rounded-2xl border border-[#dde3e1] bg-[#fffdfa] p-5 shadow-2xl text-[#151c28]";
const LABEL = "text-[10px] font-bold uppercase tracking-[0.12em] text-[#7b8490]";

function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="mb-4">
      <div className={LABEL}>{label}</div>
      <div className="mt-1.5 flex overflow-hidden rounded-lg border border-[#dde3e1] bg-[#faf8f5]">
        {options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            onClick={() => onChange(option.value)}
            className={`flex-1 border-r border-[#dde3e1] px-2 py-1.5 text-[11px] font-medium last:border-r-0 ${
              option.value === value
                ? "bg-[#f0f4f2] text-[#2362a9] shadow-[inset_0_-2px_0_#2362a9]"
                : "text-[#5d6675] hover:bg-white"
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (value: number) => void }) {
  return (
    <div className="mb-4">
      <div className="flex items-center justify-between">
        <span className={LABEL}>{label}</span>
        <span className="text-[11px] font-semibold">{value}%</span>
      </div>
      <input type="range" min={min} max={max} value={value} onChange={(event) => onChange(Number(event.target.value))} className="mt-1 w-full accent-[#2f6b4f]" />
    </div>
  );
}

export function TimelineStyleSettings({ layout, settings, onChange, onClose }: StyleProps) {
  const display = layout === "ribbon" ? settings.ribbon : settings.river;
  const setDisplay = (patch: Partial<DisplaySettings>) => {
    onChange({
      river: { ...settings.river, ...patch },
      ribbon: { ...settings.ribbon, ...patch },
    });
  };
  const setRiver = (patch: Partial<ReferenceSettings["river"]>) =>
    onChange({ ...settings, river: { ...settings.river, ...patch } });
  const setRibbon = (patch: Partial<ReferenceSettings["ribbon"]>) =>
    onChange({ ...settings, ribbon: { ...settings.ribbon, ...patch } });

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-end bg-black/35 p-5" onClick={onClose}>
      <div className={`mt-14 ${PANEL}`} onClick={(event) => event.stopPropagation()} style={{ fontFamily: "LexInter, Inter, sans-serif" }}>
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h3 className="text-[15px] font-bold">Style settings</h3>
            <p className="mt-1 text-[11px] text-[#7b8490]">How this timeline is drawn. Yours alone unless you own it.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded px-2 text-slate-400">✕</button>
        </div>

        <div className={LABEL}>Display</div>
        <div className="mt-2">
          <Segmented label="Size" value={display.size} options={[{ value: "XS", label: "XS" }, { value: "S", label: "S" }, { value: "M", label: "M" }, { value: "L", label: "L" }]} onChange={(size) => setDisplay({ size })} />
          <Segmented label="Photos" value={display.photos} options={[{ value: "none", label: "None" }, { value: "thumb", label: "Thumb" }, { value: "cover", label: "Cover" }]} onChange={(photos) => setDisplay({ photos })} />
          <Segmented label="Text" value={display.text} options={[{ value: "title", label: "Title" }, { value: "summary", label: "Summary" }, { value: "full", label: "Full" }]} onChange={(text) => setDisplay({ text })} />
          <Segmented label="Group by" value={display.groupBy} options={[{ value: "none", label: "None" }, { value: "chapter", label: "Chapter" }, { value: "category", label: "Category" }, { value: "time", label: "Time" }]} onChange={(groupBy) => setDisplay({ groupBy })} />
          <Segmented label="Colour by" value={display.colourBy} options={[{ value: "category", label: "Category" }, { value: "chapter", label: "Chapter" }, { value: "none", label: "None" }]} onChange={(colourBy) => setDisplay({ colourBy })} />
        </div>

        {layout === "river" && (
          <div className="mt-5 border-t border-[#e9eeec] pt-4">
            <div className="mb-2 text-[13px] font-bold uppercase tracking-[0.08em]">River</div>
            <Segmented label="Groups" value={settings.river.groups} options={[{ value: "auto", label: "Auto" }, { value: "side", label: "Side by side" }, { value: "sequence", label: "In sequence" }]} onChange={(groups) => setRiver({ groups })} />
            <p className="mb-3 text-[11px] leading-relaxed text-[#7b8490]">One river where the chapters follow one another, parallel rivers where they overlap in time.</p>
            <Segmented label="Scale" value={settings.river.scale} options={[{ value: "proportional", label: "To scale" }, { value: "condensed", label: "Condensed" }, { value: "equal", label: "Equal" }]} onChange={(scale) => setRiver({ scale })} />
            <Slider label="Spacing" value={settings.river.spacing} min={0} max={100} onChange={(spacing) => setRiver({ spacing })} />
            <Segmented label="Sides" value={settings.river.sides} options={[{ value: "both", label: "Both" }, { value: "one", label: "One" }]} onChange={(sides) => setRiver({ sides })} />
            <Segmented label="Width" value={settings.river.width} options={[{ value: "narrow", label: "Narrow" }, { value: "standard", label: "Standard" }, { value: "wide", label: "Wide" }]} onChange={(width) => setRiver({ width })} />
            <Segmented label="Rail" value={settings.river.rail ? "show" : "hide"} options={[{ value: "show", label: "Show" }, { value: "hide", label: "Hide" }]} onChange={(value) => setRiver({ rail: value === "show" })} />
            <label className="mb-3 flex items-center gap-2 text-[12px] font-medium">
              <input type="checkbox" checked={settings.river.reveal} onChange={(event) => setRiver({ reveal: event.target.checked })} />
              Scroll reveal — cards fade in as you scroll to them.
            </label>
            <button type="button" className="text-[11px] font-medium text-[#67707d] underline" onClick={() => onChange({ ...settings, river: { ...settings.river, size: "M", photos: "none", text: "full", groupBy: "chapter", colourBy: "chapter", groups: "auto", scale: "equal", spacing: 50, sides: "both", width: "wide", rail: true, reveal: true } })}>
              Reset River to defaults
            </button>
          </div>
        )}

        {layout === "ribbon" && (
          <div className="mt-5 border-t border-[#e9eeec] pt-4">
            <div className="mb-2 text-[13px] font-bold uppercase tracking-[0.08em]">Ribbon</div>
            <Segmented label="Groups" value={settings.ribbon.groups} options={[{ value: "auto", label: "Auto" }, { value: "side", label: "Side by side" }, { value: "sequence", label: "In sequence" }]} onChange={(groups) => setRibbon({ groups })} />
            <p className="mb-3 text-[11px] leading-relaxed text-[#7b8490]">One band of rows where the chapters follow one another, a row each where they overlap in time.</p>
            <Segmented label="Scale" value={settings.ribbon.scale} options={[{ value: "proportional", label: "To scale" }, { value: "condensed", label: "Condensed" }, { value: "equal", label: "Equal" }]} onChange={(scale) => setRibbon({ scale })} />
            <Segmented label="Rows" value={settings.ribbon.rows} options={[{ value: 1, label: "1" }, { value: 2, label: "2" }, { value: 3, label: "3" }, { value: "all", label: "All" }]} onChange={(rows) => setRibbon({ rows: rows as 1 | 2 | 3 | "all" })} />
            <Segmented label="Cluster" value={settings.ribbon.cluster} options={[{ value: "auto", label: "Auto" }, { value: "disabled", label: "Disabled" }]} onChange={(cluster) => setRibbon({ cluster })} />
            <label className="mb-3 flex items-center gap-2 text-[12px] font-medium">
              <input type="checkbox" checked={settings.ribbon.overview} onChange={(event) => setRibbon({ overview: event.target.checked })} />
              Overview — the whole story as one rail under the ribbon.
            </label>
            <button type="button" className="text-[11px] font-medium text-[#67707d] underline" onClick={() => onChange({ ...settings, ribbon: { ...settings.ribbon, size: "S", photos: "cover", text: "title", groupBy: "chapter", colourBy: "chapter", groups: "auto", scale: "proportional", rows: 3, cluster: "auto", overview: true } })}>
              Reset Ribbon to defaults
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function TimelineFilters({ tags, tagFilters, source, from, to, onTags, onSource, onFrom, onTo, onClear, onClose }: FiltersProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-end bg-black/35 p-5" onClick={onClose}>
      <div className={`mt-14 ${PANEL}`} onClick={(event) => event.stopPropagation()} style={{ fontFamily: "LexInter, Inter, sans-serif" }}>
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h3 className="text-[15px] font-bold">Filters &amp; sort</h3>
            <p className="mt-1 text-[11px] text-[#7b8490]">Tags, source and a date period. Clear all returns the full timeline.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded px-2 text-slate-400">✕</button>
        </div>
        <div className={LABEL}>Tags</div>
        <p className="mb-2 mt-1 text-[11px] text-[#7b8490]">Pick as many as you like. An event shows if it carries any of them.</p>
        <div className="mb-5 flex max-h-52 flex-wrap gap-1.5 overflow-y-auto">
          {tags.length === 0 && <span className="text-[11px] text-[#7b8490]">No tags on this timeline yet.</span>}
          {tags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => onTags(tagFilters.includes(tag) ? tagFilters.filter((value) => value !== tag) : [...tagFilters, tag])}
              className={`rounded-full border px-2.5 py-1 text-[11px] ${tagFilters.includes(tag) ? "border-[#2f6b4f] bg-[#eef5f0] text-[#2f6b4f]" : "border-[#dde3e1] text-[#5d6675]"}`}
            >
              {tag}
            </button>
          ))}
        </div>
        <Segmented label="Source" value={source} options={[{ value: "all", label: "All" }, { value: "with", label: "With source" }, { value: "without", label: "Without source" }]} onChange={onSource} />
        <div className={LABEL}>Period</div>
        <p className="mb-2 mt-1 text-[11px] text-[#7b8490]">Only what happened between these dates. A span counts if any part falls inside.</p>
        <div className="mb-4 grid grid-cols-2 gap-2">
          <label className="text-[10px] font-semibold text-[#67707d]">From<input type="date" value={from} onChange={(event) => onFrom(event.target.value)} className="mt-1 w-full rounded-lg border border-[#dde3e1] bg-white px-2 py-1.5 text-xs" /></label>
          <label className="text-[10px] font-semibold text-[#67707d]">To<input type="date" value={to} onChange={(event) => onTo(event.target.value)} className="mt-1 w-full rounded-lg border border-[#dde3e1] bg-white px-2 py-1.5 text-xs" /></label>
        </div>
        <div className="flex items-center justify-between border-t border-[#e9eeec] pt-4">
          <button type="button" className="text-[12px] font-medium text-[#67707d] underline" onClick={onClear}>Clear all</button>
          <button type="button" className="rounded-lg bg-[#234536] px-4 py-2 text-[12px] font-semibold text-white" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
