//! Portable `.zip` export of a case folder (`export_case_bundle`).
//!
//! The bundle is meant for hand-off and offline archival: it carries the case
//! document, the roles file, the most recent timeline snapshots, and every
//! exhibit referenced by a moment. A `manifest.json` records a SHA-256 for each
//! archived file so the recipient can verify the copy, and `README.txt` explains
//! how to restore it.
//!
//! Security / robustness rules:
//! * Moment `filePath` values are treated as untrusted: absolute paths, `..`
//!   segments, and symlinks that resolve outside the case folder are skipped and
//!   reported in `manifest.json -> missingFiles`.
//! * Files larger than 500 MB are skipped and reported in `skippedFiles`.
//! * A case folder without `timeline.lex.json` is an error — a bundle without a
//!   case document is useless.

use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use crate::merge::TIMELINE_FILE;
use crate::presence::ROLES_FILE;

const HISTORY_DIR: &str = ".lex_history";
const MAX_HISTORY_SNAPSHOTS: usize = 10;
/// Per-file cap; larger exhibits are skipped and listed in the manifest.
const MAX_FILE_BYTES: u64 = 500 * 1024 * 1024;
const README_FILE: &str = "README.txt";
const MANIFEST_FILE: &str = "manifest.json";

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// Append `.zip` unless the destination already ends in it (case-insensitive).
fn ensure_zip_extension(path: PathBuf) -> PathBuf {
    let is_zip = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("zip"))
        .unwrap_or(false);
    if is_zip {
        path
    } else {
        let mut with_extension = path.into_os_string();
        with_extension.push(".zip");
        PathBuf::from(with_extension)
    }
}

/// Turn a moment `filePath` into a relative, traversal-free path.
///
/// Windows separators are normalised so a case edited on Windows exports the
/// same entry names on macOS. Absolute paths and any `..` / prefix component are
/// rejected.
fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    let normalised = raw.replace('\\', "/");
    let candidate = Path::new(&normalised);
    if candidate.is_absolute() {
        return None;
    }
    let mut relative = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => relative.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if relative.as_os_str().is_empty() {
        None
    } else {
        Some(relative)
    }
}

fn zip_entry_name(relative: &Path) -> String {
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Up to the 10 newest `.json` snapshots in `.lex_history/` (oldest first).
fn history_snapshots(folder: &Path) -> Vec<PathBuf> {
    let mut snapshots: Vec<PathBuf> = fs::read_dir(folder.join(HISTORY_DIR))
        .map(|entries| {
            entries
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
                .collect()
        })
        .unwrap_or_default();
    // Snapshot names are timestamped, so name order is chronological.
    snapshots.sort();
    if snapshots.len() > MAX_HISTORY_SNAPSHOTS {
        snapshots = snapshots.split_off(snapshots.len() - MAX_HISTORY_SNAPSHOTS);
    }
    snapshots
}

struct MomentFiles {
    included: Vec<(String, PathBuf)>,
    missing: Vec<String>,
    skipped: Vec<String>,
}

/// Resolve every moment `filePath` into an includable file.
fn collect_moment_files(folder: &Path, canonical_root: &Path, case: &Value) -> MomentFiles {
    let mut result = MomentFiles {
        included: Vec::new(),
        missing: Vec::new(),
        skipped: Vec::new(),
    };
    let Some(moments) = case.get("moments").and_then(Value::as_array) else {
        return result;
    };
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for moment in moments {
        let Some(raw) = moment.get("filePath").and_then(Value::as_str) else {
            continue;
        };
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let Some(relative) = safe_relative_path(raw) else {
            // Traversal / absolute path: never include it.
            result.missing.push(raw.to_string());
            continue;
        };
        let entry_name = zip_entry_name(&relative);
        if entry_name.is_empty() || !seen.insert(entry_name.clone()) {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(folder.join(&relative)) else {
            result.missing.push(raw.to_string());
            continue;
        };
        // Symlinks must not let an exhibit escape the case folder.
        if !canonical.starts_with(canonical_root) || !canonical.is_file() {
            result.missing.push(raw.to_string());
            continue;
        }
        let size = fs::metadata(&canonical).map(|metadata| metadata.len()).unwrap_or(0);
        if size > MAX_FILE_BYTES {
            result.skipped.push(entry_name);
            continue;
        }
        result.included.push((entry_name, canonical));
    }
    result
}

fn file_record(path: &str, bytes: u64, sha256: String) -> Value {
    json!({ "path": path, "bytes": bytes, "sha256": sha256 })
}

fn add_bytes_entry(
    zip: &mut ZipWriter<File>,
    options: SimpleFileOptions,
    files: &mut Vec<Value>,
    entry_name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    zip.start_file(entry_name, options)
        .map_err(|e| format!("Failed to add {entry_name} to bundle: {e}"))?;
    zip.write_all(bytes)
        .map_err(|e| format!("Failed to write {entry_name} to bundle: {e}"))?;
    files.push(file_record(
        entry_name,
        bytes.len() as u64,
        sha256_hex(bytes),
    ));
    Ok(())
}

/// Stream a file into the archive, hashing as it goes (no whole-file buffer).
fn add_path_entry(
    zip: &mut ZipWriter<File>,
    options: SimpleFileOptions,
    files: &mut Vec<Value>,
    entry_name: &str,
    path: &Path,
) -> Result<(), String> {
    let mut source =
        File::open(path).map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    zip.start_file(entry_name, options)
        .map_err(|e| format!("Failed to add {entry_name} to bundle: {e}"))?;

    let mut hasher = Sha256::new();
    let mut bytes: u64 = 0;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = source
            .read(&mut buffer)
            .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        bytes += read as u64;
        zip.write_all(&buffer[..read])
            .map_err(|e| format!("Failed to write {entry_name} to bundle: {e}"))?;
    }
    files.push(file_record(
        entry_name,
        bytes,
        format!("{:x}", hasher.finalize()),
    ));
    Ok(())
}

fn readme_text(
    case_title: &str,
    editor_name: &str,
    exported_at: &str,
    version: &str,
) -> String {
    format!(
        "Case bundle\n\
         ===========\n\
         \n\
         Bundle version:     {version}\n\
         Case title:         {case_title}\n\
         Exported at:        {exported_at}\n\
         Exported by:        {editor_name}\n\
         \n\
         What is in this bundle?\n\
         -----------------------\n\
         * timeline.lex.json   The case document (moments, highlights, notes).\n\
         * .lex_roles.json     Case ownership and member roles (when present).\n\
         * .lex_history/*      Up to 10 recent timeline snapshots.\n\
         * exhibits and other files referenced by moments, at their original\n\
         \x20 relative paths inside the case folder.\n\
         * manifest.json       Export metadata plus byte size and SHA-256 for\n\
         \x20 every archived file.\n\
         \x20 README.txt        This file.\n\
         \n\
         How to restore\n\
         --------------\n\
         1. Create (or choose) a case folder.\n\
         2. Unzip this archive into that folder, keeping the relative paths.\n\
         3. Open the folder in the application; timeline.lex.json is the case.\n\
         4. To verify the copy, compare each file's SHA-256 with the value in\n\
         \x20  manifest.json -> files[].sha256.\n\
         5. Files listed in manifest.json -> missingFiles were not available\n\
         \x20  when the bundle was built (for example an exhibit stored on a\n\
         \x20  disconnected drive). Files in skippedFiles exceeded the 500 MB\n\
         \x20  per-file limit.\n"
    )
}

#[allow(clippy::too_many_arguments)]
fn build_bundle(
    folder: &Path,
    canonical_root: &Path,
    destination: &Path,
    case_json: &str,
    case: &Value,
    case_title: &str,
    editor_name: &str,
    exported_at: &str,
) -> Result<(), String> {
    let moment_files = collect_moment_files(folder, canonical_root, case);
    let mut skipped = moment_files.skipped;

    let file = File::create(destination)
        .map_err(|e| format!("Failed to create {}: {e}", destination.display()))?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut files: Vec<Value> = Vec::new();

    // The case document itself, exactly as provided (already validated JSON).
    add_bytes_entry(
        &mut zip,
        options,
        &mut files,
        TIMELINE_FILE,
        case_json.as_bytes(),
    )?;

    // Roles so the recipient keeps ownership metadata.
    let roles_path = folder.join(ROLES_FILE);
    if roles_path.is_file() {
        let size = fs::metadata(&roles_path).map(|meta| meta.len()).unwrap_or(0);
        if size > MAX_FILE_BYTES {
            skipped.push(ROLES_FILE.to_string());
        } else {
            add_path_entry(&mut zip, options, &mut files, ROLES_FILE, &roles_path)?;
        }
    }

    // Recent history snapshots (never the entire history).
    for snapshot in history_snapshots(folder) {
        let Some(file_name) = snapshot.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let entry_name = format!("{HISTORY_DIR}/{file_name}");
        let size = fs::metadata(&snapshot).map(|meta| meta.len()).unwrap_or(0);
        if size > MAX_FILE_BYTES {
            skipped.push(entry_name);
            continue;
        }
        add_path_entry(&mut zip, options, &mut files, &entry_name, &snapshot)?;
    }

    // Every exhibit referenced by a moment.
    for (entry_name, path) in &moment_files.included {
        add_path_entry(&mut zip, options, &mut files, entry_name, path)?;
    }

    zip.start_file(README_FILE, options)
        .map_err(|e| format!("Failed to add {README_FILE} to bundle: {e}"))?;
    zip.write_all(readme_text(
        case_title,
        editor_name,
        exported_at,
        env!("CARGO_PKG_VERSION"),
    )
    .as_bytes())
    .map_err(|e| format!("Failed to write {README_FILE} to bundle: {e}"))?;

    let file_count = files.len();
    let manifest = json!({
        "product": "Case bundle",
        "version": env!("CARGO_PKG_VERSION"),
        "exportedAt": exported_at,
        "exportedBy": editor_name,
        "caseTitle": case_title,
        "fileCount": file_count,
        "files": files,
        "missingFiles": moment_files.missing,
        "skippedFiles": skipped,
    });
    let manifest_bytes = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("Failed to serialise bundle manifest: {e}"))?;
    zip.start_file(MANIFEST_FILE, options)
        .map_err(|e| format!("Failed to add {MANIFEST_FILE} to bundle: {e}"))?;
    zip.write_all(manifest_bytes.as_bytes())
        .map_err(|e| format!("Failed to write {MANIFEST_FILE} to bundle: {e}"))?;

    zip.finish()
        .map_err(|e| format!("Failed to finalise bundle: {e}"))?;
    Ok(())
}

/// Export a case folder to a `.zip` bundle and return the created path.
///
/// `destination_path` is a file path; `.zip` is appended when missing. The
/// `case_json` provided by the frontend is archived verbatim (after JSON
/// validation) so unsaved-in-the-document changes are included.
#[tauri::command]
pub fn export_case_bundle(
    folder_path: String,
    destination_path: String,
    case_json: String,
    editor_name: String,
) -> Result<String, String> {
    let folder = PathBuf::from(folder_path.trim());
    if !folder.is_dir() {
        return Err(format!("Not a folder: {}", folder.display()));
    }
    let timeline_path = folder.join(TIMELINE_FILE);
    if !timeline_path.is_file() {
        return Err(format!(
            "No {TIMELINE_FILE} found in {}; cannot build a case bundle.",
            folder.display()
        ));
    }

    let case: Value = serde_json::from_str(&case_json)
        .map_err(|e| format!("Case JSON is not valid JSON: {e}"))?;
    if !case.is_object() {
        return Err("Case JSON must be a JSON object.".to_string());
    }
    let case_title = case
        .get("caseTitle")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let raw_destination = destination_path.trim();
    if raw_destination.is_empty() {
        return Err("Missing destination path.".to_string());
    }
    let requested = PathBuf::from(raw_destination);
    if requested.is_dir() {
        return Err(format!(
            "Destination must be a file path, not a folder: {raw_destination}"
        ));
    }
    let destination = ensure_zip_extension(requested);
    if destination.is_dir() {
        return Err(format!(
            "Destination must be a file path, not a folder: {}",
            destination.display()
        ));
    }
    if let Some(parent) = destination.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
        }
    }

    let canonical_root = fs::canonicalize(&folder)
        .map_err(|e| format!("Failed to resolve {}: {e}", folder.display()))?;
    let exported_at = chrono::Utc::now().to_rfc3339();
    let editor_name = {
        let trimmed = editor_name.trim();
        if trimmed.is_empty() {
            "Unknown editor".to_string()
        } else {
            trimmed.chars().take(120).collect()
        }
    };

    let built = build_bundle(
        &folder,
        &canonical_root,
        &destination,
        &case_json,
        &case,
        &case_title,
        &editor_name,
        &exported_at,
    );
    if let Err(error) = built {
        // Do not leave a partial (unopenable) zip behind.
        let _ = fs::remove_file(&destination);
        return Err(error);
    }

    let final_path = fs::canonicalize(&destination).unwrap_or(destination);
    Ok(final_path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        io::Read,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn scratch(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono_bundle_{name}_{}_{stamp}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn folder_string(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    fn zip_names(bundle: &Path) -> Vec<String> {
        let archive = zip::ZipArchive::new(File::open(bundle).expect("open bundle"))
            .expect("valid zip archive");
        archive.file_names().map(str::to_string).collect()
    }

    fn zip_text(bundle: &Path, name: &str) -> String {
        let mut archive = zip::ZipArchive::new(File::open(bundle).expect("open bundle"))
            .expect("valid zip archive");
        let mut entry = archive.by_name(name).expect("zip entry");
        let mut text = String::new();
        entry.read_to_string(&mut text).expect("read zip entry");
        text
    }

    fn moment_value(id: &str, title: &str, file_path: &str) -> Value {
        json!({
            "id": id,
            "exhibitNumber": id,
            "date": "2024-01-01",
            "title": title,
            "filePath": file_path,
            "fileType": "pdf",
            "sticker": "none",
            "highlights": [],
        })
    }

    #[test]
    fn export_bundle_contains_case_files_manifest_and_zip_extension() {
        let dir = scratch("full");
        let exhibits = dir.join("exhibits");
        fs::create_dir_all(&exhibits).expect("exhibits dir");
        fs::write(exhibits.join("ex1.txt"), b"exhibit one").expect("write exhibit");

        let case = json!({
            "version": "1.3",
            "caseTitle": "Bundle Case",
            "moments": [
                moment_value("m1", "Exhibit one", "exhibits/ex1.txt"),
                moment_value("m2", "Ghost exhibit", "missing/ghost.pdf"),
            ],
            "deletedMoments": {},
        });
        fs::write(
            dir.join(TIMELINE_FILE),
            serde_json::to_string_pretty(&case).expect("serialise case"),
        )
        .expect("write timeline");
        fs::write(
            dir.join(ROLES_FILE),
            json!({
                "version": "1.0",
                "ownerId": "ed-1",
                "members": [{ "editorId": "ed-1", "name": "Alice", "role": "owner" }]
            })
            .to_string(),
        )
        .expect("write roles");
        let history = dir.join(HISTORY_DIR);
        fs::create_dir_all(&history).expect("history dir");
        fs::write(
            history.join("timeline_20260101_000000_000.json"),
            b"{\"version\":\"1.3\"}",
        )
        .expect("write snapshot");

        let case_json = serde_json::to_string_pretty(&case).expect("case json");
        // Parent folder is missing and the destination has no .zip extension.
        let destination = dir.join("export").join("bundle");
        let exported = export_case_bundle(
            folder_string(&dir),
            destination.to_string_lossy().into_owned(),
            case_json.clone(),
            "Alice".into(),
        )
        .expect("export bundle");

        assert!(exported.ends_with(".zip"), "got {exported}");
        let bundle = PathBuf::from(&exported);
        assert!(bundle.is_file(), "bundle written");

        let names = zip_names(&bundle);
        for expected in [
            TIMELINE_FILE,
            MANIFEST_FILE,
            README_FILE,
            "exhibits/ex1.txt",
            ".lex_history/timeline_20260101_000000_000.json",
            ROLES_FILE,
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}; entries: {names:?}"
            );
        }
        assert!(
            !names.iter().any(|name| name == "missing/ghost.pdf"),
            "missing exhibit must not be archived"
        );

        // The case document is archived verbatim.
        assert_eq!(zip_text(&bundle, TIMELINE_FILE), case_json);
        let readme = zip_text(&bundle, README_FILE);
        assert!(readme.contains("How to restore"), "README explains restore");
        assert!(readme.contains("manifest.json"), "README mentions the manifest");

        let manifest: Value =
            serde_json::from_str(&zip_text(&bundle, MANIFEST_FILE)).expect("manifest json");
        assert_eq!(manifest["product"], "Case bundle");
        assert_eq!(manifest["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(manifest["exportedBy"], "Alice");
        assert_eq!(manifest["caseTitle"], "Bundle Case");
        assert!(manifest["exportedAt"].as_str().is_some());

        let files = manifest["files"].as_array().expect("files array");
        assert_eq!(manifest["fileCount"], files.len());
        let exhibit = files
            .iter()
            .find(|record| record["path"] == "exhibits/ex1.txt")
            .expect("exhibit record");
        assert_eq!(exhibit["bytes"], "exhibit one".len());
        assert_eq!(exhibit["sha256"], sha256_hex(b"exhibit one"));

        let missing = manifest["missingFiles"].as_array().expect("missing list");
        assert!(
            missing.iter().any(|path| path == "missing/ghost.pdf"),
            "missing exhibit recorded: {missing:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_skips_unsafe_paths_and_requires_a_timeline() {
        // No timeline.lex.json -> error.
        let empty = scratch("empty");
        let case = json!({ "version": "1.3", "caseTitle": "Empty", "moments": [] });
        let error = export_case_bundle(
            folder_string(&empty),
            empty.join("bundle.zip").to_string_lossy().into_owned(),
            case.to_string(),
            "Alice".into(),
        )
        .expect_err("bundle without timeline rejected");
        assert!(error.contains("timeline.lex.json"), "unexpected: {error}");

        // Traversal / absolute moment paths are never archived.
        let dir = scratch("traversal");
        fs::write(dir.join(TIMELINE_FILE), b"{}").expect("write timeline");
        let case = json!({
            "version": "1.3",
            "caseTitle": "Traversal",
            "moments": [
                moment_value("m1", "Escape", "../../outside.txt"),
                moment_value("m2", "Absolute", "/etc/hosts"),
                moment_value("m3", "Windows escape", "..\\..\\outside.txt"),
            ],
            "deletedMoments": {},
        });
        let destination = dir.join("bundle.zip");
        let exported = export_case_bundle(
            folder_string(&dir),
            destination.to_string_lossy().into_owned(),
            case.to_string(),
            "Alice".into(),
        )
        .expect("export with unsafe paths");

        assert!(exported.ends_with("bundle.zip"), "extension kept once");
        let bundle = PathBuf::from(&exported);
        let names = zip_names(&bundle);
        assert!(
            !names
                .iter()
                .any(|name| name.contains("..") || name.starts_with('/')),
            "unsafe paths must not be archived: {names:?}"
        );
        let manifest: Value =
            serde_json::from_str(&zip_text(&bundle, MANIFEST_FILE)).expect("manifest json");
        let missing: Vec<&str> = manifest["missingFiles"]
            .as_array()
            .expect("missing list")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(missing.contains(&"../../outside.txt"));
        assert!(missing.contains(&"/etc/hosts"));
        assert!(missing.contains(&"..\\..\\outside.txt"));

        let _ = fs::remove_dir_all(&empty);
        let _ = fs::remove_dir_all(&dir);
    }
}
