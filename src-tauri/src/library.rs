//! Case evidence library: recursive scanning with content fingerprints,
//! duplicate detection, document text extraction and a local full-text index
//! that lives next to the case.
//!
//! Everything in this module is offline and folder-scoped:
//!
//! * [`scan_library`] walks the case folder (walkdir), hashes every file with
//!   SHA-256 (streamed) and classifies it for the Documents page (`pdf`, `image`,
//!   `video`, `audio`, `document`, `spreadsheet`, `email`, `text`, `html`,
//!   `other`).
//! * [`load_library_index`] / [`save_library_index`] persist reviewed library
//!   metadata in `.lex_library.json` as an atomic JSON document.
//! * [`extract_pdf_text`] / [`extract_document_text`] pull text out of PDFs
//!   (first 20 pages), DOCX/ODT/XLSX (ZIP XML), EML (mailparse), HTML, RTF and
//!   plain text. Legacy `.doc`/`.xls`/`.msg` return a clear "convert it" error.
//! * [`extract_texts_batch`] extracts a list of files into the index cache;
//!   [`ocr_images_batch`] OCRs a list of images with 4 worker threads.
//! * [`save_text_index`] / [`load_text_index`] cache extracted/OCR'd text in
//!   `.lex_index/<sha256(relativePath)>.txt` (first line = relative path, rest =
//!   document text) and [`search_library`] searches that cache.
//! * [`build_timeline_drafts`] turns a file list into reviewable [`TimelineSeed`]s
//!   with dates derived from names (or file times), humanized titles and
//!   sequential exhibit numbers.
//!
//! Choices worth documenting:
//!
//! * A hidden file/directory (name starting with `.`) and `node_modules` are
//!   never library material. The case document `timeline.lex.json` is skipped
//!   too: it is not evidence.
//! * Unreadable files are skipped rather than failing the whole scan (a locked
//!   or vanished file must not make the library page unusable).
//! * Duplicate detection runs over the result sorted by relative path, so
//!   `duplicateOf` always points at the lexicographically first copy.
//! * The index file starts with the relative path, so a cached text file can be
//!   mapped back to its library entry without a second metadata file. Paths
//!   containing line breaks are rejected to keep that header unambiguous.
//! * A missing or corrupt `.lex_library.json` loads as the empty document
//!   `{"version":"1.0","files":[]}` so a bad file cannot brick the library UI.
//! * Bulk extractions never fail because of one file: every entry reports its
//!   own `error` and the batch continues. One file is capped at 100 MB and one
//!   document's text at 500k characters so the 14 GB real-world folder cannot
//!   exhaust memory.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{BufReader, Read},
    panic::AssertUnwindSafe,
    path::{Component, Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::UNIX_EPOCH,
};

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::{DirEntry, WalkDir};

/// Persisted library metadata (reviewed by the user, edited by the frontend).
const LIBRARY_INDEX_FILE: &str = ".lex_library.json";
/// Cached text extraction / OCR output, one `.txt` per relative path.
const TEXT_INDEX_DIR: &str = ".lex_index";
/// The case document itself is never part of the evidence library.
const TIMELINE_FILE: &str = "timeline.lex.json";
/// Hard cap so a pathological folder cannot freeze the UI.
const MAX_LIBRARY_FILES: usize = 5_000;
/// Files larger than this are skipped (1 GiB).
const MAX_LIBRARY_FILE_SIZE: u64 = 1024 * 1024 * 1024;
/// Text layer cap for a single PDF.
const MAX_PDF_TEXT_CHARS: usize = 200_000;
/// Input cap for [`save_text_index`].
const MAX_INDEX_TEXT_CHARS: usize = 500_000;
/// Only the first pages of a PDF are extracted (the exhibit-relevant part).
const MAX_PDF_PAGES: usize = 20;
/// Upper bound on `limit` accepted by [`search_library`].
const MAX_SEARCH_LIMIT: usize = 100;
/// Snippet target length in characters.
const SEARCH_SNIPPET_CHARS: usize = 160;
/// Characters of leading context before the first match in a snippet.
const SEARCH_LEAD_CHARS: usize = 60;
/// Occurrence counts are capped so the score stays small and sortable.
const MAX_SEARCH_SCORE: u32 = 1_000;
/// Default document returned when `.lex_library.json` is absent or corrupt.
const EMPTY_LIBRARY_INDEX: &str = r#"{"version":"1.0","files":[]}"#;
/// Maximum files accepted in one bulk text-extraction request.
const MAX_BATCH_FILES: usize = 5_000;
/// Maximum images accepted in one OCR batch.
const MAX_OCR_IMAGES: usize = 2_000;
/// OCR worker threads (OCR calls are CPU/GPU heavy and independent).
const OCR_THREADS: usize = 4;
/// Per-file size cap for text extraction / OCR (100 MiB).
const MAX_BATCH_FILE_SIZE: u64 = 100 * 1024 * 1024;
/// Overall cap for one document's extracted text.
const MAX_DOCUMENT_TEXT_CHARS: usize = 500_000;
/// Cap on a single entry decompressed out of a DOCX/XLSX/ODT container.
const MAX_ZIP_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
/// Rows read from the first spreadsheet before giving up.
const MAX_XLSX_ROWS: usize = 5_000;
/// Maximum timeline drafts returned by one build request.
const MAX_TIMELINE_DRAFTS: usize = 10_000;
/// Maximum title characters kept in one timeline draft.
const MAX_TITLE_CHARS: usize = 160;
/// Extensions that are web-page assets rather than evidence.
const WEB_NOISE_EXTENSIONS: &[&str] = &[
    "css", "js", "json", "xml", "php", "zip", "exe", "msi", "lnk", "ico",
];
/// Month names used by the filename-date heuristics (full and abbreviated).
const MONTH_NAME_PATTERN: &str = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

/// One file in the case library, as reported by [`scan_library`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFile {
    /// `/`-separated path relative to the case folder.
    pub relative_path: String,
    pub file_name: String,
    /// `"pdf" | "image" | "video" | "audio" | "document" | "spreadsheet" |
    /// "email" | "text" | "html" | "transcript" | "other"`.
    pub file_type: String,
    pub size_bytes: u64,
    /// Lowercase hex SHA-256 of the file contents.
    pub sha256: String,
    pub modified_ms: u64,
    /// Set when an earlier (lexicographically smaller) file has the same hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
}

/// One full-text search result from [`search_library`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub relative_path: String,
    pub snippet: String,
    /// Number of occurrences of the query (capped), used for ranking.
    pub score: u32,
}

/// One file's result in a bulk text-extraction / OCR batch.
///
/// `error` is per-file: one malformed document never fails the whole batch.
/// `chars` is the number of extracted characters written to the index (or the
/// existing index size when a file was skipped because `overwrite` was false).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextExtractResult {
    pub relative_path: String,
    pub chars: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// One reviewable timeline draft produced by [`build_timeline_drafts`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineSeed {
    pub relative_path: String,
    pub file_name: String,
    pub file_type: String,
    /// `YYYY-MM-DD`, from the file name when possible, else the modified time.
    pub date: String,
    pub title: String,
    /// Sequential `"1"`, `"2"`, ... over the sorted draft list.
    pub exhibit_number: String,
    pub modified_ms: u64,
}

/* ------------------------------------------------------------------ */
/* scan_library                                                       */
/* ------------------------------------------------------------------ */

/// Walk `folder_path`, hash every supported file and report the library.
///
/// Hidden entries (`.*`, which covers `.lex_history`, `.lex_presence`,
/// `.lex_conflicts`, `.lex_index`, `.lex_transcripts`, ...), `node_modules`,
/// the case document itself and files larger than 1 GiB are skipped. Results
/// are sorted by relative path and capped at 5000 files.
pub fn scan_library_blocking(
    folder_path: String,
    include_subfolders: bool,
) -> Result<Vec<LibraryFile>, String> {
    let root = directory_arg(&folder_path)?;

    let walker = if include_subfolders {
        WalkDir::new(&root)
    } else {
        WalkDir::new(&root).max_depth(1)
    };

    // Collect paths first so duplicates are resolved over a deterministic,
    // sorted order (walk order is filesystem-dependent).
    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    for entry in walker
        .into_iter()
        .filter_entry(|entry| !is_ignored_entry(entry))
    {
        let entry = match entry {
            Ok(entry) => entry,
            // A permission error on one subtree must not abort the scan.
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }
        if entries.len() >= MAX_LIBRARY_FILES {
            break;
        }
        if entry.file_name().to_string_lossy() == TIMELINE_FILE {
            continue;
        }
        if let Some(relative) = relative_slash_path(&root, entry.path()) {
            entries.push((relative, entry.path().to_path_buf()));
        }
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));

    let mut first_by_hash: HashMap<String, String> = HashMap::new();
    let mut files: Vec<LibraryFile> = Vec::with_capacity(entries.len());

    for (relative_path, path) in entries {
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if !metadata.is_file() || metadata.len() > MAX_LIBRARY_FILE_SIZE {
            continue;
        }
        let sha256 = match hash_file(&path) {
            Ok(digest) => digest,
            Err(_) => continue,
        };
        let file_name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| relative_path.clone());
        let modified_ms = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let duplicate_of = first_by_hash.get(&sha256).cloned();
        if duplicate_of.is_none() {
            first_by_hash.insert(sha256.clone(), relative_path.clone());
        }

        files.push(LibraryFile {
            relative_path,
            file_name,
            file_type: classify_file(&path).to_string(),
            size_bytes: metadata.len(),
            sha256,
            modified_ms,
            duplicate_of,
        });
    }

    Ok(files)
}

#[tauri::command]
pub async fn scan_library(
    folder_path: String,
    include_subfolders: bool,
) -> Result<Vec<LibraryFile>, String> {
    tauri::async_runtime::spawn_blocking(move || scan_library_blocking(folder_path, include_subfolders))
        .await
        .map_err(|error| format!("library scan task failed: {error}"))?
}

/// `true` for entries the scanner must pretend do not exist.
fn is_ignored_entry(entry: &DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    if name.starts_with('.') {
        return true;
    }
    entry.file_type().is_dir() && name.eq_ignore_ascii_case("node_modules")
}

/// Convert an absolute path inside `root` to a `/`-separated relative path.
fn relative_slash_path(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let mut parts: Vec<String> = Vec::new();
    for component in relative.components() {
        if let Component::Normal(part) = component {
            parts.push(part.to_string_lossy().into_owned());
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Classify a file by extension for the Documents page and timeline drafts.
///
/// Kept deliberately broad: a real case folder contains court PDFs, photos
/// (including HEIC/SVG), audio/video recordings, Word/RTF documents,
/// spreadsheets, e-mail exports, plain-text notes and saved web pages.
/// `.ptx` keeps the legacy `transcript` type (transcript import flow); `.txt`
/// is plain `text` like `.md`/`.csv`.
fn classify_file(path: &Path) -> &'static str {
    let extension = extension_lowercase(path);
    match extension.as_str() {
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "gif" | "tif" | "tiff" | "webp" | "bmp" | "svg" | "heic"
        | "heif" | "avif" => "image",
        "mp4" | "mov" | "m4v" | "webm" | "avi" | "mkv" => "video",
        "m4a" | "mp3" | "wav" | "aac" | "ogg" | "flac" => "audio",
        "doc" | "docx" | "odt" | "rtf" => "document",
        "xls" | "xlsx" | "ods" => "spreadsheet",
        "eml" | "msg" => "email",
        "txt" | "md" | "csv" => "text",
        "html" | "htm" => "html",
        "ptx" => "transcript",
        _ => "other",
    }
}

/// SHA-256 of a file, streamed in fixed-size chunks (large videos never have to
/// be loaded into memory at once).
fn hash_file(path: &Path) -> std::io::Result<String> {
    const CHUNK_BYTES: usize = 64 * 1024;
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(CHUNK_BYTES, file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; CHUNK_BYTES];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/* ------------------------------------------------------------------ */
/* Library metadata index                                             */
/* ------------------------------------------------------------------ */

/// Read `.lex_library.json`.
///
/// The frontend receives the raw JSON string. When the file is absent the
/// empty library document is returned, and a corrupt file also degrades to the
/// empty document instead of failing the whole Documents page.
#[tauri::command]
pub fn load_library_index(folder_path: String) -> Result<String, String> {
    let root = directory_arg(&folder_path)?;
    let path = root.join(LIBRARY_INDEX_FILE);
    if !path.exists() {
        return Ok(EMPTY_LIBRARY_INDEX.to_string());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("could not read library index: {error}"))?;
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(value) if value.is_object() => Ok(raw),
        _ => Ok(EMPTY_LIBRARY_INDEX.to_string()),
    }
}

/// Validate and atomically persist `.lex_library.json` (temp file + rename).
#[tauri::command]
pub fn save_library_index(folder_path: String, json_content: String) -> Result<(), String> {
    let root = directory_arg(&folder_path)?;
    let value: serde_json::Value = serde_json::from_str(&json_content)
        .map_err(|error| format!("library index is not valid JSON: {error}"))?;
    if !value.is_object() {
        return Err("library index must be a JSON object".to_string());
    }
    write_atomic(&root.join(LIBRARY_INDEX_FILE), json_content.as_bytes())
}

/* ------------------------------------------------------------------ */
/* PDF text extraction                                                 */
/* ------------------------------------------------------------------ */

/// Extract the PDF text layer from the first 20 pages.
///
/// Pages are joined with a blank line, the result is capped at 200k characters
/// and an empty string is returned for documents without a text layer (scanned
/// PDFs). Invalid paths, non-PDF files and corrupt documents are errors.
#[tauri::command]
pub fn extract_pdf_text(folder_path: String, relative_path: String) -> Result<String, String> {
    let root = directory_arg(&folder_path)?;
    let path = safe_join_path(&root, &relative_path)?;
    pdf_text(&path, &relative_path, MAX_PDF_TEXT_CHARS)
}

/// Shared PDF text-layer extraction (used by [`extract_pdf_text`] and
/// [`extract_document_text`]); validated path in, text capped at `max_chars` out.
fn pdf_text(path: &Path, relative_path: &str, max_chars: usize) -> Result<String, String> {
    if extension_lowercase(path) != "pdf" {
        return Err(format!("not a PDF file: {relative_path}"));
    }
    if !path.is_file() {
        return Err(format!("PDF file not found: {relative_path}"));
    }

    let document = lopdf::Document::load(path)
        .map_err(|error| format!("could not open PDF {relative_path}: {error}"))?;

    let mut extracted = String::new();
    for page in document.get_pages().keys().take(MAX_PDF_PAGES) {
        // A single broken page should not discard the rest of the document.
        let page_text = match document.extract_text(&[*page]) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let page_text = page_text.trim();
        if page_text.is_empty() {
            continue;
        }
        if !extracted.is_empty() {
            extracted.push_str("\n\n");
        }
        extracted.push_str(page_text);
    }

    Ok(truncate_chars(&extracted, max_chars).to_string())
}

/* ------------------------------------------------------------------ */
/* Text index (`.lex_index`)                                           */
/* ------------------------------------------------------------------ */

/// Cache extracted/OCR'd text for `relative_path` under `.lex_index`.
///
/// The first line of the cache file is the relative path (so the search can map
/// results back to the library entry); the remainder is the text. The write is
/// atomic. Input over 500k characters is truncated and line breaks in the path
/// are rejected (they would corrupt the header line).
#[tauri::command]
pub fn save_text_index(
    folder_path: String,
    relative_path: String,
    text: String,
) -> Result<(), String> {
    let root = directory_arg(&folder_path)?;
    write_text_index(&root, &relative_path, &text)
}

/// Shared implementation of [`save_text_index`], also used by the bulk
/// extraction/OCR commands.
fn write_text_index(root: &Path, relative_path: &str, text: &str) -> Result<(), String> {
    // Validate traversal safety and that the path can be used as a header.
    safe_join_path(root, relative_path)?;
    if relative_path.contains('\n') || relative_path.contains('\r') {
        return Err("relative path must not contain line breaks".to_string());
    }

    let index_path = text_index_path(root, relative_path);
    let capped = truncate_chars(text, MAX_INDEX_TEXT_CHARS);
    let mut content = String::with_capacity(relative_path.len() + 1 + capped.len());
    content.push_str(relative_path);
    content.push('\n');
    content.push_str(capped);

    if let Some(parent) = index_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("could not create text index directory: {error}"))?;
    }
    write_atomic(&index_path, content.as_bytes())
}

/// Load cached text for `relative_path`, or `None` when it was never indexed.
#[tauri::command]
pub fn load_text_index(
    folder_path: String,
    relative_path: String,
) -> Result<Option<String>, String> {
    let root = directory_arg(&folder_path)?;
    read_text_index(&root, &relative_path)
}

/// Shared implementation of [`load_text_index`], also used by the batch
/// commands (honours the first-line-path header and ignores stale files).
fn read_text_index(root: &Path, relative_path: &str) -> Result<Option<String>, String> {
    safe_join_path(root, relative_path)?;
    let path = text_index_path(root, relative_path);
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("could not read text index: {error}"))?;
    let (header, body) = match raw.split_once('\n') {
        Some(parts) => parts,
        // Corrupt cache without the path header: behave as "not indexed".
        None => return Ok(None),
    };
    if header != relative_path {
        // Stale cache from a different path (should not happen with a SHA-256
        // file name, but never return another document's text).
        return Ok(None);
    }
    Ok(Some(body.to_string()))
}

/// Path of the text cache file for a relative path.
fn text_index_path(root: &Path, relative_path: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(relative_path.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    root.join(TEXT_INDEX_DIR).join(format!("{digest}.txt"))
}

/* ------------------------------------------------------------------ */
/* Full-text search                                                    */
/* ------------------------------------------------------------------ */

/// One parsed term in a search query.
///
/// Supports plain terms, quoted phrases and `-excluded` terms. Positive terms
/// are combined with AND. Matching covers the full extracted text.
#[derive(Debug, Clone)]
struct SearchTerm {
    text: String,
    phrase: bool,
    negative: bool,
}

fn parse_search_query(query: &str) -> Vec<SearchTerm> {
    let mut terms = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut negative = false;
    fn flush(terms: &mut Vec<SearchTerm>, current: &mut String, quoted: bool, negative: bool) {
        let text = current.trim().trim_matches('"').trim().to_lowercase();
        if !text.is_empty() {
            terms.push(SearchTerm { text, phrase: quoted, negative });
        }
        current.clear();
    }
    for character in query.chars() {
        match character {
            '"' => {
                if quoted {
                    flush(&mut terms, &mut current, true, negative);
                    quoted = false;
                    negative = false;
                } else {
                    flush(&mut terms, &mut current, false, negative);
                    quoted = true;
                }
            }
            '-' if current.is_empty() && !quoted => negative = true,
            c if c.is_whitespace() && !quoted => {
                flush(&mut terms, &mut current, false, negative);
                negative = false;
            }
            c => current.push(c),
        }
    }
    flush(&mut terms, &mut current, quoted, negative);
    terms
}

/// Multi-term full-text search across all extracted document text.
///
/// - Plain words are ANDed.
/// - `"quoted phrases"` are exact phrases.
/// - `-term` excludes documents containing that term.
/// - Matching is case-insensitive and covers the entire index, not just titles.
/// - Results are ranked by weighted occurrences and return a contextual snippet.
#[tauri::command]
pub fn search_library(
    folder_path: String,
    query: String,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let root = directory_arg(&folder_path)?;
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
    let terms = parse_search_query(query);
    let positives: Vec<&SearchTerm> = terms.iter().filter(|term| !term.negative).collect();
    let negatives: Vec<&SearchTerm> = terms.iter().filter(|term| term.negative).collect();
    if positives.is_empty() {
        return Ok(Vec::new());
    }

    let index_dir = root.join(TEXT_INDEX_DIR);
    if !index_dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries = match fs::read_dir(&index_dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(Vec::new()),
    };

    let mut hits: Vec<SearchHit> = Vec::new();
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        if !path.is_file()
            || !path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(|extension| extension.eq_ignore_ascii_case("txt"))
                .unwrap_or(false)
        {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        let (relative_path, body) = match raw.split_once('\n') {
            Some((relative_path, body)) if !relative_path.is_empty() => (relative_path, body),
            _ => continue,
        };
        let body_lower = body.to_lowercase();
        let path_lower = relative_path.to_lowercase();
        let haystack = format!("{path_lower}\n{body_lower}");

        if negatives.iter().any(|term| haystack.contains(&term.text)) {
            continue;
        }
        let mut score: u32 = 0;
        let mut first_body_match: Option<usize> = None;
        let mut all_positive = true;
        for term in &positives {
            let body_count = count_occurrences(&body_lower, &term.text);
            let path_count = count_occurrences(&path_lower, &term.text);
            if body_count == 0 && path_count == 0 {
                all_positive = false;
                break;
            }
            if first_body_match.is_none() && body_count > 0 {
                first_body_match = body_lower.find(&term.text);
            }
            let weight = if term.phrase { 4 } else { 1 };
            score = score.saturating_add((body_count.saturating_mul(weight)).saturating_add(path_count));
        }
        if !all_positive {
            continue;
        }
        let match_at = first_body_match.unwrap_or(0);
        let snippet_len = positives
            .iter()
            .map(|term| term.text.len())
            .max()
            .unwrap_or(1);
        hits.push(SearchHit {
            relative_path: relative_path.to_string(),
            snippet: if first_body_match.is_some() {
                build_snippet(body, match_at, snippet_len)
            } else {
                build_snippet(body, 0, 1)
            },
            score: score.min(MAX_SEARCH_SCORE),
        });
    }

    hits.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then_with(|| left.relative_path.cmp(&right.relative_path))
    });
    hits.truncate(limit);
    Ok(hits)
}

/// Count non-overlapping occurrences of `needle` in an already-lowercased text.
fn count_occurrences(haystack: &str, needle: &str) -> u32 {
    if needle.is_empty() {
        return 0;
    }
    let mut count: u32 = 0;
    let mut offset = 0usize;
    while offset <= haystack.len() {
        match haystack[offset..].find(needle) {
            Some(position) => {
                count = count.saturating_add(1);
                if count >= MAX_SEARCH_SCORE {
                    break;
                }
                // `.max(1)` guarantees progress even for unusual matches.
                offset += position + needle.len().max(1);
            }
            None => break,
        }
    }
    count
}

/// Build a character-safe snippet around the first match.
///
/// `match_byte`/`match_len` are byte positions in the lowercased body (as
/// produced by `find`); for ASCII evidence — the overwhelmingly common case —
/// they map 1:1 to the original text. Non-ASCII text falls back to a
/// character-position approximation so the snippet is always valid UTF-8.
fn build_snippet(body: &str, match_byte: usize, match_len: usize) -> String {
    let lowered = body.to_lowercase();
    let match_byte = match_byte.min(lowered.len());
    let match_char = lowered
        .get(..match_byte)
        .map(|prefix| prefix.chars().count())
        .unwrap_or(0);
    let match_char_len = lowered
        .get(match_byte..(match_byte + match_len).min(lowered.len()))
        .map(|matched| matched.chars().count())
        .unwrap_or(1)
        .max(1);

    let total_chars = body.chars().count();
    let mut start = match_char.saturating_sub(SEARCH_LEAD_CHARS);
    let mut end = (start + SEARCH_SNIPPET_CHARS).min(total_chars);
    // Make sure the matched term itself fits in the window (unless the term is
    // longer than a whole snippet, in which case the window slides to include
    // as much of it as possible).
    if match_char + match_char_len > end {
        end = (match_char + match_char_len).min(total_chars);
        start = end.saturating_sub(SEARCH_SNIPPET_CHARS);
    }

    let snippet: String = body.chars().skip(start).take(end - start).collect();
    let mut output = String::new();
    if start > 0 {
        output.push('…');
    }
    output.push_str(snippet.trim());
    if end < total_chars {
        output.push('…');
    }
    output
}

/* ------------------------------------------------------------------ */
/* Document text extraction                                            */
/* ------------------------------------------------------------------ */

/// Extract plain text from a document for indexing.
///
/// Supported: PDF (first 20 pages), DOCX/ODT (ZIP XML), XLSX (first worksheet),
/// EML (headers + text/plain or stripped HTML body), HTML/HTM, TXT/MD/CSV/PTX
/// and RTF. Audio/video/image files carry no text layer and return an empty
/// string (images are handled by [`ocr_images_batch`]). Legacy `.doc`, `.xls`,
/// `.msg` and OpenDocument spreadsheets return a clear "convert it" error.
#[tauri::command]
pub fn extract_document_text(folder_path: String, relative_path: String) -> Result<String, String> {
    let root = directory_arg(&folder_path)?;
    let path = safe_join_path(&root, &relative_path)?;
    if !path.is_file() {
        return Err(format!("file not found: {relative_path}"));
    }
    extract_document_text_checked(&path, &relative_path)
}

/// Panic-safe wrapper: malformed PDF/ZIP/EML input becomes a normal error
/// instead of taking the whole app down.
fn extract_document_text_checked(path: &Path, relative_path: &str) -> Result<String, String> {
    match std::panic::catch_unwind(AssertUnwindSafe(|| {
        extract_document_text_impl(path, relative_path)
    })) {
        Ok(result) => result,
        Err(_) => Err(format!(
            "text extraction failed on malformed input: {relative_path}"
        )),
    }
}

fn extract_document_text_impl(path: &Path, relative_path: &str) -> Result<String, String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("could not read {relative_path}: {error}"))?;
    if metadata.len() > MAX_BATCH_FILE_SIZE {
        return Err(format!(
            "file is larger than 100 MB; text extraction skipped: {relative_path}"
        ));
    }

    let extension = extension_lowercase(path);
    let text = match extension.as_str() {
        "pdf" => pdf_text(path, relative_path, MAX_DOCUMENT_TEXT_CHARS)?,
        "docx" => docx_text(path, relative_path)?,
        "odt" => odt_text(path, relative_path)?,
        "xlsx" => xlsx_text(path, relative_path)?,
        "eml" => eml_text(path, relative_path)?,
        "html" | "htm" => html_text(path, relative_path)?,
        "txt" | "md" | "csv" | "ptx" => read_text_lossy_capped(path, relative_path)?,
        "rtf" => rtf_text(path, relative_path)?,
        "doc" => {
            return Err("Legacy .doc is not supported; convert to PDF or DOCX".to_string())
        }
        "msg" => {
            return Err("Legacy .msg is not supported; convert to EML or PDF".to_string())
        }
        "xls" => {
            return Err("Legacy .xls is not supported; convert to XLSX or CSV".to_string())
        }
        "ods" => {
            return Err(
                "OpenDocument spreadsheets (.ods) are not supported; convert to XLSX or CSV"
                    .to_string(),
            )
        }
        // Media/images have no text layer. Images are OCR'd by ocr_images_batch.
        "mp4" | "mov" | "m4v" | "webm" | "avi" | "mkv" | "m4a" | "mp3" | "wav" | "aac"
        | "ogg" | "flac" | "png" | "jpg" | "jpeg" | "gif" | "tif" | "tiff" | "webp"
        | "bmp" | "svg" | "heic" | "heif" | "avif" => String::new(),
        other => {
            return Err(format!(
                "no text extraction available for .{other} files: {relative_path}"
            ))
        }
    };

    Ok(truncate_chars(text.trim(), MAX_DOCUMENT_TEXT_CHARS).to_string())
}

fn extension_lowercase(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Read a whole file, refusing anything above the batch size cap.
fn read_file_bytes_limited(path: &Path, relative_path: &str) -> Result<Vec<u8>, String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("could not read {relative_path}: {error}"))?;
    if metadata.len() > MAX_BATCH_FILE_SIZE {
        return Err(format!(
            "file is larger than 100 MB; skipped: {relative_path}"
        ));
    }
    fs::read(path).map_err(|error| format!("could not read {relative_path}: {error}"))
}

fn read_text_lossy_capped(path: &Path, relative_path: &str) -> Result<String, String> {
    let bytes = read_file_bytes_limited(path, relative_path)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/* ------------------------------ ZIP/XML --------------------------- */

type DocumentZip = zip::ZipArchive<File>;

fn open_zip(path: &Path, relative_path: &str) -> Result<DocumentZip, String> {
    let file =
        File::open(path).map_err(|error| format!("could not open {relative_path}: {error}"))?;
    zip::ZipArchive::new(file)
        .map_err(|error| format!("could not read ZIP container {relative_path}: {error}"))
}

/// Read one entry from a ZIP container (DOCX/XLSX/ODT) as lossy UTF-8.
fn read_zip_entry(
    archive: &mut DocumentZip,
    name: &str,
    relative_path: &str,
) -> Result<Option<String>, String> {
    let mut entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => {
            return Err(format!(
                "could not read {name} inside {relative_path}: {error}"
            ))
        }
    };
    if entry.size() > MAX_ZIP_ENTRY_BYTES {
        return Err(format!(
            "{name} is too large to extract inside {relative_path}"
        ));
    }
    let mut bytes: Vec<u8> = Vec::with_capacity((entry.size() as usize).min(1024 * 1024));
    entry
        .by_ref()
        .take(MAX_ZIP_ENTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("could not read {name} inside {relative_path}: {error}"))?;
    if bytes.len() as u64 > MAX_ZIP_ENTRY_BYTES {
        return Err(format!(
            "{name} is too large to extract inside {relative_path}"
        ));
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// Find `<tag` at a token boundary, returning its byte offset in `xml`.
fn find_open_tag(xml: &str, tag: &str) -> Option<usize> {
    let marker = format!("<{tag}");
    let mut offset = 0usize;
    while let Some(relative) = xml[offset..].find(&marker) {
        let absolute = offset + relative;
        let next = xml.as_bytes().get(absolute + marker.len()).copied();
        if matches!(
            next,
            Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') | Some(b'/')
        ) {
            return Some(absolute);
        }
        offset = absolute + marker.len();
    }
    None
}

/// Collect the raw inner text of every `<tag ...>...</tag>` element.
///
/// Self-closing tags are skipped. Entities are decoded by the caller so callers
/// that aggregate several runs only decode once.
fn extract_all_tag_text(xml: &str, tag: &str) -> Vec<String> {
    let close = format!("</{tag}>");
    let mut values: Vec<String> = Vec::new();
    let mut offset = 0usize;
    while let Some(relative) = find_open_tag(&xml[offset..], tag) {
        let absolute = offset + relative;
        let Some(open_end) = xml[absolute..].find('>') else {
            break;
        };
        let open_tag = &xml[absolute..absolute + open_end];
        let content_start = absolute + open_end + 1;
        if open_tag.trim_end().ends_with('/') {
            // `<w:t/>`: empty run, nothing to collect.
            offset = content_start;
            continue;
        }
        let Some(close_relative) = xml[content_start..].find(&close) else {
            break;
        };
        values.push(xml[content_start..content_start + close_relative].to_string());
        offset = content_start + close_relative + close.len();
    }
    values
}

fn extract_first_tag_text(xml: &str, tag: &str) -> Option<String> {
    extract_all_tag_text(xml, tag).into_iter().next()
}

/// Read one XML attribute value (`name` without angle brackets, e.g. `"r:id"`).
fn xml_attribute(element: &str, name: &str) -> Option<String> {
    let mut offset = 0usize;
    while let Some(relative) = element[offset..].find(name) {
        let absolute = offset + relative;
        let previous = if absolute == 0 {
            b'<'
        } else {
            element.as_bytes()[absolute - 1]
        };
        if matches!(previous, b' ' | b'\t' | b'\n' | b'\r' | b'<') {
            let after = element[absolute + name.len()..].trim_start();
            if let Some(after) = after.strip_prefix('=') {
                let after = after.trim_start();
                if let Some(after) = after.strip_prefix('"') {
                    return after.split('"').next().map(str::to_string);
                }
                if let Some(after) = after.strip_prefix('\'') {
                    return after.split('\'').next().map(str::to_string);
                }
            }
        }
        offset = absolute + name.len();
    }
    None
}

/// Decode the XML entities that appear in Word/Excel/HTML text.
fn decode_xml_entities(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        if character != '&' {
            output.push(character);
            continue;
        }
        let mut entity = String::new();
        let mut closed = false;
        for _ in 0..12 {
            match characters.next() {
                Some(';') => {
                    closed = true;
                    break;
                }
                Some(next) => entity.push(next),
                None => break,
            }
        }
        if !closed {
            output.push('&');
            output.push_str(&entity);
            continue;
        }
        match entity.as_str() {
            "amp" => output.push('&'),
            "lt" => output.push('<'),
            "gt" => output.push('>'),
            "quot" => output.push('"'),
            "apos" => output.push('\''),
            "nbsp" => output.push(' '),
            _ => {
                let mut decoded = None;
                if let Some(hex) = entity
                    .strip_prefix("#x")
                    .or_else(|| entity.strip_prefix("#X"))
                {
                    decoded = u32::from_str_radix(hex, 16)
                        .ok()
                        .and_then(char::from_u32);
                } else if let Some(decimal) = entity.strip_prefix('#') {
                    decoded = decimal.parse::<u32>().ok().and_then(char::from_u32);
                }
                match decoded {
                    Some(character) => output.push(character),
                    None => {
                        output.push('&');
                        output.push_str(&entity);
                        output.push(';');
                    }
                }
            }
        }
    }
    output
}

/// Remove every XML/HTML tag, keeping text (used by the ODT fallback).
fn strip_xml_tags(xml: &str) -> String {
    let mut output = String::with_capacity(xml.len());
    let mut inside_tag = false;
    for character in xml.chars() {
        match character {
            '<' => inside_tag = true,
            '>' => {
                inside_tag = false;
                output.push(' ');
            }
            _ if !inside_tag => output.push(character),
            _ => {}
        }
    }
    output
}

/// Collapse whitespace inside each line and drop blank lines.
fn collapse_lines(text: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    for raw in text.lines() {
        let collapsed = raw.split_whitespace().collect::<Vec<&str>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    lines.join("\n")
}

/* ------------------------------ DOCX/ODT -------------------------- */

fn docx_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let mut archive = open_zip(path, relative_path)?;
    let xml = read_zip_entry(&mut archive, "word/document.xml", relative_path)?;
    match xml {
        Some(xml) => Ok(docx_xml_to_text(&xml)),
        None => Err(format!(
            "not a valid DOCX (word/document.xml missing): {relative_path}"
        )),
    }
}

/// Word stores paragraph text in `<w:t>` runs; split paragraphs into lines.
fn docx_xml_to_text(xml: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    for paragraph in xml.split("</w:p>") {
        let mut line = String::new();
        for run in extract_all_tag_text(paragraph, "w:t") {
            line.push_str(&decode_xml_entities(&run));
        }
        let line = line.trim();
        if !line.is_empty() {
            lines.push(line.to_string());
        }
    }
    if lines.is_empty() {
        // Unusual DOCX producer: fall back to stripping every tag.
        let plain = decode_xml_entities(&strip_xml_tags(xml));
        let collapsed = collapse_lines(&plain);
        if !collapsed.is_empty() {
            return collapsed;
        }
    }
    lines.join("\n")
}

fn odt_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let mut archive = open_zip(path, relative_path)?;
    let xml = read_zip_entry(&mut archive, "content.xml", relative_path)?;
    match xml {
        Some(xml) => {
            let with_breaks = xml
                .replace("</text:p>", "\n")
                .replace("</text:h>", "\n")
                .replace("<text:tab/>", "\t")
                .replace("<text:line-break/>", "\n");
            let plain = decode_xml_entities(&strip_xml_tags(&with_breaks));
            Ok(collapse_lines(&plain))
        }
        None => Err(format!(
            "not a valid ODT (content.xml missing): {relative_path}"
        )),
    }
}

/* ------------------------------- XLSX ----------------------------- */

fn xlsx_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let mut archive = open_zip(path, relative_path)?;
    let shared_strings = match read_zip_entry(&mut archive, "xl/sharedStrings.xml", relative_path)? {
        Some(xml) => parse_shared_strings(&xml),
        None => Vec::new(),
    };
    let worksheet_name = first_worksheet_name(&mut archive, relative_path)?;
    let sheet_xml = read_zip_entry(&mut archive, &worksheet_name, relative_path)?
        .ok_or_else(|| format!("worksheet {worksheet_name} missing inside {relative_path}"))?;
    Ok(sheet_xml_to_text(&sheet_xml, &shared_strings))
}

/// Locate the first worksheet in workbook order (not file-name order).
fn first_worksheet_name(
    archive: &mut DocumentZip,
    relative_path: &str,
) -> Result<String, String> {
    let workbook = read_zip_entry(archive, "xl/workbook.xml", relative_path)?;
    let relationships = read_zip_entry(archive, "xl/_rels/workbook.xml.rels", relative_path)?;
    if let (Some(workbook), Some(relationships)) = (workbook, relationships) {
        if let Some(relationship_id) = first_sheet_relationship_id(&workbook) {
            if let Some(target) = relationship_target(&relationships, &relationship_id) {
                let target = target.trim_start_matches('/');
                return Ok(if target.starts_with("xl/") {
                    target.to_string()
                } else {
                    format!("xl/{target}")
                });
            }
        }
    }
    // Fallback: lexicographically first worksheet part.
    let mut worksheets: Vec<String> = archive
        .file_names()
        .filter(|name| {
            name.starts_with("xl/worksheets/") && name.ends_with(".xml") && !name.contains("_rels")
        })
        .map(str::to_string)
        .collect();
    worksheets.sort();
    worksheets
        .into_iter()
        .next()
        .ok_or_else(|| format!("no worksheet found inside {relative_path}"))
}

fn first_sheet_relationship_id(workbook_xml: &str) -> Option<String> {
    let start = find_open_tag(workbook_xml, "sheet")?;
    let element = &workbook_xml[start..];
    let end = element.find('>')?;
    xml_attribute(&element[..=end], "r:id")
}

fn relationship_target(relationships_xml: &str, relationship_id: &str) -> Option<String> {
    let mut offset = 0usize;
    while let Some(relative) = relationships_xml[offset..].find("<Relationship") {
        let absolute = offset + relative;
        let element = &relationships_xml[absolute..];
        let Some(end) = element.find('>') else {
            break;
        };
        let element = &element[..=end];
        if xml_attribute(element, "Id").as_deref() == Some(relationship_id) {
            return xml_attribute(element, "Target");
        }
        offset = absolute + end + 1;
    }
    None
}

fn parse_shared_strings(xml: &str) -> Vec<String> {
    let mut values: Vec<String> = Vec::new();
    for item in xml.split("</si>") {
        let text = extract_all_tag_text(item, "t")
            .into_iter()
            .map(|run| decode_xml_entities(&run))
            .collect::<Vec<String>>()
            .join("");
        values.push(text);
    }
    values
}

fn sheet_xml_to_text(xml: &str, shared_strings: &[String]) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut rest = xml;
    let mut row_count = 0usize;
    while let Some(row_start) = find_open_tag(rest, "row") {
        let row = &rest[row_start..];
        let Some(open_end) = row.find('>') else {
            break;
        };
        // Skip self-closing empty rows (`<row r="7"/>`).
        if row[..open_end].trim_end().ends_with('/') {
            rest = &row[open_end + 1..];
            continue;
        }
        let Some(row_end) = row.find("</row>") else {
            break;
        };
        let row_xml = &row[..row_end + "</row>".len()];
        let cells = parse_sheet_row(row_xml, shared_strings);
        let line = cells.join("\t").trim().to_string();
        if !line.is_empty() {
            lines.push(line);
            row_count += 1;
            if row_count >= MAX_XLSX_ROWS {
                break;
            }
        }
        rest = &row[row_end + "</row>".len()..];
    }
    lines.join("\n")
}

fn parse_sheet_row(row_xml: &str, shared_strings: &[String]) -> Vec<String> {
    let mut values: Vec<String> = Vec::new();
    let mut rest = row_xml;
    while let Some(cell_start) = find_open_tag(rest, "c") {
        let cell = &rest[cell_start..];
        let Some(open_end) = cell.find('>') else {
            break;
        };
        if cell[..open_end].trim_end().ends_with('/') {
            rest = &cell[open_end + 1..];
            continue;
        }
        let Some(close) = cell.find("</c>") else {
            break;
        };
        let attributes = &cell[..open_end];
        let inner = &cell[open_end + 1..close];
        let kind = xml_attribute(attributes, "t").unwrap_or_default();
        let value = match kind.as_str() {
            "s" => extract_first_tag_text(inner, "v")
                .and_then(|raw| raw.trim().parse::<usize>().ok())
                .and_then(|index| shared_strings.get(index).cloned())
                .unwrap_or_default(),
            "inlineStr" => extract_all_tag_text(inner, "t")
                .into_iter()
                .map(|run| decode_xml_entities(&run))
                .collect::<Vec<String>>()
                .join(""),
            "b" => {
                let flag = extract_first_tag_text(inner, "v").unwrap_or_default();
                if flag.trim() == "1" {
                    "TRUE".to_string()
                } else {
                    "FALSE".to_string()
                }
            }
            _ => extract_all_tag_text(inner, "v")
                .into_iter()
                .map(|run| decode_xml_entities(&run))
                .collect::<Vec<String>>()
                .join(" "),
        };
        values.push(value);
        rest = &cell[close + "</c>".len()..];
    }
    values
}

/* -------------------------------- EML ----------------------------- */

fn eml_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let bytes = read_file_bytes_limited(path, relative_path)?;
    let mail = mailparse::parse_mail(&bytes)
        .map_err(|error| format!("could not parse EML {relative_path}: {error}"))?;

    let mut output = String::new();
    for (key, label) in [
        ("subject", "Subject"),
        ("from", "From"),
        ("to", "To"),
        ("date", "Date"),
    ] {
        if let Some(value) = mail_header_value(&mail, key) {
            let value = value.trim();
            if !value.is_empty() {
                output.push_str(label);
                output.push_str(": ");
                output.push_str(value);
                output.push('\n');
            }
        }
    }

    let body = mail_body_text(&mail);
    let body = body.trim();
    if !body.is_empty() {
        output.push('\n');
        output.push_str(body);
    }
    Ok(output)
}

fn mail_header_value(mail: &mailparse::ParsedMail<'_>, key: &str) -> Option<String> {
    mail.headers
        .iter()
        .find(|header| header.get_key().eq_ignore_ascii_case(key))
        .map(|header| header.get_value())
}

/// Prefer the plain-text body; fall back to the stripped HTML alternative.
fn mail_body_text(mail: &mailparse::ParsedMail<'_>) -> String {
    let mut plain = String::new();
    let mut html = String::new();
    collect_mail_bodies(mail, &mut plain, &mut html);
    if !plain.trim().is_empty() {
        plain
    } else {
        strip_html(&html)
    }
}

fn collect_mail_bodies(
    mail: &mailparse::ParsedMail<'_>,
    plain: &mut String,
    html: &mut String,
) {
    if mail.subparts.is_empty() {
        let mime = mail.ctype.mimetype.to_ascii_lowercase();
        match mime.as_str() {
            "text/plain" => {
                if let Ok(body) = mail.get_body() {
                    plain.push_str(&body);
                    plain.push('\n');
                }
            }
            "text/html" => {
                if let Ok(body) = mail.get_body() {
                    html.push_str(&body);
                    html.push('\n');
                }
            }
            _ => {}
        }
        return;
    }
    for part in &mail.subparts {
        collect_mail_bodies(part, plain, html);
    }
}

/* ------------------------------ HTML/RTF -------------------------- */

fn html_script_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?is)<script\b[^>]*>.*?</script>").expect("static html script regex")
    })
}

fn html_style_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?is)<style\b[^>]*>.*?</style>").expect("static html style regex")
    })
}

fn html_comment_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX
        .get_or_init(|| Regex::new(r"(?is)<!--.*?-->").expect("static html comment regex"))
}

fn html_break_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(
            r"(?is)<\s*/?\s*(?:br|p|div|li|tr|h[1-6]|table|section|article|header|footer|blockquote)\b[^>]*>",
        )
        .expect("static html break regex")
    })
}

fn html_tag_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"(?is)<[^>]*>").expect("static html tag regex"))
}

fn html_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let raw = read_text_lossy_capped(path, relative_path)?;
    Ok(strip_html(&raw))
}

/// Strip scripts/styles/comments/tags and decode entities into readable lines.
fn strip_html(html: &str) -> String {
    let without_scripts = html_script_regex().replace_all(html, "\n");
    let without_styles = html_style_regex().replace_all(&without_scripts, "\n");
    let without_comments = html_comment_regex().replace_all(&without_styles, "\n");
    let with_breaks = html_break_regex().replace_all(&without_comments, "\n");
    let without_tags = html_tag_regex().replace_all(&with_breaks, " ");
    let decoded = decode_xml_entities(&without_tags);
    collapse_lines(&decoded)
}

fn rtf_text(path: &Path, relative_path: &str) -> Result<String, String> {
    let raw = read_text_lossy_capped(path, relative_path)?;
    Ok(decode_rtf(&raw))
}

/// Tolerant RTF de-encoder: drops formatting groups, keeps text, honors `\par`,
/// `\tab`, Unicode `\uN`, symbols and `\'hh` escapes.
fn decode_rtf(source: &str) -> String {
    let stripped = strip_rtf_destinations(source);
    let bytes = stripped.as_bytes();
    let mut output = String::new();
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => {
                index += 1;
                if index >= bytes.len() {
                    break;
                }
                match bytes[index] {
                    b'\\' | b'{' | b'}' => {
                        output.push(bytes[index] as char);
                        index += 1;
                    }
                    b'\'' => {
                        if index + 2 < bytes.len() {
                            if let Ok(hex) = std::str::from_utf8(&bytes[index + 1..index + 3]) {
                                if let Ok(value) = u8::from_str_radix(hex, 16) {
                                    output.push(value as char);
                                    index += 3;
                                    continue;
                                }
                            }
                        }
                        index += 1;
                    }
                    b'\n' | b'\r' => {
                        output.push('\n');
                        index += 1;
                    }
                    b'*' => index += 1,
                    _ if bytes[index].is_ascii_alphabetic() => {
                        let word_start = index;
                        while index < bytes.len() && bytes[index].is_ascii_alphabetic() {
                            index += 1;
                        }
                        let word =
                            std::str::from_utf8(&bytes[word_start..index]).unwrap_or_default();
                        let parameter = parse_rtf_parameter(bytes, &mut index);
                        // A single delimiting space is part of the control word.
                        if index < bytes.len() && bytes[index] == b' ' {
                            index += 1;
                        }
                        match word {
                            "par" | "line" | "sect" | "page" => output.push('\n'),
                            "tab" => output.push('\t'),
                            "emdash" => output.push('\u{2014}'),
                            "endash" => output.push('\u{2013}'),
                            "lquote" => output.push('\u{2018}'),
                            "rquote" => output.push('\u{2019}'),
                            "ldblquote" => output.push('\u{201C}'),
                            "rdblquote" => output.push('\u{201D}'),
                            "bullet" => output.push('\u{2022}'),
                            "emspace" | "enspace" | "qmspace" => output.push(' '),
                            "u" => {
                                let mut code = parameter.unwrap_or_default();
                                if code < 0 {
                                    code += 65_536;
                                }
                                if let Ok(code) = u32::try_from(code) {
                                    if let Some(character) = char::from_u32(code) {
                                        output.push(character);
                                    }
                                }
                                // Fallback ANSI character (plus optional space).
                                if index < bytes.len()
                                    && bytes[index] != b'\\'
                                    && bytes[index] != b'{'
                                    && bytes[index] != b'}'
                                {
                                    index += 1;
                                }
                                if index < bytes.len() && bytes[index] == b' ' {
                                    index += 1;
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => index += 1,
                }
            }
            b'{' | b'}' => index += 1,
            _ => {
                let start = index;
                while index < bytes.len()
                    && bytes[index] != b'\\'
                    && bytes[index] != b'{'
                    && bytes[index] != b'}'
                {
                    index += 1;
                }
                output.push_str(&String::from_utf8_lossy(&bytes[start..index]));
            }
        }
    }
    collapse_lines(&output)
}

fn parse_rtf_parameter(bytes: &[u8], index: &mut usize) -> Option<i32> {
    let mut position = *index;
    let negative = if position < bytes.len() && bytes[position] == b'-' {
        position += 1;
        true
    } else {
        false
    };
    let digit_start = position;
    while position < bytes.len() && bytes[position].is_ascii_digit() {
        position += 1;
    }
    if digit_start == position {
        return None;
    }
    let digits = std::str::from_utf8(&bytes[digit_start..position]).ok()?;
    let value: i32 = digits.parse().ok()?;
    *index = position;
    Some(if negative { -value } else { value })
}

/// Remove RTF groups that contain only formatting metadata (fonts, colors,
/// styles, embedded images, headers/footers, field instructions, ...).
fn strip_rtf_destinations(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut output: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'{' {
            if let Some((content_start, content_end, close)) = rtf_group_range(bytes, index) {
                let first_word = first_rtf_control_word(&source[content_start..content_end]);
                if is_rtf_dropped_destination(&first_word) {
                    index = close + 1;
                    continue;
                }
            }
            output.push(b'{');
            index += 1;
        } else if bytes[index] == b'}' {
            index += 1;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

/// `(content_start, content_end, closing_brace)` for the group at `open_index`.
fn rtf_group_range(bytes: &[u8], open_index: usize) -> Option<(usize, usize, usize)> {
    let mut depth = 0usize;
    let mut index = open_index;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => {
                index += 2; // Skip the escaped byte (handles \\, \{, \}).
                continue;
            }
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some((open_index + 1, index, index));
                }
            }
            _ => {}
        }
        index += 1;
    }
    None
}

fn first_rtf_control_word(content: &str) -> String {
    let mut rest = content.trim_start();
    while let Some(after_star) = rest.strip_prefix("\\*") {
        rest = after_star.trim_start();
    }
    let Some(after_backslash) = rest.strip_prefix('\\') else {
        return String::new();
    };
    let word: String = after_backslash
        .chars()
        .take_while(|character| character.is_ascii_alphabetic())
        .collect();
    word.to_ascii_lowercase()
}

fn is_rtf_dropped_destination(word: &str) -> bool {
    matches!(
        word,
        "fonttbl"
            | "colortbl"
            | "stylesheet"
            | "info"
            | "pict"
            | "header"
            | "headerl"
            | "headerr"
            | "footer"
            | "footerl"
            | "footerr"
            | "footnote"
            | "field"
            | "fldinst"
            | "listtable"
            | "listoverridetable"
            | "rsidtbl"
            | "generator"
            | "xmlnstbl"
            | "object"
            | "themedata"
            | "datastore"
            | "latentstyles"
            | "listtext"
            | "pntext"
            | "shpinst"
            | "shp"
            | "nonshppict"
    )
}

/* ------------------------------------------------------------------ */
/* Bulk text extraction / OCR                                          */
/* ------------------------------------------------------------------ */

/// Parse the `files_json` argument shared by the batch commands.
///
/// Accepts either `["a.pdf", "sub/b.txt"]` or a serialized library list such as
/// `[{"relativePath": "a.pdf", ...}]`. Duplicates are removed (first wins) and
/// order is preserved.
fn parse_files_json(files_json: &str) -> Result<Vec<String>, String> {
    let value: serde_json::Value = serde_json::from_str(files_json)
        .map_err(|error| format!("files list is not valid JSON: {error}"))?;
    let array = value
        .as_array()
        .ok_or_else(|| "files list must be a JSON array".to_string())?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut files: Vec<String> = Vec::with_capacity(array.len());
    for item in array {
        let relative_path = match item {
            serde_json::Value::String(path) => path.trim().to_string(),
            serde_json::Value::Object(object) => object
                .get("relativePath")
                .or_else(|| object.get("relative_path"))
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(str::to_string)
                .ok_or_else(|| "files entry is missing relativePath".to_string())?,
            _ => {
                return Err(
                    "files entries must be strings or objects with relativePath".to_string()
                )
            }
        };
        if !relative_path.is_empty() && seen.insert(relative_path.clone()) {
            files.push(relative_path);
        }
    }
    Ok(files)
}

fn is_text_bearing_type(file_type: &str) -> bool {
    matches!(
        file_type,
        "pdf" | "document" | "spreadsheet" | "email" | "html" | "text" | "transcript"
    )
}

fn is_image_type(file_type: &str) -> bool {
    file_type == "image"
}

/// Extract text from a list of relative paths and write `.lex_index` cache files.
///
/// `files_json` is a JSON array of relative-path strings or library-file-like
/// objects with `relativePath`. Text-bearing types are extracted; images, audio
/// and video are reported with `chars: 0` and no error (images belong to
/// [`ocr_images_batch`]). Files over 100 MB are skipped with a per-file error and
/// one broken file never fails the batch. With `overwrite: false` an
/// already-indexed file is left untouched and its existing character count is
/// reported.
pub fn extract_texts_batch_blocking(
    folder_path: String,
    files_json: String,
    overwrite: bool,
) -> Result<Vec<TextExtractResult>, String> {
    let root = directory_arg(&folder_path)?;
    let files = parse_files_json(&files_json)?;
    if files.len() > MAX_BATCH_FILES {
        return Err(format!(
            "too many files in one text-extraction batch (max {MAX_BATCH_FILES})"
        ));
    }
    Ok(files
        .into_iter()
        .map(|relative_path| extract_one_text(&root, &relative_path, overwrite))
        .collect())
}

#[tauri::command]
pub async fn extract_texts_batch(
    folder_path: String,
    files_json: String,
    overwrite: bool,
) -> Result<Vec<TextExtractResult>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        extract_texts_batch_blocking(folder_path, files_json, overwrite)
    })
    .await
    .map_err(|error| format!("text extraction task failed: {error}"))?
}

fn extract_one_text(root: &Path, relative_path: &str, overwrite: bool) -> TextExtractResult {
    let path = match safe_join_path(root, relative_path) {
        Ok(path) => path,
        Err(error) => return text_error(relative_path, error),
    };
    if !path.is_file() {
        return text_error(relative_path, format!("file not found: {relative_path}"));
    }
    let file_type = classify_file(&path);
    if !is_text_bearing_type(file_type) {
        // Images are OCR'd separately; audio/video/other have no text layer.
        return TextExtractResult {
            relative_path: relative_path.to_string(),
            chars: 0,
            error: None,
        };
    }
    if !overwrite {
        if let Ok(Some(existing)) = read_text_index(root, relative_path) {
            return TextExtractResult {
                relative_path: relative_path.to_string(),
                chars: existing.chars().count(),
                error: None,
            };
        }
    }
    match extract_document_text_checked(&path, relative_path) {
        Ok(text) => match write_text_index(root, relative_path, &text) {
            Ok(()) => TextExtractResult {
                relative_path: relative_path.to_string(),
                chars: text.chars().count(),
                error: None,
            },
            Err(error) => text_error(relative_path, error),
        },
        Err(error) => text_error(relative_path, error),
    }
}

fn text_error(relative_path: &str, error: String) -> TextExtractResult {
    TextExtractResult {
        relative_path: relative_path.to_string(),
        chars: 0,
        error: Some(error),
    }
}

/// OCR a list of image files with 4 worker threads and write `.lex_index` files.
///
/// Only image files are processed; every other entry is ignored (PDFs keep
/// their text layer and are handled by [`extract_texts_batch`]). `language` is
/// the requested OCR language (e.g. `"en-US"`); `None` uses the OS default. At
/// most 2000 images per call. Per-file failures (unsupported SVG/HEIC, corrupt
/// data, a panic inside the OCR engine) become result errors, never batch
/// failures.
pub fn ocr_images_batch_blocking(
    folder_path: String,
    files_json: String,
    language: Option<String>,
) -> Result<Vec<TextExtractResult>, String> {
    let root = directory_arg(&folder_path)?;
    let files = parse_files_json(&files_json)?;
    let images: Vec<String> = files
        .into_iter()
        .filter(|relative_path| is_image_type(classify_file(Path::new(relative_path))))
        .take(MAX_OCR_IMAGES)
        .collect();
    if images.is_empty() {
        return Ok(Vec::new());
    }

    let count = images.len();
    let queue: Mutex<VecDeque<(usize, String)>> =
        Mutex::new(images.into_iter().enumerate().collect());
    let results: Mutex<Vec<Option<TextExtractResult>>> = Mutex::new(vec![None; count]);
    let language = language.as_deref();

    std::thread::scope(|scope| {
        for _ in 0..OCR_THREADS.min(count) {
            scope.spawn(|| loop {
                let item = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                let Some((index, relative_path)) = item else {
                    break;
                };
                let result = ocr_one_image(&root, &relative_path, language);
                if let Ok(mut slots) = results.lock() {
                    if let Some(slot) = slots.get_mut(index) {
                        *slot = Some(result);
                    }
                }
            });
        }
    });

    let slots = results
        .into_inner()
        .map_err(|_| "OCR result state is poisoned".to_string())?;
    Ok(slots.into_iter().flatten().collect())
}


/// Async command wrapper: native OCR is CPU-heavy and must stay off the
/// webview/IPC thread (Windows WebView2 otherwise freezes while OCR runs).
#[tauri::command]
pub async fn ocr_images_batch(
    folder_path: String,
    files_json: String,
    language: Option<String>,
) -> Result<Vec<TextExtractResult>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ocr_images_batch_blocking(folder_path, files_json, language)
    })
    .await
    .map_err(|error| format!("OCR task failed: {error}"))?
}

fn ocr_one_image(root: &Path, relative_path: &str, language: Option<&str>) -> TextExtractResult {
    let path = match safe_join_path(root, relative_path) {
        Ok(path) => path,
        Err(error) => return text_error(relative_path, error),
    };
    if !path.is_file() {
        return text_error(relative_path, format!("file not found: {relative_path}"));
    }
    let bytes = match read_file_bytes_limited(&path, relative_path) {
        Ok(bytes) => bytes,
        Err(error) => return text_error(relative_path, error),
    };
    match std::panic::catch_unwind(AssertUnwindSafe(|| {
        crate::ocr::ocr_image_bytes(&bytes, language)
    })) {
        Ok(Ok(text)) => {
            let text = text.trim().to_string();
            match write_text_index(root, relative_path, &text) {
                Ok(()) => TextExtractResult {
                    relative_path: relative_path.to_string(),
                    chars: text.chars().count(),
                    error: None,
                },
                Err(error) => text_error(relative_path, error),
            }
        }
        Ok(Err(error)) => text_error(relative_path, error),
        Err(_) => text_error(
            relative_path,
            "OCR crashed on this image (unsupported or corrupt file)".to_string(),
        ),
    }
}

/* ------------------------------------------------------------------ */
/* Timeline draft seeds                                                */
/* ------------------------------------------------------------------ */

/// Build reviewable timeline drafts from the files in a case folder.
///
/// By default only evidence types are included (PDF, image, video, audio,
/// document, spreadsheet, email, text, HTML) and web-page noise is skipped
/// (`.css/.js/.json/.xml/.php/.zip/.exe/.msi/.lnk/.ico`, `_files/` asset
/// directories, and `___*` / `__*Error*` text logs). `include_all` brings in
/// every non-hidden file instead.
///
/// Dates come from the file name (ISO `2025-08-27`, compact `20250827` and
/// `20251107212501`, `8-27-25`, `August 27, 2025`, `27 August 2025`) and
/// otherwise from the file's modified time. Titles strip a leading date,
/// replace `_`/`-`/`.` separators with spaces and capitalize the first letter.
/// Seeds are sorted by date, then title, and numbered `"1".."n"`.
#[tauri::command]
pub fn build_timeline_drafts(
    folder_path: String,
    files_json: String,
    include_all: bool,
) -> Result<Vec<TimelineSeed>, String> {
    let root = directory_arg(&folder_path)?;
    let files = parse_files_json(&files_json)?;

    let mut seeds: Vec<TimelineSeed> = Vec::new();
    for relative_path in files {
        if seeds.len() >= MAX_TIMELINE_DRAFTS {
            break;
        }
        if has_hidden_component(&relative_path) {
            continue;
        }
        let path = match safe_join_path(&root, &relative_path) {
            Ok(path) => path,
            Err(_) => continue,
        };
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if !metadata.is_file() {
            continue;
        }
        let file_name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| relative_path.clone());
        let file_type = classify_file(&path);
        if !include_all
            && (!is_default_draft_type(file_type) || is_web_noise(&relative_path, &file_name))
        {
            continue;
        }

        let modified = modified_ms(&metadata);
        let date = date_from_filename(&file_name)
            .unwrap_or_else(|| date_from_modified(modified));
        let title = humanize_title(&file_name);
        seeds.push(TimelineSeed {
            relative_path,
            file_name,
            file_type: file_type.to_string(),
            date,
            title,
            exhibit_number: String::new(),
            modified_ms: modified,
        });
    }

    seeds.sort_by(|left, right| {
        left.date
            .cmp(&right.date)
            .then_with(|| left.title.to_lowercase().cmp(&right.title.to_lowercase()))
            .then_with(|| {
                left.file_name
                    .to_lowercase()
                    .cmp(&right.file_name.to_lowercase())
            })
    });
    for (index, seed) in seeds.iter_mut().enumerate() {
        seed.exhibit_number = (index + 1).to_string();
    }
    Ok(seeds)
}

fn modified_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn has_hidden_component(relative_path: &str) -> bool {
    relative_path
        .split(|character| character == '/' || character == '\\')
        .any(|part| part.starts_with('.') && part != "." && part != "..")
}

fn is_default_draft_type(file_type: &str) -> bool {
    matches!(
        file_type,
        "pdf"
            | "image"
            | "video"
            | "audio"
            | "document"
            | "spreadsheet"
            | "email"
            | "text"
            | "html"
            | "transcript"
    )
}

/// Web-page save noise that clutters a chronology: styles/scripts/archives and
/// `name_files/` asset directories produced by "Save page as".
fn is_web_noise(relative_path: &str, file_name: &str) -> bool {
    let lower_path = relative_path.to_ascii_lowercase();
    if lower_path.contains("_files/") || lower_path.starts_with("_files/") {
        return true;
    }
    let lower_name = file_name.to_ascii_lowercase();
    let extension = extension_lowercase(Path::new(file_name));
    if WEB_NOISE_EXTENSIONS.contains(&extension.as_str()) {
        return true;
    }
    if lower_name == ".ds_store" {
        return true;
    }
    // Bulk error logs from failed exports, e.g. `___All_Errors.txt`.
    if extension == "txt"
        && (lower_name.starts_with("___")
            || (lower_name.starts_with("__") && lower_name.contains("error")))
    {
        return true;
    }
    false
}

/* --------------------------- date parsing ------------------------- */

fn iso_date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"((?:19|20)\d{2})[-_.](\d{1,2})[-_.](\d{1,2})")
            .expect("static ISO date regex")
    })
}

fn month_first_date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<month>{MONTH_NAME_PATTERN})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static month-first date regex")
    })
}

fn day_first_date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?\s+(?P<month>{MONTH_NAME_PATTERN})\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static day-first date regex")
    })
}

fn short_date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(
            r"(?:^|[^0-9])(?P<month>\d{1,2})[-_/](?P<day>\d{1,2})[-_/](?P<year>\d{2,4})(?:[^0-9]|$)",
        )
        .expect("static short date regex")
    })
}

fn leading_iso_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?i)^(?:19|20)\d{2}[-_.]\d{1,2}[-_.]\d{1,2}[\s._,;-]*")
            .expect("static leading ISO regex")
    })
}

fn leading_digit_run_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\d{8,14}[\s._,;-]*").expect("static leading digit-run regex")
    })
}

fn leading_short_numeric_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[0-9]{1,2}[-_/][0-9]{1,2}[-_/][0-9]{2,4}[\s._,;-]*")
            .expect("static leading short-date regex")
    })
}

fn leading_month_first_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)^{MONTH_NAME_PATTERN}\.?\s+\d{{1,2}}(?:st|nd|rd|th)?\.?,?\s+(?:19|20)\d{{2}}[\s._,;-]*"
        );
        Regex::new(&pattern).expect("static leading month-first regex")
    })
}

fn leading_day_first_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)^\d{{1,2}}(?:st|nd|rd|th)?\.?\s+{MONTH_NAME_PATTERN}\.?,?\s+(?:19|20)\d{{2}}[\s._,;-]*"
        );
        Regex::new(&pattern).expect("static leading day-first regex")
    })
}

/// Extract a `YYYY-MM-DD` date from a file name, if one is present.
fn date_from_filename(file_name: &str) -> Option<String> {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(file_name);
    if let Some(date) = date_from_iso_name(stem) {
        return Some(date);
    }
    if let Some(date) = date_from_month_name(stem) {
        return Some(date);
    }
    if let Some(date) = date_from_digit_run(stem) {
        return Some(date);
    }
    date_from_short_numeric(stem)
}

fn date_from_iso_name(stem: &str) -> Option<String> {
    let captures = iso_date_regex().captures(stem)?;
    let year = parse_capture_number(&captures, 1)?;
    let month = parse_capture_number(&captures, 2)?;
    let day = parse_capture_number(&captures, 3)?;
    make_iso_date(year, month, day)
}

fn date_from_month_name(stem: &str) -> Option<String> {
    if let Some(captures) = month_first_date_regex().captures(stem) {
        let month = month_number(captures.name("month")?.as_str())?;
        let day = parse_named_capture_number(&captures, "day")?;
        let year = parse_named_capture_number(&captures, "year")?;
        return make_iso_date(year, month, day);
    }
    let captures = day_first_date_regex().captures(stem)?;
    let month = month_number(captures.name("month")?.as_str())?;
    let day = parse_named_capture_number(&captures, "day")?;
    let year = parse_named_capture_number(&captures, "year")?;
    make_iso_date(year, month, day)
}

/// Compact dates such as `20250827`, `20251107_...` or `20251107212501_001`.
fn date_from_digit_run(stem: &str) -> Option<String> {
    let bytes = stem.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        let run = std::str::from_utf8(&bytes[start..index]).ok()?;
        if run.len() >= 8 {
            let year: u32 = run.get(0..4)?.parse().ok()?;
            let month: u32 = run.get(4..6)?.parse().ok()?;
            let day: u32 = run.get(6..8)?.parse().ok()?;
            if let Some(date) = make_iso_date(year, month, day) {
                return Some(date);
            }
        }
    }
    None
}

fn date_from_short_numeric(stem: &str) -> Option<String> {
    let captures = short_date_regex().captures(stem)?;
    let month = parse_named_capture_number(&captures, "month")?;
    let day = parse_named_capture_number(&captures, "day")?;
    let year = normalize_year(parse_named_capture_number(&captures, "year")?);
    make_iso_date(year, month, day)
}

fn parse_capture_number(captures: &regex::Captures<'_>, index: usize) -> Option<u32> {
    captures.get(index)?.as_str().parse().ok()
}

fn parse_named_capture_number(captures: &regex::Captures<'_>, name: &str) -> Option<u32> {
    captures.name(name)?.as_str().parse().ok()
}

fn normalize_year(year: u32) -> u32 {
    if year < 100 {
        if year < 70 {
            year + 2000
        } else {
            year + 1900
        }
    } else {
        year
    }
}

fn month_number(name: &str) -> Option<u32> {
    let lower = name.to_ascii_lowercase();
    let month = if lower.starts_with("jan") {
        1
    } else if lower.starts_with("feb") {
        2
    } else if lower.starts_with("mar") {
        3
    } else if lower.starts_with("apr") {
        4
    } else if lower.starts_with("may") {
        5
    } else if lower.starts_with("jun") {
        6
    } else if lower.starts_with("jul") {
        7
    } else if lower.starts_with("aug") {
        8
    } else if lower.starts_with("sep") {
        9
    } else if lower.starts_with("oct") {
        10
    } else if lower.starts_with("nov") {
        11
    } else if lower.starts_with("dec") {
        12
    } else {
        return None;
    };
    Some(month)
}

/// Validate and format a calendar date (`YYYY-MM-DD`); reject impossible dates.
fn make_iso_date(year: u32, month: u32, day: u32) -> Option<String> {
    if !(1900..=2199).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    chrono::NaiveDate::from_ymd_opt(year as i32, month, day)?;
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

/// Local calendar date of a file's modified timestamp.
fn date_from_modified(millis: u64) -> String {
    match UNIX_EPOCH.checked_add(std::time::Duration::from_millis(millis)) {
        Some(time) => {
            let utc = chrono::DateTime::<chrono::Utc>::from(time);
            utc.with_timezone(&chrono::Local)
                .format("%Y-%m-%d")
                .to_string()
        }
        None => "1970-01-01".to_string(),
    }
}

/* --------------------------- title cleanup ------------------------ */

/// Strip one leading date token (`2025-08-27`, `20250827`, `8-27-25`,
/// `August 27, 2025`, `27 August 2025`) from a file stem.
fn strip_leading_date(stem: &str) -> String {
    let trimmed = stem.trim_start();
    for regex in [
        leading_month_first_regex(),
        leading_day_first_regex(),
        leading_iso_regex(),
        leading_digit_run_regex(),
        leading_short_numeric_regex(),
    ] {
        if let Some(matched) = regex.find(trimmed) {
            if matched.start() == 0 && matched.end() > 0 {
                return trimmed[matched.end()..].trim_start().to_string();
            }
        }
    }
    trimmed.to_string()
}

/// Humanize a file name into a timeline title.
fn humanize_title(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(file_name);
    let without_date = strip_leading_date(stem);
    let mut cleaned = String::with_capacity(without_date.len());
    for character in without_date.chars() {
        match character {
            '_' | '-' | '.' => cleaned.push(' '),
            _ => cleaned.push(character),
        }
    }
    let collapsed = cleaned.split_whitespace().collect::<Vec<&str>>().join(" ");
    let trimmed = collapsed
        .trim_matches(|character: char| {
            character == ' ' || character == ',' || character == ';' || character == '-'
        })
        .to_string();
    let base = if trimmed.is_empty() {
        file_name
    } else {
        trimmed.as_str()
    };
    truncate_chars(&capitalize_first(base), MAX_TITLE_CHARS).to_string()
}

fn capitalize_first(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut done = false;
    for character in text.chars() {
        if !done && character.is_alphabetic() {
            output.extend(character.to_uppercase());
            done = true;
        } else {
            output.push(character);
        }
    }
    output
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/// Validate that `folder_path` points at an existing directory.
pub(crate) fn directory_arg(folder_path: &str) -> Result<PathBuf, String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Err("folder path is empty".to_string());
    }
    let root = PathBuf::from(trimmed);
    if !root.is_dir() {
        return Err(format!(
            "folder does not exist or is not a directory: {}",
            root.display()
        ));
    }
    Ok(root)
}

/// Join a user-supplied relative path onto `root` without allowing traversal.
///
/// Absolute paths, drive/UNC prefixes and any `..` component are rejected; `.`
/// components are ignored. Returns the joined path.
pub(crate) fn safe_join_path(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    if relative_path.trim().is_empty() {
        return Err("relative path is empty".to_string());
    }
    if relative_path.contains('\0') {
        return Err("relative path is invalid".to_string());
    }
    let candidate = Path::new(relative_path);
    if candidate.is_absolute() {
        return Err(format!("relative path must not be absolute: {relative_path}"));
    }
    let mut safe = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => safe.push(part),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!(
                    "relative path must not contain '..': {relative_path}"
                ))
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "relative path must be relative: {relative_path}"
                ))
            }
        }
    }
    if safe.as_os_str().is_empty() {
        return Err("relative path is empty".to_string());
    }
    Ok(root.join(safe))
}

/// Write `bytes` atomically: temp sibling file first, then rename over target.
///
/// The temp file is hidden (leading `.`) so a crash cannot leave a stray
/// non-hidden entry that a later scan would pick up.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "destination has no parent directory".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("could not create directory {}: {error}", parent.display()))?;

    let temp = temp_sibling(path);
    fs::write(&temp, bytes)
        .map_err(|error| format!("could not write {}: {error}", temp.display()))?;

    // Windows refuses to rename over an existing file.
    #[cfg(windows)]
    {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
    }

    fs::rename(&temp, path).map_err(|error| {
        let _ = fs::remove_file(&temp);
        format!("could not finalize {}: {error}", path.display())
    })
}

/// Unique hidden sibling path used by [`write_atomic`].
fn temp_sibling(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "tmp".to_string());
    path.with_file_name(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ))
}

/// Truncate to at most `max_chars` characters without splitting UTF-8.
fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => &text[..byte_index],
        None => text,
    }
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
            "lexchrono-library-{}-{}-{}",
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

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{:x}", hasher.finalize())
    }

    /* ------------------------------ scan --------------------------- */

    #[test]
    fn scan_hashes_classifies_and_detects_duplicates() {
        let dir = scratch_dir("scan");
        write_file(&dir, "a.pdf", b"alpha");
        write_file(&dir, "b.png", b"bravo");
        write_file(&dir, "notes.txt", b"charlie");
        write_file(&dir, "movie.mp4", b"delta");
        write_file(&dir, "data.bin", b"echo");
        write_file(&dir, "sub/copy.pdf", b"alpha");
        write_file(&dir, "sub/deep/photo.JPG", b"bravo");
        write_file(&dir, "timeline.lex.json", br#"{"version":"1.2"}"#);
        write_file(&dir, ".lex_history/snapshot.pdf", b"hidden");
        write_file(&dir, ".lex_index/cached.txt", b"hidden");
        write_file(&dir, "node_modules/pkg/evil.png", b"dependency");
        fs::create_dir_all(dir.join(".lex_presence")).expect("presence dir");

        let folder = dir.to_string_lossy().into_owned();
        let files = scan_library_blocking(folder.clone(), true).expect("scan");
        let paths: Vec<&str> = files.iter().map(|file| file.relative_path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "a.pdf",
                "b.png",
                "data.bin",
                "movie.mp4",
                "notes.txt",
                "sub/copy.pdf",
                "sub/deep/photo.JPG",
            ],
            "sorted, hidden/node_modules/timeline skipped"
        );

        let pdf = &files[0];
        assert_eq!(pdf.file_name, "a.pdf");
        assert_eq!(pdf.file_type, "pdf");
        assert_eq!(pdf.size_bytes, 5);
        assert_eq!(pdf.sha256, sha256_hex(b"alpha"));
        assert!(pdf.modified_ms > 0, "modified timestamp reported");
        assert_eq!(pdf.duplicate_of, None);

        let types: HashMap<&str, &str> = files
            .iter()
            .map(|file| (file.relative_path.as_str(), file.file_type.as_str()))
            .collect();
        assert_eq!(types["b.png"], "image");
        assert_eq!(types["notes.txt"], "text", "txt maps to text in the v2 type union");
        assert_eq!(types["movie.mp4"], "video");
        assert_eq!(types["data.bin"], "other");
        assert_eq!(types["sub/deep/photo.JPG"], "image");

        let copy = files
            .iter()
            .find(|file| file.relative_path == "sub/copy.pdf")
            .expect("copy present");
        assert_eq!(copy.duplicate_of.as_deref(), Some("a.pdf"));
        let photo = files
            .iter()
            .find(|file| file.relative_path == "sub/deep/photo.JPG")
            .expect("photo present");
        assert_eq!(photo.duplicate_of.as_deref(), Some("b.png"));

        // Root-only scan: no subfolder entries.
        let root_only = scan_library_blocking(folder, false).expect("flat scan");
        let root_paths: Vec<&str> = root_only
            .iter()
            .map(|file| file.relative_path.as_str())
            .collect();
        assert_eq!(
            root_paths,
            vec!["a.pdf", "b.png", "data.bin", "movie.mp4", "notes.txt"]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_rejects_missing_folder() {
        let dir = scratch_dir("missing").join("does-not-exist");
        let error = scan_library_blocking(dir.to_string_lossy().into_owned(), true)
            .expect_err("missing folder must error");
        assert!(error.contains("not a directory"), "unexpected error: {error}");
    }

    /* ------------------------- text index -------------------------- */

    #[test]
    fn text_index_round_trips_and_searches() {
        let dir = scratch_dir("index");
        write_file(&dir, "exhibits/a.pdf", b"%PDF-fake");
        let folder = dir.to_string_lossy().into_owned();

        assert_eq!(
            load_text_index(folder.clone(), "exhibits/a.pdf".to_string()).expect("empty load"),
            None
        );

        // Long enough on both sides that the snippet has to be cropped twice.
        let preamble = "filler words before the interesting part ".repeat(4);
        let tail = "filler words after the interesting part ".repeat(4);
        let body = format!(
            "{preamble}The QUICK brown fox jumps over the lazy dog. \
             Later, the quick fox returns. Nothing else. {tail}"
        );
        save_text_index(
            folder.clone(),
            "exhibits/a.pdf".to_string(),
            body.clone(),
        )
        .expect("save index");
        let loaded = load_text_index(folder.clone(), "exhibits/a.pdf".to_string())
            .expect("load")
            .expect("indexed");
        assert_eq!(loaded, body);

        // Second document with more matches must rank first.
        save_text_index(
            folder.clone(),
            "exhibits/b.pdf".to_string(),
            "quick quick quick quick".to_string(),
        )
        .expect("save second index");

        let hits = search_library(folder.clone(), "quick".to_string(), 10).expect("search");
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].relative_path, "exhibits/b.pdf");
        assert_eq!(hits[0].score, 4);
        assert!(hits[0].snippet.contains("quick"));
        assert_eq!(hits[1].relative_path, "exhibits/a.pdf");
        assert_eq!(hits[1].score, 2);
        assert!(hits[1].snippet.contains("QUICK"), "original case preserved");
        assert!(hits[1].snippet.starts_with('…'), "leading context marked");
        assert!(hits[1].snippet.ends_with('…'), "trailing context marked");
        assert!(hits[1].snippet.chars().count() <= SEARCH_SNIPPET_CHARS + 2);

        // Case-insensitive query, limit clamp and empty query.
        assert_eq!(
            search_library(folder.clone(), "QUICK".to_string(), 10)
                .expect("case-insensitive search")
                .len(),
            2
        );
        assert_eq!(
            search_library(folder.clone(), "quick".to_string(), 0)
                .expect("limit clamp")
                .len(),
            1
        );
        assert!(search_library(folder.clone(), "   ".to_string(), 10)
            .expect("empty query")
            .is_empty());
        assert!(search_library(folder.clone(), "absent".to_string(), 10)
            .expect("miss")
            .is_empty());

        // The index cache lives in `.lex_index` and is skipped by scans.
        assert!(dir.join(".lex_index").is_dir());
        let scanned = scan_library_blocking(folder, true).expect("scan with index");
        assert!(scanned
            .iter()
            .all(|file| !file.relative_path.starts_with(".lex_index")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_supports_multi_term_phrases_and_exclusions() {
        let dir = scratch_dir("advanced-search");
        let folder = dir.to_string_lossy().into_owned();
        save_text_index(folder.clone(), "a.txt".to_string(), "The quick brown fox jumped.".to_string()).unwrap();
        save_text_index(folder.clone(), "b.txt".to_string(), "Quick zebra crossing.".to_string()).unwrap();
        save_text_index(folder.clone(), "c.txt".to_string(), "A brown zebra.".to_string()).unwrap();

        let both = search_library(folder.clone(), "quick brown".to_string(), 10).unwrap();
        assert_eq!(both.len(), 1);
        assert_eq!(both[0].relative_path, "a.txt");

        let phrase = search_library(folder.clone(), "\"brown fox\"".to_string(), 10).unwrap();
        assert_eq!(phrase.len(), 1);
        assert_eq!(phrase[0].relative_path, "a.txt");

        let excluded = search_library(folder.clone(), "quick -zebra".to_string(), 10).unwrap();
        assert_eq!(excluded.len(), 1);
        assert_eq!(excluded[0].relative_path, "a.txt");

        let zebra = search_library(folder.clone(), "zebra".to_string(), 10).unwrap();
        assert_eq!(zebra.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn text_index_rejects_unsafe_paths() {
        let dir = scratch_dir("index-safe");
        let folder = dir.to_string_lossy().into_owned();

        for relative in ["../escape.txt", "/etc/passwd", "a/../../b.txt", ""] {
            assert!(
                save_text_index(folder.clone(), relative.to_string(), "text".to_string()).is_err(),
                "must reject {relative:?}"
            );
            assert!(
                load_text_index(folder.clone(), relative.to_string()).is_err(),
                "must reject {relative:?}"
            );
        }
        assert!(save_text_index(
            folder,
            "line\nbreak.txt".to_string(),
            "text".to_string()
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    /* ------------------------- PDF extraction ---------------------- */

    #[test]
    fn extract_pdf_text_errors_on_invalid_input() {
        let dir = scratch_dir("pdf");
        write_file(&dir, "not-a-pdf.pdf", b"definitely not a pdf");
        write_file(&dir, "notes.txt", b"plain text");
        let folder = dir.to_string_lossy().into_owned();

        assert!(extract_pdf_text(folder.clone(), "not-a-pdf.pdf".to_string()).is_err());
        assert!(extract_pdf_text(folder.clone(), "missing.pdf".to_string()).is_err());
        assert!(extract_pdf_text(folder.clone(), "notes.txt".to_string()).is_err());
        assert!(extract_pdf_text(folder.clone(), "../etc/passwd".to_string()).is_err());
        assert!(extract_pdf_text(folder, "/etc/passwd".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    /* ---------------------- library index IO ----------------------- */

    #[test]
    fn library_index_round_trips_and_defaults() {
        let dir = scratch_dir("libindex");
        let folder = dir.to_string_lossy().into_owned();

        let empty = load_library_index(folder.clone()).expect("default index");
        let parsed: serde_json::Value = serde_json::from_str(&empty).expect("valid default");
        assert_eq!(parsed["version"], "1.0");
        assert!(parsed["files"].as_array().expect("files array").is_empty());

        let document = r#"{"version":"1.0","files":[{"relativePath":"a.pdf"}]}"#;
        save_library_index(folder.clone(), document.to_string()).expect("save index");
        assert_eq!(
            load_library_index(folder.clone()).expect("load index"),
            document
        );
        assert!(!dir.join(format!("{LIBRARY_INDEX_FILE}.tmp")).exists());
        assert!(
            !dir.join(format!(".{LIBRARY_INDEX_FILE}")).exists(),
            "hidden temp file cleaned up"
        );

        assert!(save_library_index(folder.clone(), "not json".to_string()).is_err());
        assert!(save_library_index(folder.clone(), "[1,2,3]".to_string()).is_err());

        // A corrupt persisted file degrades to the empty document.
        fs::write(dir.join(LIBRARY_INDEX_FILE), b"{ broken").expect("write corrupt");
        let recovered = load_library_index(folder).expect("corrupt index recovers");
        assert_eq!(recovered, EMPTY_LIBRARY_INDEX);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_join_rejects_traversal() {
        let root = PathBuf::from("/tmp/lexchrono-safe-join");
        assert!(safe_join_path(&root, "a/b.pdf").is_ok());
        assert_eq!(
            safe_join_path(&root, "a/b.pdf").expect("join"),
            root.join("a").join("b.pdf")
        );
        assert!(safe_join_path(&root, "../x.pdf").is_err());
        assert!(safe_join_path(&root, "/abs/x.pdf").is_err());
        assert!(safe_join_path(&root, "").is_err());
        assert!(safe_join_path(&root, "./x.pdf").is_ok());
        #[cfg(windows)]
        assert!(safe_join_path(&root, "C:\\Windows\\x.pdf").is_err());
    }

    /* ---------------------- real-world file types ------------------ */

    #[test]
    fn classifies_real_world_evidence_types() {
        for (name, expected) in [
            ("scan.pdf", "pdf"),
            ("photo.JPG", "image"),
            ("diagram.svg", "image"),
            ("phone.heic", "image"),
            ("clip.mov", "video"),
            ("interview.m4a", "audio"),
            ("call.mp3", "audio"),
            ("notes.docx", "document"),
            ("legacy.doc", "document"),
            ("letter.rtf", "document"),
            ("budget.xlsx", "spreadsheet"),
            ("legacy.xls", "spreadsheet"),
            ("message.eml", "email"),
            ("outlook.msg", "email"),
            ("summary.md", "text"),
            ("data.csv", "text"),
            ("notes.txt", "text"),
            ("page.html", "html"),
            ("archive.zip", "other"),
            ("___All_Errors.txt", "text"),
            ("no-extension", "other"),
        ] {
            assert_eq!(classify_file(Path::new(name)), expected, "{name}");
        }
    }

    /* ------------------- document text extraction ------------------ */

    /// Build a minimal DOCX/XLSX/ODT-style ZIP fixture using stored entries.
    fn write_zip_fixture(path: &Path, entries: &[(&str, &str)]) {
        use std::io::Write;
        let file = File::create(path).expect("create zip fixture");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, content) in entries {
            writer.start_file(*name, options).expect("zip start file");
            writer.write_all(content.as_bytes()).expect("zip write");
        }
        writer.finish().expect("zip finish");
    }

    #[test]
    fn extracts_docx_xlsx_and_odt_text_from_zip_fixtures() {
        let dir = scratch_dir("office");
        let folder = dir.to_string_lossy().into_owned();

        write_zip_fixture(
            &dir.join("memo.docx"),
            &[
                ("[Content_Types].xml", "<Types/>"),
                (
                    "word/document.xml",
                    r#"<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t><w:t xml:space="preserve"> paragraph.</w:t></w:r></w:p><w:p/></w:body></w:document>"#,
                ),
            ],
        );
        let docx = extract_document_text(folder.clone(), "memo.docx".to_string())
            .expect("docx text");
        assert!(docx.contains("Hello & welcome"), "docx was: {docx}");
        assert!(docx.contains("Second paragraph."), "docx was: {docx}");
        assert!(docx.lines().count() >= 2);

        // The first sheet is defined by workbook order (rId1 -> sheet2.xml),
        // not by file name, and shared strings are resolved.
        write_zip_fixture(
            &dir.join("budget.xlsx"),
            &[
                (
                    "xl/workbook.xml",
                    r#"<workbook xmlns:r="r"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Target="worksheets/sheet1.xml"/></Relationships>"#,
                ),
                (
                    "xl/sharedStrings.xml",
                    r#"<sst><si><t>Item</t></si><si><t>Amount</t></si><si><t>Rent</t></si></sst>"#,
                ),
                (
                    "xl/worksheets/sheet2.xml",
                    r#"<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1250</v></c></row><row r="9"/></sheetData></worksheet>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    r#"<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row></sheetData></worksheet>"#,
                ),
            ],
        );
        let xlsx = extract_document_text(folder.clone(), "budget.xlsx".to_string())
            .expect("xlsx text");
        assert!(xlsx.contains("Item\tAmount"), "xlsx was: {xlsx}");
        assert!(xlsx.contains("Rent\t1250"), "xlsx was: {xlsx}");

        write_zip_fixture(
            &dir.join("letter.odt"),
            &[(
                "content.xml",
                r#"<office><body><text:p>First ODT paragraph.</text:p><text:p>Second ODT paragraph.</text:p></body></office>"#,
            )],
        );
        let odt =
            extract_document_text(folder.clone(), "letter.odt".to_string()).expect("odt text");
        assert!(odt.contains("First ODT paragraph."));
        assert!(odt.contains("Second ODT paragraph."));

        // Malformed ZIP containers become clear errors, never panics.
        fs::write(dir.join("broken.docx"), b"not a zip at all").expect("write broken docx");
        assert!(extract_document_text(folder, "broken.docx".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_eml_headers_body_and_html_fallback() {
        let dir = scratch_dir("eml");
        let folder = dir.to_string_lossy().into_owned();

        let eml = concat!(
            "From: Jane Doe <jane@example.com>\r\n",
            "To: Bob <bob@example.com>\r\n",
            "Subject: Hearing notes\r\n",
            "Date: Wed, 27 Aug 2025 10:00:00 -0700\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/alternative; boundary=\"BOUND\"\r\n",
            "\r\n",
            "--BOUND\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "Content-Transfer-Encoding: quoted-printable\r\n",
            "\r\n",
            "Hello =E2=80=94 see the attached notes.\r\n",
            "--BOUND\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<html><body><p>HTML <b>body</b></p><script>bad()</script></body></html>\r\n",
            "--BOUND--\r\n",
        );
        write_file(&dir, "email.eml", eml.as_bytes());
        let text =
            extract_document_text(folder.clone(), "email.eml".to_string()).expect("eml text");
        assert!(text.contains("Subject: Hearing notes"), "eml was: {text}");
        assert!(text.contains("From: Jane Doe"));
        assert!(text.contains("Date: Wed, 27 Aug 2025"));
        assert!(text.contains("Hello — see the attached notes."));
        assert!(!text.contains("bad()"), "plain body wins over HTML: {text}");

        // HTML-only message: fall back to the stripped HTML alternative.
        let html_only = concat!(
            "From: jane@example.com\r\n",
            "Subject: HTML only\r\n",
            "Content-Type: text/html; charset=utf-8\r\n\r\n",
            "<html><body><p>Only <b>HTML</b> here</p></body></html>\r\n",
        );
        write_file(&dir, "html-only.eml", html_only.as_bytes());
        let text = extract_document_text(folder, "html-only.eml".to_string())
            .expect("html-only eml");
        assert!(text.contains("Only HTML here"), "eml was: {text}");
        assert!(!text.contains("<b>"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strips_html_and_decodes_simple_rtf() {
        let dir = scratch_dir("markup");
        let folder = dir.to_string_lossy().into_owned();

        let html = "<!doctype html><html><head><style>.x{color:red}</style>\
                    <script>alert('x')</script></head><body><h1>Title</h1>\
                    <p>Hello &amp; welcome</p><p>Line two</p></body></html>";
        write_file(&dir, "page.html", html.as_bytes());
        let text =
            extract_document_text(folder.clone(), "page.html".to_string()).expect("html text");
        assert!(text.contains("Title"), "html was: {text}");
        assert!(text.contains("Hello & welcome"));
        assert!(text.contains("Line two"));
        assert!(!text.contains("alert('x')"));
        assert!(!text.contains("color:red"));

        let rtf = r"{\rtf1\ansi{\fonttbl{\f0 Arial;}}\f0 Hello \b bold\b0  world.\par Second line.}";
        write_file(&dir, "letter.rtf", rtf.as_bytes());
        let text = extract_document_text(folder, "letter.rtf".to_string()).expect("rtf text");
        assert!(text.contains("Hello bold world."), "rtf was: {text}");
        assert!(text.contains("Second line."), "rtf was: {text}");
        assert!(!text.contains("fonttbl"));
        assert!(!text.contains("Arial"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn document_text_errors_are_clear_and_paths_validated() {
        let dir = scratch_dir("doctext");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "legacy.doc", b"\xD0\xCF\x11\xE0");
        write_file(&dir, "broken.pdf", b"not a pdf");
        write_file(&dir, "notes.txt", b"plain notes");
        write_file(&dir, "clip.mp4", b"fake video");

        let error = extract_document_text(folder.clone(), "legacy.doc".to_string())
            .expect_err("legacy doc must error");
        assert_eq!(error, "Legacy .doc is not supported; convert to PDF or DOCX");
        assert!(extract_document_text(folder.clone(), "broken.pdf".to_string()).is_err());
        assert!(extract_document_text(folder.clone(), "../escape.txt".to_string()).is_err());
        assert!(extract_document_text(folder.clone(), "missing.txt".to_string()).is_err());
        assert_eq!(
            extract_document_text(folder.clone(), "notes.txt".to_string()).expect("plain text"),
            "plain notes"
        );
        // Media has no text layer: empty string, not an error.
        assert_eq!(
            extract_document_text(folder, "clip.mp4".to_string()).expect("media"),
            ""
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /* ----------------------- batch extraction ---------------------- */

    #[test]
    fn extract_texts_batch_writes_searchable_index_and_continues_on_errors() {
        let dir = scratch_dir("batch");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "evidence/notes.txt", b"The QUICK brown fox appears here.");
        write_file(
            &dir,
            "evidence/page.html",
            b"<html><body><p>Unique zebra phrase.</p></body></html>",
        );
        write_file(&dir, "evidence/broken.pdf", b"not a pdf");
        write_file(&dir, "evidence/clip.mp4", b"fake video");
        write_file(&dir, "evidence/photo.jpg", b"fake image");

        let files_json = serde_json::json!([
            "evidence/notes.txt",
            {"relativePath": "evidence/page.html", "fileName": "page.html", "fileType": "html"},
            "evidence/broken.pdf",
            "evidence/clip.mp4",
            "evidence/photo.jpg",
            "../escape.txt"
        ])
        .to_string();

        let results = extract_texts_batch_blocking(folder.clone(), files_json.clone(), true).expect("batch");
        assert_eq!(results.len(), 6, "one result per requested file");
        assert_eq!(results[0].relative_path, "evidence/notes.txt");
        assert!(results[0].error.is_none(), "{:?}", results[0].error);
        assert!(results[0].chars > 0);
        assert!(results[1].error.is_none());
        assert!(results[1].chars > 0);
        let pdf_error = results[2].error.clone().expect("broken pdf reports an error");
        assert!(pdf_error.to_lowercase().contains("pdf"), "{pdf_error}");
        assert_eq!(results[3].chars, 0);
        assert!(results[3].error.is_none(), "video is skipped, not an error");
        assert_eq!(results[4].chars, 0);
        assert!(results[4].error.is_none(), "image is skipped, not an error");
        assert!(results[5].error.is_some(), "traversal reported per-file");

        // The shared first-line-path index format was written and is searchable.
        let index = load_text_index(folder.clone(), "evidence/notes.txt".to_string())
            .expect("load index")
            .expect("indexed");
        assert!(index.contains("QUICK brown fox"));
        let hits = search_library(folder.clone(), "zebra".to_string(), 10).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].relative_path, "evidence/page.html");

        // overwrite=false keeps the existing index and reports its size.
        let again = extract_texts_batch_blocking(
            folder.clone(),
            serde_json::json!(["evidence/notes.txt"]).to_string(),
            false,
        )
        .expect("batch again");
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].chars, index.chars().count());
        assert!(again[0].error.is_none());

        assert!(extract_texts_batch_blocking(folder, "not json".to_string(), true).is_err());
        assert!(extract_texts_batch_blocking(
            dir.to_string_lossy().into_owned(),
            "{\"a\":1}".to_string(),
            false
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ocr_images_batch_filters_to_images_and_survives_bad_images() {
        let dir = scratch_dir("ocr");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "notes.txt", b"not an image");
        write_file(&dir, "broken.jpg", b"definitely not a jpeg");

        let results = ocr_images_batch_blocking(
            folder.clone(),
            serde_json::json!(["notes.txt", "broken.jpg"]).to_string(),
            Some("en-US".to_string()),
        )
        .expect("OCR batch must not fail the batch");
        assert_eq!(results.len(), 1, "only the image is processed");
        assert_eq!(results[0].relative_path, "broken.jpg");
        if results[0].error.is_some() {
            assert_eq!(results[0].chars, 0);
        }

        let none = ocr_images_batch_blocking(
            folder,
            serde_json::json!(["notes.txt"]).to_string(),
            None,
        )
        .expect("no images");
        assert!(none.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    /* ----------------------- timeline drafts ----------------------- */

    #[test]
    fn build_timeline_drafts_filters_noise_derives_dates_and_numbers() {
        let dir = scratch_dir("drafts");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "2024-11-08-Rivera-INT-Damages.pdf", b"pdf");
        write_file(&dir, "August 27, 2025 email of Alex.htm", b"<html>Hi</html>");
        write_file(&dir, "20251107212501_001.pdf", b"pdf");
        write_file(&dir, "photos 5 - HD Nov 23, 2016.jpg", b"jpg");
        write_file(&dir, "IMG_0160.jpg", b"jpg");
        write_file(&dir, "legacy.doc", b"doc");
        write_file(&dir, "notes.txt", b"notes");
        write_file(&dir, "font.css", b"css");
        write_file(&dir, "app.js", b"js");
        write_file(&dir, "archive.zip", b"zip");
        write_file(&dir, "setup.exe", b"exe");
        write_file(
            &dir,
            "August 27, 2025 email of Alex_files/asset.png",
            b"png",
        );
        write_file(&dir, "___All_Errors.txt", b"error log");
        write_file(&dir, ".hidden.pdf", b"pdf");

        let scan = scan_library_blocking(folder.clone(), true).expect("scan");
        let files_json = serde_json::to_string(&scan).expect("serialize scan");
        let drafts = build_timeline_drafts(folder.clone(), files_json.clone(), false)
            .expect("drafts");

        let by_path: HashMap<&str, &TimelineSeed> = drafts
            .iter()
            .map(|seed| (seed.relative_path.as_str(), seed))
            .collect();
        for noise in [
            "font.css",
            "app.js",
            "archive.zip",
            "setup.exe",
            "___All_Errors.txt",
            "August 27, 2025 email of Alex_files/asset.png",
            ".hidden.pdf",
        ] {
            assert!(
                !by_path.contains_key(noise),
                "web-page noise {noise} must be filtered by default"
            );
        }
        assert!(by_path.contains_key("legacy.doc"), "documents are evidence");

        assert_eq!(
            by_path["2024-11-08-Rivera-INT-Damages.pdf"].date,
            "2024-11-08"
        );
        assert_eq!(
            by_path["2024-11-08-Rivera-INT-Damages.pdf"].title,
            "Rivera INT Damages"
        );
        assert_eq!(
            by_path["August 27, 2025 email of Alex.htm"].date,
            "2025-08-27"
        );
        assert_eq!(
            by_path["August 27, 2025 email of Alex.htm"].title,
            "Email of Alex"
        );
        assert_eq!(by_path["20251107212501_001.pdf"].date, "2025-11-07");
        assert_eq!(
            by_path["photos 5 - HD Nov 23, 2016.jpg"].date,
            "2016-11-23"
        );
        assert!(by_path["photos 5 - HD Nov 23, 2016.jpg"]
            .title
            .starts_with("Photos 5"));

        // No date in the name: the file's modified time (today) is used.
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        assert_eq!(by_path["IMG_0160.jpg"].date, today);
        assert_eq!(by_path["IMG_0160.jpg"].file_type, "image");

        // Sorted by date, with sequential exhibit numbers.
        for window in drafts.windows(2) {
            assert!(
                window[0].date <= window[1].date,
                "drafts sorted by date: {} vs {}",
                window[0].date,
                window[1].date
            );
        }
        for (index, seed) in drafts.iter().enumerate() {
            assert_eq!(seed.exhibit_number, (index + 1).to_string());
        }
        assert_eq!(drafts[0].date, "2016-11-23");

        // include_all brings in web noise/assets but never hidden files.
        let all =
            build_timeline_drafts(folder, files_json, true).expect("drafts include_all");
        assert!(all.len() > drafts.len());
        assert!(all
            .iter()
            .any(|seed| seed.relative_path == "font.css"));
        assert!(all
            .iter()
            .all(|seed| !seed.relative_path.split('/').any(|part| part.starts_with('.'))));
        // Noise text logs are still excluded from the default set, not from all.
        assert!(all
            .iter()
            .any(|seed| seed.relative_path == "___All_Errors.txt"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn filename_dates_and_titles_are_humanized() {
        assert_eq!(
            date_from_filename("2024-11-08-Rivera-INT-Damages.pdf").as_deref(),
            Some("2024-11-08")
        );
        assert_eq!(
            date_from_filename("August 27, 2025 email of Alex.htm").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("27 August 2025 notes.pdf").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("20250827_hearing.pdf").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("20251107212501_001.pdf").as_deref(),
            Some("2025-11-07")
        );
        assert_eq!(
            date_from_filename("report_08-27-25_final.pdf").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("photos 5 - HD Nov 23, 2016.jpg").as_deref(),
            Some("2016-11-23")
        );
        assert_eq!(
            date_from_filename("Jeff Risdon, JP Offer, Oct. 8. 2024.html").as_deref(),
            Some("2024-10-08")
        );
        assert_eq!(date_from_filename("IMG_0160.jpg"), None);
        assert_eq!(date_from_filename("2025-13-40-bad.pdf"), None);

        assert_eq!(
            humanize_title("2024-11-08-Rivera-INT-Damages.pdf"),
            "Rivera INT Damages"
        );
        assert_eq!(
            humanize_title("August 27, 2025 email of Alex.htm"),
            "Email of Alex"
        );
        assert_eq!(
            humanize_title("photos 5 - HD Nov 23, 2016.jpg"),
            "Photos 5 HD Nov 23, 2016"
        );
        assert_eq!(humanize_title("__All_Errors copy.txt"), "All Errors copy");
        assert_eq!(title_from_missing_name(""), "");
    }

    /// Tiny helper kept so the empty-name case stays readable above.
    fn title_from_missing_name(name: &str) -> String {
        if name.is_empty() {
            String::new()
        } else {
            humanize_title(name)
        }
    }

    /* -------------------- real-world smoke test -------------------- */

    /// Manual integration check against the `original/` real case folder that
    /// ships with the repo (3,934 files / 14 GB): timeline drafts, real-format
    /// extraction and a two-image OCR batch. Ignored by default because it reads
    /// the real folder (and OCRs real images); run with:
    ///
    /// `cargo test library::tests::real_case_folder_smoke_test -- --ignored --nocapture`
    ///
    /// Index files created by this test are removed afterwards so the user's
    /// case folder is left as it was.
    #[test]
    #[ignore = "reads ../original real case folder; run manually"]
    fn real_case_folder_smoke_test() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../original");
        if !root.is_dir() {
            eprintln!("skipping: {} not found", root.display());
            return;
        }

        // Collect the folder the same way scan_library does (no hashing: drafts
        // only need relative paths + metadata).
        let mut relative_paths: Vec<String> = Vec::new();
        for entry in WalkDir::new(&root)
            .into_iter()
            .filter_entry(|entry| !is_ignored_entry(entry))
        {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            if !entry.file_type().is_file() {
                continue;
            }
            if entry.file_name().to_string_lossy() == TIMELINE_FILE {
                continue;
            }
            if let Some(relative) = relative_slash_path(&root, entry.path()) {
                relative_paths.push(relative);
            }
        }
        assert!(
            relative_paths.len() > 3_000,
            "expected the real case folder, found {} files",
            relative_paths.len()
        );
        eprintln!("real folder files: {}", relative_paths.len());

        let folder = root.to_string_lossy().into_owned();
        let files_json = serde_json::to_string(&relative_paths).expect("serialize paths");

        // 1) Timeline drafts: filtering, sorting, exhibit numbers, speed.
        let started = std::time::Instant::now();
        let drafts = build_timeline_drafts(folder.clone(), files_json.clone(), false)
            .expect("timeline drafts");
        eprintln!(
            "timeline drafts: {} in {:?}",
            drafts.len(),
            started.elapsed()
        );
        assert!(drafts.len() > 1_000, "got {} drafts", drafts.len());
        assert_eq!(drafts[0].exhibit_number, "1");
        assert_eq!(
            drafts[drafts.len() - 1].exhibit_number,
            drafts.len().to_string()
        );
        assert!(drafts
            .windows(2)
            .all(|window| window[0].date <= window[1].date));
        let dated = drafts
            .iter()
            .filter(|seed| name_has_date(&seed.file_name))
            .count();
        eprintln!("dates parsed from names: {dated} / {}", drafts.len());

        // 2) Real-format extraction for every important text-bearing type.
        let mut samples: HashMap<&'static str, String> = HashMap::new();
        for relative in &relative_paths {
            let extension = extension_lowercase(Path::new(relative));
            let key: &'static str = match extension.as_str() {
                "eml" => "eml",
                "docx" => "docx",
                "xlsx" => "xlsx",
                "pdf" => "pdf",
                "htm" => "htm",
                "html" => "html",
                "doc" => "doc",
                "rtf" => "rtf",
                _ => continue,
            };
            samples.entry(key).or_insert_with(|| relative.clone());
        }
        eprintln!("extraction samples: {:?}", samples);
        for extension in ["eml", "docx", "xlsx"] {
            let relative = samples
                .get(extension)
                .unwrap_or_else(|| panic!("no {extension} sample found"));
            let text = extract_document_text(folder.clone(), relative.clone())
                .unwrap_or_else(|error| panic!("extract {extension} {relative}: {error}"));
            eprintln!(
                "extracted {extension}: {} chars from {relative}",
                text.chars().count()
            );
            assert!(
                !text.trim().is_empty(),
                "{extension} {relative} produced no text"
            );
        }
        // HTML pages are best-effort: saved pages can be script-only redirects.
        let mut html_checked = 0usize;
        let mut html_with_text = 0usize;
        for relative in relative_paths.iter().filter(|relative| {
            matches!(
                extension_lowercase(Path::new(relative)).as_str(),
                "html" | "htm"
            )
        }).take(20) {
            html_checked += 1;
            match extract_document_text(folder.clone(), relative.clone()) {
                Ok(text) if !text.trim().is_empty() => {
                    html_with_text += 1;
                    eprintln!("html text: {} chars from {relative}", text.chars().count());
                }
                Ok(_) => {}
                Err(error) => eprintln!("html error from {relative}: {error}"),
            }
        }
        eprintln!("html pages checked: {html_checked}, with text: {html_with_text}");
        // Real case folders contain many scanned PDFs (no text layer). Find at
        // least a couple of text-layer PDFs in the first 40 to prove the PDF
        // path works and report how many were scanned.
        let mut pdf_text_found = 0usize;
        let mut pdf_scanned = 0usize;
        for relative in relative_paths
            .iter()
            .filter(|relative| extension_lowercase(Path::new(relative)) == "pdf")
            .take(40)
        {
            match extract_document_text(folder.clone(), relative.clone()) {
                Ok(text) if !text.trim().is_empty() => {
                    pdf_text_found += 1;
                    eprintln!(
                        "pdf text layer: {} chars from {relative}",
                        text.chars().count()
                    );
                    if pdf_text_found >= 2 {
                        break;
                    }
                }
                Ok(_) => pdf_scanned += 1,
                Err(error) => eprintln!("pdf error from {relative}: {error}"),
            }
        }
        eprintln!(
            "pdf text layers found: {pdf_text_found} (scanned/empty checked first: {pdf_scanned})"
        );
        assert!(
            pdf_text_found > 0,
            "no text-layer PDF found in the first 40 PDFs"
        );
        if let Some(relative) = samples.get("doc") {
            let error = extract_document_text(folder.clone(), relative.clone())
                .expect_err("legacy .doc must stay unsupported");
            assert!(error.contains("Legacy .doc"));
            eprintln!("legacy doc error verified: {error}");
        }

        // 3) Batch text extraction + 4-thread OCR on real files; clean up the
        //    .lex_index entries this test creates.
        let index_dir = root.join(".lex_index");
        let index_existed = index_dir.is_dir();
        let index_before: HashSet<PathBuf> = fs::read_dir(&index_dir)
            .map(|entries| entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect())
            .unwrap_or_default();

        let batch_files: Vec<String> = samples.values().cloned().collect();
        let results = extract_texts_batch_blocking(
            folder.clone(),
            serde_json::to_string(&batch_files).expect("serialize batch"),
            true,
        )
        .expect("text batch");
        eprintln!(
            "text batch: {} results, {} with text, errors: {:?}",
            results.len(),
            results.iter().filter(|result| result.chars > 0).count(),
            results
                .iter()
                .filter_map(|result| result.error.as_deref())
                .collect::<Vec<&str>>()
        );
        assert_eq!(results.len(), batch_files.len());

        let images: Vec<String> = relative_paths
            .iter()
            .filter(|relative| {
                matches!(
                    extension_lowercase(Path::new(relative)).as_str(),
                    "jpg" | "jpeg" | "png" | "heic"
                )
            })
            .take(2)
            .cloned()
            .collect();
        if !images.is_empty() {
            let started = std::time::Instant::now();
            let ocr = ocr_images_batch_blocking(
                folder,
                serde_json::to_string(&images).expect("serialize images"),
                Some("en-US".to_string()),
            )
            .expect("OCR batch");
            eprintln!(
                "OCR batch: {} images in {:?} -> {:?}",
                ocr.len(),
                started.elapsed(),
                ocr.iter()
                    .map(|result| (result.chars, result.error.is_some()))
                    .collect::<Vec<(usize, bool)>>()
            );
            assert_eq!(ocr.len(), images.len());
        }

        if let Ok(entries) = fs::read_dir(&index_dir) {
            for entry in entries.filter_map(|entry| entry.ok()) {
                if !index_before.contains(&entry.path()) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        if !index_existed {
            let _ = fs::remove_dir_all(&index_dir);
        }
    }

    /// `true` when [`date_from_filename`] can derive a date from the name.
    fn name_has_date(file_name: &str) -> bool {
        date_from_filename(file_name).is_some()
    }
}
