export type ReportDateFormat = "YMD" | "DMY" | "MDY";

export interface ReportProfile {
  standard: string;
  jurisdiction: string;
  court: string;
  dateFormat: ReportDateFormat;
  exhibitLabel: string;
  confidentiality: string;
  preparedFor: string;
}

export const DEFAULT_REPORT_PROFILE: ReportProfile = {
  standard: "Generic international",
  jurisdiction: "Jurisdiction not set",
  court: "Court / tribunal not set",
  dateFormat: "YMD",
  exhibitLabel: "Exhibit",
  confidentiality: "Confidential — prepared for legal review",
  preparedFor: "",
};

export interface ReportPreset {
  id: string;
  label: string;
  profile: ReportProfile;
  note: string;
}

export const REPORT_PRESETS: ReportPreset[] = [
  {
    id: "generic",
    label: "Generic international",
    profile: DEFAULT_REPORT_PROFILE,
    note: "Neutral chronology and exhibit wording. Verify local rules before filing.",
  },
  {
    id: "us-federal",
    label: "United States — Federal",
    profile: {
      standard: "US federal court",
      jurisdiction: "United States — Federal",
      court: "United States District Court",
      dateFormat: "MDY",
      exhibitLabel: "Exhibit",
      confidentiality: "Confidential — attorney work product",
      preparedFor: "",
    },
    note: "Formatting preset only. Federal, state and local rules differ; verify citation, exhibit and filing requirements.",
  },
  {
    id: "us-state",
    label: "United States — State",
    profile: {
      standard: "US state court",
      jurisdiction: "United States — State",
      court: "State court",
      dateFormat: "MDY",
      exhibitLabel: "Exhibit",
      confidentiality: "Confidential — attorney work product",
      preparedFor: "",
    },
    note: "Formatting preset only. Check the applicable state and local rules.",
  },
  {
    id: "england-wales",
    label: "England & Wales",
    profile: {
      standard: "England & Wales court",
      jurisdiction: "England & Wales",
      court: "In the [Court]",
      dateFormat: "DMY",
      exhibitLabel: "Exhibit",
      confidentiality: "Private and confidential",
      preparedFor: "",
    },
    note: "Formatting preset only. Verify the relevant court guide, bundle and exhibit requirements.",
  },
  {
    id: "scotland",
    label: "Scotland",
    profile: {
      standard: "Scottish court",
      jurisdiction: "Scotland",
      court: "Sheriff Court / Court of Session",
      dateFormat: "DMY",
      exhibitLabel: "Production",
      confidentiality: "Private and confidential",
      preparedFor: "",
    },
    note: "Formatting preset only. Verify Scottish court and bundle requirements.",
  },
  {
    id: "canada",
    label: "Canada",
    profile: {
      standard: "Canadian court",
      jurisdiction: "Canada",
      court: "Court / tribunal",
      dateFormat: "YMD",
      exhibitLabel: "Exhibit",
      confidentiality: "Confidential — prepared for legal review",
      preparedFor: "",
    },
    note: "Formatting preset only. Federal, provincial and territorial rules differ.",
  },
  {
    id: "australia",
    label: "Australia",
    profile: {
      standard: "Australian court",
      jurisdiction: "Australia",
      court: "Court / tribunal",
      dateFormat: "DMY",
      exhibitLabel: "Exhibit",
      confidentiality: "Confidential — prepared for legal review",
      preparedFor: "",
    },
    note: "Formatting preset only. Verify the relevant court and practice requirements.",
  },
  {
    id: "eu",
    label: "European Union",
    profile: {
      standard: "EU institution / member state",
      jurisdiction: "European Union",
      court: "Court / tribunal",
      dateFormat: "DMY",
      exhibitLabel: "Annex",
      confidentiality: "Confidential — prepared for legal review",
      preparedFor: "",
    },
    note: "Formatting preset only. Member-state and EU institution rules differ.",
  },
];

export function normaliseReportProfile(value: Partial<ReportProfile> | undefined): ReportProfile {
  return {
    ...DEFAULT_REPORT_PROFILE,
    ...(value ?? {}),
    standard: value?.standard?.trim() || DEFAULT_REPORT_PROFILE.standard,
    jurisdiction: value?.jurisdiction?.trim() || DEFAULT_REPORT_PROFILE.jurisdiction,
    court: value?.court?.trim() || DEFAULT_REPORT_PROFILE.court,
    exhibitLabel: value?.exhibitLabel?.trim() || DEFAULT_REPORT_PROFILE.exhibitLabel,
    confidentiality: value?.confidentiality?.trim() || DEFAULT_REPORT_PROFILE.confidentiality,
  };
}

export function formatReportDate(value: string | undefined, profile: ReportProfile): string {
  const raw = (value || "").trim();
  if (!raw) return "-";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (!match) return raw;
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(date.getTime())) return raw;
  if (profile.dateFormat === "YMD") return `${year}-${month}-${day}`;
  const monthName = date.toLocaleDateString("en-GB", { month: "long" });
  if (profile.dateFormat === "DMY") return `${Number(day)} ${monthName} ${year}`;
  return `${monthName} ${Number(day)}, ${year}`;
}

export function reportProfileSummary(profile: ReportProfile): string {
  return [profile.jurisdiction, profile.court, profile.standard].filter(Boolean).join(" · ");
}
