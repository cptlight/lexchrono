//! Local-only persistence for the optional Autopilot workspace.
//!
//! Agent runs live under `.lex_agents/runs/<run-id>/run.json`. They are never
//! read by the normal case/timeline code, so deleting the folder (or opening
//! the case in an older build) cannot affect the existing product.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

fn safe_root(folder_path: &str) -> Result<PathBuf, String> {
    let root = Path::new(folder_path);
    if !root.is_dir() {
        return Err("Case folder does not exist".to_string());
    }
    Ok(root.to_path_buf())
}

fn valid_run_id(run_id: &str) -> Result<(), String> {
    if run_id.is_empty()
        || run_id.len() > 80
        || !run_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_')
    {
        return Err("Invalid Autopilot run id".to_string());
    }
    Ok(())
}

fn run_file(root: &Path, run_id: &str) -> Result<PathBuf, String> {
    valid_run_id(run_id)?;
    Ok(root
        .join(".lex_agents")
        .join("runs")
        .join(run_id)
        .join("run.json"))
}

#[tauri::command]
pub fn save_autopilot_run(
    folder_path: String,
    run_id: String,
    json_content: String,
) -> Result<(), String> {
    let root = safe_root(&folder_path)?;
    let path = run_file(&root, &run_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("Could not create Autopilot run folder: {error}"))?;
    }
    // Validate before writing so a malformed run can never corrupt the store.
    let _: Value = serde_json::from_str(&json_content)
        .map_err(|error| format!("Autopilot run is not valid JSON: {error}"))?;
    fs::write(&path, json_content)
        .map_err(|error| format!("Could not save Autopilot run: {error}"))
}

#[tauri::command]
pub fn list_autopilot_runs(folder_path: String) -> Result<Vec<Value>, String> {
    let root = safe_root(&folder_path)?;
    let runs_dir = root.join(".lex_agents").join("runs");
    if !runs_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut runs = Vec::new();
    let entries = fs::read_dir(&runs_dir)
        .map_err(|error| format!("Could not read Autopilot runs: {error}"))?;
    for entry in entries.flatten() {
        let path = entry.path().join("run.json");
        if !path.is_file() {
            continue;
        }
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(value) = serde_json::from_str::<Value>(&content) {
                runs.push(value);
            }
        }
    }
    runs.sort_by(|a, b| {
        let left = a.get("createdAt").and_then(Value::as_str).unwrap_or("");
        let right = b.get("createdAt").and_then(Value::as_str).unwrap_or("");
        right.cmp(left)
    });
    Ok(runs)
}

#[tauri::command]
pub fn delete_autopilot_run(folder_path: String, run_id: String) -> Result<(), String> {
    let root = safe_root(&folder_path)?;
    let path = run_file(&root, &run_id)?;
    if let Some(run_dir) = path.parent() {
        if run_dir.is_dir() {
            fs::remove_dir_all(run_dir)
                .map_err(|error| format!("Could not delete Autopilot run: {error}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_case() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("lexchrono-autopilot-{stamp}"));
        fs::create_dir_all(&path).expect("temp case");
        path
    }

    #[test]
    fn autopilot_run_round_trip_and_delete() {
        let root = temp_case();
        let folder = root.to_string_lossy().into_owned();
        let run = r#"{"version":1,"id":"run-test","status":"ready","createdAt":"2026-01-01T00:00:00Z"}"#;
        save_autopilot_run(folder.clone(), "run-test".to_string(), run.to_string()).expect("save");
        let runs = list_autopilot_runs(folder.clone()).expect("list");
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["id"], "run-test");
        delete_autopilot_run(folder, "run-test".to_string()).expect("delete");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn autopilot_rejects_path_traversal_and_invalid_json() {
        let root = temp_case();
        let folder = root.to_string_lossy().into_owned();
        assert!(save_autopilot_run(folder.clone(), "../escape".to_string(), "{}".to_string()).is_err());
        assert!(save_autopilot_run(folder, "ok".to_string(), "not json".to_string()).is_err());
        let _ = fs::remove_dir_all(root);
    }
}
