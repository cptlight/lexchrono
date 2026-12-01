export type PageId =
  | "home"
  | "documents"
  | "timeline"
  | "autopilot"
  | "caseroom"
  | "present"
  | "reports"
  | "team"
  | "settings"
  | "help";

export const PAGE_LABELS: Record<PageId, string> = {
  home: "Home",
  documents: "Documents",
  timeline: "Timeline",
  autopilot: "Autopilot",
  caseroom: "Case Room",
  present: "Present",
  reports: "Reports",
  team: "Team",
  settings: "Settings",
  help: "Help",
};
