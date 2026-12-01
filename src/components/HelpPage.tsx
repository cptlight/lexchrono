import { useState } from "react";
import type { ReactNode } from "react";
import type { PageId } from "../types/navigation";
import { BrandLockup } from "./Brand";

type Tone = "blue" | "green" | "amber" | "purple" | "teal" | "red" | "orange" | "slate" | "indigo" | "violet";

const TONES: Record<Tone, { border: string; bg: string; text: string; chip: string; dot: string }> = {
  blue: { border: "border-blue-200", bg: "bg-blue-50", text: "text-blue-900", chip: "bg-blue-100 text-blue-800", dot: "bg-blue-500" },
  green: { border: "border-emerald-200", bg: "bg-emerald-50", text: "text-emerald-900", chip: "bg-emerald-100 text-emerald-800", dot: "bg-emerald-500" },
  amber: { border: "border-amber-200", bg: "bg-amber-50", text: "text-amber-900", chip: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  purple: { border: "border-violet-200", bg: "bg-violet-50", text: "text-violet-900", chip: "bg-violet-100 text-violet-800", dot: "bg-violet-500" },
  teal: { border: "border-cyan-200", bg: "bg-cyan-50", text: "text-cyan-900", chip: "bg-cyan-100 text-cyan-800", dot: "bg-cyan-500" },
  red: { border: "border-red-200", bg: "bg-red-50", text: "text-red-900", chip: "bg-red-100 text-red-800", dot: "bg-red-500" },
  orange: { border: "border-orange-200", bg: "bg-orange-50", text: "text-orange-900", chip: "bg-orange-100 text-orange-900", dot: "bg-orange-500" },
  slate: { border: "border-slate-200", bg: "bg-slate-50", text: "text-slate-900", chip: "bg-slate-200 text-slate-700", dot: "bg-slate-500" },
  indigo: { border: "border-indigo-200", bg: "bg-indigo-50", text: "text-indigo-900", chip: "bg-indigo-100 text-indigo-800", dot: "bg-indigo-500" },
  violet: { border: "border-violet-200", bg: "bg-violet-50", text: "text-violet-900", chip: "bg-violet-100 text-violet-800", dot: "bg-violet-500" },
};

const SECTIONS: Array<{ id: string; title: string; tone: Tone; icon: string }> = [
  { id: "start", title: "Quick start", tone: "blue", icon: "🚀" },
  { id: "documents", title: "Documents & folder tree", tone: "green", icon: "📄" },
  { id: "dates", title: "Dates, OCR & forensic audit", tone: "amber", icon: "🕵️" },
  { id: "timeline", title: "Timeline views & options", tone: "purple", icon: "🕘" },
  { id: "custom", title: "Custom timelines & presenting", tone: "teal", icon: "🧩" },
  { id: "autopilot", title: "Autopilot & focused timelines", tone: "purple", icon: "🤖" },
  { id: "caseroom", title: "Case Room & local model", tone: "violet", icon: "🕵️" },
  { id: "requests", title: "Evidence & expert requests", tone: "amber", icon: "🧪" },
  { id: "share", title: "Share a timeline section", tone: "blue", icon: "↗" },
  { id: "online", title: "Present online (Zoom/Teams)", tone: "red", icon: "🌐" },
  { id: "present", title: "Presenting & Exit", tone: "red", icon: "📺" },
  { id: "transcripts", title: "Transcripts & annotations", tone: "teal", icon: "🎙" },
  { id: "reports", title: "Reports & case bundles", tone: "orange", icon: "📊" },
  { id: "team", title: "Team & shared folder", tone: "slate", icon: "👥" },
  { id: "setup", title: "Settings & display setup", tone: "indigo", icon: "⚙️" },
  { id: "trouble", title: "Troubleshooting", tone: "slate", icon: "🛠" },
];

function Section({
  id,
  title,
  tone,
  icon,
  intro,
  children,
}: {
  id: string;
  title: string;
  tone: Tone;
  icon: string;
  intro: string;
  children: ReactNode;
}) {
  const c = TONES[tone];
  return (
    <section id={`help-${id}`} className={`scroll-mt-24 rounded-3xl border ${c.border} bg-white p-5 shadow-sm sm:p-7`}>
      <div className="flex items-start gap-3">
        <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${c.chip} text-xl`}>{icon}</span>
        <div>
          <h2 className={`text-xl font-black ${c.text}`}>{title}</h2>
          <p className="mt-1 max-w-3xl text-sm leading-relaxed text-slate-600">{intro}</p>
        </div>
      </div>
      <div className="mt-5 space-y-5">{children}</div>
    </section>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[11px] font-black text-white">{n}</span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-bold text-slate-900">{title}</div>
        <div className="mt-0.5 text-sm leading-relaxed text-slate-600">{children}</div>
      </div>
    </div>
  );
}

function Example({ tone = "blue", title, children }: { tone?: Tone; title: string; children: ReactNode }) {
  const c = TONES[tone];
  return (
    <div className={`rounded-2xl border ${c.border} ${c.bg} p-3.5`}>
      <div className={`text-[11px] font-black uppercase tracking-wider ${c.text}`}>{title}</div>
      <div className="mt-1 text-sm leading-relaxed text-slate-700">{children}</div>
    </div>
  );
}

function Snapshot({ title, tone, caption, children }: { title: string; tone: Tone; caption: string; children: ReactNode }) {
  const c = TONES[tone];
  return (
    <figure className={`overflow-hidden rounded-2xl border ${c.border} bg-white`}>
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-900 px-3 py-2">
        <span className="h-2 w-2 rounded-full bg-red-400" />
        <span className="h-2 w-2 rounded-full bg-amber-400" />
        <span className="h-2 w-2 rounded-full bg-emerald-400" />
        <span className="ml-2 truncate text-[10px] font-semibold text-slate-300">{title}</span>
        <span className={`ml-auto rounded-full px-2 py-0.5 text-[9px] font-bold ${c.chip}`}>UI SNAPSHOT</span>
      </div>
      <div className="bg-slate-50 p-3">{children}</div>
      <figcaption className="border-t border-slate-200 px-3 py-2 text-[11px] text-slate-500">{caption}</figcaption>
    </figure>
  );
}

function Opt({ k, v }: { k: string; v: string }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-3 border-b border-slate-100 py-2 text-xs last:border-0">
      <span className="font-bold text-slate-700">{k}</span>
      <span className="text-slate-600">{v}</span>
    </div>
  );
}

function SnapshotDocuments() {
  return (
    <Snapshot title="Documents — evidence tree" tone="green" caption="1 = folder tree, 2 = selected document details, 3 = actions for that document, 4 = filters.">
      <div className="grid gap-2 sm:grid-cols-[135px_1fr]">
        <div className="rounded-lg border border-slate-200 bg-white p-2">
          <div className="mb-1 flex items-center justify-between text-[8px] font-black uppercase text-slate-400"><span>CASE FOLDER</span><span className="rounded bg-slate-100 px-1">files</span></div>
          {["📂 01 Records", "  📂 02 Evidence", "    📄 Document.pdf", "    🖼 Image.png", "📂 03 Correspondence", "  📄 Correspondence.pdf"].map((row) => (
            <div key={row} className="truncate py-0.5 text-[9px] text-slate-600">{row}</div>
          ))}
          <span className="mt-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[9px] font-black text-white">1</span>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-2">
          <div className="flex items-center justify-between">
            <div className="text-[10px] font-black text-slate-900">Document details</div>
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[9px] font-black text-white">2</span>
          </div>
          <div className="mt-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[8px] font-bold text-amber-900">Date audit · document date · file date</div>
          <div className="mt-1 flex gap-1 text-[8px]">
            <span className="rounded bg-violet-100 px-1 py-0.5 font-bold text-violet-800">Timeline date</span>
            <span className="rounded border border-slate-300 px-1 py-0.5">YYYY-MM-DD</span>
            <span className="rounded bg-blue-600 px-1 py-0.5 font-bold text-white">Save date</span>
            <span className="rounded bg-slate-100 px-1 py-0.5">Use metadata/OCR</span>
            <span className="ml-auto inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[9px] font-black text-white">3</span>
          </div>
          <div className="mt-1 grid grid-cols-2 gap-1 text-[8px] text-slate-600">
            <div className="rounded bg-slate-50 p-1"><b>PDF</b><br />Producer: —<br />Raw CreationDate: —</div>
            <div className="rounded bg-slate-50 p-1"><b>Date candidates</b><br />OCR —<br />PDF raw —</div>
          </div>
          <div className="mt-1 rounded bg-slate-100 px-1.5 py-1 text-[8px] text-slate-500">Search this library… · All types · All statuses · Date issues only <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[9px] font-black text-white">4</span></div>
        </div>
      </div>
    </Snapshot>
  );
}

function SnapshotConfidence() {
  const rows = [
    { label: "Manual override", tone: "bg-red-500", score: "Highest", why: "You decided; never overwritten." },
    { label: "Email Date: header", tone: "bg-orange-500", score: "High", why: "Actual sent timestamp." },
    { label: "EXIF DateTimeOriginal", tone: "bg-amber-500", score: "High", why: "Camera capture time." },
    { label: "PDF raw CreationDate + XMP agree", tone: "bg-emerald-500", score: "Medium-high", why: "Two metadata sources agree." },
    { label: "OCR date near a date label", tone: "bg-cyan-500", score: "Medium", why: "Visible on the page near “Date:”." },
    { label: "Filename date", tone: "bg-slate-400", score: "Low", why: "Easy to rename/typo." },
    { label: "File modified time", tone: "bg-slate-300", score: "Lowest", why: "Copying changes it." },
  ];
  return (
    <Snapshot title="Timeline date confidence ladder" tone="amber" caption="The highest-scoring source wins. Manual override always sits above every automatic source.">
      <div className="space-y-1.5">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2 py-1.5">
            <span className={`h-2.5 w-2.5 rounded-full ${row.tone}`} />
            <span className="w-36 text-[9px] font-bold text-slate-800">{row.label}</span>
            <span className={`rounded-full px-1.5 py-0.5 text-[8px] font-black ${row.score === "Highest" ? "bg-red-100 text-red-800" : row.score === "High" ? "bg-orange-100 text-orange-800" : row.score.startsWith("Medium") ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"}`}>{row.score}</span>
            <span className="hidden text-[8px] text-slate-500 sm:block">{row.why}</span>
          </div>
        ))}
      </div>
    </Snapshot>
  );
}

function SnapshotTimeline() {
  return (
    <Snapshot title="Timeline — Ribbon view with custom timeline selector" tone="purple" caption="1 = choose All evidence or a named timeline; 2 = build/edit; 3 = key-event filter; 4 = style/filter options; 5 = manual date when clicking a card.">
      <div className="rounded-lg border border-slate-200 bg-white p-2">
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[9px] font-black text-slate-900">Timeline — moments</span>
          <span className="rounded border border-slate-300 px-1 py-0.5 text-[8px]">Timeline: All evidence ▾ <b className="ml-1 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-violet-500 text-[8px] text-white">1</b></span>
          <span className="rounded border border-slate-300 px-1 py-0.5 text-[8px]">+ Timeline <b className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-violet-500 text-[8px] text-white">2</b></span>
          <span className="rounded bg-amber-100 px-1 py-0.5 text-[8px] font-bold text-amber-900">★ Key events <b className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-violet-500 text-[8px] text-white">3</b></span>
          <span className="rounded bg-slate-900 px-1 py-0.5 text-[8px] font-bold text-white">Style settings</span>
          <span className="rounded bg-slate-100 px-1 py-0.5 text-[8px]">Filters & sort <b className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-violet-500 text-[8px] text-white">4</b></span>
        </div>
        <div className="mt-2 overflow-hidden rounded border border-[#dde3e1] bg-[#faf8f5] p-2">
          <div className="mb-1 flex items-center gap-2 text-[8px] text-[#67707d]"><span className="rounded-full bg-[#e8efe9] px-1.5 py-0.5 font-bold text-[#2f6b4f]">● Year · events</span><span className="ml-auto">Drag to pan · true elapsed time</span></div>
          <div className="relative flex gap-2 border-t-2 border-[#2f6b4f] pt-2">
            {[["Date", "Event 1"], ["Date", "Event 2"], ["Date", "Event 3"], ["Date", "Event 4"]].map(([date, title]) => (
              <div key={date} className="w-20 shrink-0 rounded-md border border-[#dde3e1] bg-[#fffdfa] p-1">
                <div className="text-[7px] text-[#67707d]">{date}</div>
                <div className="mt-0.5 h-7 rounded bg-slate-200" />
                <div className="mt-1 text-[7px] font-bold leading-tight text-[#151c28]">{title}</div>
                <div className="mt-0.5 text-[6px] text-[#2f6b4f]">★ key</div>
              </div>
            ))}
            <div className="absolute bottom-1 right-1 rounded bg-violet-600 px-1 py-0.5 text-[7px] font-bold text-white">click card → edit date <b className="inline-flex h-3 w-3 items-center justify-center rounded-full bg-white text-[7px] text-violet-700">5</b></div>
          </div>
        </div>
      </div>
    </Snapshot>
  );
}

function SnapshotBuilder() {
  return (
    <Snapshot title="Custom timeline builder" tone="teal" caption="1 = name, 2 = filter by person/tag/event, 3 = tick moments, 4 = save. The result appears in both the Timeline and Present selectors.">
      <div className="rounded-lg border border-slate-200 bg-white p-2">
        <div className="flex items-center justify-between"><b className="text-[10px] text-slate-900">New timeline</b><span className="rounded bg-teal-100 px-1 text-[8px] font-bold text-teal-800">builder</span></div>
        <div className="mt-1 grid grid-cols-2 gap-1 text-[8px]">
          <div className="rounded border border-slate-300 px-1 py-0.5">Timeline name <b className="ml-1 inline-flex h-3 w-3 items-center justify-center rounded-full bg-teal-500 text-[7px] text-white">1</b></div>
          <div className="rounded border border-slate-300 px-1 py-0.5">Description (optional)</div>
        </div>
        <div className="mt-1 flex gap-1 text-[8px]"><span className="flex-1 rounded border border-slate-300 px-1 py-0.5">Filter: witness, tag, title, date… <b className="inline-flex h-3 w-3 items-center justify-center rounded-full bg-teal-500 text-[7px] text-white">2</b></span><span className="rounded bg-slate-100 px-1 py-0.5">Select shown</span><span className="rounded bg-slate-100 px-1 py-0.5">Clear</span></div>
        <div className="mt-1 rounded border border-slate-200">
          {[["☑", "Event 1", ""], ["☑", "Event 2", ""], ["☐", "Event 3", ""]].map(([box, text, person]) => (
            <div key={text} className="flex items-center gap-1 border-b border-slate-100 px-1 py-0.5 text-[8px] last:border-0"><span>{box}</span><span className="truncate">{text}</span><span className="ml-auto text-slate-400">{person}</span></div>
          ))}
        </div>
        <div className="mt-1 text-right"><span className="rounded bg-teal-600 px-2 py-0.5 text-[8px] font-bold text-white">Create timeline <b className="ml-1 inline-flex h-3 w-3 items-center justify-center rounded-full bg-white text-[7px] text-teal-700">3</b></span></div>
      </div>
    </Snapshot>
  );
}

function SnapshotPresent() {
  return (
    <Snapshot title="Present — audience and control" tone="slate" caption="The presentation controls are deliberately restrained. Red is reserved for the safety controls: Blank Screen and Exit.">
      <div className="rounded-lg bg-slate-950 p-2 text-slate-200">
        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded-full border border-slate-700 bg-slate-100 px-2 py-1 text-[8px] font-black text-slate-900">● ON AIR</span>
          <span className="rounded bg-slate-800 px-2 py-1 text-[8px] font-bold">Share online</span>
          <span className="rounded bg-slate-800 px-2 py-1 text-[8px] font-bold">Exhibits</span>
          <span className="rounded bg-slate-800 px-2 py-1 text-[8px] font-bold">Layout</span>
          <span className="min-w-20 flex-1 text-[8px] text-slate-400">Selected exhibit</span>
          <span className="rounded bg-red-700 px-2 py-1 text-[8px] font-black text-white">EXIT</span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-slate-800 pt-2">
          <span className="rounded border border-red-500/40 bg-slate-800 px-2 py-1 text-[8px] font-black">BLANK SCREEN</span>
          <span className="rounded bg-slate-800 px-2 py-1 text-[8px] font-bold">◀</span>
          <span className="rounded bg-slate-800 px-2 py-1 text-[8px] font-bold">▶</span>
          <span className="rounded border border-slate-700 bg-slate-900 px-1 py-1 text-[8px]">Timeline <b className="text-white">All evidence ▾</b></span>
          <span className="rounded bg-slate-800 px-1 py-1 text-[8px]">Ex # <b>—</b> Go</span>
          <span className="rounded border border-slate-700 px-1 py-1 text-[8px] text-slate-300">Share the clean audience window in Zoom/Teams</span>
        </div>
      </div>
    </Snapshot>
  );
}

function SnapshotShare() {
  return (
    <Snapshot title="Share timeline — choose exact moments" tone="blue" caption="1 = use current view, 2 = choose exact moments, 3 = search/select, 4 = export. Only checked moments get evidence pages.">
      <div className="rounded-lg border border-slate-200 bg-white p-2">
        <div className="grid grid-cols-2 gap-1">
          <div className="rounded border border-blue-400 bg-blue-50 p-1.5 text-[8px] font-bold text-blue-900">Use current view<br/><span className="font-normal text-blue-700">3 moments shown</span></div>
          <div className="rounded border border-slate-300 p-1.5 text-[8px] font-bold text-slate-800">Choose exact moments<br/><span className="font-normal text-slate-500">tick entries below</span></div>
        </div>
        <div className="mt-1 rounded border border-slate-200">
          <div className="flex gap-1 border-b border-slate-200 px-1 py-1 text-[7px] text-slate-500"><span className="flex-1">Search…</span><span>Select shown</span><span>Clear</span></div>
          {["☑  Exhibit 1 · Date · Event", "☑  Exhibit 2 · Date · Event", "☐  Exhibit 3 · Date · Event"].map((row) => <div key={row} className="border-b border-slate-100 px-1 py-1 text-[8px] text-slate-700 last:border-0">{row}</div>)}
        </div>
        <div className="mt-1 flex justify-between text-[7px]"><span className="text-slate-500">Only selected moments are exported</span><span className="rounded bg-blue-600 px-1.5 py-0.5 font-bold text-white">Choose location &amp; export</span></div>
      </div>
    </Snapshot>
  );
}

function SnapshotCaseRoom() {
  return (
    <Snapshot title="Case Room — ledger and agent stream" tone="violet" caption="The internal task ledger shows queued/running/done and the Verifier gate. Each note cites sources; click a source to inspect the document.">
      <div className="grid gap-1 sm:grid-cols-[110px_1fr]">
        <div className="space-y-1">
          {["Lead Detective ✓", "Evidence Scout ✓", "Chronologist ●", "Case Theorist ○", "Verifier GATE"].map((row) => <div key={row} className="rounded border border-slate-200 bg-white px-1.5 py-1 text-[7px] font-bold text-slate-700">{row}</div>)}
        </div>
        <div className="rounded border border-slate-200 bg-white p-1.5">
          <div className="text-[7px] font-black uppercase tracking-wider text-violet-700">Case Room stream</div>
          <div className="mt-1 rounded bg-slate-50 p-1 text-[7px] leading-relaxed text-slate-700"><b>Evidence Scout</b><br/>Supported finding [S1]. Not in sources: [S2].</div>
          <div className="mt-1 rounded bg-slate-50 p-1 text-[7px] leading-relaxed text-slate-700"><b>Chronologist</b><br/>Proposed order with two date conflicts.</div>
          <div className="mt-1 flex gap-1"><span className="rounded bg-white px-1 py-0.5 text-[7px] font-bold ring-1 ring-slate-200">S1 · inspect</span><span className="rounded bg-white px-1 py-0.5 text-[7px] font-bold ring-1 ring-slate-200">S2 · inspect</span></div>
        </div>
      </div>
    </Snapshot>
  );
}

function SnapshotReport() {
  return (
    <Snapshot title="Reports — standard and destination" tone="orange" caption="Set the case report standard once, then choose Reports/, a selected folder, or ask each time.">
      <div className="grid gap-1 sm:grid-cols-2">
        <div className="rounded border border-slate-200 bg-white p-1.5 text-[8px] text-slate-700"><b>Report standard</b><br/><span className="text-[7px]">Jurisdiction · Court · Date style · Exhibit label · Confidentiality</span></div>
        <div className="rounded border border-slate-200 bg-white p-1.5 text-[8px] text-slate-700"><b>Export destination</b><br/><span className="text-[7px]">◉ Reports folder in the case<br/>○ Choose a folder<br/>○ Ask each time</span></div>
      </div>
    </Snapshot>
  );
}

function SnapshotDocumentsFlow() {
  return (
    <div className="grid gap-2 sm:grid-cols-3">
      {[
        ["1", "Scan", "Add case folder → Scan case folder", "bg-blue-600"],
        ["2", "Extract", "Index all / Extract text (OCR images)", "bg-emerald-600"],
        ["3", "Analyze", "Analyze dates & metadata / forensic audit", "bg-violet-600"],
        ["4", "Build", "Build timeline from everything", "bg-amber-600"],
        ["5", "Curate", "Custom timeline builder", "bg-teal-600"],
        ["6", "Present", "Present → choose timeline → EXIT", "bg-red-600"],
      ].map(([n, title, text, color]) => (
        <div key={n} className="rounded-xl border border-slate-200 bg-white p-2.5">
          <span className={`inline-flex h-5 w-5 items-center justify-center rounded-full ${color} text-[10px] font-black text-white`}>{n}</span>
          <div className="mt-1 text-xs font-bold text-slate-900">{title}</div>
          <div className="text-[10px] text-slate-500">{text}</div>
        </div>
      ))}
    </div>
  );
}

export function HelpPage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  const [active, setActive] = useState("start");
  return (
    <div className="help-scroll h-full overflow-y-auto bg-slate-50">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6 sm:px-6 lg:flex-row">
      <aside className="w-full shrink-0 lg:w-56">
        <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm lg:sticky lg:top-6">
          <div className="px-2 pb-2 text-[10px] font-black uppercase tracking-wider text-slate-400">Help contents</div>
          <nav className="grid grid-cols-2 gap-0.5 sm:grid-cols-3 lg:block lg:space-y-0.5">
            {SECTIONS.map((section) => (
              <button
                key={section.id}
                type="button"
                onClick={() => {
                  setActive(section.id);
                  document.getElementById(`help-${section.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] leading-tight ${
                  active === section.id ? "bg-slate-900 font-bold text-white" : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                <span>{section.icon}</span>
                <span>{section.title}</span>
              </button>
            ))}
          </nav>
          <div className="mt-3 hidden rounded-xl bg-slate-50 p-2 text-[10px] leading-relaxed text-slate-500 lg:block">
            Open a section from this menu. New features are documented alongside the original workflow.
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex-1 space-y-5">
        <header className="rounded-3xl border border-slate-200 bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 p-6 text-white shadow-sm sm:p-8">
          <BrandLockup variant="light" size={50} tagline wordmarkClassName="text-xl text-white" className="mb-4" />
          <div className="text-[10px] font-black uppercase tracking-[0.2em] text-blue-300">Help &amp; How-to</div>
          <h1 className="mt-1 text-3xl font-black">Everything in one place</h1>
          <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-300">
            A walkthrough of every workspace, option and display. Each coloured snapshot shows the actual controls;
            numbered badges connect the picture to the explanation. Everything works offline in a normal case folder.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={() => onNavigate("documents")} className="rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-500">📄 Documents</button>
            <button type="button" onClick={() => onNavigate("timeline")} className="rounded-xl bg-violet-600 px-3 py-2 text-xs font-bold text-white hover:bg-violet-500">🕘 Timeline</button>
            <button type="button" onClick={() => onNavigate("present")} className="rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white hover:bg-red-500">📺 Present</button>
            <button type="button" onClick={() => onNavigate("reports")} className="rounded-xl bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-500">📊 Reports</button>
          </div>
        </header>

        <Section id="start" tone="blue" icon="🚀" title="Quick start" intro="The whole workflow is: open a folder, index the documents, audit dates, build the timeline, curate subsets, present, then exit. Nothing leaves this computer unless you share the case folder.">
          <SnapshotDocumentsFlow />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-blue-900">Example — first ten minutes</div>
              <ol className="mt-2 list-decimal space-y-1 pl-4 text-sm text-slate-700">
                <li><b>Change Folder</b> → choose the case folder.</li>
                <li><b>Documents → Scan case folder</b> (tick Include subfolders).</li>
                <li><b>Index all</b> then <b>Analyze dates &amp; metadata</b>.</li>
                <li><b>Build timeline from everything</b>.</li>
                <li>Open <b>Timeline</b>, pick a view, mark key events, build custom timelines.</li>
                <li>Optionally open <b>Case Room</b>, download the local model and run a cited review.</li>
                <li><b>Present</b> → choose timeline → display or <b>Share online</b> → <b>EXIT</b> when finished.</li>
              </ol>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">What lives in the case folder</div>
              <div className="mt-2 space-y-1 text-sm text-slate-700">
                <div><b>timeline.lex.json</b> — moments, library, custom timelines</div>
                <div><b>.lex_index/</b> — extracted text/OCR cache for search</div>
                <div><b>.lex_history/</b> — saved versions you can restore</div>
                <div><b>.lex_presence/</b>, <b>.lex_conflicts/</b> — shared-folder coordination</div>
                <div><b>.lex_transcripts/</b> — transcript page/line markers</div>
              </div>
            </div>
          </div>
        </Section>

        <Section id="documents" tone="green" icon="📄" title="Documents & the folder tree" intro="Documents is a two-pane evidence browser. The left side is the case folder exactly as it exists on disk; the right side is everything extracted from the selected file.">
          <SnapshotDocuments />
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-3">
              <Step n={1} title="Open and scan">Choose the case folder; the tree shows real folders. <b>Scan case folder</b> adds new files; <b>Include subfolders</b> controls whether nested folders are scanned. Existing files are not duplicated.</Step>
              <Step n={2} title="Select a file">Click any file in the tree. The right pane opens inline with date audit, PDF metadata, EXIF, forensic anomalies, date candidates and extracted-text status.</Step>
              <Step n={3} title="Do things with it">The action bar adds it to the timeline, indexes its text/OCR, or re-runs metadata analysis. The date editor sets a manual timeline date.</Step>
              <Step n={4} title="Find things">Search the library/indexed text, then filter by type, exhibit status, witness, tag, or <b>Date issues only</b>. Filters rebuild the tree with only matching files.</Step>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Bulk actions explained</div>
              <Opt k="Scan case folder" v="Hash and add every new file. Subfolders optional." />
              <Opt k="Index all" v="Extract searchable text; OCR images." />
              <Opt k="Skip duplicate copies" v="Don't import a second copy of identical bytes." />
              <Opt k="Include every file type" v="Also import CSS/JS/archives/logs otherwise skipped." />
              <Opt k="Build timeline from everything" v="Create one moment per eligible file, using confidence-ranked dates." />
              <Opt k="Extract text from everything" v="Bulk text extraction + OCR. Searchable, not the same as analysis." />
              <Opt k="Analyze dates & metadata" v="Forensic audit: PDF Info/XMP/revisions, EXIF, OCR dates, flags." />
              <Opt k="Import exhibit list" v="CSV/TXT with number, filename, description." />
            </div>
          </div>
          <Example tone="green" title="Example — find the radiology report">
            Type “radiology” in the library search. The tree keeps only matching files. Select <span className="font-mono text-xs">Folder/Document.pdf</span>. The right pane shows the raw PDF CreationDate, XMP dates, OCR date candidates, and any date red flags. Use <b>Timeline date</b> if the document date is wrong.
          </Example>
        </Section>

        <Section id="dates" tone="amber" icon="🕵️" title="Dates, OCR & the confidence engine" intro="LexChrono extracts competing dates, ranks them by reliability, and uses the highest-confidence candidate for the timeline. Manual override always wins. No AI is involved.">
          <SnapshotConfidence />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-amber-900">Confidence rules</div>
              <ol className="mt-2 list-decimal space-y-1 pl-4 text-sm text-slate-700">
                <li><b>Manual override</b> — highest; never overwritten by sync/rebuild.</li>
                <li><b>Email Date: header</b> — high. The actual sent time.</li>
                <li><b>EXIF DateTimeOriginal</b> — high. When the camera captured it.</li>
                <li><b>PDF raw CreationDate + XMP CreateDate agreeing</b> — medium-high.</li>
                <li><b>PDF metadata disagreeing / revisions / malformed offset</b> — low; the OCR/document date is preferred.</li>
                <li><b>OCR date near a date label</b> — medium. “Date:”, “Dated:”, “Sent:”.</li>
                <li><b>Filename date</b> — low.</li>
                <li><b>File modified time</b> — lowest.</li>
              </ol>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">What each source means</div>
              <Opt k="PDF raw" v="The literal /Info CreationDate/ModDate strings, not a normalised convenience date." />
              <Opt k="XMP" v="Adobe metadata CreateDate/ModifyDate; corroborates or contradicts /Info." />
              <Opt k="Forensic flags" v="Mismatched creation/modification, malformed offset, multiple revisions → suspect metadata." />
              <Opt k="OCR/text" v="Dates visible in the document. Context near “Date:” is stronger." />
              <Opt k="Email" v="Date headers, sent/received headers, quoted thread dates." />
              <Opt k="EXIF" v="DateTimeOriginal then DateTime; file times are fallbacks." />
            </div>
          </div>
          <Example tone="amber" title="Example — file date differs from the document date">
            A production copy may have a file date that disagrees with the date printed on the page. The date engine shows which dates were found, how strong each source is, and what needs review. Set the timeline date manually when the document itself gives the better date.
          </Example>
          <Example tone="amber" title="Example — email thread">
            An email can carry a Date header and quote earlier replies. The Date header is <b>high</b>, so the email’s sent date is used. Dates quoted in the thread remain visible as candidates and can be reviewed. The file-created date is <b>lowest</b> and ignored while the header exists.
          </Example>
          <Example tone="purple" title="Example — manual override">
            The chronology may need the date a document was <i>received</i>, not the date it was sent. Select the moment, change <b>Timeline date</b> to the correct date, and save. The moment shows <b>manual override (highest)</b>; Analyze dates &amp; metadata and rebuilding will not change it. Click <b>Use metadata/OCR</b> to release it.
          </Example>
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50 p-4 text-sm text-slate-700">
            <b>Search vs. analysis:</b> “Index all / Extract text” makes text searchable. “Analyze dates &amp; metadata” performs the forensic audit and fills the date candidates. Run analysis before building the timeline for the best dates. Scanned image-only PDFs need their text indexed (deep OCR) before OCR dates can participate.
          </div>
        </Section>

        <Section id="timeline" tone="purple" icon="🕘" title="Timeline views, style & options" intro="The timeline can be read vertically, horizontally, as a log, as a River, or as a Ribbon. Every view uses the same moments, the same custom timelines, and the same click-to-open evidence cards.">
          <SnapshotTimeline />
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">View menu</div>
              <Opt k="Vertical" v="Classic chronological list; good for reading and editing." />
              <Opt k="Horizontal" v="Left-to-right chronology for wide screens." />
              <Opt k="Log" v="Dense table-like list; fastest to scan many moments." />
              <Opt k="River" v="Site-style river with a central rail, chapter bands, optional photos, cards and reveal-on-scroll." />
              <Opt k="Ribbon" v="Original parent ribbon at the top, with eight child-timeline templates underneath. Use the template tabs to compare presentations." />
              <Opt k="Chapters" v="Create named chapters, assign key events, order them and colour the Ribbon bands. Chapters are saved in the case." />
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Toolbar</div>
              <Opt k="Window +/−" v="Zoom the timeline." />
              <Opt k="Beginning" v="Jump to the first moment." />
              <Opt k="Key events" v="Show only moments marked ★. Click ☆ on any card to toggle." />
              <Opt k="Date issues" v="Show moments whose document date conflicts with metadata." />
              <Opt k="Style settings" v="Display size, photos, text density, grouping, colours; River/Ribbon-specific options." />
              <Opt k="Filters & sort" v="Tags, source, period, clear all." />
              <Opt k="Build from Documents / Add Moment" v="Import all eligible documents or add one manually." />
              <Opt k="Chapters" v="Opens the chapter manager: add chapters, assign events and reorder the narrative." />
              <Opt k="Nested timelines" v="In the timeline builder, choose a Parent timeline. Selecting a parent includes its child timelines; a timeline cannot be nested inside its own child." />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Example tone="purple" title="Example — Ribbon with child timelines">
              Choose <b>View → Ribbon</b>. The parent ribbon stays at the top. Create child timelines with <b>+ Timeline</b> and choose the parent. Beneath the parent ribbon, switch between the eight child-timeline templates: Swimlanes, Sections, Filmstrip, Accordion, Columns, Ledger, Focus rail and Matrix. Click a child timeline name to focus it or an event to open the evidence.
            </Example>
            <Example tone="purple" title="Example — mark the critical events">
              Turn on <b>Key events</b> in the toolbar. Click ☆ on the cards that matter; they become ★ and persist. The judge view and presenter can filter to key events only. Turning the filter off returns the full chronology.
            </Example>
            <Example tone="green" title="Example — open a document in the timeline">
              Click any card. The evidence modal expands the actual PDF/image, keeps annotations, and shows the <b>Timeline date</b> editor. Save a date to override it; the card moves to the new chronological position immediately.
            </Example>
            <Example tone="amber" title="Example — find a date issue">
              Click <b>Date issues</b>. Only flagged moments remain (for example, the file date and the document text disagree). Open one, review the candidate list, then either correct with <b>Timeline date</b> or fix the source analysis and re-run.
            </Example>
          </div>
        </Section>

        <Section id="custom" tone="teal" icon="🧩" title="Custom timelines & choosing what to present" intro="A custom timeline is a named subset of the case chronology — a person, an issue, a defence theme, or a handful of key events. You can build several and choose which one to present.">
          <SnapshotBuilder />
          <div className="grid gap-3 lg:grid-cols-[1fr_320px]">
            <div className="space-y-3">
              <Step n={1} title="Create">Timeline page → <b>+ Timeline</b>. Give it a name (e.g. “Example timeline”) and optional description.</Step>
              <Step n={2} title="Filter the list">Filter moments by title, date, witness, exhibit number or tag. “Select shown” ticks every currently filtered moment; “Clear” unticks all.</Step>
              <Step n={3} title="Pick events">Tick the moments to include. A moment can belong to several timelines without being duplicated; the underlying case data is unchanged.</Step>
              <Step n={4} title="Edit later">Select the timeline from the Timeline dropdown, then <b>Edit</b>. Add/remove moments, rename, or delete the timeline.</Step>
              <Step n={5} title="Present it">Present page → <b>Timeline</b> selector → choose the named timeline. Next/previous, exhibit jump, jury stage and the ghost chronology all use only that subset.</Step>
            </div>
            <div className="rounded-2xl border border-teal-200 bg-teal-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-teal-900">Suggested timelines</div>
              <div className="mt-2 space-y-1.5 text-sm text-slate-700">
                <div>• One per witness</div>
                <div>• One per disputed issue</div>
                <div>• Plaintiff’s case vs. defence case</div>
                <div>• Key events only (presenter shortlist)</div>
                <div>• Damages / medical chronology</div>
                <div>• “Documents the jury must see”</div>
              </div>
              <div className="mt-3 text-[11px] text-teal-800">All evidence is always available from the same selector; custom timelines never delete or alter the full timeline.</div>
            </div>
          </div>
          <Example tone="teal" title="Example — build a witness timeline">
            In the builder, type a name, tag or event in the filter. Tick every relevant letter, email and report. Name it “Example timeline”. Present that timeline; the jury stage starts at its first moment and Next stops at its last, so unrelated exhibits cannot appear by accident.
          </Example>
        </Section>

        <Section id="autopilot" tone="purple" icon="🤖" title="Autopilot & focused timelines" intro="Autopilot is the deterministic case-preparation pass. The focused builder turns a question into a reviewable timeline proposal; nothing is added without approval.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-violet-200 bg-violet-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-violet-900">Autopilot pass</div>
              <Step n={1} title="Inventory">Scans the case folder, hashes files and detects duplicates.</Step>
              <Step n={2} title="Read & audit">Extracts text/OCR, reads PDF metadata and dates.</Step>
              <Step n={3} title="Propose">Suggests events, timelines and issues. Nothing is written to the case yet.</Step>
              <Step n={4} title="Approve">Tick the proposals you accept, then create events or a timeline.</Step>
            </div>
            <div className="rounded-2xl border border-violet-200 bg-violet-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-violet-900">Focused timeline builder</div>
              <Step n={1} title="Describe the focus">A witness, issue, event or period. The builder searches indexed text and metadata.</Step>
              <Step n={2} title="Review matches">Open each source and check the proposed date before selecting it.</Step>
              <Step n={3} title="Create">Choose the events and create a named timeline you can edit or present.</Step>
              <div className="mt-2 rounded-lg bg-white px-2 py-1.5 text-[11px] text-slate-600">No external AI is required for Autopilot. The optional Case Room is separate.</div>
            </div>
          </div>
          <Example tone="purple" title="Duplicate repair">
            If a timeline shows “⚠ duplicate documents”, use <b>Merge duplicates</b>. The merge keeps one moment, preserves the earliest useful date and repairs custom-timeline memberships.
          </Example>
        </Section>

        <Section id="caseroom" tone="violet" icon="🕵️" title="Case Room & the local model" intro="Case Room is a supervised five-agent review. Download the free local model once, index the case, then let the room read the evidence and leave a citation trail.">
          <SnapshotCaseRoom />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-violet-200 bg-violet-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-violet-900">First run</div>
              <Step n={1} title="Index the case">Documents → Index all / Extract text. The room cannot review unindexed text.</Step>
              <Step n={2} title="Choose and download">Case Room checks RAM, CPU cores and free disk, recommends the best of the three Unsloth Qwen3 sizes, and downloads/verifies the selected model. Settings → Case Room AI can import a GGUF manually.</Step>
              <Step n={3} title="Start the runtime">Click Start local model and wait for “Model running”.</Step>
              <Step n={4} title="Describe the focus">Ask a question or leave it blank for a general chronology review.</Step>
            </div>
            <div className="rounded-2xl border border-violet-200 bg-violet-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-violet-900">The five roles</div>
              <Opt k="Lead Detective" v="Plans the review and assigns questions." />
              <Opt k="Evidence Scout" v="Finds the strongest documents and passages." />
              <Opt k="Chronologist" v="Proposes dates, order, conflicts and gaps." />
              <Opt k="Case Theorist" v="Offers competing hypotheses and missing evidence." />
              <Opt k="Verifier" v="Audits the other notes and applies the gate." />
            </div>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
            <div className="text-xs font-black uppercase tracking-wider text-slate-500">Interacting with the room</div>
            <div className="mt-1 grid gap-1 text-sm text-slate-700 sm:grid-cols-2">
              <div>• <b>Steer the next agent</b> — type a direction while the room works.</div>
              <div>• <b>Pause after agent</b> — stop between specialists.</div>
              <div>• <b>Stop</b> — stop after the current agent.</div>
              <div>• <b>Click [S#] or a source</b> — inspect the actual document.</div>
              <div>• <b>Turn findings into</b> a timeline, presentation or report draft.</div>
              <div>• <b>Ledger</b> — queued, running, done, blocked and Verifier gate.</div>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
            <b>Model source:</b> direct URL and manual GGUF import are available in Settings → Case Room AI for networks where automatic download is blocked. The app verifies the file's SHA-256 before installing it. Model: Unsloth Qwen3-1.7B GGUF, Apache-2.0.
          </div>
          <Example tone="slate" title="Privacy">
            The model runs on 127.0.0.1 with the bundled llama.cpp runtime. Case documents are not sent to the model provider. The one-time model download contains no case data.
          </Example>
        </Section>

        <Section id="requests" tone="amber" icon="🧪" title="Evidence & expert requests" intro="Use this when the case needs supporting or contrary technical evidence — for example ballistics, forensic methods, medical causation or video analysis. LexChrono drafts the request; you decide what external material enters the case.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-amber-900">Build the request</div>
              <Step n={1} title="Describe the missing expertise">Use a technical topic, not names or privileged facts.</Step>
              <Step n={2} title="Draft expert request">The local model proposes the discipline, eight questions, standards, samples/documents needed, and supporting/contrary lines.</Step>
              <Step n={3} title="Save the memo">The request is saved into <span className="font-mono text-xs">.lex_agents/</span>.</Step>
            </div>
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-amber-900">Public research leads</div>
              <Step n={1} title="Search OpenAlex">Only the technical query is sent. Results include title, authors, year, venue, DOI and abstract.</Step>
              <Step n={2} title="Review, do not assume">A paper is a lead, not admitted evidence. Check methodology, currency and relevance.</Step>
              <Step n={3} title="Save the research memo">Keep a citation list for counsel or the expert.</Step>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
            <b>Adding approved material:</b> paste a public URL or attach a local report/video/dataset. It is copied into <b>Evidence Requests/</b> inside the case folder and the library is rescanned. The app never browses or downloads without your click.
          </div>
          <Example tone="amber" title="For ballistics, forensic methods or video">
            Ask for the relevant discipline and standards, then search technical literature. Attach the expert report, standard, paper or video that you have independently verified. Add a note explaining why it matters and how it supports or challenges the current chronology.
          </Example>
        </Section>

        <Section id="share" tone="blue" icon="↗" title="Share a timeline section" intro="Share a precise slice, not the whole case. The PDF is standalone, printable and links the timeline to the evidence pages.">
          <SnapshotShare />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-blue-900">Choose the section</div>
              <Step n={1} title="Filter or choose a custom timeline">Use the Timeline filters or select a named timeline.</Step>
              <Step n={2} title="Click ↗ Share section">The current view becomes the starting selection.</Step>
              <Step n={3} title="Use current view or choose exact moments">Pick individual entries by date, exhibit, title, witness or tag.</Step>
              <Step n={4} title="Review the count">Only checked moments get evidence pages.</Step>
            </div>
            <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-blue-900">What the PDF contains</div>
              <div className="mt-1 space-y-1 text-sm text-slate-700">
                <div>• Visual timeline of the selected section</div>
                <div>• Clickable cards linking to evidence pages</div>
                <div>• One evidence page per selected moment</div>
                <div>• Printed page references for paper copies</div>
                <div>• Jurisdiction and confidentiality footer from the report standard</div>
                <div>• “Shared copy — not filed copy” label</div>
              </div>
            </div>
          </div>
          <Example tone="blue" title="Sharing with an expert or third party">
            Select only the moments that are relevant to their question. The recipient gets a clean PDF without notes, annotations, private folder paths in the timeline image, or the rest of the case. Verify any redactions before sending.
          </Example>
        </Section>

        <Section id="online" tone="red" icon="🌐" title="Present online — Zoom, Teams & Webex" intro="Share a clean audience window through your existing meeting app. No LexChrono account or upload is involved.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-red-200 bg-red-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-red-900">Before the hearing</div>
              <Step n={1} title="Open Share online">Present page → Share online → Open audience window.</Step>
              <Step n={2} title="Open the meeting">Join Zoom/Teams first, then start sharing when ready.</Step>
              <Step n={3} title="Share the window">Choose Share Screen → Window → “LexChrono — Audience (share this window)”. Never share the control window or entire desktop.</Step>
              <Step n={4} title="Check notifications">Turn on Do Not Disturb. Test Blank Screen and the red Exit.</Step>
            </div>
            <div className="rounded-2xl border border-red-200 bg-red-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-red-900">During the presentation</div>
              <div className="mt-1 space-y-1 text-sm text-slate-700">
                <div>• Control window stays private on your screen.</div>
                <div>• Audience sees the exhibit, blank screen, timer and annotations.</div>
                <div>• Use Blank Screen when you need to stop showing the exhibit.</div>
                <div>• The red Exit stops the display; the meeting continues.</div>
                <div>• The audience can only see what you share — no case data is uploaded.</div>
              </div>
            </div>
          </div>
          <Example tone="slate" title="Low-risk default">
            Sharing a window is safer than sharing your entire desktop. It prevents the other participants from seeing the case list, notes, email notifications or a second monitor.
          </Example>
        </Section>

        <Section id="present" tone="red" icon="📺" title="Presenting, displays & the giant Exit" intro="Present runs on this control screen and sends the jury view to a second display. The transport bar is designed to be unmistakable under pressure.">
          <SnapshotPresent />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Presenter controls</div>
              <Opt k="Blank Screen" v="Black out the jury output instantly. Space or B." />
              <Opt k="◀ ▶" v="Previous/next moment in the selected timeline. Arrow keys." />
              <Opt k="Now showing" v="Exhibit number, title, date, page." />
              <Opt k="Ex # + Go" v="Jump to an exhibit. Scanner digits + Enter also work." />
              <Opt k="Page" v="PDF page navigation." />
              <Opt k="Tools" v="Pointer, pen, highlighter, spotlight, magnifier." />
              <Opt k="Layout" v="Single exhibit, side-by-side, or other presentation layouts." />
              <Opt k="Exhibits" v="Toggle the full timeline browser beside the exhibit." />
              <Opt k="EXIT" v="Giant red exit sign button; also Escape." />
            </div>
            <div className="rounded-2xl border border-red-200 bg-red-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-red-900">Leaving the presentation</div>
              <p className="mt-1 text-sm text-slate-700">
                The red <b>🚪 EXIT</b> button is deliberately large, red, ringed and shadowed like a hallway exit sign. It ends the presentation and returns to the normal workspace. Pressing <b>Escape</b> does the same.
              </p>
              <p className="mt-2 text-sm text-slate-700">
                If something is wrong on the jury screen, use <b>Blank Screen</b> first (it is instant and does not end the presentation), fix the issue, then unblank. Exit only when the presentation is over.
              </p>
              <div className="mt-2 rounded-xl bg-white px-3 py-2 text-[11px] text-slate-500">Exit is always in the transport header; it never hides behind a menu.</div>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
            <div className="text-xs font-black uppercase tracking-wider text-slate-500">Display setup options</div>
            <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              {[
                "HDMI", "DisplayPort", "USB‑C / Thunderbolt", "VGA", "DVI",
                "AirPlay", "Miracast", "Google Cast / Chromecast", "Wireless HDMI kit",
              ].map((item) => <div key={item} className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-semibold text-slate-700">{item}</div>)}
            </div>
            <p className="mt-2 text-xs text-slate-600">Choose <b>Extended</b> (recommended) so the jury sees only the stage; <b>Mirrored</b> duplicates your controls and notes to the jury; <b>Second screen only</b> turns the laptop panel off. The app lists detected displays and refreshes after you connect/pair one.</p>
          </div>
        </Section>

        <Section id="transcripts" tone="teal" icon="🎙" title="Transcripts, annotations & presentation log" intro="Transcripts turn page/line designations into presentable clips. Annotations and the presentation log preserve what was shown and marked.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-cyan-200 bg-cyan-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-cyan-900">Transcripts</div>
              <Step n={1} title="Import">Open the transcript/video tool and add the transcript file. Page and line positions are parsed.</Step>
              <Step n={2} title="Designate">Mark the start and end of a question/answer passage and give it a label/issue.</Step>
              <Step n={3} title="Present">Choose the transcript layout in Present, then load the transcript and step through the designated clip.</Step>
            </div>
            <div className="rounded-2xl border border-cyan-200 bg-cyan-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-cyan-900">Annotations & log</div>
              <Opt k="Highlight" v="Saved to the exhibit page and shown on the jury display." />
              <Opt k="Pen / box / text" v="Persistent page-scoped annotations; clear deliberately." />
              <Opt k="Redact" v="Use for display masking; verify the underlying source before filing." />
              <Opt k="Presentation log" v="Reports → Presentation Log records what was shown and when." />
            </div>
          </div>
          <Example tone="teal" title="Rehearsal">
            Use Present → preview/audience window to rehearse page turns, clip stepping, annotations and blackout before the real hearing.
          </Example>
        </Section>

        <Section id="reports" tone="orange" icon="📊" title="Reports, forensic audit & case bundles" intro="Reports turns the case data into court-ready documents, using one case-level jurisdiction profile and an explicit export destination. Bundle saves a portable copy of the case, history and evidence index.">
          <SnapshotReport />
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              ["📋", "Chronology report", "Date, exhibit, title, witness, summary for the selected scope."],
              ["🔎", "Forensic audit", "PDF Info/XMP, revisions, anomalies, raw dates, per-page findings."],
              ["📦", "Case bundle", "Portable case folder with timeline, history, indexes and manifest."],
            ].map(([icon, title, text]) => (
              <div key={title} className="rounded-2xl border border-orange-200 bg-orange-50 p-4">
                <div className="text-2xl">{icon}</div>
                <div className="mt-1 text-sm font-bold text-slate-900">{title}</div>
                <div className="mt-1 text-xs text-slate-600">{text}</div>
              </div>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-orange-900">Report standard</div>
              <div className="mt-1 text-sm text-slate-700">Set this once per case at the top of Reports.</div>
              <Opt k="Regional preset" v="Generic, US Federal/State, England & Wales, Scotland, Canada, Australia, EU or Custom." />
              <Opt k="Court / jurisdiction" v="Appears on report covers and audit pages." />
              <Opt k="Date style" v="ISO, day-month-year or month-day-year." />
              <Opt k="Exhibit label" v="Exhibit, Production, Annex or your wording." />
              <Opt k="Confidentiality" v="Printed in the report footer." />
              <div className="mt-2 rounded-lg bg-white px-2 py-1.5 text-[11px] text-slate-600">Presets format the document; they do not certify compliance with local court rules.</div>
            </div>
            <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-orange-900">Where reports go</div>
              <Step n={1} title="Reports folder">Creates <span className="font-mono text-xs">Reports/</span> inside the case folder.</Step>
              <Step n={2} title="Choose a folder">Remember a folder elsewhere for this case.</Step>
              <Step n={3} title="Ask each time">Choose the destination for each export.</Step>
              <div className="mt-2 rounded-lg bg-white px-2 py-1.5 text-[11px] text-slate-600">Automatic exports get a time suffix rather than overwriting an earlier report.</div>
            </div>
          </div>
          <Example tone="orange" title="Example — print the chronology for counsel">
            Reports → Chronology → choose scope/sections → export PDF. The report uses the current timeline data, including manual dates and key-event markers. If you need only a custom timeline, select it in the Timeline/Present selector first or choose that scope in the report options.
          </Example>
          <Example tone="amber" title="Example — challenge a PDF’s creation date">
            Documents → select the PDF → Analyze dates &amp; metadata. Review the forensic anomalies and raw CreationDate/ModDate, XMP dates, and document/OCR dates. If the metadata disagrees, the date engine down-ranks it and prefers the document date; the forensic report preserves the evidence of the discrepancy.
          </Example>
        </Section>

        <Section id="team" tone="slate" icon="👥" title="Team, roles & shared folders" intro="Cases are ordinary folders. Put the folder on a shared drive and several people can work in it; LexChrono coordinates saves with history and presence files.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Roles</div>
              <Opt k="Owner" v="Full control, roles, deletion." />
              <Opt k="Editor" v="Edit moments, documents, timelines, annotations." />
              <Opt k="Presenter" v="Present and annotate, no destructive edits." />
              <Opt k="Viewer" v="Read-only; cannot change case data." />
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Good shared-folder habits</div>
              <div className="mt-1 space-y-1 text-sm text-slate-700">
                <div>• Give every editor the same folder path.</div>
                <div>• Let the status bar say “Saved” before switching computers.</div>
                <div>• Use presence/role labels to see who is active.</div>
                <div>• Conflicts are preserved in <span className="font-mono text-xs">.lex_conflicts/</span>.</div>
                <div>• Bundle the case before sending it outside the office.</div>
              </div>
            </div>
          </div>
          <Example tone="slate" title="Example — two editors, one case">
            Both open the same shared folder. A saves a new moment; B’s screen refreshes from the case file. If both edit at once, the merge keeps one version and writes a conflict copy; Team → activity shows what changed and who changed it.
          </Example>
        </Section>

        <Section id="setup" tone="indigo" icon="⚙️" title="Settings & display setup" intro="Settings contains case-wide preferences; Present contains the projector/TV connection wizard.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-indigo-200 bg-indigo-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-indigo-900">Settings options</div>
              <Opt k="OCR language" v="Language passed to native OCR (e.g. en-US). Change before indexing scanned documents." />
              <Opt k="UI scale" v="Larger controls for courtroom laptops." />
              <Opt k="Backup" v="Copy the case file/history to a safe location." />
              <Opt k="AI assist" v="Optional external endpoint. Off by default; the built-in date engine never uses AI." />
              <Opt k="Simple mode" v="Keeps the workspace focused; advanced panels are hidden." />
            </div>
            <div className="rounded-2xl border border-indigo-200 bg-indigo-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-indigo-900">Display setup</div>
              <p className="text-sm text-slate-700">Present → setup chooses the connection and arrangement, lists detected displays, and starts the jury stage on the selected external screen.</p>
              <div className="mt-2 text-xs text-slate-600">Wired: HDMI, DisplayPort, USB‑C/Thunderbolt, VGA, DVI. Wireless: AirPlay, Miracast, Chromecast, wireless HDMI. Arrangement: Extended / Mirrored / Second screen only. Output: projector, TV, monitor, LED wall, other.</div>
            </div>
          </div>
          <Example tone="indigo" title="Example — courtroom HDMI">
            Connect HDMI → OS display settings → <b>Extend</b> → Present setup → choose HDMI + Extended + Projector → select the external display → Start jury display. If the display is missing, press Refresh; do not start on the laptop screen and mirror.
          </Example>
        </Section>

        <Section id="trouble" tone="slate" icon="🛠" title="Troubleshooting" intro="Most problems are about missing text/OCR, missing metadata, or a display that has not been extended. Work through the relevant checklist.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Dates look wrong</div>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-slate-700">
                <li>Run Analyze dates &amp; metadata, then reopen the Timeline.</li>
                <li>Open the moment and check the date candidates/source.</li>
                <li>If the PDF metadata is suspect, use the OCR/document date or a manual override.</li>
                <li>For image-only PDFs, Index text (deep OCR) first.</li>
              </ul>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">OCR/analysis on Windows</div>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-slate-700">
                <li>Use 2.3.1 or newer; OCR/metadata now run off the UI thread.</li>
                <li>Install OCR for the language: Settings → Time &amp; language → Language &amp; region → English (US) → Language options → Optical character recognition.</li>
                <li>Try one image/document before the bulk action.</li>
                <li>If it still freezes, note whether it happens on scan, analyze or image OCR.</li>
              </ul>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Display does not appear</div>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-slate-700">
                <li>Set the OS to Extend, not Mirror.</li>
                <li>Press Refresh in display setup.</li>
                <li>For wireless, pair/connect in the OS first; the app sees it only after the OS exposes it.</li>
                <li>Do not use a phone browser/Wi‑Fi remote; that mode was removed.</li>
              </ul>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">Two people editing</div>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-slate-700">
                <li>Wait for Saved on each machine.</li>
                <li>Check Team → Activity for the latest change.</li>
                <li>If a conflict appears, choose the correct version; the other is preserved.</li>
                <li>Bundle the case for hand-off.</li>
              </ul>
            </div>
          </div>
          <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4 text-sm text-slate-700">
            <b>Keyboard shortcuts:</b> Space = blank/unblank · B = blank · ←/→ = previous/next moment · Escape = exit presentation · Windows: Win+P then Extend · macOS: System Settings → Displays → Use as Extended display.
          </div>
        </Section>

        <footer className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-xs text-slate-500">
          <span>LexChrono 2.5.28 · Help &amp; How-to · all features work offline in a normal case folder.</span>
          <div className="flex gap-2">
            <button type="button" onClick={() => onNavigate("documents")} className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white">Open Documents</button>
            <button type="button" onClick={() => onNavigate("timeline")} className="rounded-lg bg-violet-600 px-3 py-1.5 font-bold text-white">Open Timeline</button>
          </div>
        </footer>
      </main>
      </div>
    </div>
  );
}
