//! Evidence metadata extraction and document-date audit ("red flag") engine.
//!
//! The Documents page needs more than a file name: attorneys ask whether a
//! document's visible date actually matches when the file says it was created or
//! last saved. [`analyze_evidence`] therefore collects, for every requested file:
//!
//! * filesystem timestamps (created / modified / accessed, RFC 3339 UTC), size
//!   and a broad file-type classification;
//! * for PDFs: version, encryption, page count and **every** string entry of the
//!   `/Info` dictionary (decoded from UTF-16BE-with-BOM or Latin-1), with the
//!   usual Title/Author/Subject/Keywords/Creator/Producer/CreationDate/ModDate
//!   also exposed as typed fields;
//! * for images: pixel dimensions (`imagesize`), format, and **every** EXIF tag
//!   (label -> display value) including DateTime/DateTimeOriginal/Make/Model/
//!   Software/GPS;
//! * extracted text for date detection: the `.lex_index/<sha256(relativePath)>.txt`
//!   cache written by `library.rs`; images without an index are OCR'd on the fly
//!   (best effort); PDFs without an index contribute no text (the scan can still
//!   be read by the PDF text extractor separately);
//! * dates parsed from the document text (ISO, slash/dot dates, compact
//!   `YYYYMMDD`, month-name forms, M/D/YY and D/M/YY with a best-guess for
//!   ambiguity) plus the date embedded in the file name;
//! * an audit: `aligned` says whether the document date agrees with metadata
//!   within 45 days, and `flags` / `redFlag` call out mismatches.
//!
//! Robustness rules: analysis is panic-guarded per file and a failure only sets
//! that file's `error` (`Ok` with per-file error, batch continues). Malformed
//! PDFs, EXIF blocks, images and OCR inputs never abort the batch.
//!
//! Limits: `max_files` defaults to 5000 and is clamped to `1..=20000`; OCR is
//! skipped for images above 100 MB; at most 6000 characters of text are scanned
//! for dates; at most 80 date candidates are returned per file.

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::BufReader,
    panic::AssertUnwindSafe,
    path::{Component, Path, PathBuf},
    time::SystemTime,
};

use chrono::NaiveDate;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Files analyzed when the caller does not pass `max_files`.
const DEFAULT_MAX_FILES: usize = 5_000;
/// Hard upper bound on `max_files` (protects against an accidental huge batch).
const MAX_FILES_CAP: usize = 20_000;
/// Number of leading text characters scanned for dates.
const DATE_TEXT_SAMPLE_CHARS: usize = 6_000;
/// Maximum returned date candidates per file.
const MAX_DATE_CANDIDATES: usize = 80;
/// Context window (each side) included with a text date candidate.
const CONTEXT_WINDOW_CHARS: usize = 80;
/// Maximum context string length stored on a candidate.
const MAX_CONTEXT_CHARS: usize = 120;
/// Images larger than this are not OCR'd during metadata analysis (100 MiB).
const MAX_OCR_IMAGE_BYTES: u64 = 100 * 1024 * 1024;
/// Document date vs metadata tolerance for the `aligned` verdict and flags.
const ALIGNMENT_TOLERANCE_DAYS: i64 = 45;
/// Filename date vs document date tolerance (one day covers timezone drift).
const FILENAME_TOLERANCE_DAYS: i64 = 1;
/// Filename date vs PDF CreationDate anomaly threshold.
const FILENAME_CREATION_TOLERANCE_DAYS: i64 = 30;
/// Maximum pages included in the forensic page audit.
const MAX_PAGE_AUDITS: usize = 200;
/// Page-box size variation above this fraction is flagged as irregular.
const PAGE_BOX_VARIATION_TOLERANCE: f64 = 0.05;
/// Derived image resolutions below/above these DPI values are flagged (low severity).
const DPI_LOW_THRESHOLD: f64 = 100.0;
const DPI_HIGH_THRESHOLD: f64 = 600.0;

/// Month names (full and abbreviated) for date heuristics.
const MONTH_NAME_PATTERN: &str = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

/// Metadata and date audit for one evidence file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceAnalysis {
    pub relative_path: String,
    pub file_name: String,
    pub file_type: String,
    pub size_bytes: u64,
    /// SHA-256 of the whole evidence file (computed for PDFs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_modified: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_accessed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf: Option<PdfMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageMetadata>,
    /// Date parsed from the file name (`YYYY-MM-DD`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename_date: Option<String>,
    /// Best document date found in the extracted text (`YYYY-MM-DD`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_date: Option<String>,
    pub document_date_candidates: Vec<DateCandidate>,
    /// Embedded + filesystem + filename dates, normalized to `YYYY-MM-DD`.
    pub metadata_dates: Vec<MetadataDate>,
    /// `Some(true)` when the document date matches a strong metadata date
    /// within 45 days, `Some(false)` when all strong dates disagree, `None`
    /// when no document date could be determined.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aligned: Option<bool>,
    pub red_flag: bool,
    pub flags: Vec<String>,
    pub extracted_chars: usize,
    pub ocr_used: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Per-page geometry/encoding audit for the forensic PDF report.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPageAudit {
    pub page: u32,
    /// MediaBox width/height in points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_pt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height_pt: Option<f64>,
    /// Largest image XObject on the page (pixels).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_space: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bits_per_component: Option<u32>,
    /// Derived pixels / (points / 72), averaged over both axes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dpi: Option<f64>,
    /// Characters extracted from the page's text layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_chars: Option<usize>,
}

/// One entry in the forensic anomaly register (`A1`, `A2`, ...).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForensicAnomaly {
    /// Sequential report id (`A1`, `A2`, ...).
    pub id: String,
    pub title: String,
    /// What was read from the file (dates, counters, encodings, geometry).
    pub evidence: String,
    /// Why the observation matters forensically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// `"high" | "medium" | "low"`.
    pub severity: String,
}

/// Parsed XMP metadata packet (Adobe XML metadata stream).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfXmpMetadata {
    /// Size of the decompressed XMP packet in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mod_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
}

/// PDF document metadata (`/Info` dictionary plus structural facts).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keywords: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer: Option<String>,
    /// Normalized `YYYY-MM-DD` (raw value remains in `info["CreationDate"]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation_date: Option<String>,
    /// Normalized `YYYY-MM-DD` (raw value remains in `info["ModDate"]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mod_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted: Option<bool>,
    /// Raw `/Info` CreationDate string exactly as recorded (offset included).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_creation_date: Option<String>,
    /// Raw `/Info` ModDate string exactly as recorded (offset included).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_mod_date: Option<String>,
    /// Decompressed and parsed XMP packet, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xmp: Option<PdfXmpMetadata>,
    /// Count of `%%EOF` markers (one per incremental revision).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eof_count: Option<usize>,
    /// Same value as `eofCount`, named for the audit report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linearized: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_count: Option<usize>,
    /// True when a raw PDF date has a non-standard `±HH'MM'` offset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_malformed: Option<bool>,
    /// Per-page geometry/encoding audit (capped at 200 pages).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<PdfPageAudit>>,
    /// Forensic anomaly register (`A1`, `A2`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anomalies: Option<Vec<ForensicAnomaly>>,
    /// Every string-ish entry of the `/Info` dictionary, key -> decoded value.
    pub info: BTreeMap<String, String>,
}

/// Image metadata (dimensions/format + full EXIF tag map).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// Raw EXIF `DateTime` (`YYYY:MM:DD HH:MM:SS`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time: Option<String>,
    /// Raw EXIF `DateTimeOriginal`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time_original: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub make: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub software: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gps: Option<String>,
    /// Every EXIF tag exposed by the parser, label -> display value.
    pub exif: BTreeMap<String, String>,
}

/// A date found in the document text or the file name.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DateCandidate {
    /// Normalized `YYYY-MM-DD`.
    pub date: String,
    /// `"document-text"` or `"filename"`.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// Internal only: a `dated`/`date:` hint immediately precedes the match.
    /// Never serialized (the frontend contract is date/source/context only).
    #[serde(skip, default)]
    pub(crate) date_hint: bool,
}

/// A normalized date discovered in metadata (PDF/EXIF/filesystem/filename).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataDate {
    /// e.g. `"pdf-created"`, `"pdf-modified"`, `"exif-original"`,
    /// `"exif-datetime"`, `"filename"`, `"file-created"`, `"file-modified"`.
    pub label: String,
    /// `YYYY-MM-DD`.
    pub date: String,
}

/* ------------------------------------------------------------------ */
/* Command                                                             */
/* ------------------------------------------------------------------ */

/// Analyze a list of evidence files inside a case folder.
///
/// `files_json` is a JSON array of relative-path strings or library-file-like
/// objects with a `relativePath` key. Files are deduplicated and capped by
/// `max_files` (default 5000, clamped to 1..=20000). Errors are per-file: the
/// returned vector always has one entry per requested file and a failure only
/// populates that entry's `error`.
pub fn analyze_evidence_blocking(
    folder_path: String,
    files_json: String,
    max_files: Option<usize>,
) -> Result<Vec<EvidenceAnalysis>, String> {
    let root = directory_arg(&folder_path)?;
    let files = parse_files_json(&files_json)?;
    let cap = max_files
        .unwrap_or(DEFAULT_MAX_FILES)
        .clamp(1, MAX_FILES_CAP);
    Ok(files
        .into_iter()
        .take(cap)
        .map(|relative_path| analyze_one(&root, &relative_path))
        .collect())
}

/// Panic-guarded wrapper around one file's analysis.
fn analyze_one(root: &Path, relative_path: &str) -> EvidenceAnalysis {
    let base = base_analysis(relative_path);
    match std::panic::catch_unwind(AssertUnwindSafe(|| analyze_one_inner(root, relative_path))) {
        Ok(Ok(analysis)) => analysis,
        Ok(Err(error)) => EvidenceAnalysis {
            error: Some(error),
            ..base
        },
        Err(_) => EvidenceAnalysis {
            error: Some("metadata analysis failed on malformed input".to_string()),
            ..base
        },
    }
}

/// Analysis skeleton used when a file cannot be read at all.
fn base_analysis(relative_path: &str) -> EvidenceAnalysis {
    let file_name = Path::new(relative_path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| relative_path.to_string());
    EvidenceAnalysis {
        relative_path: relative_path.to_string(),
        file_name,
        file_type: file_type_for(Path::new(relative_path)).to_string(),
        size_bytes: 0,
        sha256: None,
        file_created: None,
        file_modified: None,
        file_accessed: None,
        pdf: None,
        image: None,
        filename_date: None,
        document_date: None,
        document_date_candidates: Vec::new(),
        metadata_dates: Vec::new(),
        aligned: None,
        red_flag: false,
        flags: Vec::new(),
        extracted_chars: 0,
        ocr_used: false,
        error: None,
    }
}

fn analyze_one_inner(root: &Path, relative_path: &str) -> Result<EvidenceAnalysis, String> {
    let path = safe_join_path(root, relative_path)?;
    if !path.is_file() {
        return Err(format!("file not found: {relative_path}"));
    }
    let metadata = fs::metadata(&path)
        .map_err(|error| format!("could not read metadata for {relative_path}: {error}"))?;

    let mut analysis = base_analysis(relative_path);
    analysis.size_bytes = metadata.len();
    analysis.file_created = metadata.created().ok().map(system_time_rfc3339);
    analysis.file_modified = metadata.modified().ok().map(system_time_rfc3339);
    analysis.file_accessed = metadata.accessed().ok().map(system_time_rfc3339);
    analysis.file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| relative_path.to_string());
    analysis.file_type = file_type_for(&path).to_string();

    // Filename date is both a candidate and a metadata date.
    if let Some(date) = date_from_filename(&analysis.file_name) {
        analysis.filename_date = Some(date.clone());
        analysis.document_date_candidates.push(DateCandidate {
            date,
            source: "filename".to_string(),
            context: Some(analysis.file_name.clone()),
            date_hint: false,
        });
    }

    // Cached text (written by library.rs) is the text source for dates.
    let index_text = load_index_text(root, relative_path);
    let mut text = String::new();

    match analysis.file_type.as_str() {
        "pdf" => {
            match read_pdf_metadata(&path) {
                Ok((pdf, dates, sha256)) => {
                    analysis.sha256 = Some(sha256);
                    for (label, date) in dates {
                        analysis.metadata_dates.push(MetadataDate { label, date });
                    }
                    analysis.pdf = Some(pdf);
                }
                Err(error) => analysis.error = Some(error),
            }
            // Prefer the cached index; fall back to the PDF text layer so dates
            // are available even if the bulk text index has not been built.
            if let Some(index_text) = index_text {
                text = index_text;
            }
            if text.trim().is_empty() {
                if let Ok(extracted) = crate::library::extract_document_text(
                    root.to_string_lossy().into_owned(),
                    relative_path.to_string(),
                ) {
                    if !extracted.trim().is_empty() {
                        text = extracted;
                    }
                }
            }
        }
        "image" => {
            match read_image_metadata(&path) {
                Ok((image, dates)) => {
                    for (label, date) in dates {
                        analysis.metadata_dates.push(MetadataDate { label, date });
                    }
                    analysis.image = Some(image);
                }
                // Corrupt EXIF must never fail the file analysis.
                Err(error) => analysis
                    .flags
                    .push(format!("Image metadata could not be read: {error}")),
            }
            if let Some(index_text) = index_text {
                text = index_text;
            } else {
                match read_ocr_text(&path, analysis.size_bytes) {
                    Ok(ocr_text) => {
                        text = ocr_text;
                        analysis.ocr_used = true;
                    }
                    Err(error) => analysis.flags.push(error),
                }
            }
        }
        _ => {
            if let Some(index_text) = index_text {
                text = index_text;
            }
        }
    }

    analysis.extracted_chars = text.chars().count();
    let text_candidates = extract_date_candidates(&text);
    analysis.document_date_candidates.extend(text_candidates);
    analysis.document_date = choose_document_date(&analysis.document_date_candidates);

    // Metadata date list: PDF/EXIF first (already added), then filename and
    // filesystem timestamps.
    if let Some(date) = &analysis.filename_date {
        analysis.metadata_dates.push(MetadataDate {
            label: "filename".to_string(),
            date: date.clone(),
        });
    }
    if let Some(date) = analysis.file_created.as_deref().and_then(rfc3339_date) {
        analysis.metadata_dates.push(MetadataDate {
            label: "file-created".to_string(),
            date,
        });
    }
    if let Some(date) = analysis.file_modified.as_deref().and_then(rfc3339_date) {
        analysis.metadata_dates.push(MetadataDate {
            label: "file-modified".to_string(),
            date,
        });
    }
    dedupe_metadata_dates(&mut analysis.metadata_dates);

    audit_analysis(&mut analysis);
    Ok(analysis)
}

/// Async command wrapper: metadata/OCR analysis can take minutes on a real
/// production folder, so it must never run on the webview/IPC thread (the
/// Windows WebView2 UI freezes if native OCR blocks there).
#[tauri::command]
pub async fn analyze_evidence(
    folder_path: String,
    files_json: String,
    max_files: Option<usize>,
) -> Result<Vec<EvidenceAnalysis>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        analyze_evidence_blocking(folder_path, files_json, max_files)
    })
    .await
    .map_err(|error| format!("metadata analysis task failed: {error}"))?
}

/* ------------------------------------------------------------------ */
/* PDF metadata                                                        */
/* ------------------------------------------------------------------ */

fn read_pdf_metadata(
    path: &Path,
) -> Result<(PdfMetadata, Vec<(String, String)>, String), String> {
    let document = lopdf::Document::load(path)
        .map_err(|error| format!("could not open PDF: {error}"))?;

    // Whole-file forensic scan: SHA-256, revision markers, linearisation.
    let (sha256, eof_count, linearized) = scan_pdf_file(path)?;

    let mut pdf = PdfMetadata {
        pdf_version: Some(document.version.clone()),
        encrypted: Some(document.is_encrypted()),
        page_count: Some(document.get_pages().len() as u32),
        eof_count: Some(eof_count),
        revision_count: Some(eof_count),
        linearized: Some(linearized),
        object_count: Some(document.objects.len()),
        ..Default::default()
    };

    pdf.info = read_pdf_info_map(&document);
    pdf.title = pdf.info.get("Title").cloned();
    pdf.author = pdf.info.get("Author").cloned();
    pdf.subject = pdf.info.get("Subject").cloned();
    pdf.keywords = pdf.info.get("Keywords").cloned();
    pdf.creator = pdf.info.get("Creator").cloned();
    pdf.producer = pdf.info.get("Producer").cloned();
    pdf.raw_creation_date = pdf.info.get("CreationDate").cloned();
    pdf.raw_mod_date = pdf.info.get("ModDate").cloned();

    let mut dates: Vec<(String, String)> = Vec::new();
    let mut offset_malformed = false;
    if let Some(raw) = pdf.raw_creation_date.clone() {
        offset_malformed |= pdf_date_offset_malformed(&raw);
        if let Some(date) = parse_pdf_date(&raw) {
            pdf.creation_date = Some(date.clone());
            dates.push(("pdf-created".to_string(), date));
        }
    }
    if let Some(raw) = pdf.raw_mod_date.clone() {
        offset_malformed |= pdf_date_offset_malformed(&raw);
        if let Some(date) = parse_pdf_date(&raw) {
            pdf.mod_date = Some(date.clone());
            dates.push(("pdf-modified".to_string(), date));
        }
    }
    pdf.offset_malformed = Some(offset_malformed);

    // XMP packet (decompressed inline metadata stream).
    pdf.xmp = read_xmp_metadata(&document);

    // Per-page geometry/encoding audit + anomaly register.
    let pages = audit_pdf_pages(&document);
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    pdf.anomalies = Some(build_pdf_anomalies(&pdf, &pages, &file_name));
    pdf.pages = Some(pages);

    Ok((pdf, dates, sha256))
}

/// Read every string-ish entry of the `/Info` dictionary (references dereferenced).
fn read_pdf_info_map(document: &lopdf::Document) -> BTreeMap<String, String> {
    let mut info: BTreeMap<String, String> = BTreeMap::new();
    let info_object = match document.trailer.get(b"Info") {
        Ok(object) => object,
        Err(_) => return info,
    };
    let info_object = deref_object(document, info_object);
    if let Ok(dictionary) = info_object.as_dict() {
        for (key, value) in dictionary.iter() {
            let key = String::from_utf8_lossy(key).into_owned();
            if let Some(decoded) = pdf_object_to_string(deref_object(document, value)) {
                info.insert(key, decoded);
            }
        }
    }
    info
}

/// Decode a PDF `/Info` value into a readable string (strings especially).
fn pdf_object_to_string(object: &lopdf::Object) -> Option<String> {
    match object {
        lopdf::Object::String(bytes, _) => Some(decode_pdf_string(bytes)),
        lopdf::Object::Name(name) => Some(String::from_utf8_lossy(name).into_owned()),
        lopdf::Object::Integer(value) => Some(value.to_string()),
        lopdf::Object::Real(value) => Some(value.to_string()),
        lopdf::Object::Boolean(value) => Some(value.to_string()),
        lopdf::Object::Null => Some("null".to_string()),
        _ => None,
    }
}

/// PDF text strings are either UTF-16BE with a BOM, UTF-8, or Latin-1.
fn decode_pdf_string(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.iter().all(|byte| byte.is_ascii()) {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    bytes.iter().map(|byte| *byte as char).collect()
}

/// Parse a PDF date (`D:YYYYMMDDHHmmSSOHH'mm'`, sometimes without the `D:`).
fn parse_pdf_date(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let source = match trimmed.find("D:") {
        Some(position) => &trimmed[position + 2..],
        None => trimmed,
    };
    let digits: String = source
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect();
    if digits.len() >= 8 {
        let year = digits.get(0..4)?.parse().ok()?;
        let month = digits.get(4..6)?.parse().ok()?;
        let day = digits.get(6..8)?.parse().ok()?;
        if let Some(date) = make_iso_date(year, month, day) {
            return Some(date);
        }
    }
    // Fallback: an ISO-ish date inside the value (some producers write it plain).
    date_from_iso_text(trimmed)
}

/* ------------------------------------------------------------------ */
/* PDF forensic audit                                                  */
/* ------------------------------------------------------------------ */

/// Stream the file once to compute SHA-256 and count `%%EOF` markers and the
/// `/Linearized` hint without loading huge PDFs into memory.
fn scan_pdf_file(path: &Path) -> Result<(String, usize, bool), String> {
    use std::io::Read;

    const CHUNK_BYTES: usize = 64 * 1024;
    const EOF_NEEDLE: &[u8] = b"%%EOF";
    const LINEARIZED_NEEDLE: &[u8] = b"/Linearized";

    let file = fs::File::open(path)
        .map_err(|error| format!("could not read PDF bytes: {error}"))?;
    let mut reader = BufReader::with_capacity(CHUNK_BYTES, file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; CHUNK_BYTES];
    let mut carry: Vec<u8> = Vec::new();
    let mut eof_count = 0usize;
    let mut linearized = false;

    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("could not read PDF bytes: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);

        let mut window = Vec::with_capacity(carry.len() + read);
        window.extend_from_slice(&carry);
        window.extend_from_slice(&buffer[..read]);
        eof_count += count_crossing_occurrences(&window, EOF_NEEDLE, carry.len());
        if window
            .windows(LINEARIZED_NEEDLE.len())
            .any(|candidate| candidate == LINEARIZED_NEEDLE)
        {
            linearized = true;
        }
        let keep = window.len().saturating_sub(LINEARIZED_NEEDLE.len() - 1);
        carry = window[keep..].to_vec();
    }

    Ok((format!("{:x}", hasher.finalize()), eof_count, linearized))
}

/// Count needle matches that end after `carry_len` (bytes already scanned in
/// the previous chunk), so markers straddling a read boundary are counted once.
fn count_crossing_occurrences(haystack: &[u8], needle: &[u8], carry_len: usize) -> usize {
    if needle.is_empty() || haystack.len() < needle.len() {
        return 0;
    }
    haystack
        .windows(needle.len())
        .enumerate()
        .filter(|(index, window)| *window == needle && index + needle.len() > carry_len)
        .count()
}

/// Resolve a PDF object reference to its target (returns the input on failure).
fn deref_object<'a>(
    document: &'a lopdf::Document,
    object: &'a lopdf::Object,
) -> &'a lopdf::Object {
    document
        .dereference(object)
        .map(|(_, dereferenced)| dereferenced)
        .unwrap_or(object)
}

/// `true` when a raw PDF date's offset is not a well-formed `±HH'MM'` value.
fn pdf_date_offset_malformed(raw: &str) -> bool {
    let trimmed = raw.trim();
    let source = match trimmed.find("D:") {
        Some(position) => &trimmed[position + 2..],
        None => trimmed,
    };
    let digits_end = source
        .char_indices()
        .find(|(_, character)| !character.is_ascii_digit())
        .map(|(index, _)| index)
        .unwrap_or(source.len());
    let remainder = &source[digits_end..];
    if remainder.is_empty() || remainder == "Z" {
        // No offset (treated as local time by the spec) or UTC — well formed.
        return false;
    }
    !pdf_offset_regex().is_match(remainder)
}

fn pdf_offset_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[+-]\d{2}'\d{2}'?$").expect("static PDF date offset regex")
    })
}

/// Find and decompress the XMP `/Metadata` stream, if any.
fn read_xmp_metadata(document: &lopdf::Document) -> Option<PdfXmpMetadata> {
    let bytes = find_metadata_stream(document)?;
    let mut xmp = PdfXmpMetadata {
        bytes: Some(bytes.len()),
        ..Default::default()
    };
    let text = String::from_utf8_lossy(&bytes);
    xmp.create_date = xmp_value(&text, "CreateDate");
    xmp.mod_date = xmp_value(&text, "ModifyDate");
    xmp.document_id = xmp_value(&text, "DocumentID");
    xmp.instance_id = xmp_value(&text, "InstanceID");
    Some(xmp)
}

fn find_metadata_stream(document: &lopdf::Document) -> Option<Vec<u8>> {
    // 1) Catalog `/Metadata`.
    if let Ok(root) = document.trailer.get(b"Root") {
        let root = deref_object(document, root);
        if let Ok(catalog) = root.as_dict() {
            if let Ok(metadata) = catalog.get(b"Metadata") {
                let metadata = deref_object(document, metadata);
                if let Ok(stream) = metadata.as_stream() {
                    return Some(stream_bytes(stream));
                }
            }
        }
    }
    // 2) Any `/Type /Metadata` (or XML subtype) stream object.
    for object in document.objects.values() {
        if let lopdf::Object::Stream(stream) = object {
            let is_metadata = stream
                .dict
                .get(b"Type")
                .ok()
                .and_then(|value| value.as_name_str().ok())
                .map(|name| name.eq_ignore_ascii_case("Metadata"))
                .unwrap_or(false)
                || stream
                    .dict
                    .get(b"Subtype")
                    .ok()
                    .and_then(|value| value.as_name_str().ok())
                    .map(|name| name.eq_ignore_ascii_case("XML"))
                    .unwrap_or(false);
            if is_metadata {
                return Some(stream_bytes(stream));
            }
        }
    }
    None
}

/// Decompress a metadata stream, falling back to the raw bytes when a malformed
/// filter chain cannot be decompressed (parsing then simply finds no fields).
fn stream_bytes(stream: &lopdf::Stream) -> Vec<u8> {
    stream
        .decompressed_content()
        .unwrap_or_else(|_| stream.content.clone())
}

/// Tolerant XMP field lookup: element form `<xmp:Name>value</xmp:Name>` or
/// attribute form `Name="value"`. Namespaces prefixes are ignored.
fn xmp_value(xmp: &str, local_name: &str) -> Option<String> {
    let element_pattern = format!(
        r"(?is)<(?:[A-Za-z0-9_.-]+:)?{local_name}(?:\s[^>]*)?>(.*?)</(?:[A-Za-z0-9_.-]+:)?{local_name}\s*>"
    );
    if let Ok(regex) = Regex::new(&element_pattern) {
        if let Some(captures) = regex.captures(xmp) {
            if let Some(value) = captures.get(1) {
                let cleaned = clean_xmp_value(value.as_str());
                if !cleaned.is_empty() {
                    return Some(cleaned);
                }
            }
        }
    }
    let attribute_pattern = format!(
        r#"(?is)(?:[A-Za-z0-9_.-]+:)?{local_name}\s*=\s*(?:"([^"]*)"|'([^']*)')"#
    );
    if let Ok(regex) = Regex::new(&attribute_pattern) {
        if let Some(captures) = regex.captures(xmp) {
            for index in [1usize, 2] {
                if let Some(value) = captures.get(index) {
                    let cleaned = clean_xmp_value(value.as_str());
                    if !cleaned.is_empty() {
                        return Some(cleaned);
                    }
                }
            }
        }
    }
    None
}

fn clean_xmp_value(value: &str) -> String {
    decode_xml_entities(value.trim()).trim().to_string()
}

/// Decode XML entities in XMP values (`&amp;`, numeric references, ...).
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
            _ => {
                let decoded = if let Some(hex) = entity
                    .strip_prefix("#x")
                    .or_else(|| entity.strip_prefix("#X"))
                {
                    u32::from_str_radix(hex, 16)
                        .ok()
                        .and_then(char::from_u32)
                } else if let Some(decimal) = entity.strip_prefix('#') {
                    decimal.parse::<u32>().ok().and_then(char::from_u32)
                } else {
                    None
                };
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

/* -------------------------- page audit ---------------------------- */

struct PageImageInfo {
    width: u32,
    height: u32,
    filter: Option<String>,
    color_space: Option<String>,
    bits_per_component: Option<u32>,
    area: u64,
}

/// Audit geometry/encoding/text of (at most 200) PDF pages.
fn audit_pdf_pages(document: &lopdf::Document) -> Vec<PdfPageAudit> {
    let mut audits: Vec<PdfPageAudit> = Vec::new();
    let pages: Vec<(u32, lopdf::ObjectId)> = document
        .get_pages()
        .iter()
        .map(|(number, id)| (*number, *id))
        .take(MAX_PAGE_AUDITS)
        .collect();

    for (page_number, page_id) in pages {
        let page_object = match document.get_object(page_id) {
            Ok(object) => object,
            Err(_) => continue,
        };
        let page_dict = match page_object.as_dict() {
            Ok(dictionary) => dictionary,
            Err(_) => continue,
        };

        let media_box = inherited_page_object(document, page_dict, b"MediaBox")
            .and_then(|object| object.as_array().ok())
            .and_then(|values| media_box_dimensions(document, values));
        let (width_pt, height_pt) = match media_box {
            Some((width, height)) => (Some(round2(width)), Some(round2(height))),
            None => (None, None),
        };

        let image = largest_page_image(document, page_dict);
        let image_width = image.as_ref().map(|image| image.width);
        let image_height = image.as_ref().map(|image| image.height);
        let filter = image.as_ref().and_then(|image| image.filter.clone());
        let color_space = image.as_ref().and_then(|image| image.color_space.clone());
        let bits_per_component = image.as_ref().and_then(|image| image.bits_per_component);
        let dpi = derive_dpi(image_width, image_height, width_pt, height_pt);

        let text_chars = document
            .extract_text(&[page_number])
            .map(|text| page_text_chars(&text))
            .unwrap_or(0);

        audits.push(PdfPageAudit {
            page: page_number,
            width_pt,
            height_pt,
            image_width,
            image_height,
            filter,
            color_space,
            bits_per_component,
            dpi,
            text_chars: Some(text_chars),
        });
    }
    audits
}

/// Count meaningful text-layer characters on a page.
///
/// lopdf renders glyphs it cannot map (fonts without a ToUnicode CMap) as the
/// placeholder `?Identity-H Unimplemented?`; those runs are removed before
/// counting so a page is not reported as having 100k characters of fake text.
fn page_text_chars(text: &str) -> usize {
    text.replace("?Identity-H Unimplemented?", "")
        .chars()
        .filter(|character| !character.is_whitespace())
        .count()
}

/// Look up a page attribute, walking `/Parent` for inherited entries
/// (`MediaBox` and `Resources` typically live on the page tree node).
fn inherited_page_object<'a>(
    document: &'a lopdf::Document,
    page_dict: &'a lopdf::Dictionary,
    key: &[u8],
) -> Option<&'a lopdf::Object> {
    let mut dictionary = page_dict;
    for _ in 0..8 {
        if let Ok(value) = dictionary.get(key) {
            return Some(deref_object(document, value));
        }
        let parent = dictionary.get(b"Parent").ok()?;
        let parent = deref_object(document, parent);
        dictionary = parent.as_dict().ok()?;
    }
    None
}

fn media_box_dimensions(
    document: &lopdf::Document,
    values: &[lopdf::Object],
) -> Option<(f64, f64)> {
    if values.len() < 4 {
        return None;
    }
    let mut numbers: Vec<f64> = Vec::with_capacity(4);
    for value in values.iter().take(4) {
        numbers.push(object_number(document, value)?);
    }
    let width = (numbers[2] - numbers[0]).abs();
    let height = (numbers[3] - numbers[1]).abs();
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    Some((width, height))
}

fn object_number(document: &lopdf::Document, object: &lopdf::Object) -> Option<f64> {
    match deref_object(document, object) {
        lopdf::Object::Integer(value) => Some(*value as f64),
        lopdf::Object::Real(value) => Some(*value as f64),
        _ => None,
    }
}

fn object_u32(document: &lopdf::Document, object: &lopdf::Object) -> Option<u32> {
    match deref_object(document, object) {
        lopdf::Object::Integer(value) => u32::try_from(*value).ok(),
        lopdf::Object::Real(value) => {
            if value.is_finite() && *value >= 0.0 {
                Some(*value as u32)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Largest image XObject referenced directly by the page's resources.
fn largest_page_image(
    document: &lopdf::Document,
    page_dict: &lopdf::Dictionary,
) -> Option<PageImageInfo> {
    let resources = inherited_page_object(document, page_dict, b"Resources")?;
    let resources = resources.as_dict().ok()?;
    let xobjects = resources.get(b"XObject").ok()?;
    let xobjects = deref_object(document, xobjects).as_dict().ok()?;

    let mut best: Option<PageImageInfo> = None;
    for (_, value) in xobjects.iter() {
        let stream = match deref_object(document, value).as_stream() {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        let subtype = stream
            .dict
            .get(b"Subtype")
            .ok()
            .and_then(|object| object.as_name_str().ok())
            .unwrap_or("");
        if !subtype.eq_ignore_ascii_case("Image") {
            continue;
        }
        let width = stream
            .dict
            .get(b"Width")
            .ok()
            .and_then(|object| object_u32(document, object))
            .unwrap_or(0);
        let height = stream
            .dict
            .get(b"Height")
            .ok()
            .and_then(|object| object_u32(document, object))
            .unwrap_or(0);
        if width == 0 || height == 0 {
            continue;
        }
        let filter = stream
            .filters()
            .ok()
            .filter(|filters| !filters.is_empty())
            .map(|filters| filters.join("+"));
        let color_space = stream
            .dict
            .get(b"ColorSpace")
            .ok()
            .and_then(|object| color_space_string(document, object));
        let bits_per_component = stream
            .dict
            .get(b"BitsPerComponent")
            .ok()
            .and_then(|object| object_u32(document, object));
        let info = PageImageInfo {
            width,
            height,
            filter,
            color_space,
            bits_per_component,
            area: width as u64 * height as u64,
        };
        if best
            .as_ref()
            .map(|best| info.area > best.area)
            .unwrap_or(true)
        {
            best = Some(info);
        }
    }
    best
}

fn color_space_string(
    document: &lopdf::Document,
    object: &lopdf::Object,
) -> Option<String> {
    match deref_object(document, object) {
        lopdf::Object::Name(name) => Some(String::from_utf8_lossy(name).into_owned()),
        lopdf::Object::Array(values) => {
            let names: Vec<String> = values
                .iter()
                .filter_map(|value| match deref_object(document, value) {
                    lopdf::Object::Name(name) => {
                        Some(String::from_utf8_lossy(name).into_owned())
                    }
                    _ => None,
                })
                .collect();
            if names.is_empty() {
                None
            } else {
                Some(names.join("+"))
            }
        }
        _ => None,
    }
}

/// Derived print resolution: pixels / (points / 72), averaged over both axes.
fn derive_dpi(
    image_width: Option<u32>,
    image_height: Option<u32>,
    width_pt: Option<f64>,
    height_pt: Option<f64>,
) -> Option<f64> {
    let image_width = image_width? as f64;
    let image_height = image_height? as f64;
    let width_pt = width_pt?;
    let height_pt = height_pt?;
    if width_pt <= 0.0 || height_pt <= 0.0 {
        return None;
    }
    let candidates: Vec<f64> = [
        image_width / (width_pt / 72.0),
        image_height / (height_pt / 72.0),
    ]
    .into_iter()
    .filter(|dpi| dpi.is_finite() && *dpi > 1.0)
    .collect();
    if candidates.is_empty() {
        return None;
    }
    let average = candidates.iter().sum::<f64>() / candidates.len() as f64;
    let rounded = (average * 10.0).round() / 10.0;
    if rounded.is_finite() && rounded > 0.0 {
        Some(rounded)
    } else {
        None
    }
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/* ------------------------ anomaly register ----------------------- */

fn push_anomaly(
    anomalies: &mut Vec<ForensicAnomaly>,
    severity: &str,
    title: &str,
    evidence: String,
    why: &str,
) {
    let id = format!("A{}", anomalies.len() + 1);
    anomalies.push(ForensicAnomaly {
        id,
        title: title.to_string(),
        evidence,
        why: Some(why.to_string()),
        severity: severity.to_string(),
    });
}

/// Build the PDF anomaly register from metadata, raw byte counters and page
/// audits. Ids are assigned in report order (`A1`, `A2`, ...).
fn build_pdf_anomalies(
    pdf: &PdfMetadata,
    pages: &[PdfPageAudit],
    file_name: &str,
) -> Vec<ForensicAnomaly> {
    let mut anomalies: Vec<ForensicAnomaly> = Vec::new();
    let raw_created = pdf.raw_creation_date.clone().unwrap_or_default();
    let raw_modified = pdf.raw_mod_date.clone().unwrap_or_default();

    // A1/A2: creation vs modification dates.
    if let (Some(created_raw), Some(modified_raw)) =
        (&pdf.raw_creation_date, &pdf.raw_mod_date)
    {
        if created_raw != modified_raw {
            let created = pdf.creation_date.as_deref().and_then(parse_iso_text_date);
            let modified = pdf.mod_date.as_deref().and_then(parse_iso_text_date);
            let backdated = matches!((created, modified), (Some(created), Some(modified)) if modified < created);
            if backdated {
                push_anomaly(
                    &mut anomalies,
                    "high",
                    "Modification date precedes creation date",
                    format!("CreationDate {created_raw}; ModDate {modified_raw}"),
                    "A PDF cannot be modified before it was created; this points to edited or back-dated metadata.",
                );
            } else {
                push_anomaly(
                    &mut anomalies,
                    "medium",
                    "CreationDate and ModDate differ",
                    format!("CreationDate {created_raw}; ModDate {modified_raw}"),
                    "Any difference means the document was re-saved after creation; check whether the content was altered or only the metadata.",
                );
            }
        }
    }

    // A3: incremental revisions.
    let eof_count = pdf.eof_count.unwrap_or(0);
    let revision_count = pdf.revision_count.unwrap_or(eof_count);
    if eof_count > 1 || revision_count > 1 {
        push_anomaly(
            &mut anomalies,
            "medium",
            "Multiple PDF revisions (incremental updates)",
            format!("%%EOF markers: {eof_count}; revision count: {revision_count}"),
            "Each incremental save appends a revision; multiple revisions can preserve earlier versions of the document content.",
        );
    }

    // A4: malformed date offsets. A single missing zero (e.g. -5'00') is
    // more significant than the extra trailing apostrophe some producers emit
    // (e.g. -05'00''), which we record as medium so a whole batch of house-style
    // metadata does not drown the genuinely malformed offsets.
    if pdf.offset_malformed == Some(true) {
        let extra_trailing_quote = raw_created.contains("''") || raw_modified.contains("''");
        push_anomaly(
            &mut anomalies,
            if extra_trailing_quote { "medium" } else { "high" },
            "Malformed PDF date offset",
            format!("CreationDate {raw_created}; ModDate {raw_modified}"),
            "PDF dates use ±HH'MM' offsets; a malformed offset (for example -5'00' instead of -05'00') suggests hand-edited metadata or non-standard tooling.",
        );
    }

    // A5: missing XMP identifiers.
    let missing_xmp: Vec<&str> = match &pdf.xmp {
        Some(xmp) => {
            let mut missing: Vec<&str> = Vec::new();
            if xmp
                .document_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .is_none()
            {
                missing.push("DocumentID");
            }
            if xmp
                .instance_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .is_none()
            {
                missing.push("InstanceID");
            }
            missing
        }
        None => vec!["DocumentID", "InstanceID"],
    };
    if !missing_xmp.is_empty() {
        let evidence = match &pdf.xmp {
            Some(xmp) => format!(
                "XMP packet present ({} bytes); missing {}",
                xmp.bytes.unwrap_or(0),
                missing_xmp.join(", ")
            ),
            None => format!(
                "No XMP metadata stream; {} absent",
                missing_xmp.join(", ")
            ),
        };
        push_anomaly(
            &mut anomalies,
            "medium",
            "XMP document identifiers missing",
            evidence,
            "Most PDF producers write xmpMM DocumentID/InstanceID; absent IDs can indicate metadata stripping or an anonymising re-export.",
        );
    }

    // A6: filename date vs embedded creation date.
    if let Some(filename_date) = date_from_filename(file_name) {
        if let (Some(filename_parsed), Some(creation)) = (
            parse_iso_text_date(&filename_date),
            pdf.creation_date.as_deref().and_then(parse_iso_text_date),
        ) {
            let difference = (filename_parsed - creation).num_days().abs();
            if difference > FILENAME_CREATION_TOLERANCE_DAYS {
                push_anomaly(
                    &mut anomalies,
                    "medium",
                    "Filename date differs from PDF creation date",
                    format!("Filename date {filename_date}; CreationDate {raw_created}"),
                    "The file name and the embedded creation date disagree by more than 30 days; the document may have been renamed or its metadata edited.",
                );
            }
        }
    }

    // A7+: page geometry/encoding/resolution findings.
    append_page_anomalies(&mut anomalies, pages);
    anomalies
}

/// Page-level anomalies: mixed encodings/colour spaces, irregular MediaBoxes
/// and unusual derived DPI (low severity).
fn append_page_anomalies(anomalies: &mut Vec<ForensicAnomaly>, pages: &[PdfPageAudit]) {
    let filters = unique_sorted_strings(pages.iter().filter_map(|page| page.filter.clone()));
    if filters.len() > 1 {
        push_anomaly(
            anomalies,
            "medium",
            "Mixed image encodings across pages",
            format!("Filters: {}", filters.join(", ")),
            "Pages compressed with different filters usually come from different scanners or were inserted later; verify page order and provenance.",
        );
    }

    let colour_spaces =
        unique_sorted_strings(pages.iter().filter_map(|page| page.color_space.clone()));
    if colour_spaces.len() > 1 {
        push_anomaly(
            anomalies,
            "medium",
            "Mixed image colour spaces across pages",
            format!("ColorSpace: {}", colour_spaces.join(", ")),
            "Different colour spaces on one document's pages indicate mixed sources or re-processing.",
        );
    }

    let widths: Vec<f64> = pages
        .iter()
        .filter_map(|page| page.width_pt)
        .filter(|width| width.is_finite() && *width > 0.0)
        .collect();
    let heights: Vec<f64> = pages
        .iter()
        .filter_map(|page| page.height_pt)
        .filter(|height| height.is_finite() && *height > 0.0)
        .collect();
    let width_variation = relative_variation(&widths);
    let height_variation = relative_variation(&heights);
    if width_variation
        .map(|variation| variation > PAGE_BOX_VARIATION_TOLERANCE)
        .unwrap_or(false)
        || height_variation
            .map(|variation| variation > PAGE_BOX_VARIATION_TOLERANCE)
            .unwrap_or(false)
    {
        if let (Some((min_width, max_width)), Some((min_height, max_height))) =
            (min_max(&widths), min_max(&heights))
        {
            push_anomaly(
                anomalies,
                "low",
                "Irregular page dimensions",
                format!(
                    "Width {min_width:.1}-{max_width:.1} pt, height {min_height:.1}-{max_height:.1} pt across {} pages",
                    pages.len()
                ),
                "Page boxes that vary by more than 5% usually indicate mixed scan sizes or orientations; confirm the page geometry was not altered.",
            );
        }
    }

    let dpi_values: Vec<(u32, f64)> = pages
        .iter()
        .filter_map(|page| page.dpi.map(|dpi| (page.page, dpi)))
        .collect();
    let low: Vec<(u32, f64)> = dpi_values
        .iter()
        .copied()
        .filter(|(_, dpi)| *dpi < DPI_LOW_THRESHOLD)
        .collect();
    if !low.is_empty() {
        let (page, lowest) = low
            .iter()
            .copied()
            .fold((low[0].0, low[0].1), |best, candidate| {
                if candidate.1 < best.1 {
                    candidate
                } else {
                    best
                }
            });
        push_anomaly(
            anomalies,
            "low",
            "Very low image resolution",
            format!(
                "{} page(s) below {:.0} DPI; lowest {lowest:.1} DPI on page {page}",
                low.len(),
                DPI_LOW_THRESHOLD
            ),
            "Low-resolution scans can obscure detail and are common after aggressive downsampling or re-compression.",
        );
    }

    let high: Vec<(u32, f64)> = dpi_values
        .iter()
        .copied()
        .filter(|(_, dpi)| *dpi > DPI_HIGH_THRESHOLD)
        .collect();
    if !high.is_empty() {
        let (page, highest) = high
            .iter()
            .copied()
            .fold((high[0].0, high[0].1), |best, candidate| {
                if candidate.1 > best.1 {
                    candidate
                } else {
                    best
                }
            });
        push_anomaly(
            anomalies,
            "low",
            "Unusually high image resolution",
            format!(
                "{} page(s) above {:.0} DPI; highest {highest:.1} DPI on page {page}",
                high.len(),
                DPI_HIGH_THRESHOLD
            ),
            "DPI far above print resolution can indicate upscaling or duplicated page content.",
        );
    }
}

fn unique_sorted_strings(iter: impl Iterator<Item = String>) -> Vec<String> {
    let mut values: Vec<String> = iter
        .filter(|value| !value.trim().is_empty())
        .collect();
    values.sort();
    values.dedup();
    values
}

fn min_max(values: &[f64]) -> Option<(f64, f64)> {
    let mut iter = values.iter().copied().filter(|value| value.is_finite());
    let first = iter.next()?;
    let mut minimum = first;
    let mut maximum = first;
    for value in iter {
        if value < minimum {
            minimum = value;
        }
        if value > maximum {
            maximum = value;
        }
    }
    Some((minimum, maximum))
}

fn relative_variation(values: &[f64]) -> Option<f64> {
    if values.len() < 2 {
        return None;
    }
    let (minimum, maximum) = min_max(values)?;
    if maximum <= 0.0 {
        return None;
    }
    Some((maximum - minimum) / maximum)
}

/* ------------------------------------------------------------------ */
/* Image metadata                                                      */
/* ------------------------------------------------------------------ */

fn read_image_metadata(path: &Path) -> Result<(ImageMetadata, Vec<(String, String)>), String> {
    let mut image = ImageMetadata::default();

    if let Ok(size) = imagesize::size(path) {
        image.width = Some(size.width);
        image.height = Some(size.height);
    }
    image.format = Some(detect_image_format(path));

    let mut dates: Vec<(String, String)> = Vec::new();
    if let Ok(file) = fs::File::open(path) {
        let mut reader = BufReader::new(file);
        // A missing/corrupt EXIF block leaves the dimension metadata intact.
        if let Ok(exif) = exif::Reader::new().read_from_container(&mut reader) {
            for field in exif.fields() {
                let label = field.tag.to_string();
                let value = field.display_value().to_string();
                if !label.is_empty() && !value.trim().is_empty() {
                    image.exif.insert(label, value);
                }
            }
            image.date_time = exif_field_text(&exif, exif::Tag::DateTime);
            image.date_time_original = exif_field_text(&exif, exif::Tag::DateTimeOriginal);
            image.make = exif_field_text(&exif, exif::Tag::Make);
            image.model = exif_field_text(&exif, exif::Tag::Model);
            image.software = exif_field_text(&exif, exif::Tag::Software);
            image.gps = exif_gps_text(&exif);

            if let Some(raw) = &image.date_time_original {
                if let Some(date) = parse_exif_date(raw) {
                    dates.push(("exif-original".to_string(), date));
                }
            }
            if let Some(raw) = &image.date_time {
                if let Some(date) = parse_exif_date(raw) {
                    dates.push(("exif-datetime".to_string(), date));
                }
            }
        }
    }

    Ok((image, dates))
}

fn exif_field_text(exif: &exif::Exif, tag: exif::Tag) -> Option<String> {
    let field = exif.get_field(tag, exif::In::PRIMARY)?;
    let value = field.display_value().to_string();
    // String EXIF fields are quoted by the display formatter (e.g. "\"Apple\"");
    // store the human-readable value without the outer quotes.
    let value = value
        .trim()
        .trim_matches('"')
        .trim()
        .to_string();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

fn exif_gps_text(exif: &exif::Exif) -> Option<String> {
    let latitude = exif_field_text(exif, exif::Tag::GPSLatitude)?;
    let longitude = exif_field_text(exif, exif::Tag::GPSLongitude)?;
    let latitude_ref = exif_field_text(exif, exif::Tag::GPSLatitudeRef).unwrap_or_default();
    let longitude_ref = exif_field_text(exif, exif::Tag::GPSLongitudeRef).unwrap_or_default();
    let text = format!("{latitude} {latitude_ref}, {longitude} {longitude_ref}");
    let trimmed = text
        .trim()
        .trim_matches(|character: char| character == ',' || character == ' ')
        .to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Image format from the extension, falling back to magic bytes.
fn detect_image_format(path: &Path) -> String {
    let extension = extension_lowercase(path);
    let from_extension = match extension.as_str() {
        "jpg" | "jpeg" => Some("JPEG"),
        "png" => Some("PNG"),
        "gif" => Some("GIF"),
        "webp" => Some("WEBP"),
        "tif" | "tiff" => Some("TIFF"),
        "bmp" => Some("BMP"),
        "svg" => Some("SVG"),
        "heic" => Some("HEIC"),
        "heif" => Some("HEIF"),
        "avif" => Some("AVIF"),
        _ => None,
    };
    if let Some(format) = from_extension {
        return format.to_string();
    }
    let mut header = [0u8; 12];
    if let Ok(mut file) = fs::File::open(path) {
        use std::io::Read;
        if file.read(&mut header).unwrap_or(0) >= 4 {
            if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
                return "JPEG".to_string();
            }
            if header.starts_with(&[0x89, b'P', b'N', b'G']) {
                return "PNG".to_string();
            }
            if header.starts_with(b"GIF8") {
                return "GIF".to_string();
            }
            if header.starts_with(b"RIFF") {
                return "WEBP".to_string();
            }
            if header.starts_with(b"BM") {
                return "BMP".to_string();
            }
        }
    }
    if extension.is_empty() {
        "unknown".to_string()
    } else {
        extension.to_ascii_uppercase()
    }
}

/// Parse EXIF's `YYYY:MM:DD HH:MM:SS` date-time strings to `YYYY-MM-DD`.
fn parse_exif_date(raw: &str) -> Option<String> {
    let captures = exif_date_regex().captures(raw)?;
    let year = captures.get(1)?.as_str().parse().ok()?;
    let month = captures.get(2)?.as_str().parse().ok()?;
    let day = captures.get(3)?.as_str().parse().ok()?;
    make_iso_date(year, month, day)
}

fn exif_date_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"((?:19|20)\d{2})[:\-](\d{1,2})[:\-](\d{1,2})")
            .expect("static EXIF date regex")
    })
}

/* ------------------------------------------------------------------ */
/* OCR / index text                                                    */
/* ------------------------------------------------------------------ */

/// Read cached extracted text: `.lex_index/<sha256(relativePath)>.txt`, whose
/// first line is the relative path (the format written by `library.rs`).
fn load_index_text(root: &Path, relative_path: &str) -> Option<String> {
    let mut hasher = Sha256::new();
    hasher.update(relative_path.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let path = root.join(".lex_index").join(format!("{digest}.txt"));
    let raw = fs::read_to_string(path).ok()?;
    let (header, body) = raw.split_once('\n')?;
    if header != relative_path {
        return None;
    }
    Some(body.to_string())
}

/// OCR an image without an index. Returns the OCR text and marks `ocr_used`.
fn read_ocr_text(path: &Path, size: u64) -> Result<String, String> {
    if size > MAX_OCR_IMAGE_BYTES {
        return Err(format!(
            "image is larger than 100 MB; OCR skipped for {}",
            path.display()
        ));
    }
    let bytes = fs::read(path).map_err(|error| format!("could not read image for OCR: {error}"))?;
    match std::panic::catch_unwind(AssertUnwindSafe(|| {
        crate::ocr::ocr_image_bytes(&bytes, None)
    })) {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(error)) => Err(format!("OCR failed: {error}")),
        Err(_) => Err("OCR failed on malformed image".to_string()),
    }
}

/* ------------------------------------------------------------------ */
/* Date parsing                                                        */
/* ------------------------------------------------------------------ */

fn iso_date_text_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"\b((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b")
            .expect("static ISO text date regex")
    })
}

fn compact_date_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"\b((?:19|20)\d{2})(\d{2})(\d{2})\b")
            .expect("static compact date regex")
    })
}

fn month_first_text_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<month>{MONTH_NAME_PATTERN})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static month-first text regex")
    })
}

fn day_first_text_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?\s+(?P<month>{MONTH_NAME_PATTERN})\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static day-first text regex")
    })
}

fn numeric_text_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b")
            .expect("static numeric text date regex")
    })
}

fn filename_iso_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"((?:19|20)\d{2})[-_.](\d{1,2})[-_.](\d{1,2})")
            .expect("static filename ISO regex")
    })
}

fn filename_numeric_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?:^|[^0-9])(\d{1,2})[-_/.](\d{1,2})[-_/.](\d{2,4})(?:[^0-9]|$)")
            .expect("static filename numeric regex")
    })
}

fn filename_month_first_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<month>{MONTH_NAME_PATTERN})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static filename month-first regex")
    })
}

fn filename_day_first_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        let pattern = format!(
            r"(?i)\b(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\.?\s+(?P<month>{MONTH_NAME_PATTERN})\.?,?\s+(?P<year>(?:19|20)\d{{2}})"
        );
        Regex::new(&pattern).expect("static filename day-first regex")
    })
}

/// Extract date candidates from the first 6000 characters of document text.
fn extract_date_candidates(text: &str) -> Vec<DateCandidate> {
    let sample = prefix_chars(text, DATE_TEXT_SAMPLE_CHARS);
    let mut matches: Vec<(usize, usize, String)> = Vec::new();

    for captures in iso_date_text_regex().captures_iter(sample) {
        if let Some(matched) = captures.get(0) {
            if let Some(date) = capture_iso_date(&captures) {
                matches.push((matched.start(), matched.end(), date));
            }
        }
    }
    for captures in compact_date_regex().captures_iter(sample) {
        if let Some(matched) = captures.get(0) {
            let year = capture_number(&captures, 1);
            let month = capture_number(&captures, 2);
            let day = capture_number(&captures, 3);
            if let (Some(year), Some(month), Some(day)) = (year, month, day) {
                if let Some(date) = make_iso_date(year, month, day) {
                    matches.push((matched.start(), matched.end(), date));
                }
            }
        }
    }
    for captures in month_first_text_regex().captures_iter(sample) {
        if let Some(matched) = captures.get(0) {
            if let Some(date) = capture_month_name_date(&captures) {
                matches.push((matched.start(), matched.end(), date));
            }
        }
    }
    for captures in day_first_text_regex().captures_iter(sample) {
        if let Some(matched) = captures.get(0) {
            if let Some(date) = capture_month_name_date(&captures) {
                matches.push((matched.start(), matched.end(), date));
            }
        }
    }
    for captures in numeric_text_regex().captures_iter(sample) {
        if let Some(matched) = captures.get(0) {
            let first = capture_number(&captures, 1);
            let second = capture_number(&captures, 2);
            let year = capture_number(&captures, 3);
            if let (Some(first), Some(second), Some(year)) = (first, second, year) {
                if let Some(date) = ambiguous_numeric_date(first, second, year) {
                    matches.push((matched.start(), matched.end(), date));
                }
            }
        }
    }

    matches.sort_by_key(|(start, end, _)| (*start, *end));
    let mut candidates: Vec<DateCandidate> = Vec::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    for (start, end, date) in matches {
        if candidates.len() >= MAX_DATE_CANDIDATES {
            break;
        }
        let context = context_around(sample, start, end);
        let key = (date.clone(), "document-text".to_string(), context.clone());
        if !seen.insert(key) {
            continue;
        }
        candidates.push(DateCandidate {
            date,
            source: "document-text".to_string(),
            context: Some(context),
            date_hint: date_hint_before(sample, start),
        });
    }
    candidates
}

/// Pick the document date: prefer a candidate near "dated"/"date:", else the
/// first candidate from the document text (filename candidates never win).
fn choose_document_date(candidates: &[DateCandidate]) -> Option<String> {
    let text_candidates: Vec<&DateCandidate> = candidates
        .iter()
        .filter(|candidate| candidate.source == "document-text")
        .collect();
    if text_candidates.is_empty() {
        return None;
    }
    for candidate in &text_candidates {
        if candidate.date_hint {
            return Some(candidate.date.clone());
        }
    }
    text_candidates.first().map(|candidate| candidate.date.clone())
}

/// Extract a date embedded in a file name (ISO, compact, month-name, numeric).
fn date_from_filename(file_name: &str) -> Option<String> {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(file_name);

    if let Some(captures) = filename_iso_regex().captures(stem) {
        if let Some(date) = capture_iso_date(&captures) {
            return Some(date);
        }
    }
    if let Some(captures) = filename_month_first_regex().captures(stem) {
        if let Some(date) = capture_month_name_date(&captures) {
            return Some(date);
        }
    }
    if let Some(captures) = filename_day_first_regex().captures(stem) {
        if let Some(date) = capture_month_name_date(&captures) {
            return Some(date);
        }
    }
    if let Some(date) = date_from_digit_run(stem) {
        return Some(date);
    }
    if let Some(date) = date_from_short_digit_run(stem) {
        return Some(date);
    }
    if let Some(captures) = filename_numeric_regex().captures(stem) {
        let first = capture_number(&captures, 1);
        let second = capture_number(&captures, 2);
        let year = capture_number(&captures, 3);
        if let (Some(first), Some(second), Some(year)) = (first, second, year) {
            return ambiguous_numeric_date(first, second, year);
        }
    }
    None
}

/// Compact dates in filenames, including long timestamp runs
/// (`20251107212501_001.pdf` -> `2025-11-07`).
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
            let year = run.get(0..4)?.parse().ok()?;
            let month = run.get(4..6)?.parse().ok()?;
            let day = run.get(6..8)?.parse().ok()?;
            if let Some(date) = make_iso_date(year, month, day) {
                return Some(date);
            }
        }
    }
    None
}

/// Compact `YYMMDD` tokens embedded in a name, e.g. `SKM_250922_1234.pdf`.
/// Restricted to 2010-2039 so random 6-digit noise is unlikely to match.
fn date_from_short_digit_run(stem: &str) -> Option<String> {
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
        if run.len() == 6 {
            let year: u32 = run.get(0..2)?.parse().ok()?;
            let month: u32 = run.get(2..4)?.parse().ok()?;
            let day: u32 = run.get(4..6)?.parse().ok()?;
            if (10..=39).contains(&year) {
                if let Some(date) = make_iso_date(2000 + year, month, day) {
                    return Some(date);
                }
            }
        }
    }
    None
}

fn capture_iso_date(captures: &regex::Captures<'_>) -> Option<String> {
    let year = capture_number(captures, 1)?;
    let month = capture_number(captures, 2)?;
    let day = capture_number(captures, 3)?;
    make_iso_date(year, month, day)
}

fn capture_month_name_date(captures: &regex::Captures<'_>) -> Option<String> {
    let month = month_number(captures.name("month")?.as_str())?;
    let day = captures.name("day")?.as_str().parse().ok()?;
    let year = captures.name("year")?.as_str().parse().ok()?;
    make_iso_date(year, month, day)
}

fn capture_number(captures: &regex::Captures<'_>, index: usize) -> Option<u32> {
    captures.get(index)?.as_str().parse().ok()
}

/// Resolve M/D/YY vs D/M/YY ambiguity.
///
/// A first component above 12 must be the day; a second component above 12
/// means month-first. Otherwise the US month-first reading is the best guess
/// (one candidate only, as specified).
fn ambiguous_numeric_date(first: u32, second: u32, year: u32) -> Option<String> {
    let (month, day) = if first > 12 {
        (second, first)
    } else if second > 12 {
        (first, second)
    } else {
        (first, second)
    };
    make_iso_date(normalize_year(year), month, day)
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

fn make_iso_date(year: u32, month: u32, day: u32) -> Option<String> {
    if !(1900..=2199).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    NaiveDate::from_ymd_opt(year as i32, month, day)?;
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

fn parse_iso_text_date(text: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()
}

fn date_from_iso_text(text: &str) -> Option<String> {
    let captures = iso_date_text_regex().captures(text)?;
    capture_iso_date(&captures)
}

/// `true` when a dated/date: hint appears in the ~80 characters before a match.
fn date_hint_before(text: &str, start: usize) -> bool {
    let prefix: String = text[..start]
        .chars()
        .rev()
        .take(CONTEXT_WINDOW_CHARS)
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    let lower = prefix.to_lowercase();
    lower.contains("dated") || lower.contains("date:")
}

/// Short readable context around a match (whitespace collapsed, ellipses added).
fn context_around(text: &str, start: usize, end: usize) -> String {
    let before: String = text[..start]
        .chars()
        .rev()
        .take(CONTEXT_WINDOW_CHARS)
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    let after: String = text[end..].chars().take(CONTEXT_WINDOW_CHARS).collect();
    let matched = &text[start..end];
    let mut context = format!("{before}{matched}{after}")
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ");
    if before.chars().count() == CONTEXT_WINDOW_CHARS {
        context.insert(0, '…');
    }
    if after.chars().count() == CONTEXT_WINDOW_CHARS {
        context.push('…');
    }
    prefix_chars(&context, MAX_CONTEXT_CHARS).to_string()
}

fn prefix_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => &text[..byte_index],
        None => text,
    }
}

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

/// Fill `aligned`, `flags` and `redFlag` from the collected dates.
fn audit_analysis(analysis: &mut EvidenceAnalysis) {
    // Keep any flags gathered during extraction (e.g. OCR/metadata read errors)
    // and append the date-audit findings to them.
    let document_date = analysis
        .document_date
        .as_deref()
        .and_then(parse_iso_text_date);
    let file_modified = analysis
        .file_modified
        .as_deref()
        .and_then(rfc3339_date)
        .and_then(|date| parse_iso_text_date(&date));
    let file_created = analysis
        .file_created
        .as_deref()
        .and_then(rfc3339_date)
        .and_then(|date| parse_iso_text_date(&date));

    let embedded_dates: Vec<(String, String)> = analysis
        .metadata_dates
        .iter()
        .filter(|metadata| {
            matches!(
                metadata.label.as_str(),
                "pdf-created" | "pdf-modified" | "exif-original" | "exif-datetime"
            )
        })
        .map(|metadata| (metadata.label.clone(), metadata.date.clone()))
        .collect();

    if let Some(document_date) = document_date {
        // Alignment against "strong" metadata: embedded dates + filesystem dates.
        let strong_dates: Vec<(String, NaiveDate)> = analysis
            .metadata_dates
            .iter()
            .filter(|metadata| {
                matches!(
                    metadata.label.as_str(),
                    "pdf-created"
                        | "pdf-modified"
                        | "exif-original"
                        | "exif-datetime"
                        | "file-created"
                        | "file-modified"
                )
            })
            .filter_map(|metadata| {
                parse_iso_text_date(&metadata.date)
                    .map(|date| (metadata.label.clone(), date))
            })
            .collect();

        let agrees = strong_dates.iter().any(|(_, metadata_date)| {
            (*metadata_date - document_date).num_days().abs() <= ALIGNMENT_TOLERANCE_DAYS
        });
        analysis.aligned = Some(agrees);
        if !agrees {
            analysis.flags.push(format!(
                "Document date {} aligns with no metadata date within {} days",
                analysis.document_date.as_deref().unwrap_or(""),
                ALIGNMENT_TOLERANCE_DAYS
            ));
        }

        // Document date vs filesystem timestamps.
        if let Some(modified) = file_modified {
            let difference = (modified - document_date).num_days().abs();
            if difference > ALIGNMENT_TOLERANCE_DAYS {
                analysis.flags.push(format!(
                    "Document date {} differs from file modified {} by {} days (tolerance {})",
                    analysis.document_date.as_deref().unwrap_or(""),
                    modified,
                    difference,
                    ALIGNMENT_TOLERANCE_DAYS
                ));
            }
        }
        if let Some(created) = file_created {
            let difference = (created - document_date).num_days().abs();
            if difference > ALIGNMENT_TOLERANCE_DAYS {
                analysis.flags.push(format!(
                    "Document date {} differs from file created {} by {} days (tolerance {})",
                    analysis.document_date.as_deref().unwrap_or(""),
                    created,
                    difference,
                    ALIGNMENT_TOLERANCE_DAYS
                ));
            }
        }

        // Filename date vs document date (1 day tolerance).
        if let Some(filename_date) = analysis
            .filename_date
            .as_deref()
            .and_then(parse_iso_text_date)
        {
            let difference = (filename_date - document_date).num_days().abs();
            if difference > FILENAME_TOLERANCE_DAYS {
                analysis.flags.push(format!(
                    "Filename date {} differs from document date {} by {} days (tolerance {})",
                    analysis.filename_date.as_deref().unwrap_or(""),
                    analysis.document_date.as_deref().unwrap_or(""),
                    difference,
                    FILENAME_TOLERANCE_DAYS
                ));
            }
        }
    } else {
        analysis.aligned = None;
        if analysis.extracted_chars > 0 {
            analysis.flags.push(format!(
                "No document date found in extracted text ({} chars)",
                analysis.extracted_chars
            ));
        }
    }

    // PDF creation date later than modification date.
    if let Some(pdf) = &analysis.pdf {
        if let (Some(created), Some(modified)) = (
            pdf.creation_date.as_deref().and_then(parse_iso_text_date),
            pdf.mod_date.as_deref().and_then(parse_iso_text_date),
        ) {
            if created > modified {
                analysis.flags.push(format!(
                    "PDF creation date {} is after modification date {}",
                    pdf.creation_date.as_deref().unwrap_or(""),
                    pdf.mod_date.as_deref().unwrap_or("")
                ));
            }
        }
    }

    // EXIF original capture date vs the file's modified timestamp.
    if let Some(original) = analysis
        .image
        .as_ref()
        .and_then(|image| image.date_time_original.as_deref())
        .and_then(parse_exif_date)
        .and_then(|date| parse_iso_text_date(&date))
    {
        if let Some(modified) = file_modified {
            let difference = (original - modified).num_days().abs();
            if difference > ALIGNMENT_TOLERANCE_DAYS {
                analysis.flags.push(format!(
                    "EXIF original date {} differs from file modified {} by {} days (tolerance {})",
                    original, modified, difference, ALIGNMENT_TOLERANCE_DAYS
                ));
            }
        }
    }

    // A PDF/image with no embedded creation/capture dates at all.
    if embedded_dates.is_empty() && (analysis.pdf.is_some() || analysis.image.is_some()) {
        analysis.flags.push("No embedded metadata dates (PDF/EXIF)".to_string());
    }

    dedupe_strings(&mut analysis.flags);
    // Only genuine disagreements are red flags. "No document date found" and
    // "No embedded metadata dates" are informational: flagging every
    // screenshot/scan would drown out real date mismatches.
    analysis.red_flag = analysis.flags.iter().any(|flag| {
        let lower = flag.to_lowercase();
        lower.contains("differs")
            || lower.contains("after its modification")
            || lower.contains("aligns with no metadata date")
    });
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/// Parse the `files_json` argument: `["a.pdf"]` or `[{"relativePath": "a.pdf"}]`.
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

fn directory_arg(folder_path: &str) -> Result<PathBuf, String> {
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

/// Join a relative path onto `root` without allowing traversal.
fn safe_join_path(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    if relative_path.trim().is_empty() {
        return Err("relative path is empty".to_string());
    }
    if relative_path.contains('\0') {
        return Err("relative path is invalid".to_string());
    }
    let candidate = Path::new(relative_path);
    if candidate.is_absolute() {
        return Err(format!(
            "relative path must not be absolute: {relative_path}"
        ));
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

fn extension_lowercase(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Broad file classification, mirroring `library::classify_file` (the library
/// helper is private to its module, so the mapping is duplicated here).
fn file_type_for(path: &Path) -> &'static str {
    match extension_lowercase(path).as_str() {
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

/// RFC 3339 UTC timestamp with second precision (`2026-11-18T20:26:37Z`).
fn system_time_rfc3339(time: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(time)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// `YYYY-MM-DD` from an RFC 3339 timestamp.
fn rfc3339_date(text: &str) -> Option<String> {
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(parsed.format("%Y-%m-%d").to_string());
    }
    // Fallback: the first ISO date in the string (defensive for old records).
    date_from_iso_text(text)
}

fn dedupe_metadata_dates(dates: &mut Vec<MetadataDate>) {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    dates.retain(|date| seen.insert((date.label.clone(), date.date.clone())));
}

fn dedupe_strings(values: &mut Vec<String>) {
    let mut seen: HashSet<String> = HashSet::new();
    values.retain(|value| seen.insert(value.clone()));
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};
    use std::time::UNIX_EPOCH;

    fn scratch_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono-evidence-{}-{}-{}",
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

    fn write_index(dir: &Path, relative_path: &str, text: &str) {
        let mut hasher = Sha256::new();
        hasher.update(relative_path.as_bytes());
        let digest = format!("{:x}", hasher.finalize());
        let index_dir = dir.join(".lex_index");
        fs::create_dir_all(&index_dir).expect("create index dir");
        fs::write(
            index_dir.join(format!("{digest}.txt")),
            format!("{relative_path}\n{text}"),
        )
        .expect("write index");
    }

    /// Minimal valid one-page PDF with a populated `/Info` dictionary.
    fn write_pdf_fixture(path: &Path, creation: &str, modified: &str) {
        let mut document = Document::with_version("1.5");
        let pages_id = document.new_object_id();
        let font_id = document.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = document.add_object(dictionary! {
            "Font" => dictionary! { "F1" => font_id },
        });
        let content = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 12.into()]),
                Operation::new("Td", vec![100.into(), 700.into()]),
                Operation::new(
                    "Tj",
                    vec![Object::string_literal("Dated: August 27, 2025")],
                ),
                Operation::new("ET", vec![]),
            ],
        };
        let content_id =
            document.add_object(Stream::new(dictionary! {}, content.encode().expect("encode")));
        let page_id = document.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
        });
        let pages = dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
            "Resources" => resources_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        };
        document.objects.insert(pages_id, Object::Dictionary(pages));
        let catalog_id = document.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        document.trailer.set("Root", catalog_id);
        let info_id = document.add_object(dictionary! {
            "Title" => Object::string_literal("Memo"),
            "Author" => Object::string_literal("Jane Doe"),
            "Subject" => Object::string_literal("Fee dispute"),
            "Keywords" => Object::string_literal("fees, retainer"),
            "Creator" => Object::string_literal("Word"),
            "Producer" => Object::string_literal("Acrobat"),
            "CreationDate" => Object::string_literal(creation),
            "ModDate" => Object::string_literal(modified),
        });
        document.trailer.set("Info", info_id);
        document.save(path).expect("save PDF fixture");
    }

    fn one_pixel_png() -> Vec<u8> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .expect("valid PNG fixture")
    }

    /* ------------------------- date parsing ------------------------ */

    #[test]
    fn parses_document_text_date_formats() {
        let text = "This agreement is dated as of August 27, 2025 and was filed \
                    later (2024-11-08). Copies were served on 08/27/25 and the \
                    timestamp 2024-11-08 14:05 appears again. Backups: 20250827 \
                    and 27 August 2025. Invalid: 2025-13-40.";
        let candidates = extract_date_candidates(text);
        let dates: Vec<&str> = candidates.iter().map(|candidate| candidate.date.as_str()).collect();
        assert!(dates.contains(&"2025-08-27"), "candidates: {dates:?}");
        assert!(dates.contains(&"2024-11-08"), "candidates: {dates:?}");
        assert!(!dates.contains(&"2025-13-40"));
        assert!(candidates
            .iter()
            .all(|candidate| candidate.source == "document-text"));
        assert!(candidates
            .iter()
            .all(|candidate| candidate.context.as_deref().is_some_and(|c| !c.is_empty())));

        // "dated" context wins over an earlier unrelated date.
        let preference = "Signed on 2023-01-01. The parties dated: 2025-08-27.";
        assert_eq!(
            choose_document_date(&extract_date_candidates(preference)).as_deref(),
            Some("2025-08-27")
        );
        // Without a dated/date: hint the first candidate is used.
        assert_eq!(
            choose_document_date(&extract_date_candidates(
                "First 2024-02-03 then 2025-04-05."
            ))
            .as_deref(),
            Some("2024-02-03")
        );
    }

    #[test]
    fn resolves_numeric_date_ambiguity() {
        assert_eq!(
            ambiguous_numeric_date(8, 27, 25).as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            ambiguous_numeric_date(27, 8, 25).as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            ambiguous_numeric_date(13, 5, 24).as_deref(),
            Some("2024-05-13")
        );
        assert_eq!(
            ambiguous_numeric_date(5, 13, 24).as_deref(),
            Some("2024-05-13")
        );
        assert_eq!(ambiguous_numeric_date(13, 13, 24), None);
    }

    #[test]
    fn parses_filename_dates() {
        assert_eq!(
            date_from_filename("2024-11-08-Rivera-INT-Damages.pdf").as_deref(),
            Some("2024-11-08")
        );
        assert_eq!(
            date_from_filename("August 27, 2025 email of Alex.htm").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("20250827_hearing.pdf").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(
            date_from_filename("photos 5 - HD Nov 23, 2016.jpg").as_deref(),
            Some("2016-11-23")
        );
        assert_eq!(
            date_from_filename("20251107212501_001.pdf").as_deref(),
            Some("2025-11-07")
        );
        assert_eq!(
            date_from_filename("report_08-27-25_final.pdf").as_deref(),
            Some("2025-08-27")
        );
        assert_eq!(date_from_filename("IMG_0160.jpg"), None);
        assert_eq!(date_from_filename("2025-13-40-bad.pdf"), None);
        // Six-digit YYMMDD tokens as used by scanners/exports.
        assert_eq!(
            date_from_filename("SKM_250922_1234.pdf").as_deref(),
            Some("2025-09-22")
        );
        assert_eq!(date_from_filename("scan_123450.pdf"), None);
    }

    /* ------------------------ PDF metadata ------------------------ */

    #[test]
    fn extracts_complete_pdf_metadata_and_alignment() {
        let dir = scratch_dir("pdf");
        let folder = dir.to_string_lossy().into_owned();
        write_pdf_fixture(
            &dir.join("memo.pdf"),
            "D:20250827140500-07'00'",
            "D:20250828140500-07'00'",
        );
        write_index(&dir, "memo.pdf", "Dated: August 27, 2025\nBody text.");

        let results = analyze_evidence_blocking(
            folder.clone(),
            serde_json::json!(["memo.pdf"]).to_string(),
            None,
        )
        .expect("analysis");
        assert_eq!(results.len(), 1);
        let analysis = &results[0];
        assert!(analysis.error.is_none(), "{:?}", analysis.error);
        assert_eq!(analysis.file_type, "pdf");
        assert!(analysis.size_bytes > 0);
        assert!(analysis
            .file_modified
            .as_deref()
            .is_some_and(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok()));

        let pdf = analysis.pdf.as_ref().expect("pdf metadata");
        assert_eq!(pdf.title.as_deref(), Some("Memo"));
        assert_eq!(pdf.author.as_deref(), Some("Jane Doe"));
        assert_eq!(pdf.subject.as_deref(), Some("Fee dispute"));
        assert_eq!(pdf.keywords.as_deref(), Some("fees, retainer"));
        assert_eq!(pdf.creator.as_deref(), Some("Word"));
        assert_eq!(pdf.producer.as_deref(), Some("Acrobat"));
        assert_eq!(pdf.creation_date.as_deref(), Some("2025-08-27"));
        assert_eq!(pdf.mod_date.as_deref(), Some("2025-08-28"));
        assert_eq!(pdf.pdf_version.as_deref(), Some("1.5"));
        assert_eq!(pdf.page_count, Some(1));
        assert_eq!(pdf.encrypted, Some(false));
        assert_eq!(pdf.info.get("CreationDate").map(String::as_str), Some("D:20250827140500-07'00'"));
        assert_eq!(pdf.info.get("Title").map(String::as_str), Some("Memo"));

        assert_eq!(analysis.filename_date, None);
        assert_eq!(analysis.document_date.as_deref(), Some("2025-08-27"));
        assert!(analysis.extracted_chars > 0);
        assert!(!analysis.ocr_used);
        assert_eq!(analysis.aligned, Some(true), "PDF creation agrees within 45 days");
        // The temp file's mtime is "now", far from the 2025 document date.
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("differs from file modified")));
        assert!(analysis.red_flag);
        assert!(analysis
            .metadata_dates
            .iter()
            .any(|date| date.label == "pdf-created" && date.date == "2025-08-27"));
        assert!(analysis
            .metadata_dates
            .iter()
            .any(|date| date.label == "file-modified"));

        // --- forensic metadata audit --------------------------------
        let expected_sha = {
            let mut hasher = Sha256::new();
            hasher.update(fs::read(dir.join("memo.pdf")).expect("read fixture"));
            format!("{:x}", hasher.finalize())
        };
        assert_eq!(analysis.sha256.as_deref(), Some(expected_sha.as_str()));
        assert_eq!(
            pdf.raw_creation_date.as_deref(),
            Some("D:20250827140500-07'00'")
        );
        assert_eq!(
            pdf.raw_mod_date.as_deref(),
            Some("D:20250828140500-07'00'")
        );
        assert_eq!(pdf.eof_count, Some(1));
        assert_eq!(pdf.revision_count, Some(1));
        assert_eq!(pdf.linearized, Some(false));
        assert!(pdf.object_count.unwrap_or(0) > 0);
        assert_eq!(pdf.offset_malformed, Some(false));
        assert!(pdf.xmp.is_none(), "fixture has no XMP packet");

        let pages = pdf.pages.as_ref().expect("page audit");
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].page, 1);
        assert_eq!(pages[0].width_pt, Some(595.0));
        assert_eq!(pages[0].height_pt, Some(842.0));
        assert!(pages[0].text_chars.unwrap_or(0) > 0);
        assert_eq!(pages[0].image_width, None);
        assert_eq!(pages[0].dpi, None);

        let anomalies = pdf.anomalies.as_ref().expect("anomaly register");
        assert!(anomalies
            .iter()
            .any(|anomaly| anomaly.title == "CreationDate and ModDate differ"));
        assert!(!anomalies
            .iter()
            .any(|anomaly| anomaly.title.contains("Malformed PDF date offset")));
        for (index, anomaly) in anomalies.iter().enumerate() {
            assert_eq!(anomaly.id, format!("A{}", index + 1));
            assert!(!anomaly.evidence.is_empty());
            assert!(["high", "medium", "low"].contains(&anomaly.severity.as_str()));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn full_exif_and_gps_are_not_required_for_image_metadata() {
        let dir = scratch_dir("images");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "photo.png", &one_pixel_png());
        write_file(&dir, "corrupt.jpg", b"definitely not a jpeg");
        write_index(&dir, "photo.png", "Dated 2020-01-02 in the OCR cache.");

        let results = analyze_evidence_blocking(
            folder.clone(),
            serde_json::json!(["photo.png", "corrupt.jpg"]).to_string(),
            None,
        )
        .expect("analysis");
        assert_eq!(results.len(), 2);

        let png = &results[0];
        assert!(png.error.is_none());
        let image = png.image.as_ref().expect("image metadata");
        assert_eq!(image.width, Some(1));
        assert_eq!(image.height, Some(1));
        assert_eq!(image.format.as_deref(), Some("PNG"));
        assert!(!png.ocr_used, "index exists, OCR must not run");
        assert_eq!(png.document_date.as_deref(), Some("2020-01-02"));
        assert!(png
            .metadata_dates
            .iter()
            .any(|date| date.label == "file-modified"));

        // Corrupt image / EXIF is not fatal: dimensions unknown, still analyzed.
        let corrupt = &results[1];
        assert!(corrupt.error.is_none(), "{:?}", corrupt.error);
        let image = corrupt.image.as_ref().expect("image metadata");
        assert_eq!(image.width, None);
        assert_eq!(image.format.as_deref(), Some("JPEG"));
        // Missing dates are informational, not a red flag.
        assert!(!corrupt.red_flag);
        assert!(corrupt
            .flags
            .iter()
            .any(|flag| flag.contains("No embedded metadata dates")));

        let _ = fs::remove_dir_all(&dir);
    }

    /* -------------------------- audit ----------------------------- */

    fn blank_analysis(relative: &str) -> EvidenceAnalysis {
        base_analysis(relative)
    }

    #[test]
    fn audit_flags_use_day_thresholds() {
        // Baseline: document date agrees with PDF and filesystem dates.
        let mut analysis = blank_analysis("doc.pdf");
        analysis.document_date = Some("2025-08-27".to_string());
        analysis.filename_date = Some("2025-08-27".to_string());
        analysis.file_modified = Some("2025-08-27T12:00:00Z".to_string());
        analysis.file_created = Some("2025-08-27T12:00:00Z".to_string());
        analysis.pdf = Some(PdfMetadata {
            creation_date: Some("2025-08-27".to_string()),
            mod_date: Some("2025-08-28".to_string()),
            ..Default::default()
        });
        analysis.metadata_dates = vec![
            MetadataDate {
                label: "pdf-created".to_string(),
                date: "2025-08-27".to_string(),
            },
            MetadataDate {
                label: "pdf-modified".to_string(),
                date: "2025-08-28".to_string(),
            },
            MetadataDate {
                label: "file-created".to_string(),
                date: "2025-08-27".to_string(),
            },
            MetadataDate {
                label: "file-modified".to_string(),
                date: "2025-08-27".to_string(),
            },
        ];
        audit_analysis(&mut analysis);
        assert_eq!(analysis.aligned, Some(true));
        assert!(analysis.flags.is_empty(), "unexpected flags: {:?}", analysis.flags);
        assert!(!analysis.red_flag);

        // 46 days older than the file modified timestamp.
        let mut analysis = blank_analysis("doc.pdf");
        analysis.document_date = Some("2025-07-12".to_string());
        analysis.file_modified = Some("2025-08-27T12:00:00Z".to_string());
        analysis.file_created = Some("2025-08-27T12:00:00Z".to_string());
        analysis.metadata_dates = vec![MetadataDate {
            label: "file-modified".to_string(),
            date: "2025-08-27".to_string(),
        }];
        audit_analysis(&mut analysis);
        assert_eq!(analysis.aligned, Some(false), "all strong dates disagree");
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("differs from file modified") && flag.contains("46 days")));
        assert!(analysis.red_flag);

        // Filename differs by more than the 1-day tolerance.
        let mut analysis = blank_analysis("doc.pdf");
        analysis.document_date = Some("2025-08-27".to_string());
        analysis.filename_date = Some("2025-08-25".to_string());
        analysis.file_modified = Some("2025-08-27T12:00:00Z".to_string());
        analysis.metadata_dates = vec![MetadataDate {
            label: "file-modified".to_string(),
            date: "2025-08-27".to_string(),
        }];
        // Embedded dates exist so the "no embedded metadata" flag is not added.
        analysis.pdf = Some(PdfMetadata {
            creation_date: Some("2025-08-27".to_string()),
            ..Default::default()
        });
        analysis.metadata_dates.push(MetadataDate {
            label: "pdf-created".to_string(),
            date: "2025-08-27".to_string(),
        });
        audit_analysis(&mut analysis);
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("Filename date 2025-08-25 differs from document date 2025-08-27 by 2 days")));

        // PDF creation after modification.
        let mut analysis = blank_analysis("doc.pdf");
        analysis.pdf = Some(PdfMetadata {
            creation_date: Some("2025-09-01".to_string()),
            mod_date: Some("2025-08-01".to_string()),
            ..Default::default()
        });
        analysis.metadata_dates = vec![MetadataDate {
            label: "pdf-created".to_string(),
            date: "2025-09-01".to_string(),
        }];
        audit_analysis(&mut analysis);
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("creation date 2025-09-01 is after modification date")));

        // EXIF original vs file modified mismatch.
        let mut analysis = blank_analysis("photo.jpg");
        analysis.image = Some(ImageMetadata {
            date_time_original: Some("2020:01:01 10:00:00".to_string()),
            ..Default::default()
        });
        analysis.file_modified = Some("2025-08-27T12:00:00Z".to_string());
        analysis.metadata_dates = vec![
            MetadataDate {
                label: "exif-original".to_string(),
                date: "2020-01-01".to_string(),
            },
            MetadataDate {
                label: "file-modified".to_string(),
                date: "2025-08-27".to_string(),
            },
        ];
        audit_analysis(&mut analysis);
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("EXIF original date 2020-01-01 differs from file modified")));
    }

    #[test]
    fn audit_reports_missing_dates() {
        // No document date but extracted text exists.
        let mut analysis = blank_analysis("notes.txt");
        analysis.extracted_chars = 500;
        analysis.metadata_dates = vec![MetadataDate {
            label: "file-modified".to_string(),
            date: "2026-01-01".to_string(),
        }];
        audit_analysis(&mut analysis);
        assert_eq!(analysis.aligned, None);
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("No document date found")));
        assert!(!analysis.red_flag, "absence of a date is informational");
        assert!(analysis
            .flags
            .iter()
            .all(|flag| !flag.to_lowercase().contains("differs")));

        // PDF without embedded dates.
        let mut analysis = blank_analysis("scan.pdf");
        analysis.pdf = Some(PdfMetadata::default());
        audit_analysis(&mut analysis);
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("No embedded metadata dates")));
        assert_eq!(analysis.aligned, None);

        // No text at all and no document date: no "no document date" flag.
        let mut analysis = blank_analysis("empty.txt");
        audit_analysis(&mut analysis);
        assert!(!analysis
            .flags
            .iter()
            .any(|flag| flag.contains("No document date found")));
        assert!(!analysis.red_flag);
    }

    /* -------------------------- batch ----------------------------- */

    #[test]
    fn batch_continues_on_errors_and_honours_caps() {
        let dir = scratch_dir("batch");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "notes.txt", b"hello");
        write_file(&dir, "broken.pdf", b"not a pdf");
        write_index(&dir, "notes.txt", "Dated 2025-01-02.");

        let files_json = serde_json::json!([
            "notes.txt",
            "missing.pdf",
            "../escape.txt",
            "broken.pdf",
            {"relativePath": "notes.txt"}
        ])
        .to_string();
        let results = analyze_evidence_blocking(folder.clone(), files_json, Some(10)).expect("batch");
        assert_eq!(results.len(), 4, "duplicates are removed and one result per file remains");
        assert!(results[0].error.is_none());
        assert_eq!(results[0].document_date.as_deref(), Some("2025-01-02"));
        assert!(results[1].error.as_deref().unwrap_or("").contains("not found"));
        assert!(results[2].error.as_deref().unwrap_or("").contains("must not contain"));
        assert!(results[3].error.is_some(), "corrupt PDF reports per-file error");
        assert_eq!(results[3].file_type, "pdf");
        assert_eq!(results[3].size_bytes, "not a pdf".len() as u64);

        // max_files caps the returned entries.
        let results = analyze_evidence_blocking(
            folder.clone(),
            serde_json::json!(["notes.txt", "broken.pdf"]).to_string(),
            Some(1),
        )
        .expect("capped batch");
        assert_eq!(results.len(), 1);

        assert!(analyze_evidence_blocking(folder.clone(), "not json".to_string(), None).is_err());
        assert!(analyze_evidence_blocking(folder, "{\"a\":1}".to_string(), None).is_err());
        assert!(analyze_evidence_blocking(
            dir.join("does-not-exist").to_string_lossy().into_owned(),
            "[]".to_string(),
            None
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_timestamps_and_size_are_reported() {
        let dir = scratch_dir("fs");
        let folder = dir.to_string_lossy().into_owned();
        write_file(&dir, "2024-05-01-notes.txt", b"some notes");
        write_index(&dir, "2024-05-01-notes.txt", "This memo is dated January 5, 2024.");

        let results = analyze_evidence_blocking(
            folder,
            serde_json::json!(["2024-05-01-notes.txt"]).to_string(),
            None,
        )
        .expect("analysis");
        assert_eq!(results.len(), 1);
        let analysis = &results[0];
        assert_eq!(analysis.size_bytes, 10);
        assert_eq!(analysis.file_type, "text");
        for timestamp in [
            analysis.file_created.as_deref(),
            analysis.file_modified.as_deref(),
            analysis.file_accessed.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            assert!(
                chrono::DateTime::parse_from_rfc3339(timestamp).is_ok(),
                "not RFC 3339: {timestamp}"
            );
        }
        assert_eq!(analysis.filename_date.as_deref(), Some("2024-05-01"));
        assert_eq!(analysis.document_date.as_deref(), Some("2024-01-05"));
        assert_eq!(analysis.aligned, Some(false));
        assert!(analysis
            .flags
            .iter()
            .any(|flag| flag.contains("Filename date 2024-05-01")));
        assert!(analysis.red_flag);

        let _ = fs::remove_dir_all(&dir);
    }

    /* ---------------------- forensic audit ----------------------- */

    #[test]
    fn forensic_pdf_fixture_reports_malformed_date_offset_and_filename_mismatch() {
        let dir = scratch_dir("forensic");
        let folder = dir.to_string_lossy().into_owned();
        // Malformed offset (-5'00' instead of -05'00') + filename date 2025-01-01
        // while the PDF was created 2025-08-27.
        write_pdf_fixture(
            &dir.join("SKM_250101_audit.pdf"),
            "D:20250827140500-5'00'",
            "D:20260101120000+00'00'",
        );

        let results = analyze_evidence_blocking(
            folder.clone(),
            serde_json::json!(["SKM_250101_audit.pdf"]).to_string(),
            None,
        )
        .expect("analysis");
        assert_eq!(results.len(), 1);
        let analysis = &results[0];
        assert!(analysis.error.is_none(), "{:?}", analysis.error);
        assert_eq!(analysis.sha256.as_deref().map(str::len), Some(64));
        assert_eq!(analysis.filename_date.as_deref(), Some("2025-01-01"));

        let pdf = analysis.pdf.as_ref().expect("pdf metadata");
        assert_eq!(
            pdf.raw_creation_date.as_deref(),
            Some("D:20250827140500-5'00'")
        );
        assert_eq!(pdf.offset_malformed, Some(true));
        assert_eq!(pdf.eof_count, Some(1));
        assert_eq!(pdf.revision_count, Some(1));
        assert_eq!(pdf.linearized, Some(false));

        let anomalies = pdf.anomalies.as_ref().expect("anomaly register");
        assert!(
            anomalies
                .iter()
                .any(|anomaly| anomaly.title == "Malformed PDF date offset"
                    && anomaly.severity == "high"),
            "malformed offset anomaly missing: {anomalies:?}"
        );
        assert!(anomalies.iter().any(|anomaly| {
            anomaly.title == "Filename date differs from PDF creation date"
                && anomaly.severity == "medium"
        }));
        // The XMP IDs anomaly also applies (fixture has no XMP packet).
        assert!(anomalies
            .iter()
            .any(|anomaly| anomaly.title == "XMP document identifiers missing"));
        for (index, anomaly) in anomalies.iter().enumerate() {
            assert_eq!(anomaly.id, format!("A{}", index + 1));
            assert!(!anomaly.evidence.is_empty());
            assert!(anomaly.why.as_deref().is_some_and(|why| !why.is_empty()));
            assert!(["high", "medium", "low"].contains(&anomaly.severity.as_str()));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forensic_anomaly_register_orders_and_prioritises_findings() {
        let pdf = PdfMetadata {
            raw_creation_date: Some("D:20250827140500-5'00'".to_string()),
            raw_mod_date: Some("D:20250701120000+00'00'".to_string()),
            creation_date: Some("2025-08-27".to_string()),
            mod_date: Some("2025-07-01".to_string()),
            eof_count: Some(2),
            revision_count: Some(2),
            offset_malformed: Some(true),
            xmp: None,
            ..Default::default()
        };
        let anomalies = build_pdf_anomalies(&pdf, &[], "SKM_250101_audit.pdf");
        let titles: Vec<&str> = anomalies
            .iter()
            .map(|anomaly| anomaly.title.as_str())
            .collect();
        assert!(titles.contains(&"Modification date precedes creation date"));
        assert!(titles.contains(&"Multiple PDF revisions (incremental updates)"));
        assert!(titles.contains(&"Malformed PDF date offset"));
        assert!(titles.contains(&"XMP document identifiers missing"));
        assert!(titles.contains(&"Filename date differs from PDF creation date"));
        assert_eq!(anomalies[0].severity, "high", "backdating is high severity");
        for (index, anomaly) in anomalies.iter().enumerate() {
            assert_eq!(anomaly.id, format!("A{}", index + 1));
            assert!(!anomaly.evidence.is_empty());
            assert!(anomaly.why.as_deref().is_some_and(|why| !why.is_empty()));
            assert!(["high", "medium", "low"].contains(&anomaly.severity.as_str()));
        }

        // A clean PDF (equal dates, one revision, valid offset, XMP IDs, matching
        // filename) produces no anomalies.
        let clean = PdfMetadata {
            raw_creation_date: Some("D:20250827140500+00'00'".to_string()),
            raw_mod_date: Some("D:20250827140500+00'00'".to_string()),
            creation_date: Some("2025-08-27".to_string()),
            mod_date: Some("2025-08-27".to_string()),
            eof_count: Some(1),
            revision_count: Some(1),
            offset_malformed: Some(false),
            xmp: Some(PdfXmpMetadata {
                bytes: Some(512),
                create_date: Some("2025-08-27T14:05:00+00:00".to_string()),
                mod_date: Some("2025-08-27T14:05:00+00:00".to_string()),
                document_id: Some("uuid:doc".to_string()),
                instance_id: Some("uuid:instance".to_string()),
            }),
            ..Default::default()
        };
        assert!(build_pdf_anomalies(&clean, &[], "2025-08-27-memo.pdf").is_empty());
    }

    #[test]
    fn page_text_chars_ignores_lopdf_placeholders() {
        let text = "?Identity-H Unimplemented??Identity-H Unimplemented? 1\n2";
        assert_eq!(page_text_chars(text), 2);
        assert_eq!(page_text_chars("Hello world."), 11);
        assert_eq!(page_text_chars("   \n\t"), 0);
    }

    #[test]
    fn forensic_page_anomalies_cover_encodings_geometry_and_dpi() {
        let pages = vec![
            PdfPageAudit {
                page: 1,
                width_pt: Some(612.0),
                height_pt: Some(792.0),
                image_width: Some(1700),
                image_height: Some(2200),
                filter: Some("DCTDecode".to_string()),
                color_space: Some("DeviceRGB".to_string()),
                bits_per_component: Some(8),
                dpi: Some(200.0),
                text_chars: Some(100),
            },
            PdfPageAudit {
                page: 2,
                width_pt: Some(612.0),
                height_pt: Some(792.0),
                image_width: Some(1700),
                image_height: Some(2200),
                filter: Some("FlateDecode".to_string()),
                color_space: Some("DeviceGray".to_string()),
                bits_per_component: Some(8),
                dpi: Some(80.0),
                text_chars: Some(0),
            },
            PdfPageAudit {
                page: 3,
                width_pt: Some(700.0),
                height_pt: Some(700.0),
                image_width: Some(8000),
                image_height: Some(8000),
                filter: Some("DCTDecode".to_string()),
                color_space: Some("DeviceRGB".to_string()),
                bits_per_component: Some(8),
                dpi: Some(700.0),
                text_chars: Some(50),
            },
        ];

        let mut anomalies = Vec::new();
        append_page_anomalies(&mut anomalies, &pages);
        let titles: Vec<&str> = anomalies
            .iter()
            .map(|anomaly| anomaly.title.as_str())
            .collect();
        assert!(titles.contains(&"Mixed image encodings across pages"));
        assert!(titles.contains(&"Mixed image colour spaces across pages"));
        assert!(titles.contains(&"Irregular page dimensions"));
        assert!(titles.contains(&"Very low image resolution"));
        assert!(titles.contains(&"Unusually high image resolution"));
        assert!(anomalies
            .iter()
            .any(|anomaly| anomaly.title == "Very low image resolution"
                && anomaly.severity == "low"));
        assert!(anomalies.iter().any(|anomaly| {
            anomaly.title == "Mixed image encodings across pages"
                && anomaly.evidence.contains("DCTDecode")
                && anomaly.evidence.contains("FlateDecode")
        }));
        for (index, anomaly) in anomalies.iter().enumerate() {
            assert_eq!(anomaly.id, format!("A{}", index + 1));
            assert!(!anomaly.evidence.is_empty());
        }

        // Regular pages with one encoding/colour space and normal DPI: no findings.
        let regular: Vec<PdfPageAudit> = (1..=2)
            .map(|page| PdfPageAudit {
                page,
                width_pt: Some(612.0),
                height_pt: Some(792.0),
                image_width: Some(2550),
                image_height: Some(3300),
                filter: Some("DCTDecode".to_string()),
                color_space: Some("DeviceRGB".to_string()),
                bits_per_component: Some(8),
                dpi: Some(300.0),
                text_chars: Some(10),
            })
            .collect();
        let mut regular_anomalies = Vec::new();
        append_page_anomalies(&mut regular_anomalies, &regular);
        assert!(regular_anomalies.is_empty());
    }

    #[test]
    fn forensic_xmp_and_pdf_offset_parsing() {
        let xmp = concat!(
            r#"<?xml version="1.0"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF "#,
            r#"xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">"#,
            r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" "#,
            r#"xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" "#,
            r#"xmp:CreateDate="2025-08-27T14:05:00-07:00" "#,
            r#"xmpMM:DocumentID="uuid:1234-5678">"#,
            r#"<xmp:ModifyDate>2025-08-28T10:00:00-07:00</xmp:ModifyDate>"#,
            r#"<xmpMM:InstanceID>uuid:abcd</xmpMM:InstanceID>"#,
            r#"</rdf:Description></rdf:RDF></x:xmpmeta>"#,
        );
        assert_eq!(
            xmp_value(xmp, "CreateDate").as_deref(),
            Some("2025-08-27T14:05:00-07:00")
        );
        assert_eq!(
            xmp_value(xmp, "ModifyDate").as_deref(),
            Some("2025-08-28T10:00:00-07:00")
        );
        assert_eq!(xmp_value(xmp, "DocumentID").as_deref(), Some("uuid:1234-5678"));
        assert_eq!(xmp_value(xmp, "InstanceID").as_deref(), Some("uuid:abcd"));
        assert_eq!(xmp_value("not xml", "CreateDate"), None);

        assert!(!pdf_date_offset_malformed("D:20250827140500-07'00'"));
        assert!(!pdf_date_offset_malformed("D:20250827140500+00'00'"));
        assert!(!pdf_date_offset_malformed("D:20250827140500Z"));
        assert!(!pdf_date_offset_malformed("D:20250827140500"));
        assert!(pdf_date_offset_malformed("D:20250827140500-5'00'"));
        assert!(pdf_date_offset_malformed("D:20250827140500+0'00'"));
        assert!(pdf_date_offset_malformed("2025-08-27"));
    }

    #[test]
    fn scan_pdf_file_hashes_and_counts_markers_across_chunk_boundaries() {
        let dir = scratch_dir("scan");
        let path = dir.join("revisions.pdf");
        let bytes = b"%PDF-1.4\n/Linearized 1\nbody\n%%EOF\nmore\n%%EOF\n";
        fs::write(&path, bytes).expect("write fixture");
        let (sha, eof_count, linearized) = scan_pdf_file(&path).expect("scan");
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        assert_eq!(sha, format!("{:x}", hasher.finalize()));
        assert_eq!(eof_count, 2);
        assert!(linearized);

        // Markers straddling the 64 KiB read boundary must be counted exactly once.
        let path = dir.join("boundary.pdf");
        let mut bytes = vec![b'x'; 64 * 1024 - 2];
        bytes.extend_from_slice(b"%%EOF");
        bytes.extend_from_slice(&vec![b'y'; 128]);
        bytes.extend_from_slice(b"/Linearized");
        fs::write(&path, &bytes).expect("write boundary fixture");
        let (sha, eof_count, linearized) = scan_pdf_file(&path).expect("scan boundary");
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        assert_eq!(sha, format!("{:x}", hasher.finalize()));
        assert_eq!(eof_count, 1);
        assert!(linearized);

        let _ = fs::remove_dir_all(&dir);
    }

    /* ------------------- real-world smoke test -------------------- */

    /// Manual integration check against the real `original/` case folder: real
    /// PDFs, JPEGs and HEICs exercise the lopdf/exif paths. Read-only (no index
    /// files are written), but it does OCR a couple of images. Ignored by
    /// default; run with:
    ///
    /// `cargo test evidence::tests::real_case_folder_evidence_smoke_test -- --ignored --nocapture`
    #[test]
    #[ignore = "reads ../original real case folder; run manually"]
    fn real_case_folder_evidence_smoke_test() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../original");
        if !root.is_dir() {
            eprintln!("skipping: {} not found", root.display());
            return;
        }

        fn image_has_exif(path: &Path) -> bool {
            use std::io::Read;
            let mut header = vec![0u8; 64 * 1024];
            match fs::File::open(path).and_then(|mut file| file.read(&mut header)) {
                Ok(read) => header[..read].windows(4).any(|window| window == b"Exif"),
                Err(_) => false,
            }
        }

        let mut pdfs: Vec<String> = Vec::new();
        let mut exif_images: Vec<String> = Vec::new();
        let mut other_images: Vec<String> = Vec::new();
        for entry in walkdir::WalkDir::new(&root)
            .into_iter()
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                !entry.file_name().to_string_lossy().starts_with('.')
            })
        {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            if !entry.file_type().is_file() {
                continue;
            }
            let relative = match entry.path().strip_prefix(&root) {
                Ok(relative) => relative.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            match extension_lowercase(entry.path()).as_str() {
                "pdf" if pdfs.len() < 4 => pdfs.push(relative),
                "jpg" | "jpeg" | "png" | "heic" => {
                    if image_has_exif(entry.path()) {
                        if exif_images.len() < 2 {
                            exif_images.push(relative);
                        }
                    } else if other_images.len() < 2 {
                        other_images.push(relative);
                    }
                }
                _ => {}
            }
            if pdfs.len() >= 4 && exif_images.len() >= 2 && other_images.len() >= 2 {
                break;
            }
        }
        let images: Vec<String> = exif_images
            .iter()
            .chain(other_images.iter())
            .cloned()
            .collect();
        if !exif_images.is_empty() {
            eprintln!("EXIF-bearing real images found: {exif_images:?}");
        }
        let mut files = pdfs.clone();
        files.extend(images.clone());
        eprintln!("analyzing {} real files: {:?}", files.len(), files);

        let started = std::time::Instant::now();
        let results = analyze_evidence_blocking(
            root.to_string_lossy().into_owned(),
            serde_json::to_string(&files).expect("serialize"),
            None,
        )
        .expect("real-folder analysis must not fail the batch");
        eprintln!("analyzed {} files in {:?}", results.len(), started.elapsed());
        assert_eq!(results.len(), files.len());

        let mut pdf_ok = 0usize;
        let mut image_ok = 0usize;
        let mut exif_ok = 0usize;
        for result in &results {
            eprintln!(
                "{}: type={} size={} pdf={:?} image={:?} docDate={:?} aligned={:?} chars={} ocr={} flags={:?} error={:?}",
                result.relative_path,
                result.file_type,
                result.size_bytes,
                result.pdf.as_ref().map(|pdf| (
                    pdf.page_count,
                    pdf.creation_date.clone(),
                    pdf.mod_date.clone(),
                    pdf.info.len(),
                    pdf.eof_count,
                    pdf.pages.as_ref().map(Vec::len),
                    pdf.anomalies.as_ref().map(Vec::len),
                )),
                result.image.as_ref().map(|image| (
                    image.width,
                    image.height,
                    image.format.clone(),
                    image.exif.len(),
                    image.date_time_original.clone(),
                    image.make.clone(),
                    image.model.clone(),
                    image.gps.clone(),
                )),
                result.document_date,
                result.aligned,
                result.extracted_chars,
                result.ocr_used,
                result.flags,
                result.error,
            );
            if result.error.is_none()
                && result.pdf.as_ref().is_some_and(|pdf| pdf.page_count.is_some())
            {
                pdf_ok += 1;
                let pdf = result.pdf.as_ref().expect("pdf metadata");
                assert_eq!(
                    result.sha256.as_deref().map(str::len),
                    Some(64),
                    "missing sha256 for {}",
                    result.relative_path
                );
                assert!(
                    pdf.pages.as_ref().is_some_and(|pages| !pages.is_empty()),
                    "missing page audit for {}",
                    result.relative_path
                );
                assert!(pdf.eof_count.unwrap_or(0) >= 1);
                assert!(pdf.anomalies.is_some());
                assert!(pdf.object_count.unwrap_or(0) > 0);
            }
            if result.error.is_none()
                && result
                    .image
                    .as_ref()
                    .is_some_and(|image| image.width.is_some())
            {
                image_ok += 1;
            }
            if result
                .image
                .as_ref()
                .is_some_and(|image| !image.exif.is_empty())
            {
                exif_ok += 1;
            }
        }
        assert!(pdf_ok > 0, "no real PDF metadata parsed");
        assert!(image_ok > 0, "no real image metadata parsed");
        if !exif_images.is_empty() {
            assert!(exif_ok > 0, "real EXIF-bearing images were not parsed");
        }
    }
}
