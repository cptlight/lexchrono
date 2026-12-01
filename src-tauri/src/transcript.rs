//! Transcript import, tolerant parsing and local storage.
//!
//! Court transcripts arrive as `.ptx` (litigation ASCII), `.txt` (plain text or
//! extracted text) or `.pdf`. The parser is deliberately forgiving:
//!
//! * **PTX / text:** lines of the form `PAGE LINE [HH:MM:SS] TEXT` become
//!   page/line-numbered entries with an optional timecode. A leading
//!   `SPEAKER:` label (e.g. `THE COURT:`, `MR. SMITH:`) is split off into the
//!   `speaker` field. Unnumbered wrapped lines are appended to the previous
//!   line. When no page/line structure is present the text falls back to
//!   page markers (`Page N`) / form feeds, and finally to 25-line pages.
//! * **PDF:** the text layer of the first 50 pages is extracted with `lopdf`;
//!   each PDF page becomes a transcript page with lines numbered 1..n. Scanned
//!   PDFs have no text layer and yield an empty page list (the UI can still
//!   attach a video).
//!
//! Parsed documents are stored as `<folder>/.lex_transcripts/<id>.json` with an
//! atomic write; the case folder is the source of truth and no network is used.
//! All paths from the frontend are validated (`safe_join_path`) and transcript
//! ids are restricted to `[A-Za-z0-9-]{1,64}` so a name can never escape the
//! `.lex_transcripts` directory.

use std::{
    fs,
    path::{Path, PathBuf},
};

use chrono::Local;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::library::{directory_arg, safe_join_path, write_atomic};

/// Directory holding parsed transcript JSON documents.
const TRANSCRIPTS_DIR: &str = ".lex_transcripts";
/// Only the first PDF pages are imported.
const MAX_PDF_PAGES: usize = 50;
/// PDF pages are capped so a malformed PDF cannot exhaust memory.
const MAX_PDF_TEXT_CHARS_PER_PAGE: usize = 200_000;
/// Fallback pagination for unstructured text.
const TXT_LINES_PER_PAGE: usize = 25;
/// Safety cap on total lines parsed from one file.
const MAX_TRANSCRIPT_LINES: usize = 200_000;

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

/// One imported transcript document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptDoc {
    pub id: String,
    pub name: String,
    pub file_name: String,
    /// `/`-separated path relative to the case folder.
    pub file_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_path: Option<String>,
    pub pages: Vec<TranscriptPage>,
    #[serde(default)]
    pub designations: Vec<Designation>,
    /// RFC 3339 import timestamp.
    pub imported_at: String,
}

/// One transcript page.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPage {
    pub page: u32,
    pub lines: Vec<TranscriptLine>,
}

/// One line of transcript text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptLine {
    pub line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    pub text: String,
}

/// A saved designation (exam Q/A range) on a transcript.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Designation {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    pub start: TranscriptPosition,
    pub end: TranscriptPosition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// A page/line (and optional timecode) position in a transcript.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPosition {
    pub page: u32,
    pub line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_ms: Option<u64>,
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// Parse `relative_path` into a [`TranscriptDoc`] and store it in
/// `.lex_transcripts/<id>.json`.
#[tauri::command]
pub fn parse_transcript(
    folder_path: String,
    relative_path: String,
) -> Result<TranscriptDoc, String> {
    let root = directory_arg(&folder_path)?;
    let path = safe_join_path(&root, &relative_path)?;
    if !path.is_file() {
        return Err(format!("transcript file not found: {relative_path}"));
    }

    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let pages = match extension.as_str() {
        "pdf" => parse_pdf_pages(&path, &relative_path)?,
        "ptx" => {
            let content = read_text_lossy(&path)?;
            let mut pages = parse_ptx(&content);
            if pages.is_empty() {
                pages = parse_plain_text(&content);
            }
            pages
        }
        _ => {
            // `.txt` and any other text-ish transcript file.
            let content = read_text_lossy(&path)?;
            parse_plain_text(&content)
        }
    };

    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| relative_path.clone());
    let name = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .filter(|stem| !stem.is_empty())
        .unwrap_or_else(|| file_name.clone());

    let document = TranscriptDoc {
        id: new_uuid(),
        name,
        file_name,
        file_path: relative_path,
        video_path: None,
        pages,
        designations: Vec::new(),
        imported_at: Local::now().to_rfc3339(),
    };

    write_transcript(&root, &document)?;
    Ok(document)
}

/// Persist a transcript document (from the frontend editor).
///
/// The JSON must deserialize into a [`TranscriptDoc`] and carry a safe id.
#[tauri::command]
pub fn save_transcript(folder_path: String, doc_json: String) -> Result<(), String> {
    let root = directory_arg(&folder_path)?;
    let document: TranscriptDoc = serde_json::from_str(&doc_json)
        .map_err(|error| format!("transcript is not valid JSON: {error}"))?;
    write_transcript(&root, &document)
}

/// Load one stored transcript by id.
#[tauri::command]
pub fn load_transcript(folder_path: String, id: String) -> Result<TranscriptDoc, String> {
    let root = directory_arg(&folder_path)?;
    let id = validate_transcript_id(&id)?;
    let path = transcripts_dir(&root).join(format!("{id}.json"));
    if !path.is_file() {
        return Err(format!("transcript not found: {id}"));
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("could not read transcript {id}: {error}"))?;
    serde_json::from_str(&raw).map_err(|error| format!("stored transcript {id} is corrupt: {error}"))
}

/// List stored transcripts sorted by display name (malformed files skipped).
#[tauri::command]
pub fn list_transcripts(folder_path: String) -> Result<Vec<TranscriptDoc>, String> {
    let root = directory_arg(&folder_path)?;
    let dir = transcripts_dir(&root);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries =
        fs::read_dir(&dir).map_err(|error| format!("could not read transcripts: {error}"))?;

    let mut documents: Vec<TranscriptDoc> = Vec::new();
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        if !path.is_file()
            || !path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(|extension| extension.eq_ignore_ascii_case("json"))
                .unwrap_or(false)
        {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        match serde_json::from_str::<TranscriptDoc>(&raw) {
            Ok(document) if validate_transcript_id(&document.id).is_ok() => documents.push(document),
            _ => continue,
        }
    }

    documents.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(documents)
}

/// Delete a stored transcript. Missing files are treated as already deleted.
#[tauri::command]
pub fn delete_transcript(folder_path: String, id: String) -> Result<(), String> {
    let root = directory_arg(&folder_path)?;
    let id = validate_transcript_id(&id)?;
    let path = transcripts_dir(&root).join(format!("{id}.json"));
    if !path.exists() {
        return Ok(());
    }
    fs::remove_file(&path).map_err(|error| format!("could not delete transcript {id}: {error}"))
}

/* ------------------------------------------------------------------ */
/* PTX parsing                                                         */
/* ------------------------------------------------------------------ */

/// Parse structured `PAGE LINE [HH:MM:SS] TEXT` transcript lines.
///
/// Returns an empty vector when the file contains no page/line-numbered lines;
/// callers then fall back to [`parse_plain_text`]. Continuation lines (text
/// without a page/line prefix) are appended to the previous line so wrapped
/// transcript text is not lost.
fn parse_ptx(content: &str) -> Vec<TranscriptPage> {
    let normalized = normalize_newlines(content);
    let mut by_page: std::collections::BTreeMap<u32, Vec<TranscriptLine>> =
        std::collections::BTreeMap::new();
    let mut structured = 0usize;
    let mut total_lines = 0usize;
    let mut last_page: Option<u32> = None;

    for raw_line in normalized.lines() {
        if total_lines >= MAX_TRANSCRIPT_LINES {
            break;
        }
        let trimmed = raw_line.trim_end();
        if trimmed.trim().is_empty() {
            continue;
        }
        if let Some(captures) = ptx_line_regex().captures(trimmed) {
            structured += 1;
            total_lines += 1;
            let page: u32 = captures[1].parse().unwrap_or(1);
            let line_number: u32 = captures[2].parse().unwrap_or(1);
            let time_ms = captures
                .get(3)
                .and_then(|matched| timecode_to_ms(matched.as_str()));
            let rest = captures.get(4).map(|matched| matched.as_str()).unwrap_or("");
            let (speaker, text) = split_speaker(rest);
            by_page
                .entry(page)
                .or_default()
                .push(TranscriptLine {
                    line: line_number,
                    time_ms,
                    speaker,
                    text: text.trim().to_string(),
                });
            last_page = Some(page);
        } else if let Some(page) = last_page {
            // Continuation of the previous line (wrapped text).
            total_lines += 1;
            if let Some(last) = by_page
                .get_mut(&page)
                .and_then(|lines| lines.last_mut())
            {
                if !last.text.is_empty() {
                    last.text.push(' ');
                }
                last.text.push_str(trimmed.trim());
            }
        }
    }

    if structured == 0 {
        return Vec::new();
    }

    by_page
        .into_iter()
        .map(|(page, mut lines)| {
            lines.sort_by_key(|line| line.line);
            TranscriptPage { page, lines }
        })
        .collect()
}

/* ------------------------------------------------------------------ */
/* Plain-text / PDF parsing                                            */
/* ------------------------------------------------------------------ */

/// Parse unstructured text: form feeds first, then `Page N` markers, then a
/// deterministic 25-lines-per-page fallback.
fn parse_plain_text(content: &str) -> Vec<TranscriptPage> {
    let normalized = normalize_newlines(content);

    // 1) Form-feed page breaks (common in extracted PDF text).
    let segments: Vec<&str> = normalized.split('\u{000C}').collect();
    if segments.len() > 1 {
        let mut pages: Vec<TranscriptPage> = Vec::new();
        for (index, segment) in segments.iter().enumerate() {
            let lines = non_empty_lines(segment);
            if lines.is_empty() {
                continue;
            }
            pages.push(page_from_lines((index + 1) as u32, lines));
        }
        if !pages.is_empty() {
            return pages;
        }
    }

    let lines = non_empty_lines(&normalized);
    if lines.is_empty() {
        return Vec::new();
    }

    // 2) Explicit `Page N` markers.
    if lines.iter().any(|line| page_marker_regex().is_match(line)) {
        let mut pages: Vec<TranscriptPage> = Vec::new();
        let mut current_page: Option<u32> = None;
        let mut current_lines: Vec<String> = Vec::new();
        let mut next_page = 1u32;

        for line in &lines {
            if let Some(captures) = page_marker_regex().captures(line) {
                if let Some(page) = current_page {
                    if !current_lines.is_empty() {
                        pages.push(page_from_lines(page, std::mem::take(&mut current_lines)));
                    }
                }
                let page: u32 = captures[1].parse().unwrap_or(next_page);
                current_page = Some(page);
                next_page = page.saturating_add(1);
                continue;
            }
            if current_page.is_none() {
                current_page = Some(next_page);
                next_page = next_page.saturating_add(1);
            }
            current_lines.push(line.clone());
        }
        if let Some(page) = current_page {
            if !current_lines.is_empty() {
                pages.push(page_from_lines(page, current_lines));
            }
        }
        if !pages.is_empty() {
            pages.sort_by_key(|page| page.page);
            return pages;
        }
    }

    // 3) Deterministic fallback: 25 lines per page, numbered 1..25.
    let mut pages: Vec<TranscriptPage> = Vec::new();
    for (index, chunk) in lines.chunks(TXT_LINES_PER_PAGE).enumerate() {
        pages.push(page_from_lines((index + 1) as u32, chunk.to_vec()));
    }
    pages
}

/// Extract a PDF text layer into transcript pages (one page per PDF page).
fn parse_pdf_pages(path: &Path, relative_path: &str) -> Result<Vec<TranscriptPage>, String> {
    let document = lopdf::Document::load(path)
        .map_err(|error| format!("could not open PDF transcript {relative_path}: {error}"))?;

    let mut pages: Vec<TranscriptPage> = Vec::new();
    for page_number in document.get_pages().keys().take(MAX_PDF_PAGES) {
        let page_text = match document.extract_text(&[*page_number]) {
            Ok(text) => text,
            // One unreadable page must not discard the rest.
            Err(_) => continue,
        };
        let capped = truncate_chars(&page_text, MAX_PDF_TEXT_CHARS_PER_PAGE);
        let lines = non_empty_lines(capped);
        if lines.is_empty() {
            continue;
        }
        pages.push(page_from_lines(*page_number, lines));
    }
    Ok(pages)
}

/// Build a page whose lines are numbered from 1.
fn page_from_lines(page: u32, lines: Vec<String>) -> TranscriptPage {
    TranscriptPage {
        page,
        lines: lines
            .into_iter()
            .enumerate()
            .map(|(index, text)| TranscriptLine {
                line: (index + 1) as u32,
                time_ms: None,
                speaker: None,
                text,
            })
            .collect(),
    }
}

/* ------------------------------------------------------------------ */
/* Regex helpers                                                       */
/* ------------------------------------------------------------------ */

/// `PAGE LINE [HH:MM:SS] TEXT` (page and line numbers, optional timecode).
fn ptx_line_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(\d{1,4})\s+(\d{1,3})\s+(?:(\d{1,2}:\d{2}:\d{2})\s+)?(.*)$")
            .expect("static transcript regex")
    })
}

/// Leading `SPEAKER:` label (at least two uppercase characters).
fn speaker_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*([A-Z][A-Z .'-]{1,40}):\s*(.*)$").expect("static speaker regex")
    })
}

/// Explicit `Page 12` / `PAGE 12` page marker line.
fn page_marker_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?i)^\s*page\s+(\d{1,4})\s*$").expect("static page marker regex")
    })
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/// Normalize CRLF/CR to `\n` so line splitting is consistent across platforms.
fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Split text into trimmed, non-empty lines.
fn non_empty_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

/// Split a leading `SPEAKER:` label from the line text.
fn split_speaker(text: &str) -> (Option<String>, String) {
    if let Some(captures) = speaker_regex().captures(text) {
        let speaker = captures
            .get(1)
            .map(|matched| matched.as_str().trim().to_string())
            .filter(|speaker| !speaker.is_empty());
        let rest = captures
            .get(2)
            .map(|matched| matched.as_str().to_string())
            .unwrap_or_default();
        if speaker.is_some() {
            return (speaker, rest);
        }
    }
    (None, text.to_string())
}

/// Convert `HH:MM:SS` to milliseconds.
fn timecode_to_ms(timecode: &str) -> Option<u64> {
    let mut parts = timecode.split(':');
    let hours: u64 = parts.next()?.parse().ok()?;
    let minutes: u64 = parts.next()?.parse().ok()?;
    let seconds: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || minutes >= 60 || seconds >= 60 {
        return None;
    }
    Some((hours * 3_600 + minutes * 60 + seconds) * 1_000)
}

/// Read a text file, replacing invalid UTF-8 instead of failing (older PTX
/// exports are not always strictly UTF-8).
fn read_text_lossy(path: &Path) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|error| format!("could not read transcript file: {error}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Take at most `max_chars` characters without splitting UTF-8.
fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => &text[..byte_index],
        None => text,
    }
}

/// RFC 4122 version-4 UUID (lowercase, hyphenated).
fn new_uuid() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

/* ------------------------------------------------------------------ */
/* Storage helpers                                                     */
/* ------------------------------------------------------------------ */

fn transcripts_dir(root: &Path) -> PathBuf {
    root.join(TRANSCRIPTS_DIR)
}

/// Validate a transcript id: `[A-Za-z0-9-]{1,64}` (path-safe, no dots).
fn validate_transcript_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("invalid transcript id".to_string());
    }
    if !trimmed
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(format!("invalid transcript id: {trimmed}"));
    }
    Ok(trimmed)
}

/// Atomically write `<folder>/.lex_transcripts/<id>.json`.
fn write_transcript(root: &Path, document: &TranscriptDoc) -> Result<(), String> {
    let id = validate_transcript_id(&document.id)?;
    let json = serde_json::to_string_pretty(document)
        .map_err(|error| format!("could not serialize transcript: {error}"))?;
    write_atomic(&transcripts_dir(root).join(format!("{id}.json")), json.as_bytes())
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono-transcript-{}-{}-{}",
            label,
            std::process::id(),
            stamp
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn write_file(dir: &Path, relative: &str, bytes: &[u8]) {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dir");
        }
        fs::write(path, bytes).expect("write file");
    }

    #[test]
    fn ptx_parser_reads_pages_lines_times_and_speakers() {
        let dir = scratch_dir("ptx");
        let content = "\
1 1 00:00:05 THE COURT: Good morning. We are on the record.
1 2 00:00:12 MR. SMITH: Thank you, Your Honor.
1 3          May it please the court, this is a continuation
2 1 00:01:30 Q. Did you see the defendant?
2 2 00:01:45 A. Yes, I did.
";
        write_file(&dir, "trial.ptx", content.as_bytes());
        let folder = dir.to_string_lossy().into_owned();

        let document = parse_transcript(folder.clone(), "trial.ptx".to_string()).expect("parse");
        assert!(!document.id.is_empty());
        assert_eq!(document.name, "trial");
        assert_eq!(document.file_name, "trial.ptx");
        assert_eq!(document.file_path, "trial.ptx");
        assert_eq!(document.video_path, None);
        assert!(document.designations.is_empty());
        assert!(chrono::DateTime::parse_from_rfc3339(&document.imported_at).is_ok());
        assert_eq!(document.pages.len(), 2);

        let page_one = &document.pages[0];
        assert_eq!(page_one.page, 1);
        assert_eq!(page_one.lines.len(), 3);
        assert_eq!(page_one.lines[0].line, 1);
        assert_eq!(page_one.lines[0].time_ms, Some(5_000));
        assert_eq!(page_one.lines[0].speaker.as_deref(), Some("THE COURT"));
        assert_eq!(
            page_one.lines[0].text,
            "Good morning. We are on the record."
        );
        assert_eq!(page_one.lines[1].speaker.as_deref(), Some("MR. SMITH"));
        // Wrapped continuation (line 3 had no timecode/speaker) was appended.
        assert!(page_one.lines[2].text.contains("May it please the court"));
        assert!(page_one.lines[2].text.contains("continuation"));

        let page_two = &document.pages[1];
        assert_eq!(page_two.page, 2);
        assert_eq!(page_two.lines[0].time_ms, Some(90_000));
        assert_eq!(page_two.lines[0].speaker, None, "Q. is not a speaker label");
        assert_eq!(page_two.lines[0].text, "Q. Did you see the defendant?");
        assert_eq!(page_two.lines[1].text, "A. Yes, I did.");

        // Stored under .lex_transcripts/<id>.json.
        assert!(dir
            .join(".lex_transcripts")
            .join(format!("{}.json", document.id))
            .is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn txt_fallback_paginates_twenty_five_lines_per_page() {
        let dir = scratch_dir("txt");
        let content: String = (1..=60)
            .map(|index| format!("line number {index}\n"))
            .collect();
        write_file(&dir, "statement.txt", content.as_bytes());
        let folder = dir.to_string_lossy().into_owned();

        let document = parse_transcript(folder, "statement.txt".to_string()).expect("parse txt");
        assert_eq!(document.pages.len(), 3);
        assert_eq!(document.pages[0].page, 1);
        assert_eq!(document.pages[0].lines.len(), 25);
        assert_eq!(document.pages[0].lines[0].line, 1);
        assert_eq!(document.pages[0].lines[0].text, "line number 1");
        assert_eq!(document.pages[0].lines[24].line, 25);
        assert_eq!(document.pages[2].page, 3);
        assert_eq!(document.pages[2].lines.len(), 10);
        assert_eq!(document.pages[2].lines[0].line, 1);
        assert_eq!(document.pages[2].lines[9].text, "line number 60");
        assert_eq!(document.pages[0].lines[0].time_ms, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn txt_parser_honours_page_markers() {
        let content = "Page 3\nhello world\nsecond line\nPage 4\nanother page\n";
        let pages = parse_plain_text(content);
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].page, 3);
        assert_eq!(pages[0].lines.len(), 2);
        assert_eq!(pages[0].lines[1].text, "second line");
        assert_eq!(pages[1].page, 4);
        assert_eq!(pages[1].lines[0].text, "another page");
        assert_eq!(pages[1].lines[0].line, 1);
    }

    #[test]
    fn ptx_without_structure_falls_back_to_pagination() {
        let dir = scratch_dir("ptx-fallback");
        let content: String = (1..=30)
            .map(|index| format!("plain transcript line {index}\n"))
            .collect();
        write_file(&dir, "plain.ptx", content.as_bytes());
        let folder = dir.to_string_lossy().into_owned();

        let document = parse_transcript(folder, "plain.ptx".to_string()).expect("parse ptx");
        assert_eq!(document.pages.len(), 2);
        assert_eq!(document.pages[0].lines.len(), 25);
        assert_eq!(document.pages[1].lines.len(), 5);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn transcript_paths_are_validated() {
        let dir = scratch_dir("paths");
        write_file(&dir, "safe.txt", b"hello");
        let folder = dir.to_string_lossy().into_owned();

        for relative in ["../outside.txt", "/etc/passwd", "a/../../b.txt", "", "missing.txt"] {
            assert!(
                parse_transcript(folder.clone(), relative.to_string()).is_err(),
                "must reject {relative:?}"
            );
        }

        // A fake/invalid PDF is a clean error, not a panic.
        write_file(&dir, "broken.pdf", b"not a pdf at all");
        assert!(parse_transcript(folder, "broken.pdf".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_load_list_delete_round_trip() {
        let dir = scratch_dir("crud");
        let folder = dir.to_string_lossy().into_owned();

        let document = TranscriptDoc {
            id: "abc-123".to_string(),
            name: "Deposition of Jane Doe".to_string(),
            file_name: "jane.ptx".to_string(),
            file_path: "transcripts/jane.ptx".to_string(),
            video_path: Some("video/jane.mp4".to_string()),
            pages: vec![TranscriptPage {
                page: 1,
                lines: vec![
                    TranscriptLine {
                        line: 1,
                        time_ms: Some(1_000),
                        speaker: Some("THE COURT".to_string()),
                        text: "Hello.".to_string(),
                    },
                    TranscriptLine {
                        line: 2,
                        time_ms: None,
                        speaker: None,
                        text: "World.".to_string(),
                    },
                ],
            }],
            designations: vec![Designation {
                id: "d1".to_string(),
                label: "Admission".to_string(),
                issue: Some("Notice".to_string()),
                start: TranscriptPosition {
                    page: 1,
                    line: 1,
                    time_ms: Some(1_000),
                },
                end: TranscriptPosition {
                    page: 1,
                    line: 2,
                    time_ms: None,
                },
                notes: Some("key exchange".to_string()),
            }],
            imported_at: Local::now().to_rfc3339(),
        };

        save_transcript(
            folder.clone(),
            serde_json::to_string(&document).expect("serialize"),
        )
        .expect("save transcript");
        assert!(dir.join(".lex_transcripts/abc-123.json").is_file());

        let loaded = load_transcript(folder.clone(), "abc-123".to_string()).expect("load");
        assert_eq!(loaded, document);

        let listed = list_transcripts(folder.clone()).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "abc-123");

        // Malformed files are skipped by list.
        write_file(&dir, ".lex_transcripts/broken.json", b"{not json");
        assert_eq!(list_transcripts(folder.clone()).expect("list").len(), 1);

        delete_transcript(folder.clone(), "abc-123".to_string()).expect("delete");
        assert!(list_transcripts(folder.clone()).expect("list after delete").is_empty());
        assert!(load_transcript(folder.clone(), "abc-123".to_string()).is_err());
        // Deleting twice is idempotent.
        delete_transcript(folder, "abc-123".to_string()).expect("delete idempotent");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_transcript_rejects_unsafe_ids_and_bad_json() {
        let dir = scratch_dir("ids");
        let folder = dir.to_string_lossy().into_owned();

        for id in ["../evil", "a/b", "a.b", "", "has space"] {
            let document = TranscriptDoc {
                id: id.to_string(),
                name: "x".to_string(),
                file_name: "x.txt".to_string(),
                file_path: "x.txt".to_string(),
                video_path: None,
                pages: Vec::new(),
                designations: Vec::new(),
                imported_at: Local::now().to_rfc3339(),
            };
            let json = serde_json::to_string(&document).expect("serialize");
            assert!(
                save_transcript(folder.clone(), json).is_err(),
                "must reject id {id:?}"
            );
        }

        assert!(save_transcript(folder.clone(), "not json".to_string()).is_err());
        assert!(load_transcript(folder.clone(), "../x".to_string()).is_err());
        assert!(delete_transcript(folder, "../x".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn timecode_parsing_is_strict_but_tolerant() {
        assert_eq!(timecode_to_ms("00:00:00"), Some(0));
        assert_eq!(timecode_to_ms("01:02:03"), Some(3_723_000));
        assert_eq!(timecode_to_ms("00:99:00"), None);
        assert_eq!(timecode_to_ms("bogus"), None);
        assert_eq!(timecode_to_ms("00:00"), None);
    }
}
