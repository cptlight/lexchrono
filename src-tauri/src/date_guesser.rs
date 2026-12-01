use std::path::Path;

use regex::Regex;

/// Regex for ISO-ish dates in a file name: `2025-03-14`, `2025_03_14`, `2025.03.14`.
fn iso_filename_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"(20\d{2})[-_.](\d{2})[-_.](\d{2})").expect("static regex"))
}

/// Regex for `M-D-YY`, `M/D/YY`, `M_D_YY`.
///
/// `\b` cannot be used after the two-digit year: `_` is a word character, so a
/// name such as `3-14-25_hearing.pdf` would not match. Explicit non-digit
/// context is used instead.
fn short_date_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?:^|[^0-9])(\d{1,2})[-_/](\d{1,2})[-_/](\d{2})(?:$|[^0-9])")
            .expect("static regex")
    })
}

/// Camera file names such as `IMG_20250314_101500.jpg`.
fn camera_filename_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"IMG_?(20\d{2})(\d{2})(\d{2})").expect("static regex"))
}

/// PDF `CreationDate` / `ModDate`: `D:20250314101500-08'00'`.
fn pdf_metadata_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"D:?(20\d{2})(\d{2})(\d{2})").expect("static regex"))
}

/// Dates found in the first page of text.
fn text_date_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"(20\d{2})[-/.](\d{2})[-/.](\d{2})").expect("static regex"))
}

/// Dates with either `-`, `:`, `.` or `/` separators (EXIF uses `:`).
fn any_separator_date_regex() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"((?:19|20)\d{2})[-:./](\d{2})[-:./](\d{2})").expect("static regex")
    })
}

/// Validate numeric date parts and format them as `YYYY-MM-DD`.
fn make_date(year: &str, month: &str, day: &str) -> Option<String> {
    let year: u32 = year.parse().ok()?;
    let month: u32 = month.parse().ok()?;
    let day: u32 = day.parse().ok()?;
    if !(1900..=2199).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

/// Best-effort date guess for an exhibit: file name first, then embedded
/// metadata (EXIF for images, PDF Info + first-page text for documents).
///
/// This command is intentionally forgiving: any missing or malformed file
/// simply yields `None` instead of an error or a panic.
#[tauri::command]
pub fn guess_date_from_file(folder_path: String, filename: String) -> Option<String> {
    let path = Path::new(&folder_path).join(&filename);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).unwrap_or("");

    if let Some(date) = date_from_filename(stem) {
        return Some(date);
    }
    if let Some(date) = date_from_exif(&path) {
        return Some(date);
    }
    date_from_pdf(&path)
}

fn date_from_filename(stem: &str) -> Option<String> {
    if let Some(captures) = iso_filename_regex().captures(stem) {
        if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
            return Some(date);
        }
    }

    if let Some(captures) = short_date_regex().captures(stem) {
        let year: u32 = captures[3].parse().ok()?;
        if let Some(date) = make_date(
            &format!("20{year:02}"),
            &captures[1],
            &captures[2],
        ) {
            return Some(date);
        }
    }

    if let Some(captures) = camera_filename_regex().captures(stem) {
        if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
            return Some(date);
        }
    }

    None
}

fn date_from_exif(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let exif = exif::Reader::new().read_from_container(&mut reader).ok()?;
    let field = exif.get_field(exif::Tag::DateTimeOriginal, exif::In::PRIMARY)?;
    let value = field.display_value().to_string();
    // EXIF timestamps are `YYYY:MM:DD HH:MM:SS`; some readers render ISO form.
    let head = safe_prefix(&value, 10);
    let captures = any_separator_date_regex().captures(head)?;
    make_date(&captures[1], &captures[2], &captures[3])
}

fn date_from_pdf(path: &Path) -> Option<String> {
    let is_pdf = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return None;
    }

    let document = lopdf::Document::load(path).ok()?;
    if let Some(date) = date_from_pdf_metadata(&document) {
        return Some(date);
    }
    date_from_pdf_first_page(&document)
}

fn date_from_pdf_metadata(document: &lopdf::Document) -> Option<String> {
    let info = document.trailer.get(b"Info").ok()?;
    let dictionary = info.as_dict().ok()?;

    for key in [b"CreationDate".as_slice(), b"ModDate".as_slice()] {
        let value = match dictionary.get(key) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let raw = match value.as_str() {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        let text = String::from_utf8_lossy(raw);
        if let Some(captures) = pdf_metadata_regex().captures(&text) {
            if let Some(date) = make_date(&captures[1], &captures[2], &captures[3]) {
                return Some(date);
            }
        }
    }
    None
}

fn date_from_pdf_first_page(document: &lopdf::Document) -> Option<String> {
    let first_page = document.get_pages().keys().next().copied()?;
    let text = document.extract_text(&[first_page]).ok()?;
    let sample = safe_prefix(&text, 2000);
    let captures = text_date_regex().captures(sample)?;
    make_date(&captures[1], &captures[2], &captures[3])
}

/// Return at most `max_bytes` of `text` without ever splitting a UTF-8
/// character (a raw `&text[..n]` would panic on malformed input).
fn safe_prefix(text: &str, max_bytes: usize) -> &str {
    let mut end = text.len().min(max_bytes);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filename_date(name: &str) -> Option<String> {
        let folder = std::env::temp_dir().to_string_lossy().into_owned();
        guess_date_from_file(folder, name.to_string())
    }

    #[test]
    fn recognises_filename_date_patterns() {
        assert_eq!(
            filename_date("2025-03-14_hearing.pdf"),
            Some("2025-03-14".to_string())
        );
        assert_eq!(
            filename_date("3-14-25_hearing.pdf"),
            Some("2025-03-14".to_string())
        );
        assert_eq!(
            filename_date("IMG_20250314_101500.jpg"),
            Some("2025-03-14".to_string())
        );
    }

    #[test]
    fn rejects_invalid_dates_and_undated_names() {
        assert_eq!(filename_date("2025-13-40_bad.pdf"), None);
        assert_eq!(filename_date("notes.pdf"), None);
        assert_eq!(filename_date("random-file"), None);
    }
}
