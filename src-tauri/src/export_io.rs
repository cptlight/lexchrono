//! File writers used by the Reports / export dialogs.
//!
//! The frontend renders reports (PDF, DOCX, PPTX, CSV, HTML, JSON, bundles) and
//! hands the finished bytes to one of these commands together with the path the
//! user picked in the native save dialog:
//!
//! * [`save_export_text`] writes UTF-8 text (CSV, HTML, JSON, ...).
//! * [`save_export_binary`] decodes standard base64 (data URLs accepted) and
//!   writes the bytes (PDF, DOCX, PPTX, ZIP).
//!
//! Both create any missing parent directories and return the absolute path of
//! the written file so the UI can show it. Writes are direct (not atomic): an
//! export target is a user-chosen destination, not case state, and reporting the
//! real error from the filesystem is more useful than hiding it behind a temp
//! file.

use std::{fs, path::PathBuf};

use base64::Engine;

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// Write UTF-8 text to `destination_path`, creating parent directories.
#[tauri::command]
pub fn save_export_text(
    destination_path: String,
    content: String,
) -> Result<String, String> {
    let path = destination_arg(&destination_path)?;
    ensure_parent(&path)?;
    fs::write(&path, content.as_bytes())
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    Ok(absolute_path(&path))
}

/// Decode base64 and write the bytes to `destination_path`.
///
/// Accepts an optional `data:<mime>;base64,` prefix (as produced by canvas /
/// Blob helpers) and ignores whitespace/newlines inside the payload. Invalid
/// base64 is rejected before anything is written.
#[tauri::command]
pub fn save_export_binary(
    destination_path: String,
    base64_data: String,
) -> Result<String, String> {
    let path = destination_arg(&destination_path)?;
    let bytes = decode_base64_payload(&base64_data)?;
    ensure_parent(&path)?;
    fs::write(&path, &bytes)
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    Ok(absolute_path(&path))
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/// Validate a destination path (it must not be empty).
fn destination_arg(destination_path: &str) -> Result<PathBuf, String> {
    let trimmed = destination_path.trim();
    if trimmed.is_empty() {
        return Err("destination path is empty".to_string());
    }
    Ok(PathBuf::from(trimmed))
}

/// Create the destination's parent directory when needed.
fn ensure_parent(path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(|error| {
                format!(
                    "could not create directory {}: {error}",
                    parent.display()
                )
            })?;
        }
    }
    Ok(())
}

/// Canonicalize when possible, otherwise fall back to an absolute/input path.
fn absolute_path(path: &std::path::Path) -> String {
    if let Ok(canonical) = fs::canonicalize(path) {
        return canonical.to_string_lossy().into_owned();
    }
    if path.is_absolute() {
        return path.to_string_lossy().into_owned();
    }
    match std::env::current_dir() {
        Ok(current) => current.join(path).to_string_lossy().into_owned(),
        Err(_) => path.to_string_lossy().into_owned(),
    }
}

/// Decode a standard-base64 payload, accepting data URLs and whitespace.
fn decode_base64_payload(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("export data is empty".to_string());
    }

    // Strip a data URL prefix (`data:application/pdf;base64,....`).
    let payload = match trimmed.split_once(',') {
        Some((prefix, rest)) if prefix.starts_with("data:") => rest,
        _ => trimmed,
    };

    // Base64 from canvas/toDataURL is often wrapped across lines.
    let compact: String = payload.chars().filter(|character| !character.is_whitespace()).collect();
    if compact.is_empty() {
        return Err("export data is empty".to_string());
    }

    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|error| format!("export data is not valid base64: {error}"))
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
            "lexchrono-export-{}-{}-{}",
            label,
            std::process::id(),
            stamp
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn save_export_text_creates_parents_and_returns_absolute_path() {
        let dir = scratch_dir("text");
        let destination = dir.join("reports/nested/chronology.csv");
        let destination_string = destination.to_string_lossy().into_owned();

        let returned = save_export_text(
            destination_string.clone(),
            "date,title\n2026-01-01,Hearing\n".to_string(),
        )
        .expect("save text");

        let returned_path = PathBuf::from(&returned);
        assert!(returned_path.is_absolute(), "returned {returned}");
        assert!(returned_path.is_file());
        assert_eq!(
            fs::read_to_string(&returned_path).expect("read export"),
            "date,title\n2026-01-01,Hearing\n"
        );

        // Overwriting an existing export works.
        save_export_text(destination_string, "replaced".to_string()).expect("overwrite");
        assert_eq!(
            fs::read_to_string(&destination).expect("read replaced"),
            "replaced"
        );

        assert!(save_export_text("   ".to_string(), "x".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_export_binary_writes_decoded_bytes() {
        let dir = scratch_dir("binary");
        let destination = dir.join("deck/report.pdf");
        let bytes: Vec<u8> = (0u16..=255).map(|value| value as u8).collect();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);

        let returned = save_export_binary(
            destination.to_string_lossy().into_owned(),
            encoded,
        )
        .expect("save binary");
        assert!(PathBuf::from(&returned).is_absolute());
        assert_eq!(fs::read(&destination).expect("read binary"), bytes);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_export_binary_accepts_data_url_and_whitespace() {
        let dir = scratch_dir("dataurl");
        let destination = dir.join("image.png");
        let bytes = b"PNG-bytes\x00\x01\x02";
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        let with_prefix = format!("data:image/png;base64,{encoded}");

        save_export_binary(
            destination.to_string_lossy().into_owned(),
            with_prefix,
        )
        .expect("data URL");
        assert_eq!(fs::read(&destination).expect("read data URL output"), bytes);

        // Newlines and spaces inside the payload are ignored.
        let wrapped = format!(
            "\n{}\n{} \n",
            &encoded[..4],
            &encoded[4..]
        );
        save_export_binary(
            destination.to_string_lossy().into_owned(),
            wrapped,
        )
        .expect("wrapped base64");
        assert_eq!(fs::read(&destination).expect("read wrapped output"), bytes);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_export_binary_rejects_invalid_base64() {
        let dir = scratch_dir("invalid");
        let destination = dir.join("bad.pdf").to_string_lossy().into_owned();

        assert!(save_export_binary(destination.clone(), "!!!!not base64!!!!".to_string()).is_err());
        assert!(save_export_binary(destination.clone(), "   ".to_string()).is_err());
        assert!(save_export_binary(destination.clone(), "data:application/pdf;base64,".to_string()).is_err());
        // Nothing was written for the rejected payloads.
        assert!(!dir.join("bad.pdf").exists());
        assert!(save_export_binary("".to_string(), "AAAA".to_string()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_base64_accepts_standard_without_prefix() {
        assert_eq!(decode_base64_payload("aGVsbG8=").expect("base64"), b"hello");
        assert_eq!(
            decode_base64_payload("data:text/plain;base64,aGVsbG8=").expect("data URL"),
            b"hello"
        );
        // A comma that is not a data URL prefix is treated as payload (invalid).
        assert!(decode_base64_payload("aGVsbG8=,x").is_err());
    }
}
