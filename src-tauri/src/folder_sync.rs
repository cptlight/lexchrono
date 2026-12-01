use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};

use crate::{backups, AppState};

/// Name of the case document inside the case folder.
const TIMELINE_FILE: &str = "timeline.lex.json";
/// Event the frontend listens to when a cloud-synced folder changes remotely.
const EXTERNAL_UPDATE_EVENT: &str = "external-timeline-updated";
/// Polling fallback interval (Google Drive / OneDrive often replace files via
/// tempfile + rename, which does not reliably fire an OS watcher event).
const POLL_INTERVAL: Duration = Duration::from_secs(2);
const POLL_SLEEP_SLICE: Duration = Duration::from_millis(100);

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn file_name_is_timeline(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(|name| name == TIMELINE_FILE)
        .unwrap_or(false)
}

#[tauri::command]
pub fn load_or_init_case(folder_path: String) -> Result<String, String> {
    let dir = PathBuf::from(&folder_path);
    let json_path = dir.join(TIMELINE_FILE);

    if json_path.exists() {
        return fs::read_to_string(&json_path).map_err(|e| e.to_string());
    }

    let case_title = dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("New Case");
    let document = serde_json::json!({
        "version": "2.0",
        "caseTitle": case_title,
        "moments": []
    });
    let content = serde_json::to_string_pretty(&document).map_err(|e| e.to_string())?;
    fs::write(&json_path, &content).map_err(|e| e.to_string())?;
    Ok(content)
}

#[tauri::command]
pub fn save_case_with_backup(folder_path: String, json_content: String) -> Result<(), String> {
    let dir = PathBuf::from(&folder_path);
    let json_path = dir.join(TIMELINE_FILE);
    let tmp_path = dir.join(format!("{TIMELINE_FILE}.tmp"));

    // Snapshot the previous version before we touch it.
    backups::snapshot(&dir, &json_path)?;

    // Write to a sibling temp file first so a crash mid-write cannot truncate
    // the live case file.
    fs::write(&tmp_path, json_content.as_bytes()).map_err(|e| e.to_string())?;

    // Windows refuses to rename over an existing file.
    #[cfg(windows)]
    {
        if json_path.exists() {
            let _ = fs::remove_file(&json_path);
        }
    }

    fs::rename(&tmp_path, &json_path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Stop the OS watcher and signal the polling thread to exit.
///
/// This is a plain `&AppState` helper (not a command) so it can be called from
/// both `start_folder_watcher` and `stop_folder_watcher`; the commands pass
/// `&*state` to deref the Tauri `State` guard.
fn stop_watcher(state: &AppState) -> Result<(), String> {
    {
        let mut stop_guard = state
            .watch_stop
            .lock()
            .map_err(|_| "watcher stop flag lock poisoned".to_string())?;
        if let Some(flag) = stop_guard.take() {
            flag.store(true, Ordering::Relaxed);
        }
    }
    let mut watcher_guard = state
        .watcher
        .lock()
        .map_err(|_| "watcher lock poisoned".to_string())?;
    *watcher_guard = None;
    Ok(())
}

#[tauri::command]
pub fn start_folder_watcher(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<(), String> {
    // Never run two watchers at once.
    stop_watcher(&*state)?;

    let watch_path = PathBuf::from(&folder_path);
    if !watch_path.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }

    let stop = Arc::new(AtomicBool::new(false));

    // Fast path: OS-level native watcher (fires immediately on local disks).
    let app_for_watcher = app.clone();
    let mut watcher = RecommendedWatcher::new(
        move |result: notify::Result<notify::Event>| {
            let event = match result {
                Ok(event) => event,
                Err(_) => return,
            };
            if event.paths.iter().any(|path| file_name_is_timeline(path)) {
                let _ = app_for_watcher.emit(EXTERNAL_UPDATE_EVENT, ());
            }
        },
        notify::Config::default(),
    )
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&watch_path, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;

    // Publish the stop flag before the poll thread starts so that a command
    // race can always cancel it.
    {
        let mut stop_guard = state
            .watch_stop
            .lock()
            .map_err(|_| "watcher stop flag lock poisoned".to_string())?;
        *stop_guard = Some(stop.clone());
    }
    {
        let mut watcher_guard = state
            .watcher
            .lock()
            .map_err(|_| "watcher lock poisoned".to_string())?;
        *watcher_guard = Some(watcher);
    }

    spawn_hash_poll(app, watch_path, stop);
    Ok(())
}

/// Fallback for cloud-synced folders: hash `timeline.lex.json` every 2 seconds
/// and emit `external-timeline-updated` whenever the bytes change.
fn spawn_hash_poll(app: AppHandle, watch_path: PathBuf, stop: Arc<AtomicBool>) {
    let json_path = watch_path.join(TIMELINE_FILE);
    std::thread::spawn(move || {
        let mut last_digest: Option<String> = None;
        while !stop.load(Ordering::Relaxed) {
            if let Ok(bytes) = fs::read(&json_path) {
                let digest = sha256_hex(&bytes);
                if let Some(previous) = last_digest.as_deref() {
                    if previous != digest {
                        let _ = app.emit(EXTERNAL_UPDATE_EVENT, ());
                    }
                }
                last_digest = Some(digest);
            }

            // Sleep in small slices so stopping the watcher is not delayed by
            // a full polling interval.
            let mut slept = Duration::ZERO;
            while !stop.load(Ordering::Relaxed) && slept < POLL_INTERVAL {
                std::thread::sleep(POLL_SLEEP_SLICE);
                slept += POLL_SLEEP_SLICE;
            }
        }
    });
}

#[tauri::command]
pub fn stop_folder_watcher(state: State<'_, AppState>) -> Result<(), String> {
    stop_watcher(&*state)
}

#[tauri::command]
pub fn poll_case_json_hash(folder_path: String) -> Result<String, String> {
    let path = PathBuf::from(folder_path).join(TIMELINE_FILE);
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    Ok(sha256_hex(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    /// Fresh scratch directory for a test.
    fn scratch(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono_test_{name}_{}_{stamp}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn history_files(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir.join(".lex_history"))
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .map(|entry| entry.path())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn load_or_init_creates_versioned_case_document() {
        let dir = scratch("init");
        let folder = dir.to_string_lossy().into_owned();

        let raw = load_or_init_case(folder.clone()).expect("init case");
        let doc: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");
        assert_eq!(doc["version"], "2.0");
        assert!(doc["moments"].as_array().expect("moments array").is_empty());
        assert_eq!(
            doc["caseTitle"],
            dir.file_name().and_then(|n| n.to_str()).unwrap_or("")
        );
        assert!(dir.join(TIMELINE_FILE).exists(), "case file written");

        // Second load returns the existing document untouched.
        assert_eq!(load_or_init_case(folder).expect("reload case"), raw);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_round_trips_and_snapshots_history() {
        let dir = scratch("save");
        let folder = dir.to_string_lossy().into_owned();

        let initial = load_or_init_case(folder.clone()).expect("init case");
        let updated = initial.replacen(
            "\"moments\": []",
            "\"moments\": [{\"id\": \"m1\"}]",
            1,
        );
        assert_ne!(initial, updated, "test content must differ");

        save_case_with_backup(folder.clone(), updated.clone()).expect("first save");
        assert_eq!(
            fs::read_to_string(dir.join(TIMELINE_FILE)).expect("read case"),
            updated,
            "live case file holds the exact saved JSON"
        );

        save_case_with_backup(folder.clone(), updated.clone()).expect("second save");
        assert!(
            !dir.join(format!("{TIMELINE_FILE}.tmp")).exists(),
            "atomic write leaves no .tmp residue"
        );

        let history = history_files(&dir);
        assert_eq!(history.len(), 2, "one snapshot per save of an existing file");
        let snapshots: Vec<String> = history
            .iter()
            .map(|path| fs::read_to_string(path).expect("read snapshot"))
            .collect();
        assert!(snapshots.iter().any(|s| s == &initial), "initial version snapshotted");
        assert!(snapshots.iter().any(|s| s == &updated), "updated version snapshotted");

        assert_eq!(
            poll_case_json_hash(folder).expect("hash case"),
            sha256_hex(updated.as_bytes()),
            "hash command reflects saved bytes"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_is_capped_at_25_snapshots() {
        let dir = scratch("cap");
        let folder = dir.to_string_lossy().into_owned();
        load_or_init_case(folder.clone()).expect("init case");

        for index in 0..30_u32 {
            let doc = serde_json::json!({
                "version": "2.0",
                "caseTitle": "cap",
                "moments": [{ "id": index }],
            });
            save_case_with_backup(folder.clone(), doc.to_string()).expect("save");
            std::thread::sleep(Duration::from_millis(2));
        }

        let count = history_files(&dir).len();
        assert!(count <= 25, "history must keep at most 25 snapshots, got {count}");
        assert!(count >= 20, "history should keep a useful window, got {count}");
        let _ = fs::remove_dir_all(&dir);
    }
}
