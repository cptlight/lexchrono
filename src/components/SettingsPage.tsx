import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useCaseStore } from "../store/useCaseStore";
import type { AiSettings } from "../types/schema";
import { pickExportPath, safeFileStem } from "../utils/exporters";
import { LocalModelManager } from "./LocalModelManager";

const SCALE_KEY = "lex_ui_scale";
const SIMPLE_MODE_KEY = "lex_simple_mode";
const OCR_LANGUAGE_KEY = "lex_ocr_language";
const AI_SETTINGS_KEY = "lex_ai_settings";

const MIN_SCALE = 80;
const MAX_SCALE = 140;

const OCR_LANGUAGES = [
  { value: "en-US", label: "English (US)" },
  { value: "es-ES", label: "Spanish (Spain)" },
  { value: "fr-FR", label: "French (France)" },
  { value: "de-DE", label: "German (Germany)" },
] as const;

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function readScale(): number {
  try {
    const raw = localStorage.getItem(SCALE_KEY);
    const parsed = raw ? Number(raw) : 100;
    if (!Number.isFinite(parsed)) return 100;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(parsed)));
  } catch {
    return 100;
  }
}

function readSimpleMode(): boolean {
  try {
    const raw = localStorage.getItem(SIMPLE_MODE_KEY);
    if (raw === null) return true;
    return raw === "1";
  } catch {
    return true;
  }
}

function readOcrLanguage(fallback: string): string {
  try {
    const raw = localStorage.getItem(OCR_LANGUAGE_KEY);
    if (raw) return raw;
  } catch {
    /* ignore */
  }
  return fallback || "en-US";
}

function readAiSettings(): AiSettings {
  try {
    const raw = localStorage.getItem(AI_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AiSettings>;
      return {
        endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : "",
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
        model: typeof parsed.model === "string" ? parsed.model : "",
      };
    }
  } catch {
    /* fall through to disabled settings */
  }
  return { endpoint: "", apiKey: "", model: "" };
}

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full transition ${
        checked ? "bg-blue-600" : "bg-slate-300"
      }`}
    >
      <span
        className={`inline-block h-6 w-6 transform rounded-full bg-white shadow transition ${
          checked ? "translate-x-7" : "translate-x-1"
        }`}
      />
    </button>
  );
}

function SectionCard({
  icon,
  title,
  description,
  children,
}: {
  icon: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-start gap-3">
        <span className="text-2xl leading-none mt-0.5" aria-hidden="true">
          {icon}
        </span>
        <div>
          <h2 className="text-xl font-bold text-slate-900">{title}</h2>
          <p className="text-sm text-slate-500 mt-1">{description}</p>
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

export function SettingsPage() {
  const { folderPath, caseData, openFolder, exportCaseBundle, exportFallbackDeck } =
    useCaseStore();

  const [uiScale, setUiScale] = useState<number>(readScale);
  const [simpleMode, setSimpleMode] = useState<boolean>(readSimpleMode);
  const [ocrLanguage, setOcrLanguage] = useState<string>(() =>
    readOcrLanguage(caseData?.settings?.ocrLanguage ?? "en-US"),
  );

  const [aiSettings, setAiSettings] = useState<AiSettings>(readAiSettings);
  const [showApiKey, setShowApiKey] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);


  const [folderBusy, setFolderBusy] = useState(false);
  const [folderStatus, setFolderStatus] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState<"bundle" | "fallback" | null>(null);
  const [backupStatus, setBackupStatus] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.style.zoom = String(uiScale / 100);
  }, [uiScale]);

  const notifySettingsChanged = () => {
    window.dispatchEvent(new Event("lex-settings-changed"));
  };

  const applyScale = (next: number) => {
    const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next)));
    setUiScale(clamped);
    try {
      localStorage.setItem(SCALE_KEY, String(clamped));
    } catch {
      /* storage unavailable */
    }
    document.documentElement.style.zoom = String(clamped / 100);
    notifySettingsChanged();
  };

  const toggleSimpleMode = (next: boolean) => {
    setSimpleMode(next);
    try {
      localStorage.setItem(SIMPLE_MODE_KEY, next ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
    notifySettingsChanged();
  };

  const changeOcrLanguage = (next: string) => {
    setOcrLanguage(next);
    try {
      localStorage.setItem(OCR_LANGUAGE_KEY, next);
    } catch {
      /* storage unavailable */
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(`${label} copied.`);
    } catch {
      setCopied(`${label} could not be copied automatically. Select it and copy manually.`);
    }
    window.setTimeout(() => setCopied(null), 2500);
  };

  const saveAiSettings = () => {
    try {
      localStorage.setItem(AI_SETTINGS_KEY, JSON.stringify(aiSettings));
      setAiStatus(
        aiSettings.endpoint.trim()
          ? "AI settings saved on this device."
          : "AI assist disabled. Everything stays offline.",
      );
      setAiError(null);
    } catch {
      setAiError("Could not save AI settings on this device.");
    }
  };

  const clearAiSettings = () => {
    setAiSettings({ endpoint: "", apiKey: "", model: "" });
    try {
      localStorage.removeItem(AI_SETTINGS_KEY);
    } catch {
      /* ignore */
    }
    setAiStatus("AI settings cleared. Everything stays offline.");
    setAiError(null);
  };

  const testAi = async () => {
    if (aiBusy) return;
    const endpoint = aiSettings.endpoint.trim();
    const model = aiSettings.model.trim();
    if (!endpoint || !model) {
      setAiError("Enter an endpoint and model before testing.");
      setAiStatus(null);
      return;
    }
    setAiBusy(true);
    setAiError(null);
    setAiStatus(null);
    try {
      const reply = await invoke<string>("ai_generate", {
        endpoint,
        apiKey: aiSettings.apiKey.trim(),
        model,
        prompt: "Reply with the single word OK.",
      });
      const trimmed = (reply || "").trim();
      setAiStatus(`Connection works. Reply: ${trimmed ? trimmed.slice(0, 140) : "(empty)"}`);
    } catch (err) {
      setAiError(`AI test failed: ${describeError(err)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const changeFolder = async () => {
    if (folderBusy) return;
    setFolderBusy(true);
    setFolderError(null);
    setFolderStatus(null);
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: "Choose Case Folder",
      });
      if (typeof picked !== "string") return;
      await openFolder(picked);
      setFolderStatus("Case folder loaded.");
    } catch (err) {
      setFolderError(`Could not open that folder: ${describeError(err)}`);
    } finally {
      setFolderBusy(false);
    }
  };

  const buildBundle = async () => {
    if (!folderPath || !caseData || backupBusy) return;
    setBackupBusy("bundle");
    setBackupStatus(null);
    setBackupError(null);
    try {
      const destination = await pickExportPath(
        `${safeFileStem(caseData.caseTitle || "case")}_bundle.zip`,
        "Case bundle",
        ["zip"],
      );
      if (!destination) return;
      const written = await exportCaseBundle(destination);
      setBackupStatus(`Case bundle saved to ${written}`);
    } catch (err) {
      setBackupError(`Could not build the case bundle: ${describeError(err)}`);
    } finally {
      setBackupBusy(null);
    }
  };

  const exportFallback = async () => {
    if (!folderPath || backupBusy) return;
    setBackupBusy("fallback");
    setBackupStatus(null);
    setBackupError(null);
    try {
      await exportFallbackDeck();
      setBackupStatus("Fallback PDF created. Choose where to save it in the download prompt.");
    } catch (err) {
      setBackupError(`Could not create the fallback PDF: ${describeError(err)}`);
    } finally {
      setBackupBusy(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <div className="max-w-5xl mx-auto p-6 lg:p-8 space-y-5">
        <header>
          <h1 className="text-3xl font-black text-slate-900">Settings</h1>
          <p className="text-sm text-slate-500 mt-1 max-w-2xl">
            Make LexChrono comfortable for you. These preferences are stored on this computer only.
          </p>
        </header>

        <div className="grid gap-5 md:grid-cols-2">
          {/* Display ------------------------------------------------- */}
          <SectionCard
            icon="🔍"
            title="Display &amp; accessibility"
            description="Make text bigger or smaller. Changes apply instantly."
          >
            <label className="block text-sm font-bold text-slate-800" htmlFor="ui-scale">
              Interface size — {uiScale}%
            </label>
            <input
              id="ui-scale"
              type="range"
              min={MIN_SCALE}
              max={MAX_SCALE}
              step={5}
              value={uiScale}
              onChange={(event) => applyScale(Number(event.target.value))}
              className="mt-2 w-full accent-blue-600"
            />
            <div className="mt-1 flex items-center justify-between text-xs text-slate-500">
              <span>Smaller</span>
              <button
                type="button"
                onClick={() => applyScale(100)}
                className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 font-semibold text-slate-700"
              >
                Reset to 100%
              </button>
              <span>Larger</span>
            </div>

            <div className="mt-5 flex items-start justify-between gap-4 border-t border-slate-100 pt-4">
              <div>
                <div className="text-sm font-bold text-slate-800">Simple Mode</div>
                <p className="text-xs text-slate-500 mt-1">
                  Fewer choices and bigger controls. Turn off for the full feature set.
                </p>
              </div>
              <Toggle checked={simpleMode} onChange={toggleSimpleMode} label="Simple Mode" />
            </div>
          </SectionCard>

          {/* OCR ---------------------------------------------------- */}
          <SectionCard
            icon="🔤"
            title="Document scanning (OCR)"
            description="Language used when reading scanned PDFs and photos."
          >
            <label className="block text-sm font-bold text-slate-800" htmlFor="ocr-language">
              OCR language
            </label>
            <select
              id="ocr-language"
              value={ocrLanguage}
              onChange={(event) => changeOcrLanguage(event.target.value)}
              className="mt-2 w-full px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-base font-semibold"
            >
              {OCR_LANGUAGES.map((language) => (
                <option key={language.value} value={language.value}>
                  {language.label}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-slate-500">
              OCR runs offline with the operating system&rsquo;s built-in text engine. Pick the
              language your scanned documents are written in; mixed-language pages still work, just
              a little less accurately.
            </p>
          </SectionCard>

          {/* Case folder -------------------------------------------- */}
          <SectionCard
            icon="📁"
            title="Case folder"
            description="Your case lives in a normal folder you control — share it with co-counsel through Drive, OneDrive, or a network drive."
          >
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5">
              <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500">
                Current case folder
              </div>
              <div className="mt-1 font-mono text-xs text-slate-700 break-all">
                {folderPath ?? "No case folder open"}
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void changeFolder()}
                disabled={folderBusy}
                className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-40"
              >
                {folderBusy ? "Opening…" : folderPath ? "Change folder" : "Open folder"}
              </button>
              <button
                type="button"
                onClick={() => (folderPath ? void copyText(folderPath, "Folder path") : undefined)}
                disabled={!folderPath}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-bold disabled:opacity-40"
              >
                Copy path
              </button>
            </div>
            {copied && <div className="mt-2 text-xs text-emerald-700 break-all">{copied}</div>}
            {folderStatus && <div className="mt-2 text-sm text-emerald-700">{folderStatus}</div>}
            {folderError && (
              <div role="alert" className="mt-2 text-sm text-red-600">
                {folderError}
              </div>
            )}

            <div className="mt-4 border-t border-slate-100 pt-4">
              <div className="text-sm font-bold text-slate-800">Backups</div>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void buildBundle()}
                  disabled={!folderPath || !caseData || Boolean(backupBusy)}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-sm font-bold disabled:opacity-40"
                >
                  {backupBusy === "bundle" ? "Building…" : "Build case bundle (.zip)"}
                </button>
                <button
                  type="button"
                  onClick={() => void exportFallback()}
                  disabled={!folderPath || Boolean(backupBusy)}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-bold disabled:opacity-40"
                >
                  {backupBusy === "fallback" ? "Working…" : "Fallback PDF"}
                </button>
              </div>
              {backupStatus && (
                <div className="mt-2 text-sm text-emerald-700 break-all">{backupStatus}</div>
              )}
              {backupError && (
                <div role="alert" className="mt-2 text-sm text-red-600">
                  {backupError}
                </div>
              )}
            </div>
          </SectionCard>

          <LocalModelManager />

          {/* AI ----------------------------------------------------- */}
          <SectionCard
            icon="🤖"
            title="Optional AI assist"
            description="Connect an OpenAI-compatible endpoint for drafting help. Off by default."
          >
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
              <span className="font-bold">Privacy warning: </span>
              When configured, the text you send for assistance leaves this computer and goes to the
              endpoint you enter. Leave this empty to keep the case entirely offline.
            </div>

            <div className="mt-3 space-y-2">
              <label className="block text-sm font-bold text-slate-800" htmlFor="ai-endpoint">
                Endpoint
              </label>
              <input
                id="ai-endpoint"
                value={aiSettings.endpoint}
                onChange={(event) =>
                  setAiSettings((current) => ({ ...current, endpoint: event.target.value }))
                }
                placeholder="https://api.example.com/v1/chat/completions"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-300 text-sm"
              />

              <label className="block text-sm font-bold text-slate-800" htmlFor="ai-key">
                API key
              </label>
              <div className="flex gap-2">
                <input
                  id="ai-key"
                  type={showApiKey ? "text" : "password"}
                  value={aiSettings.apiKey}
                  onChange={(event) =>
                    setAiSettings((current) => ({ ...current, apiKey: event.target.value }))
                  }
                  placeholder="Stored on this device only"
                  autoComplete="off"
                  className="flex-1 px-3 py-2.5 rounded-xl border border-slate-300 text-sm font-mono"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey((visible) => !visible)}
                  className="px-3 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700"
                >
                  {showApiKey ? "Hide" : "Show"}
                </button>
              </div>

              <label className="block text-sm font-bold text-slate-800" htmlFor="ai-model">
                Model
              </label>
              <input
                id="ai-model"
                value={aiSettings.model}
                onChange={(event) =>
                  setAiSettings((current) => ({ ...current, model: event.target.value }))
                }
                placeholder="e.g. gpt-4o-mini"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-300 text-sm"
              />
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void testAi()}
                disabled={aiBusy}
                className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-40"
              >
                {aiBusy ? "Testing…" : "Test connection"}
              </button>
              <button
                type="button"
                onClick={saveAiSettings}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-bold"
              >
                Save AI settings
              </button>
              <button
                type="button"
                onClick={clearAiSettings}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-bold"
              >
                Clear
              </button>
            </div>
            {aiStatus && <div className="mt-2 text-sm text-emerald-700 break-all">{aiStatus}</div>}
            {aiError && (
              <div role="alert" className="mt-2 text-sm text-red-600 break-all">
                {aiError}
              </div>
            )}
          </SectionCard>

          {/* About -------------------------------------------------- */}
          <SectionCard
            icon="⚖️"
            title="About LexChrono"
            description="Version 2.0.0 — offline-first trial chronology and presentation."
          >
            <ul className="space-y-2 text-sm text-slate-600">
              <li>
                <span className="font-bold text-slate-800">Offline by design.</span> Cases live in a
                normal folder you own; nothing is uploaded by the app.
              </li>
              <li>
                <span className="font-bold text-slate-800">Shared-folder teamwork.</span> Roles and
                comments are a local-trust convenience, not file permissions.
              </li>
              <li>
                <span className="font-bold text-slate-800">Court-ready exports.</span> PDF, DOCX,
                PPTX, HTML, CSV, and portable case bundles.
              </li>
              <li>
                <span className="font-bold text-slate-800">Version history.</span> Every save keeps
                a snapshot in the case folder so you can roll back.
              </li>
            </ul>
            <p className="mt-3 text-xs text-slate-400">
              LexChrono 2.5.28 &middot; Tauri + React &middot; built for the courtroom.
            </p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
