use std::{fs, path::Path};

/// Number of timeline snapshots kept inside `.lex_history/`.
const MAX_SNAPSHOTS: usize = 25;

/// Copy the current timeline into `<dir>/.lex_history/` before a save.
///
/// Errors creating the history directory or copying the file are propagated to
/// the caller (the save command fails loudly rather than silently losing the
/// pre-save state). Pruning old snapshots is best-effort and never fails a save.
pub fn snapshot(dir: &Path, source: &Path) -> Result<(), String> {
    if !source.exists() {
        // First save in a fresh folder: nothing to snapshot yet.
        return Ok(());
    }

    let history = dir.join(".lex_history");
    fs::create_dir_all(&history).map_err(|e| e.to_string())?;

    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S_%3f");
    let destination = history.join(format!("timeline_{timestamp}.json"));
    fs::copy(source, &destination).map_err(|e| e.to_string())?;

    prune(&history, MAX_SNAPSHOTS);
    Ok(())
}

/// Keep only the newest `keep` `.json` snapshots. Failures are ignored: cleanup
/// is convenience, not durability.
fn prune(history: &Path, keep: usize) {
    let entries = match fs::read_dir(history) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    let mut snapshots: Vec<_> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .map(|extension| extension.eq_ignore_ascii_case("json"))
                    .unwrap_or(false)
        })
        .collect();

    // Timestamped names sort lexicographically in chronological order.
    snapshots.sort();
    if snapshots.len() > keep {
        for snapshot in &snapshots[..snapshots.len() - keep] {
            let _ = fs::remove_file(snapshot);
        }
    }
}
