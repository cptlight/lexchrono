//! Explicit, user-approved evidence acquisition for the Case Room.
//!
//! This module never browses the web on its own. The user supplies a URL or
//! chooses a local file; the file is copied into `Evidence Requests/` inside the
//! open case folder. The normal library scan then indexes it.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Url;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

const REQUEST_DIR: &str = "Evidence Requests";
const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[tauri::command]
pub fn caseroom_import_external(
    folder_path: String,
    url: Option<String>,
    local_path: Option<String>,
) -> Result<String, String> {
    let root = PathBuf::from(folder_path.trim());
    if !root.is_dir() {
        return Err("The case folder is not open.".to_string());
    }
    let request_dir = root.join(REQUEST_DIR);
    fs::create_dir_all(&request_dir)
        .map_err(|error| format!("could not create the Evidence Requests folder: {error}"))?;

    let url = url.unwrap_or_default().trim().to_string();
    let local_path = local_path.unwrap_or_default().trim().to_string();
    if url.is_empty() && local_path.is_empty() {
        return Err("Provide a URL or choose a local file.".to_string());
    }

    let (_, target_name) = if !url.is_empty() {
        let parsed = Url::parse(&url).map_err(|error| format!("That URL is not valid: {error}"))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err("Only http:// and https:// sources are supported.".to_string());
        }
        let name = parsed
            .path_segments()
            .and_then(|segments| segments.last())
            .filter(|name| !name.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "external-evidence".to_string());
        let safe = sanitize_filename(&name);
        (safe.clone(), unique_name(&request_dir, &safe))
    } else {
        let source = Path::new(&local_path);
        if !source.is_file() {
            return Err("The selected source file does not exist.".to_string());
        }
        let name = source
            .file_name()
            .and_then(|name| name.to_str())
            .map(sanitize_filename)
            .unwrap_or_else(|| "external-evidence".to_string());
        (name.clone(), unique_name(&request_dir, &name))
    };

    let destination = request_dir.join(&target_name);
    if !url.is_empty() {
        download_to(&url, &destination)?;
    } else {
        fs::copy(&local_path, &destination)
            .map_err(|error| format!("could not copy the selected source: {error}"))?;
    }

    let duplicate = find_byte_identical(&root, &destination)?;
    if let Some(existing) = duplicate {
        let _ = fs::remove_file(&destination);
        return Err(format!("That file is byte-identical to evidence already in the case: {existing}"));
    }

    let rel = destination
        .strip_prefix(&root)
        .map_err(|_| "could not build the case-relative path.".to_string())?;
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

fn download_to(url: &str, destination: &Path) -> Result<(), String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(60 * 30))
        .user_agent("LexChrono/2.5 evidence acquisition")
        .build()
        .map_err(|error| format!("could not start the download: {error}"))?;
    let mut response = client
        .get(url)
        .send()
        .map_err(|error| format!("download failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("download returned HTTP {}", response.status().as_u16()));
    }
    if let Some(length) = response.content_length() {
        if length > MAX_BYTES {
            return Err("The source is larger than the 2 GB acquisition limit.".to_string());
        }
    }
    let mut file = File::create(destination)
        .map_err(|error| format!("could not create the local evidence file: {error}"))?;
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|error| format!("download interrupted: {error}"))?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > MAX_BYTES {
            drop(file);
            let _ = fs::remove_file(destination);
            return Err("The source is larger than the 2 GB acquisition limit.".to_string());
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("could not write the local evidence file: {error}"))?;
    }
    file.flush()
        .map_err(|error| format!("could not finish the local evidence file: {error}"))?;
    Ok(())
}

fn find_byte_identical(root: &Path, destination: &Path) -> Result<Option<String>, String> {
    let new_hash = file_hash(destination)?;
    let mut matches = Vec::new();
    for entry in WalkDir::new(root).into_iter().filter_map(|entry| entry.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if path == destination {
            continue;
        }
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        if name.starts_with('.') || path.components().any(|part| part.as_os_str().to_string_lossy() == ".lex_index") {
            continue;
        }
        if let Ok(hash) = file_hash(path) {
            if hash == new_hash {
                matches.push(path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/"));
                break;
            }
        }
    }
    Ok(matches.into_iter().next())
}

fn file_hash(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|error| format!("could not read source file: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| format!("could not hash source file: {error}"))?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn sanitize_filename(name: &str) -> String {
    let base = name
        .rsplit(|character| character == '/' || character == '\\')
        .next()
        .unwrap_or("external-evidence");
    let cleaned: String = base
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || ". _-()".contains(character) {
                character
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']).to_string();
    if trimmed.is_empty() { "external-evidence".to_string() } else { trimmed }
}

fn unique_name(dir: &Path, name: &str) -> String {
    let initial = name.to_string();
    if !dir.join(&initial).exists() {
        return initial;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).unwrap_or("external-evidence");
    let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or("");
    if extension.is_empty() {
        format!("{stem}-{stamp}")
    } else {
        format!("{stem}-{stamp}.{extension}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_identical_files_are_detected() {
        let root = std::env::temp_dir().join(format!("lexchrono-dedupe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let first = root.join("first.pdf");
        let second = root.join("second.pdf");
        std::fs::write(&first, b"same bytes").unwrap();
        std::fs::write(&second, b"same bytes").unwrap();
        let duplicate = find_byte_identical(&root, &second).unwrap();
        assert!(duplicate.is_some(), "expected a byte-identical match");
        std::fs::write(&second, b"different bytes").unwrap();
        assert!(find_byte_identical(&root, &second).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn filenames_are_safe() {
        assert_eq!(sanitize_filename("../../evil.exe"), "evil.exe");
        assert_eq!(sanitize_filename("interview clip.mp4"), "interview clip.mp4");
        assert!(!sanitize_filename("bad:name?.pdf").contains(':'));
    }
}
