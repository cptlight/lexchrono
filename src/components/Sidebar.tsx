import { useMemo } from "react";
import type { PageId } from "../types/navigation";
import { PAGE_LABELS } from "../types/navigation";
import { useCaseStore } from "../store/useCaseStore";
import { BrandLockup } from "./Brand";
import { dedupeDocumentMoments, hashMapForLibrary } from "../utils/dedupeMoments";

const ITEMS: Array<{ id: PageId; icon: string; description: string }> = [
  { id: "home", icon: "🏠", description: "Start here" },
  { id: "documents", icon: "📄", description: "Evidence & transcripts" },
  { id: "timeline", icon: "🕘", description: "Build the chronology" },
  { id: "autopilot", icon: "🤖", description: "Beta case preparation" },
  { id: "caseroom", icon: "🕵️", description: "Five agents review evidence" },
  { id: "present", icon: "📺", description: "Rehearse & present" },
  { id: "reports", icon: "📊", description: "Reports & versions" },
  { id: "team", icon: "👥", description: "People & activity" },
  { id: "settings", icon: "⚙️", description: "Preferences" },
  { id: "help", icon: "❓", description: "How everything works" },
];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return `${parts[0].charAt(0)}${parts[parts.length - 1].charAt(0)}`.toUpperCase();
}

export function Sidebar({
  page,
  onNavigate,
}: {
  page: PageId;
  onNavigate: (page: PageId) => void;
}) {
  const { caseData, folderPath, editor, myRole } = useCaseStore();
  const caseTitle = caseData?.caseTitle || "No case loaded";
  const counts = useMemo(
    () => ({
      documents: caseData?.library?.length ?? 0,
      moments: caseData
        ? dedupeDocumentMoments(caseData.moments, caseData.timelines, hashMapForLibrary(caseData.library)).moments.length
        : 0,
    }),
    [caseData],
  );

  return (
    <aside className="w-56 shrink-0 bg-slate-950 text-slate-300 flex flex-col border-r border-slate-800">
      <div className="px-4 py-4 border-b border-slate-800">
        <button
          type="button"
          onClick={() => onNavigate("home")}
          className="flex w-full items-center gap-2 text-left"
          title="LexChrono home"
        >
          <BrandLockup
            variant="light"
            size={38}
            tagline
            wordmarkClassName="block text-[15px] text-white"
            className="min-w-0"
          />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-1">
        {ITEMS.map((item) => {
          const active = page === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              title={item.description}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition ${
                active
                  ? "bg-blue-600 text-white shadow"
                  : "hover:bg-slate-800 hover:text-white"
              }`}
            >
              <span className="text-lg leading-none" aria-hidden="true">
                {item.icon}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">{PAGE_LABELS[item.id]}</span>
                {!active && (
                  <span className="block text-[10px] text-slate-500 truncate">{item.description}</span>
                )}
              </span>
              {item.id === "documents" && counts.documents > 0 && (
                <span className="rounded-full bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                  {counts.documents}
                </span>
              )}
              {item.id === "timeline" && counts.moments > 0 && (
                <span className="rounded-full bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                  {counts.moments}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="border-t border-slate-800 p-3 text-xs">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-700 text-[11px] font-bold text-white">
            {initials(editor.name || "Co-counsel")}
          </span>
          <span className="min-w-0">
            <span className="block truncate font-semibold text-slate-200">
              {editor.name || "Set your name"}
            </span>
            <span className="block text-[10px] uppercase tracking-wide text-slate-500">
              {myRole}
            </span>
          </span>
        </div>
        <div className="mt-3 truncate text-slate-500" title={folderPath ?? "No case folder"}>
          {folderPath ?? "No case folder"}
        </div>
      </div>
    </aside>
  );
}
