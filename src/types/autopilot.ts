/** Local Autopilot run/proposal types. No model is required in Phase 1. */

export type AutopilotRunStatus = "running" | "ready" | "failed" | "cancelled";
export type AutopilotStage =
  | "inventory"
  | "reading"
  | "proposals"
  | "ready"
  | "failed"
  | "cancelled";

export type AutopilotConfidence = "highest" | "high" | "medium-high" | "medium" | "low" | "lowest";

export interface AutopilotEventProposal {
  id: string;
  kind: "event";
  documentPath: string;
  fileName: string;
  fileType: string;
  title: string;
  date: string;
  dateSource: string;
  confidence: AutopilotConfidence;
  reasons: string[];
  status: "pending" | "approved" | "rejected";
  approvedMomentId?: string;
}

export type AutopilotIssueKind =
  | "low-confidence"
  | "missing-date"
  | "red-flag"
  | "duplicate"
  | "existing-date"
  | "no-analysis";

export interface AutopilotIssue {
  id: string;
  kind: AutopilotIssueKind;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  documentPath?: string;
  status: "open" | "dismissed" | "resolved";
}

export interface AutopilotTimelineProposal {
  id: string;
  name: string;
  description: string;
  kind: "master" | "witness";
  eventIds: string[];
  status: "proposed" | "created" | "rejected";
  createdTimelineId?: string;
}

export interface AutopilotStats {
  documents: number;
  analyzed: number;
  eventProposals: number;
  issues: number;
  proposedTimelines: number;
  existingMoments: number;
}

export interface AutopilotRun {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  status: AutopilotRunStatus;
  stage: AutopilotStage;
  progress: number;
  stageLabel: string;
  error?: string;
  stats: AutopilotStats;
  events: AutopilotEventProposal[];
  issues: AutopilotIssue[];
  timelines: AutopilotTimelineProposal[];
  audit: Array<{ at: string; action: string; detail?: string }>;
}

export const EMPTY_AUTOPILOT_STATS: AutopilotStats = {
  documents: 0,
  analyzed: 0,
  eventProposals: 0,
  issues: 0,
  proposedTimelines: 0,
  existingMoments: 0,
};
