//! Append-only case activity log (`.lex_activity.jsonl`).
//!
//! The Team page shows a chronological feed of what happened in a shared case
//! folder. Entries are JSON objects appended as one line each, which keeps the
//! log human-readable, crash-safe enough for a local folder and easy to merge
//! (`git diff`/shared-folder sync work line by line).
//!
//! * [`append_activity`] validates the entry, fills in `id` and `at` when the
//!   caller omitted them, appends one line and then prunes the file to the
//!   newest 500 entries (atomic rewrite).
//! * [`read_activity`] returns the newest entries first, skipping malformed
//!   lines (a half-written line from a crash must not break the feed).
//!
//! Activity metadata is not sensitive, so no encryption is applied. The file is
//! hidden (leading `.`) and therefore skipped by library scans.

use std::{
    fs,
    io::Write,
    path::Path,
};

use chrono::Local;
use serde_json::Value;

use crate::library::{directory_arg, write_atomic};

/// Append-only activity log next to the case document.
const ACTIVITY_FILE: &str = ".lex_activity.jsonl";
/// Keep the log small; the Team page only needs recent history.
const MAX_ACTIVITY_ENTRIES: usize = 500;

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// Append one activity entry to `.lex_activity.jsonl`.
///
/// `entry_json` must be a JSON object. `id` (UUID v4) and `at` (RFC 3339 local
/// time) are filled in when absent; caller-provided values are preserved.
#[tauri::command]
pub fn append_activity(folder_path: String, entry_json: String) -> Result<(), String> {
    let root = directory_arg(&folder_path)?;
    let mut entry: Value = serde_json::from_str(&entry_json)
        .map_err(|error| format!("activity entry is not valid JSON: {error}"))?;

    {
        let object = entry
            .as_object_mut()
            .ok_or_else(|| "activity entry must be a JSON object".to_string())?;
        if !object.contains_key("id") {
            object.insert("id".to_string(), Value::String(new_uuid()));
        }
        if !object.contains_key("at") {
            object.insert("at".to_string(), Value::String(Local::now().to_rfc3339()));
        }
    }

    let path = root.join(ACTIVITY_FILE);
    let line = serde_json::to_string(&entry)
        .map_err(|error| format!("could not serialize activity entry: {error}"))?;

    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("could not open activity log: {error}"))?;
    writeln!(file, "{line}").map_err(|error| format!("could not append activity: {error}"))?;
    // Flush explicitly so the cap pass below sees the new line even on a
    // buffered filesystem and a crash cannot leave a torn trailing line.
    file.flush()
        .map_err(|error| format!("could not flush activity log: {error}"))?;
    drop(file);

    cap_activity(&path)
}

/// Read the activity log newest-first, skipping malformed lines.
#[tauri::command]
pub fn read_activity(folder_path: String) -> Result<Vec<Value>, String> {
    let root = directory_arg(&folder_path)?;
    let path = root.join(ACTIVITY_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("could not read activity log: {error}"))?;

    let mut entries: Vec<Value> = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(value) if value.is_object() => entries.push(value),
            // A corrupt line must not hide the rest of the feed.
            _ => continue,
        }
    }

    // Files written before the cap existed (or edited by hand) may be long;
    // only the newest 500 are exposed.
    if entries.len() > MAX_ACTIVITY_ENTRIES {
        let start = entries.len() - MAX_ACTIVITY_ENTRIES;
        entries.drain(..start);
    }
    entries.reverse();
    Ok(entries)
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/// Keep only the newest [`MAX_ACTIVITY_ENTRIES`] lines, atomically rewriting
/// the log when it grew past the cap.
fn cap_activity(path: &Path) -> Result<(), String> {
    let raw = fs::read_to_string(path)
        .map_err(|error| format!("could not read activity log: {error}"))?;
    let lines: Vec<&str> = raw
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    if lines.len() <= MAX_ACTIVITY_ENTRIES {
        return Ok(());
    }

    let kept = &lines[lines.len() - MAX_ACTIVITY_ENTRIES..];
    let mut content = String::new();
    for line in kept {
        content.push_str(line);
        content.push('\n');
    }
    write_atomic(path, content.as_bytes())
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
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono-activity-{}-{}-{}",
            label,
            std::process::id(),
            stamp
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn append_fills_id_and_at_and_reads_newest_first() {
        let dir = scratch_dir("append");
        let folder = dir.to_string_lossy().into_owned();

        append_activity(
            folder.clone(),
            r#"{"action":"open-case"}"#.to_string(),
        )
        .expect("append first");
        append_activity(
            folder.clone(),
            r#"{"id":"custom-id","at":"2026-01-01T00:00:00+00:00","action":"save","detail":"first"}"#
                .to_string(),
        )
        .expect("append second");
        append_activity(
            folder.clone(),
            r#"{"action":"export","target":"pdf"}"#.to_string(),
        )
        .expect("append third");

        let entries = read_activity(folder.clone()).expect("read activity");
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["action"], "export", "newest first");
        assert_eq!(entries[2]["action"], "open-case");

        // Auto-filled metadata.
        let first = &entries[2];
        assert!(first["id"].as_str().expect("auto id").len() >= 32);
        let at = first["at"].as_str().expect("auto at");
        assert!(chrono::DateTime::parse_from_rfc3339(at).is_ok());

        // Caller-provided metadata is preserved.
        let second = &entries[1];
        assert_eq!(second["id"], "custom-id");
        assert_eq!(second["at"], "2026-01-01T00:00:00+00:00");

        // One JSON object per line.
        let raw = fs::read_to_string(dir.join(".lex_activity.jsonl")).expect("read file");
        assert_eq!(raw.lines().count(), 3);
        for line in raw.lines() {
            let value: Value = serde_json::from_str(line).expect("valid line");
            assert!(value.is_object());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn activity_log_is_capped_at_500_newest_entries() {
        let dir = scratch_dir("cap");
        let folder = dir.to_string_lossy().into_owned();

        for index in 0..MAX_ACTIVITY_ENTRIES + 5 {
            append_activity(
                folder.clone(),
                format!(r#"{{"action":"step","detail":{index}}}"#),
            )
            .expect("append");
        }

        let entries = read_activity(folder.clone()).expect("read capped");
        assert_eq!(entries.len(), MAX_ACTIVITY_ENTRIES);
        assert_eq!(entries[0]["detail"], (MAX_ACTIVITY_ENTRIES + 4) as i64);
        assert_eq!(entries[MAX_ACTIVITY_ENTRIES - 1]["detail"], 5_i64);

        let raw = fs::read_to_string(dir.join(".lex_activity.jsonl")).expect("read file");
        assert_eq!(raw.lines().count(), MAX_ACTIVITY_ENTRIES);

        // The atomic cap rewrite leaves no temp residue.
        let residue: Vec<String> = fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(residue.is_empty(), "temp residue: {residue:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_lines_are_skipped_and_missing_log_is_empty() {
        let dir = scratch_dir("malformed");
        let folder = dir.to_string_lossy().into_owned();

        assert!(read_activity(folder.clone()).expect("missing log").is_empty());

        fs::write(
            dir.join(".lex_activity.jsonl"),
            "{\"action\":\"ok\"}\nnot json\n\n[1,2,3]\n{\"action\":\"also-ok\"}\n",
        )
        .expect("write log");
        let entries = read_activity(folder).expect("read log");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["action"], "also-ok");
        assert_eq!(entries[1]["action"], "ok");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_rejects_invalid_entries() {
        let dir = scratch_dir("invalid");
        let folder = dir.to_string_lossy().into_owned();

        assert!(append_activity(folder.clone(), "not json".to_string()).is_err());
        assert!(append_activity(folder.clone(), "[1,2,3]".to_string()).is_err());
        assert!(append_activity(folder.clone(), "\"a string\"".to_string()).is_err());
        assert!(append_activity(
            dir.join("missing").to_string_lossy().into_owned(),
            r#"{"action":"x"}"#.to_string()
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
