//! Offline document ingestion + automatic exhibit-draft generation.
//!
//! Two commands power the "Import Documents" wizard:
//!
//! * [`scan_import_folder`] walks a case folder and reports every PDF/image it
//!   finds, together with the PDF text layer (when there is one) so the
//!   frontend knows which documents still need OCR.
//! * [`draft_moments`] turns lightly-OCR'd / extracted text into reviewable
//!   [`DraftMoment`] suggestions using purely local heuristics.
//!
//! Nothing here talks to the network: PDF text extraction uses `lopdf`, and
//! image OCR is delegated to [`crate::ocr`] by the frontend.

use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use walkdir::{DirEntry, WalkDir};

/// Never import more than this many documents in one scan.
const MAX_CANDIDATES: usize = 500;
/// Skip individual files larger than 150 MiB.
const MAX_FILE_SIZE_BYTES: u64 = 150 * 1024 * 1024;
/// Keep at most this much PDF text layer per document.
const MAX_PDF_TEXT_CHARS: usize = 12_000;
/// Below this many characters a PDF is considered scanned / needing OCR.
const MIN_TEXT_CHARS: usize = 40;
/// Excerpt / summary caps that mirror the frontend review table.
const MAX_TITLE_CHARS: usize = 120;
const MAX_SUMMARY_CHARS: usize = 280;
const MAX_EXCERPT_CHARS: usize = 240;

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

/// A document discovered by [`scan_import_folder`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocCandidate {
    pub relative_path: String,
    pub file_name: String,
    /// `"pdf"` or `"image"`.
    pub file_type: String,
    pub size_bytes: u64,
    /// Extracted PDF text layer (`None` when the document needs OCR).
    pub text: Option<String>,
    pub needs_ocr: bool,
    pub page_count: u32,
}

/// A document handed back to [`draft_moments`] for analysis.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftInput {
    pub relative_path: String,
    pub file_name: String,
    pub file_type: String,
    pub text: String,
    pub ocr_used: bool,
}

/// A timeline-moment suggestion produced by [`draft_moments`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftMoment {
    pub id: String,
    pub relative_path: String,
    pub file_name: String,
    pub file_type: String,
    pub exhibit_number: String,
    /// `YYYY-MM-DD`, or `""` when no date could be found.
    pub date: String,
    pub date_confidence: f64,
    pub title: String,
    pub summary: String,
    pub doc_type: String,
    pub confidence: f64,
    pub ocr_used: bool,
    pub excerpt: String,
}

/* ------------------------------------------------------------------ */
/* scan_import_folder                                                  */
/* ------------------------------------------------------------------ */

/// Walk `folder_path` and report importable documents.
///
/// Hidden entries (`.*`), `node_modules`, the collaboration bookkeeping
/// folders (`.lex_history`, `.lex_presence`, `.lex_conflicts`, ...) and files
/// larger than 150 MiB are skipped. Results are sorted by relative path.
#[tauri::command]
pub fn scan_import_folder(
    folder_path: String,
    include_subfolders: bool,
) -> Result<Vec<DocCandidate>, String> {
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

    let walker = if include_subfolders {
        WalkDir::new(&root)
    } else {
        WalkDir::new(&root).max_depth(1)
    };

    let mut candidates: Vec<DocCandidate> = Vec::new();
    for entry in walker.into_iter().filter_entry(|entry| !is_ignored_entry(entry)) {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }

        let extension = entry
            .path()
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let file_type = match extension.as_str() {
            "pdf" => "pdf",
            "png" | "jpg" | "jpeg" | "tif" | "tiff" | "webp" | "bmp" => "image",
            _ => continue,
        };

        let size_bytes = match entry.metadata() {
            Ok(metadata) => metadata.len(),
            Err(_) => continue,
        };
        if size_bytes > MAX_FILE_SIZE_BYTES {
            continue;
        }

        let relative_path = match relative_slash_path(&root, entry.path()) {
            Some(relative) => relative,
            None => continue,
        };
        let file_name = entry.file_name().to_string_lossy().to_string();

        let (page_count, text, needs_ocr) = if file_type == "pdf" {
            read_pdf_layer(entry.path())
        } else {
            (0, None, true)
        };

        candidates.push(DocCandidate {
            relative_path,
            file_name,
            file_type: file_type.to_string(),
            size_bytes,
            text,
            needs_ocr,
            page_count,
        });

        if candidates.len() >= MAX_CANDIDATES {
            break;
        }
    }

    candidates.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(candidates)
}

/// `true` for entries the scanner must pretend do not exist.
fn is_ignored_entry(entry: &DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    // `.lex_history`, `.lex_presence`, `.lex_conflicts`, `.DS_Store`, ...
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
            parts.push(part.to_string_lossy().to_string());
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Extract the PDF text layer from the first three pages.
fn read_pdf_layer(path: &Path) -> (u32, Option<String>, bool) {
    let document = match lopdf::Document::load(path) {
        Ok(document) => document,
        // A corrupt PDF can still be rasterized and OCR'd by the frontend.
        Err(_) => return (0, None, true),
    };

    let page_count = document.get_pages().len() as u32;
    let pages: Vec<u32> = document.get_pages().keys().copied().take(3).collect();

    let mut extracted = String::new();
    for page in pages {
        if let Ok(page_text) = document.extract_text(&[page]) {
            let page_text = page_text.trim();
            if page_text.is_empty() {
                continue;
            }
            if !extracted.is_empty() {
                extracted.push('\n');
            }
            extracted.push_str(page_text);
        }
    }

    let capped = truncate_chars(extracted.trim(), MAX_PDF_TEXT_CHARS)
        .trim()
        .to_string();
    let needs_ocr = capped.chars().count() < MIN_TEXT_CHARS;
    if needs_ocr {
        (page_count, None, true)
    } else {
        (page_count, Some(capped), false)
    }
}

/* ------------------------------------------------------------------ */
/* draft_moments                                                       */
/* ------------------------------------------------------------------ */

/// Turn extracted document text into reviewable timeline-moment drafts.
#[tauri::command]
pub fn draft_moments(items: Vec<DraftInput>) -> Result<Vec<DraftMoment>, String> {
    Ok(items
        .into_iter()
        .map(|item| {
            analyze_text(
                &item.text,
                &item.file_name,
                &item.relative_path,
                &item.file_type,
                item.ocr_used,
            )
        })
        .collect())
}

/// Pure (no I/O) heuristics that produce one [`DraftMoment`].
fn analyze_text(
    text: &str,
    file_name: &str,
    relative_path: &str,
    file_type: &str,
    ocr_used: bool,
) -> DraftMoment {
    let text = text.trim();
    let stem = file_stem(file_name);

    let (date, date_confidence) = guess_date(text, &stem);
    let exhibit_number = guess_exhibit_number(text, &stem);
    let title = guess_title(text, &stem);
    let summary = summarize(text);
    let doc_type = detect_doc_type(text, file_name, file_type);
    let excerpt = truncate_chars(&collapse_whitespace(text), MAX_EXCERPT_CHARS)
        .trim()
        .to_string();
    let confidence = compute_confidence(
        !date.is_empty(),
        !title.is_empty(),
        !exhibit_number.is_empty(),
        text.chars().count(),
        doc_type != "other",
        ocr_used,
    );

    DraftMoment {
        id: new_moment_id(),
        relative_path: relative_path.to_string(),
        file_name: file_name.to_string(),
        file_type: file_type.to_string(),
        exhibit_number,
        date,
        date_confidence,
        title,
        summary,
        doc_type: doc_type.to_string(),
        confidence,
        ocr_used,
        excerpt,
    }
}

/// File name without its final extension (`"report.final.pdf"` -> `"report.final"`).
fn file_stem(file_name: &str) -> String {
    let path = Path::new(file_name);
    match path.file_stem().and_then(|stem| stem.to_str()) {
        Some(stem) if !stem.is_empty() => stem.to_string(),
        _ => file_name.to_string(),
    }
}

/* ------------------------------ dates ----------------------------- */

fn guess_date(text: &str, stem: &str) -> (String, f64) {
    if let Some(date) = date_from_filename(stem) {
        return (date, 0.95);
    }
    if let Some((date, confidence)) = date_from_text(text) {
        return (date, confidence);
    }
    (String::new(), 0.0)
}

fn date_from_filename(stem: &str) -> Option<String> {
    if let Some(captures) = iso_filename_regex().captures(stem) {
        if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
            return Some(date);
        }
    }
    if let Some(captures) = camera_filename_regex().captures(stem) {
        if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
            return Some(date);
        }
    }
    if let Some(captures) = short_filename_date_regex().captures(stem) {
        let year: u32 = captures[3].parse().ok()?;
        if let Some(date) = make_date(
            &format!("{:04}", 2000 + year),
            &captures[1],
            &captures[2],
        ) {
            return Some(date);
        }
    }
    None
}

fn date_from_text(text: &str) -> Option<(String, f64)> {
    // Full ISO dates are the least ambiguous, so they win.
    for captures in iso_text_date_regex().captures_iter(text) {
        if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
            return Some((date, 0.85));
        }
    }

    for captures in month_name_first_regex().captures_iter(text) {
        if let Some(date) = month_name_date(&captures[1], &captures[2], &captures[3]) {
            return Some((date, 0.7));
        }
    }
    for captures in day_month_name_regex().captures_iter(text) {
        if let Some(date) = month_name_date(&captures[2], &captures[1], &captures[3]) {
            return Some((date, 0.7));
        }
    }

    for captures in numeric_text_date_regex().captures_iter(text) {
        if let Some(date) = make_date(&captures[3], &captures[1], &captures[2]) {
            return Some((date, 0.6));
        }
    }

    None
}

/// Validate a numeric date and format it as `YYYY-MM-DD`.
fn make_date(year: &str, month: &str, day: &str) -> Option<String> {
    let year: u32 = year.parse().ok()?;
    let month: u32 = month.parse().ok()?;
    let day: u32 = day.parse().ok()?;
    if !(1900..=2199).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    if day < 1 || day > days_in_month(year, month) {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn is_leap_year(year: u32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn month_name_date(month_name: &str, day: &str, year: &str) -> Option<String> {
    let month = month_number(month_name)?;
    make_date(year, &month.to_string(), day)
}

fn month_number(month_name: &str) -> Option<u32> {
    let token = month_name
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let prefix: String = token.chars().take(3).collect();
    let month = match prefix.as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    Some(month)
}

/* --------------------------- exhibit numbers ---------------------- */

fn guess_exhibit_number(text: &str, stem: &str) -> String {
    if let Some(captures) = exhibit_regex().captures(text) {
        let value = clean_exhibit_number(&captures[1]);
        if !value.is_empty() {
            return value;
        }
    }
    // File names such as `Exhibit_21_photo.png`.
    if let Some(captures) = exhibit_regex().captures(stem) {
        let value = clean_exhibit_number(&captures[1]);
        if !value.is_empty() {
            return value;
        }
    }
    if let Some(captures) = short_exhibit_filename_regex().captures(stem) {
        let value = clean_exhibit_number(&captures[1]);
        if !value.is_empty() {
            return value;
        }
    }
    if let Some(captures) = leading_exhibit_filename_regex().captures(stem) {
        let value = clean_exhibit_number(&captures[1]);
        if !value.is_empty() {
            return value;
        }
    }
    String::new()
}

fn clean_exhibit_number(raw: &str) -> String {
    raw.trim()
        .trim_matches(|character: char| {
            character.is_whitespace()
                || matches!(
                    character,
                    '.' | ',' | ';' | ':' | '#' | '(' | ')' | '[' | ']' | '"' | '\''
                )
        })
        .to_string()
}

/* ------------------------------ titles ---------------------------- */

fn guess_title(text: &str, stem: &str) -> String {
    if let Some(title) = first_meaningful_line(text) {
        return title;
    }
    let humanized = humanize_filename(stem);
    if humanized.is_empty() {
        "Untitled".to_string()
    } else {
        truncate_chars(&humanized, MAX_TITLE_CHARS).trim().to_string()
    }
}

fn first_meaningful_line(text: &str) -> Option<String> {
    for raw_line in text.lines() {
        let line = clean_ocr_line(raw_line);
        if line.is_empty() {
            continue;
        }
        let line = strip_exhibit_prefix(&line);
        let candidate = line.trim();
        if candidate.chars().count() < 3 {
            continue;
        }
        if is_bare_date(candidate) || is_boilerplate(candidate) {
            continue;
        }
        if !candidate.chars().any(|character| character.is_alphabetic()) {
            continue;
        }
        let title = truncate_chars(candidate, MAX_TITLE_CHARS).trim().to_string();
        if !title.is_empty() {
            return Some(title);
        }
    }
    None
}

/// Collapse whitespace and strip the bullet-ish noise typical of OCR output.
fn clean_ocr_line(line: &str) -> String {
    let collapsed = collapse_whitespace(line);
    let mut cleaned = collapsed
        .trim_matches(|character: char| {
            character.is_whitespace()
                || matches!(character, '|' | '•' | '·' | '*' | '_' | '~' | '=' | '^' | '`')
        })
        .trim()
        .to_string();
    // Drop a single leading bullet such as "- " or "• ".
    if let Some(rest) = cleaned.strip_prefix("- ") {
        cleaned = rest.trim().to_string();
    } else if let Some(rest) = cleaned.strip_prefix("• ") {
        cleaned = rest.trim().to_string();
    }
    cleaned
}

fn strip_exhibit_prefix(line: &str) -> String {
    if let Some(found) = exhibit_prefix_regex().find(line) {
        return line[found.end()..].trim().to_string();
    }
    line.to_string()
}

fn is_bare_date(candidate: &str) -> bool {
    bare_numeric_date_regex().is_match(candidate)
        || bare_month_name_first_regex().is_match(candidate)
        || bare_month_name_day_regex().is_match(candidate)
        || bare_time_regex().is_match(candidate)
}

fn is_boilerplate(candidate: &str) -> bool {
    let lower = candidate.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "confidential" | "privileged" | "draft" | "attorney work product"
    ) {
        return true;
    }
    if lower.starts_with("confidential -") || lower.starts_with("confidential:")
        || lower.starts_with("confidential |")
    {
        return true;
    }
    if page_number_regex().is_match(&lower) {
        return true;
    }
    if case_number_regex().is_match(&lower) {
        return true;
    }
    bare_integer_regex().is_match(&lower)
}

/// `report_final_v2.pdf` -> `Report Final V2`.
fn humanize_filename(stem: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for word in stem.split(|character: char| {
        character == '-' || character == '_' || character == '.' || character.is_whitespace()
    }) {
        if word.is_empty() {
            continue;
        }
        let mut capitalized = String::new();
        for (index, character) in word.chars().enumerate() {
            if index == 0 {
                capitalized.extend(character.to_uppercase());
            } else {
                capitalized.extend(character.to_lowercase());
            }
        }
        words.push(capitalized);
    }
    collapse_whitespace(&words.join(" "))
}

/* ----------------------------- summary ---------------------------- */

/// First one or two sentences of the normalized text, capped at 280 chars.
fn summarize(text: &str) -> String {
    let normalized = collapse_whitespace(text);
    if normalized.is_empty() {
        return String::new();
    }

    let mut sentences = 0usize;
    let mut end = 0usize;
    for (index, character) in normalized.char_indices() {
        if !matches!(character, '.' | '!' | '?') {
            continue;
        }
        let after = index + character.len_utf8();
        let next = normalized[after..].chars().next();
        if next.is_none() || next == Some(' ') {
            sentences += 1;
            end = after;
            if sentences >= 2 {
                break;
            }
        }
    }

    let summary = if sentences > 0 {
        &normalized[..end]
    } else {
        normalized.as_str()
    };
    let summary = truncate_chars(summary, MAX_SUMMARY_CHARS).trim().to_string();
    summary
}

/* ----------------------------- doc type --------------------------- */

/// Ordered keyword table; the first matching group wins so specific types
/// (e.g. "police report") beat generic ones ("report").
const DOC_TYPE_KEYWORDS: &[(&str, &[&str])] = &[
    (
        "police report",
        &[
            "police report",
            "police department",
            "police officer",
            "incident report",
            "arrest report",
        ],
    ),
    (
        "medical record",
        &[
            "medical record",
            "patient",
            "diagnosis",
            "treatment plan",
            "hospital",
            "physician",
            "prescription",
        ],
    ),
    (
        "financial record",
        &[
            "bank statement",
            "account statement",
            "financial record",
            "balance sheet",
            "tax return",
            "transactions",
        ],
    ),
    (
        "invoice",
        &["invoice", "amount due", "bill to", "payment terms", "receipt"],
    ),
    (
        "transcript",
        &[
            "transcript",
            "court reporter",
            "deposition",
            "proceedings",
            "testimony",
        ],
    ),
    (
        "contract",
        &[
            "agreement",
            "contract",
            "whereas",
            "hereinafter",
            "party of the first part",
        ],
    ),
    (
        "order",
        &[
            "court order",
            "so ordered",
            "ordered that",
            "order granting",
            "order denying",
            "restraining order",
            "protection order",
        ],
    ),
    ("memo", &["memorandum", "memo", "internal memo"]),
    (
        "email",
        &[
            "e-mail",
            "email",
            "subject:",
            "from:",
            "to:",
            "cc:",
            "sent:",
            "attachment",
        ],
    ),
    (
        "letter",
        &[
            "dear ",
            "sincerely",
            "best regards",
            "kind regards",
            "yours truly",
        ],
    ),
    (
        "message",
        &[
            "text message",
            "sms",
            "whatsapp",
            "imessage",
            "chat message",
            "instant message",
            "voicemail",
        ],
    ),
    (
        "report",
        &["report", "findings", "analysis", "summary of"],
    ),
    (
        "photograph",
        &["photo", "photograph", "picture", "image of"],
    ),
];

fn detect_doc_type(text: &str, file_name: &str, file_type: &str) -> &'static str {
    let haystack = format!("{} {}", file_name.to_ascii_lowercase(), text.to_ascii_lowercase());
    for (doc_type, keywords) in DOC_TYPE_KEYWORDS {
        if keywords
            .iter()
            .any(|keyword| haystack.contains(keyword))
        {
            return doc_type;
        }
    }

    // File names such as `order_2025_01_03.pdf` still describe a court order.
    if order_word_regex().is_match(&file_stem(file_name).to_ascii_lowercase()) {
        return "order";
    }
    if file_type.eq_ignore_ascii_case("image") {
        return "photograph";
    }
    "other"
}

/* --------------------------- confidence --------------------------- */

fn compute_confidence(
    has_date: bool,
    has_title: bool,
    has_exhibit: bool,
    text_len: usize,
    has_doc_type: bool,
    ocr_used: bool,
) -> f64 {
    let mut score: f64 = 0.0;
    if has_date {
        score += 0.3;
    }
    if has_title {
        score += 0.25;
    }
    if has_exhibit {
        score += 0.15;
    }
    if text_len >= 200 {
        score += 0.2;
    }
    if has_doc_type {
        score += 0.1;
    }
    if ocr_used {
        score -= 0.05;
    }
    score = score.clamp(0.0, 1.0);
    (score * 100.0).round() / 100.0
}

/* ------------------------------- ids ------------------------------ */

/// RFC 4122 version-4 UUID (lowercase, hyphenated) from `rand` bytes.
fn new_moment_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

/* --------------------------- text helpers ------------------------- */

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<&str>>().join(" ")
}

/// Take at most `max_chars` characters without splitting a UTF-8 character.
fn truncate_chars(text: &str, max_chars: usize) -> &str {
    let mut end = 0usize;
    for (index, character) in text.char_indices() {
        if index >= text.len() {
            break;
        }
        end = index + character.len_utf8();
        if text[..end].chars().count() >= max_chars {
            break;
        }
    }
    if max_chars == 0 {
        return "";
    }
    &text[..end]
}

/* ------------------------------ regexes --------------------------- */

macro_rules! static_regex {
    ($name:ident, $pattern:expr) => {
        fn $name() -> &'static Regex {
            static REGEX: OnceLock<Regex> = OnceLock::new();
            REGEX.get_or_init(|| Regex::new($pattern).expect("static regex"))
        }
    };
}

static_regex!(
    iso_filename_regex,
    r"(?:^|[^0-9])((?:19|20)\d{2})[-_.](\d{1,2})[-_.](\d{1,2})(?:$|[^0-9])"
);
static_regex!(
    camera_filename_regex,
    r"(?i)IMG[_\-]?((?:19|20)\d{2})(\d{2})(\d{2})"
);
static_regex!(
    short_filename_date_regex,
    r"(?:^|[^0-9])(\d{1,2})[-_/](\d{1,2})[-_/](\d{2})(?:$|[^0-9])"
);
static_regex!(
    iso_text_date_regex,
    r"\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b"
);
static_regex!(
    month_name_first_regex,
    r"(?i)\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+((?:19|20)\d{2})\b"
);
static_regex!(
    day_month_name_regex,
    r"(?i)\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+((?:19|20)\d{2})\b"
);
static_regex!(
    numeric_text_date_regex,
    r"\b(\d{1,2})/(\d{1,2})/((?:19|20)\d{2})\b"
);
static_regex!(
    exhibit_regex,
    r"(?i)\b(?:exhibit|ex\.?)[\s_-]*(?:no\.?[\s_-]*)?#?[\s_-]*([A-Z]{0,2}-?\d{1,4}[A-Z]?)"
);
static_regex!(
    short_exhibit_filename_regex,
    r"(?i)(?:^|[^A-Za-z0-9])((?:E|EX)-?\d{1,4})(?:$|[^0-9])"
);
static_regex!(
    leading_exhibit_filename_regex,
    r"^(\d{1,3})\s*[-–—]\s+"
);
static_regex!(
    exhibit_prefix_regex,
    r"(?i)^\s*exhibit[\s_-]*(?:no\.?[\s_-]*)?#?[\s_-]*[A-Z]{0,2}-?\d{1,4}[A-Z]?[\s:.\-–—_)\]]*"
);
static_regex!(
    bare_numeric_date_regex,
    r"^\s*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\s*$"
);
static_regex!(
    bare_month_name_first_regex,
    r"(?i)^\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\s*$"
);
static_regex!(
    bare_month_name_day_regex,
    r"(?i)^\s*\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+\d{4}\s*$"
);
static_regex!(bare_time_regex, r"^\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\s*$");
static_regex!(page_number_regex, r"^(?:page|pg\.?)\s*\d+(?:\s*(?:of|/)\s*\d+)?$");
static_regex!(
    case_number_regex,
    r"^(?:case|docket)\s*(?:no\.?|number|#)?\s*[:#]?\s*[a-z0-9:\-]+"
);
static_regex!(bare_integer_regex, r"^\s*\d+\s*$");
static_regex!(order_word_regex, r"\border\b");

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    fn analyze(
        text: &str,
        file_name: &str,
        file_type: &str,
        ocr_used: bool,
    ) -> DraftMoment {
        analyze_text(text, file_name, "exhibits/document", file_type, ocr_used)
    }

    /* -------------------------- analyze_text ---------------------- */

    #[test]
    fn email_snippet_extracts_date_exhibit_and_type() {
        let text = "From: ADA Alvarez <alvarez@da.gov>\n\
                    To: Defense Counsel\n\
                    Subject: Exhibit 14 - incident photos\n\n\
                    Counsel,\n\nAttached please find Exhibit 14 for the hearing.\n\n\
                    Sincerely,\nA. Alvarez";
        let moment = analyze(text, "email_2025-01-03_hearing.pdf", "pdf", false);

        assert_eq!(moment.date, "2025-01-03");
        assert!((moment.date_confidence - 0.95).abs() < f64::EPSILON);
        assert_eq!(moment.exhibit_number, "14");
        assert_eq!(moment.doc_type, "email");
        assert!(moment.confidence > 0.0 && moment.confidence <= 1.0);
        assert!(!moment.summary.is_empty());
        assert_eq!(moment.file_type, "pdf");
        assert_eq!(moment.relative_path, "exhibits/document");
        assert!(!moment.id.is_empty());
    }

    #[test]
    fn letter_with_month_name_date_skips_bare_date_line_for_title() {
        let text = "February 14, 2024\n\nDear Mr. Smith,\n\n\
                    Please find enclosed the settlement letter you requested.\n\n\
                    Sincerely,\nJane Doe";
        let moment = analyze(text, "settlement_letter.pdf", "pdf", false);

        assert_eq!(moment.date, "2024-02-14");
        assert!((moment.date_confidence - 0.7).abs() < f64::EPSILON);
        assert_eq!(moment.doc_type, "letter");
        assert_eq!(moment.title, "Dear Mr. Smith,");
        assert!(moment.summary.contains("Dear Mr. Smith"));
        assert!(moment.summary.contains("settlement letter"));
    }

    #[test]
    fn filename_only_date_and_title_fallback() {
        let moment = analyze("", "2023-07-04_motion_to_dismiss.pdf", "pdf", false);
        assert_eq!(moment.date, "2023-07-04");
        assert_eq!(moment.title, "2023 07 04 Motion To Dismiss");
        assert_eq!(moment.summary, "");
        assert_eq!(moment.excerpt, "");
        // date + title only
        assert!((moment.confidence - 0.55).abs() < f64::EPSILON);
    }

    #[test]
    fn camera_filename_and_ocr_image_are_recognized() {
        let moment = analyze(
            "",
            "IMG_20250314_101500.jpg",
            "image",
            true,
        );
        assert_eq!(moment.date, "2025-03-14");
        assert_eq!(moment.doc_type, "photograph");
        assert!(moment.ocr_used);
        // date 0.3 + title 0.25 + doc type 0.1 - OCR penalty 0.05
        assert!((moment.confidence - 0.6).abs() < f64::EPSILON);
    }

    #[test]
    fn invalid_dates_are_rejected() {
        let moment = analyze(
            "Hearing on 2025-13-45 and again on 02/30/2024.",
            "notes_2025-02-30_hearing.pdf",
            "pdf",
            false,
        );
        assert_eq!(moment.date, "");
        assert!((moment.date_confidence - 0.0).abs() < f64::EPSILON);
    }

    #[test]
    fn short_filename_dates_use_20xx_century() {
        let moment = analyze("", "hearing_3-14-25.pdf", "pdf", false);
        assert_eq!(moment.date, "2025-03-14");
    }

    #[test]
    fn iso_text_date_wins_over_month_name_date() {
        let moment = analyze(
            "Report issued 2025-03-14. A follow-up is planned for May 1, 2025.",
            "report.pdf",
            "pdf",
            false,
        );
        assert_eq!(moment.date, "2025-03-14");
        assert!((moment.date_confidence - 0.85).abs() < f64::EPSILON);
    }

    #[test]
    fn day_month_name_date_is_supported() {
        let moment = analyze("Filed on 3 January 2025 in open court.", "filing.pdf", "pdf", false);
        assert_eq!(moment.date, "2025-01-03");
    }

    #[test]
    fn exhibit_number_patterns_cover_common_forms() {
        assert_eq!(
            analyze("See Exhibit 14 attached.", "doc.pdf", "pdf", false).exhibit_number,
            "14"
        );
        assert_eq!(
            analyze("Admitted as Ex. A-3.", "doc.pdf", "pdf", false).exhibit_number,
            "A-3"
        );
        assert_eq!(
            analyze("", "Exhibit_21_photo.png", "image", false).exhibit_number,
            "21"
        );
        assert_eq!(
            analyze("", "E-7_hearing.mp4.png", "image", false).exhibit_number,
            "E-7"
        );
        assert_eq!(
            analyze("", "14 - Hearing notes.png", "image", false).exhibit_number,
            "14"
        );
        assert_eq!(analyze("No numbering here.", "notes.pdf", "pdf", false).exhibit_number, "");
    }

    #[test]
    fn title_strips_exhibit_prefix_and_boilerplate() {
        let moment = analyze(
            "CONFIDENTIAL\nPage 2 of 9\nExhibit 12\n\nMOTION TO COMPEL DISCOVERY\n\nBody text.",
            "scan_0001.pdf",
            "pdf",
            true,
        );
        assert_eq!(moment.title, "MOTION TO COMPEL DISCOVERY");
    }

    #[test]
    fn title_falls_back_to_humanized_filename() {
        let moment = analyze("", "police_report_final.v2.pdf", "pdf", false);
        assert_eq!(moment.title, "Police Report Final V2");
    }

    #[test]
    fn summary_keeps_first_two_sentences_and_is_capped() {
        let text = "First sentence here. Second sentence follows! Third sentence is dropped.";
        let moment = analyze(text, "doc.pdf", "pdf", false);
        assert_eq!(moment.summary, "First sentence here. Second sentence follows!");
        assert!(moment.summary.chars().count() <= MAX_SUMMARY_CHARS);
    }

    #[test]
    fn excerpt_is_whitespace_collapsed_and_capped() {
        let text = "word \n\n\t word".to_string() + &" extra".repeat(200);
        let moment = analyze(&text, "doc.pdf", "pdf", false);
        assert!(moment.excerpt.chars().count() <= MAX_EXCERPT_CHARS);
        assert!(!moment.excerpt.contains('\n'));
    }

    #[test]
    fn doc_types_are_detected_from_keywords() {
        let cases = [
            (
                "Police Department incident report number 44-12",
                "police report",
            ),
            ("Patient diagnosis and treatment plan attached", "medical record"),
            ("Bank statement balance transactions", "financial record"),
            ("Invoice total amount due", "invoice"),
            ("Court reporter transcript of proceedings", "transcript"),
            ("WHEREAS the parties agree", "contract"),
            ("It is so ordered by the Court", "order"),
            ("MEMORANDUM\nTo: File", "memo"),
            ("From: a@b.com\nSubject: hi", "email"),
            ("Dear Counsel, sincerely yours", "letter"),
            ("SMS text message thread", "message"),
            ("Quarterly findings analysis", "report"),
            ("Photograph of the intersection", "photograph"),
            ("Lorem ipsum dolor sit amet", "other"),
        ];
        for (text, expected) in cases {
            assert_eq!(
                analyze(text, "document.pdf", "pdf", false).doc_type,
                expected,
                "unexpected doc type for {text:?}"
            );
        }
    }

    #[test]
    fn image_documents_default_to_photograph() {
        let moment = analyze("", "cam_0001.png", "image", true);
        assert_eq!(moment.doc_type, "photograph");
    }

    #[test]
    fn confidence_is_weighted_and_clamped() {
        // date + title + exhibit + long text + doc type = 1.0
        let long_text = format!(
            "Court order it is so ordered. See Exhibit 5. {}",
            "Sentence about the case. ".repeat(40)
        );
        let moment = analyze(&long_text, "2025-01-02_order.pdf", "pdf", false);
        assert_eq!(moment.date, "2025-01-02");
        assert_eq!(moment.doc_type, "order");
        assert!((moment.confidence - 1.0).abs() < f64::EPSILON);

        // No signals other than a filename title -> 0.25; OCR lowers it.
        let bare = analyze("", "zzz.pdf", "pdf", true);
        assert!((bare.confidence - 0.2).abs() < f64::EPSILON);
    }

    #[test]
    fn ids_are_version_4_rfc4122_lowercase() {
        let first = new_moment_id();
        let second = new_moment_id();
        assert_ne!(first, second);
        assert_eq!(first.len(), 36);
        let groups: Vec<&str> = first.split('-').collect();
        assert_eq!(
            groups.iter().map(|group| group.len()).collect::<Vec<usize>>(),
            vec![8, 4, 4, 4, 12]
        );
        assert!(first.chars().all(|character| {
            character == '-' || character.is_ascii_hexdigit()
        }));
        assert!(first.chars().all(|character| !character.is_ascii_uppercase()));
        assert_eq!(&first[14..15], "4");
        assert!(matches!(&first[19..20], "8" | "9" | "a" | "b"));
    }

    #[test]
    fn file_stem_handles_multiple_dots() {
        assert_eq!(file_stem("police.report.final.pdf"), "police.report.final");
        assert_eq!(file_stem("no_extension"), "no_extension");
    }

    /* ------------------------ scan_import_folder ------------------- */

    fn scratch_dir(label: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "lexchrono-ingest-{}-{}-{}",
            label,
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&path).expect("create scratch dir");
        path
    }

    fn write_file(dir: &Path, relative: &str, bytes: &[u8]) {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent dir");
        }
        std::fs::write(path, bytes).expect("write file");
    }

    #[test]
    fn scan_skips_non_documents_hidden_entries_and_node_modules() {
        let dir = scratch_dir("scan");
        write_file(&dir, "photo.png", b"not really an image");
        write_file(&dir, "notes.txt", b"ignored");
        write_file(&dir, "archive.zip", b"ignored");
        write_file(&dir, "sub/nested.jpg", b"nested image bytes");
        write_file(&dir, ".lex_history/snapshot.png", b"hidden");
        write_file(&dir, "node_modules/pkg/img.png", b"dependency");

        let candidates = scan_import_folder(dir.to_string_lossy().to_string(), false)
            .expect("scan should succeed");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].file_name, "photo.png");
        assert_eq!(candidates[0].relative_path, "photo.png");
        assert_eq!(candidates[0].file_type, "image");
        assert!(candidates[0].needs_ocr);
        assert_eq!(candidates[0].text, None);
        assert_eq!(candidates[0].page_count, 0);
        assert_eq!(candidates[0].size_bytes, b"not really an image".len() as u64);

        let candidates = scan_import_folder(dir.to_string_lossy().to_string(), true)
            .expect("scan should succeed");
        let paths: Vec<&str> = candidates
            .iter()
            .map(|candidate| candidate.relative_path.as_str())
            .collect();
        assert_eq!(paths, vec!["photo.png", "sub/nested.jpg"]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_rejects_invalid_folders() {
        assert!(scan_import_folder(String::new(), false).is_err());
        assert!(scan_import_folder("   ".to_string(), false).is_err());
        assert!(scan_import_folder(
            "/definitely/not/a/real/lexchrono/folder".to_string(),
            false
        )
        .is_err());

        let dir = scratch_dir("file-not-folder");
        write_file(&dir, "plain.txt", b"hi");
        let file_path = dir.join("plain.txt");
        assert!(scan_import_folder(file_path.to_string_lossy().to_string(), false).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_output_paths_use_forward_slashes() {
        let dir = scratch_dir("slashes");
        write_file(&dir, "a/b/c/exhibit.webp", b"webp bytes");
        let candidates = scan_import_folder(dir.to_string_lossy().to_string(), true)
            .expect("scan should succeed");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].relative_path, "a/b/c/exhibit.webp");
        assert_eq!(candidates[0].file_name, "exhibit.webp");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_moments_maps_inputs_without_touching_the_filesystem() {
        let items = vec![
            DraftInput {
                relative_path: "exhibits/email.pdf".to_string(),
                file_name: "email_2024-02-03.pdf".to_string(),
                file_type: "pdf".to_string(),
                text: "From: one@example.com\nSubject: Exhibit 3\n\nSee attached.".to_string(),
                ocr_used: false,
            },
            DraftInput {
                relative_path: "exhibits/photo.png".to_string(),
                file_name: "IMG_20240105_120000.png".to_string(),
                file_type: "image".to_string(),
                text: String::new(),
                ocr_used: true,
            },
        ];
        let drafts = draft_moments(items).expect("drafts should succeed");
        assert_eq!(drafts.len(), 2);
        assert_eq!(drafts[0].relative_path, "exhibits/email.pdf");
        assert_eq!(drafts[0].date, "2024-02-03");
        assert_eq!(drafts[1].date, "2024-01-05");
        assert!(drafts[1].ocr_used);
    }
}
