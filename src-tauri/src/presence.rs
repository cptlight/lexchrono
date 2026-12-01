//! Shared-folder collaboration primitives: per-case roles and live editor
//! presence.
//!
//! Everything lives inside the case folder so it travels with cloud-synced
//! folders:
//!
//! * `.lex_roles.json` – a [`CaseRoles`] document (owner id + members). The
//!   first editor to open a case becomes the owner; everybody else joins as a
//!   `viewer` until the owner promotes them.
//! * `.lex_presence/<editorId>.json` – a heartbeat written by each open
//!   editor. `write_presence` always stamps the *server* timestamp and prunes
//!   heartbeats older than 24h (best effort).
//!
//! Files are written through a sibling temp file + rename so a crash or a
//! cloud-sync daemon can never observe a half-written document. On Windows an
//! existing destination is removed first because `rename` refuses to replace.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

/// Roles document written into the case folder.
pub const ROLES_FILE: &str = ".lex_roles.json";
/// Directory holding per-editor heartbeat documents.
pub const PRESENCE_DIR: &str = ".lex_presence";

pub const ROLE_OWNER: &str = "owner";
pub const ROLE_EDITOR: &str = "editor";
pub const ROLE_VIEWER: &str = "viewer";

/// Heartbeats older than this are pruned by `write_presence`.
const PRESENCE_MAX_AGE_MS: u64 = 24 * 60 * 60 * 1000;
/// Editor ids become file names, so they are limited and sanitised.
const EDITOR_ID_MAX_LEN: usize = 64;
/// Display names are UI-only; cap them so a pasted blob cannot bloat JSON.
const EDITOR_NAME_MAX_CHARS: usize = 120;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseMember {
    pub editor_id: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub added_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseRoles {
    pub version: String,
    pub owner_id: String,
    pub members: Vec<CaseMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceInfo {
    pub editor_id: String,
    pub editor_name: String,
    /// Unix epoch milliseconds of the last heartbeat.
    #[serde(default)]
    pub last_seen_ms: i64,
    #[serde(default)]
    pub active_moment_id: Option<String>,
    #[serde(default)]
    pub is_presenting: Option<bool>,
}

/// Effective role of `editor_id` in the case.
///
/// The owner id always wins (even if a hand-edited roles file lists the owner
/// with another role); unknown editors and unknown role strings are treated as
/// `viewer`, which is the safe, read-only default.
pub fn role_for(roles: &CaseRoles, editor_id: &str) -> String {
    if roles.owner_id == editor_id {
        return ROLE_OWNER.to_string();
    }
    roles
        .members
        .iter()
        .find(|member| member.editor_id == editor_id)
        .map(|member| match member.role.as_str() {
            ROLE_OWNER => ROLE_OWNER,
            ROLE_EDITOR => ROLE_EDITOR,
            _ => ROLE_VIEWER,
        })
        .unwrap_or(ROLE_VIEWER)
        .to_string()
}

/// True when `editor_id` is safe to use as a file name component.
///
/// Only `[A-Za-z0-9_-]`, 1–64 bytes. This rejects path traversal (`..`, `/`,
/// `\`), empty ids, and hidden-file prefixes.
pub fn is_valid_editor_id(editor_id: &str) -> bool {
    !editor_id.is_empty()
        && editor_id.len() <= EDITOR_ID_MAX_LEN
        && editor_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Read `.lex_roles.json` without creating or changing anything.
///
/// Used by the merge layer, which only needs the effective role. A malformed
/// roles file is reported as an error instead of being silently rebuilt: a
/// corrupt file must not let the next editor hijack ownership.
pub(crate) fn read_roles(folder: &Path) -> Result<Option<CaseRoles>, String> {
    let path = folder.join(ROLES_FILE);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let roles = serde_json::from_str::<CaseRoles>(&raw)
        .map_err(|e| format!("Roles file {} is not valid JSON: {e}", path.display()))?;
    Ok(Some(roles))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn normalize_editor_name(name: &str, fallback: &str) -> String {
    let trimmed = name.trim();
    let chosen = if trimmed.is_empty() { fallback } else { trimmed };
    chosen.chars().take(EDITOR_NAME_MAX_CHARS).collect()
}

fn unique_suffix() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default()
}

/// Write `bytes` to `path` via a unique sibling temp file + rename.
pub(crate) fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!("Failed to create folder {}: {e}", parent.display())
            })?;
        }
    }

    let file_name = path
        .file_name()
        .ok_or_else(|| format!("Invalid path: {}", path.display()))?
        .to_string_lossy()
        .into_owned();
    let tmp = path.with_file_name(format!(".{file_name}.{}.tmp", unique_suffix()));

    fs::write(&tmp, bytes)
        .map_err(|e| format!("Failed to write {}: {e}", tmp.display()))?;

    // Windows refuses to rename over an existing file.
    #[cfg(windows)]
    {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
    }

    if let Err(error) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to replace {}: {error}", path.display()));
    }
    Ok(())
}

fn write_roles(folder: &Path, roles: &CaseRoles) -> Result<(), String> {
    let pretty = serde_json::to_string_pretty(roles)
        .map_err(|e| format!("Failed to serialise roles: {e}"))?;
    atomic_write_bytes(&folder.join(ROLES_FILE), pretty.as_bytes())
}

/// Load (or create) the roles document for a case folder.
///
/// * No roles file -> the caller becomes the owner and the file is written.
/// * Known editor -> returned as-is; the display name is refreshed when it
///   changed.
/// * Unknown editor -> appended as a `viewer`, then returned.
#[tauri::command]
pub fn load_case_roles(
    folder_path: String,
    editor_id: String,
    editor_name: String,
) -> Result<CaseRoles, String> {
    let folder = PathBuf::from(&folder_path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }
    let editor_id = editor_id.trim().to_string();
    if editor_id.is_empty() {
        return Err("Missing editor id.".to_string());
    }
    let editor_name = normalize_editor_name(&editor_name, &editor_id);
    let added_at = chrono::Utc::now().to_rfc3339();

    let Some(mut roles) = read_roles(&folder)? else {
        let roles = CaseRoles {
            version: "1.0".to_string(),
            owner_id: editor_id.clone(),
            members: vec![CaseMember {
                editor_id,
                name: editor_name,
                role: ROLE_OWNER.to_string(),
                added_at: Some(added_at),
            }],
        };
        write_roles(&folder, &roles)?;
        return Ok(roles);
    };

    let mut dirty = roles.version != "1.0";
    roles.version = "1.0".to_string();

    // Repair a roles file that lost its owner member (hand edits, old builds).
    if !roles
        .members
        .iter()
        .any(|member| member.editor_id == roles.owner_id)
    {
        let owner_id = roles.owner_id.clone();
        let owner_name = if owner_id == editor_id {
            editor_name.clone()
        } else {
            owner_id.clone()
        };
        roles.members.insert(
            0,
            CaseMember {
                editor_id: owner_id,
                name: owner_name,
                role: ROLE_OWNER.to_string(),
                added_at: Some(added_at.clone()),
            },
        );
        dirty = true;
    }

    if let Some(member) = roles
        .members
        .iter_mut()
        .find(|member| member.editor_id == editor_id)
    {
        if member.name != editor_name {
            member.name = editor_name;
            dirty = true;
        }
    } else {
        // Unknown editors join read-only; the owner can promote them in the
        // roles dialog.
        roles.members.push(CaseMember {
            editor_id,
            name: editor_name,
            role: ROLE_VIEWER.to_string(),
            added_at: Some(added_at),
        });
        dirty = true;
    }

    if dirty {
        write_roles(&folder, &roles)?;
    }
    Ok(roles)
}

/// Replace the roles document. Owner-only.
///
/// Rules enforced here (the UI is not trusted):
/// * only the stored `ownerId` may write;
/// * `ownerId` itself cannot be changed;
/// * every role must be one of `owner` / `editor` / `viewer`;
/// * the owner always keeps the `owner` role and cannot remove themselves;
/// * at least one owner must remain.
#[tauri::command]
pub fn save_case_roles(
    folder_path: String,
    roles_json: String,
    editor_id: String,
) -> Result<(), String> {
    let folder = PathBuf::from(&folder_path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }

    let current = read_roles(&folder)?.ok_or_else(|| {
        format!("No {ROLES_FILE} in this case folder; open the case first.")
    })?;
    if current.owner_id != editor_id {
        return Err("Only the case owner can change roles.".to_string());
    }

    let mut incoming: CaseRoles = serde_json::from_str(&roles_json)
        .map_err(|e| format!("Roles JSON is not valid: {e}"))?;
    incoming.version = "1.0".to_string();

    if incoming.owner_id != current.owner_id {
        return Err("The case owner cannot be changed.".to_string());
    }
    if incoming.owner_id.trim().is_empty() {
        return Err("The roles document needs an owner id.".to_string());
    }

    for member in &incoming.members {
        if member.editor_id.trim().is_empty() {
            return Err("Every member needs an editor id.".to_string());
        }
        if !matches!(
            member.role.as_str(),
            ROLE_OWNER | ROLE_EDITOR | ROLE_VIEWER
        ) {
            return Err(format!(
                "Unknown role '{}' for editor {}.",
                member.role, member.editor_id
            ));
        }
    }

    // Collapse duplicate members, keeping the first occurrence.
    let mut seen = std::collections::HashSet::new();
    incoming
        .members
        .retain(|member| seen.insert(member.editor_id.clone()));

    let owner_id = incoming.owner_id.clone();
    let Some(owner) = incoming
        .members
        .iter_mut()
        .find(|member| member.editor_id == owner_id)
    else {
        return Err("The owner cannot remove themselves from the case.".to_string());
    };
    owner.role = ROLE_OWNER.to_string();

    if !incoming
        .members
        .iter()
        .any(|member| member.role == ROLE_OWNER)
    {
        return Err("The case must keep at least one owner.".to_string());
    }

    write_roles(&folder, &incoming)
}

/// Write this editor's heartbeat into `<folder>/.lex_presence/<editorId>.json`.
///
/// The client-supplied `lastSeenMs` is ignored: presence timestamps come from
/// the server clock so a machine with a wrong clock cannot look permanently
/// "recent".
#[tauri::command]
pub fn write_presence(folder_path: String, presence_json: String) -> Result<(), String> {
    let folder = PathBuf::from(&folder_path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }

    let mut presence: PresenceInfo = serde_json::from_str(&presence_json)
        .map_err(|e| format!("Presence JSON is not valid: {e}"))?;
    if !is_valid_editor_id(&presence.editor_id) {
        return Err(format!(
            "Invalid editor id for presence: {}",
            presence.editor_id
        ));
    }
    presence.editor_name = normalize_editor_name(&presence.editor_name, &presence.editor_id);
    presence.last_seen_ms = now_ms();

    let presence_dir = folder.join(PRESENCE_DIR);
    fs::create_dir_all(&presence_dir)
        .map_err(|e| format!("Failed to create {}: {e}", presence_dir.display()))?;

    let path = presence_dir.join(format!("{}.json", presence.editor_id));
    let pretty = serde_json::to_string_pretty(&presence)
        .map_err(|e| format!("Failed to serialise presence: {e}"))?;
    atomic_write_bytes(&path, pretty.as_bytes())?;

    prune_presence(&presence_dir);
    Ok(())
}

/// Best-effort removal of heartbeats older than 24h.
fn prune_presence(presence_dir: &Path) {
    let Ok(entries) = fs::read_dir(presence_dir) else {
        return;
    };
    let Some(cutoff) = SystemTime::now().checked_sub(Duration::from_millis(PRESENCE_MAX_AGE_MS))
    else {
        return;
    };
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_json = path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.eq_ignore_ascii_case("json"))
            .unwrap_or(false);
        if !is_json {
            continue;
        }
        if let Ok(metadata) = entry.metadata() {
            if let Ok(modified) = metadata.modified() {
                if modified < cutoff {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

/// Read every heartbeat in the case folder, newest first.
///
/// Malformed documents (or ones with an unusable editor id) are skipped rather
/// than failing the whole presence bar.
#[tauri::command]
pub fn list_presence(folder_path: String) -> Result<Vec<PresenceInfo>, String> {
    let presence_dir = PathBuf::from(&folder_path).join(PRESENCE_DIR);
    if !presence_dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut presence: Vec<PresenceInfo> = Vec::new();
    let entries = fs::read_dir(&presence_dir)
        .map_err(|e| format!("Failed to read {}: {e}", presence_dir.display()))?;
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_json = path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.eq_ignore_ascii_case("json"))
            .unwrap_or(false);
        if !is_json {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(document) = serde_json::from_str::<PresenceInfo>(&raw) else {
            continue;
        };
        if is_valid_editor_id(&document.editor_id) {
            presence.push(document);
        }
    }

    presence.sort_by(|a, b| b.last_seen_ms.cmp(&a.last_seen_ms));
    Ok(presence)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono_presence_{name}_{}_{stamp}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn folder_string(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    #[test]
    fn first_editor_becomes_owner_and_file_is_written() {
        let dir = scratch("owner");
        let roles = load_case_roles(folder_string(&dir), "ed-1".into(), "Alice".into())
            .expect("load roles");

        assert_eq!(roles.owner_id, "ed-1");
        assert_eq!(roles.version, "1.0");
        assert_eq!(roles.members.len(), 1);
        assert_eq!(roles.members[0].role, ROLE_OWNER);
        assert_eq!(roles.members[0].name, "Alice");
        assert!(roles.members[0].added_at.is_some());
        assert_eq!(role_for(&roles, "ed-1"), ROLE_OWNER);
        assert_eq!(role_for(&roles, "stranger"), ROLE_VIEWER);
        assert!(dir.join(ROLES_FILE).is_file(), "roles file written");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn second_editor_joins_as_viewer_and_name_updates() {
        let dir = scratch("join");
        let folder = folder_string(&dir);
        load_case_roles(folder.clone(), "owner-1".into(), "Owner".into()).expect("owner");
        let roles = load_case_roles(folder.clone(), "guest-2".into(), "Guest".into())
            .expect("guest join");

        assert_eq!(roles.members.len(), 2);
        assert_eq!(role_for(&roles, "guest-2"), ROLE_VIEWER);
        let guest = roles
            .members
            .iter()
            .find(|member| member.editor_id == "guest-2")
            .expect("guest member");
        assert_eq!(guest.name, "Guest");

        // A changed display name is persisted.
        let reloaded = load_case_roles(folder, "guest-2".into(), "Guest Renamed".into())
            .expect("name update");
        let guest = reloaded
            .members
            .iter()
            .find(|member| member.editor_id == "guest-2")
            .expect("guest member");
        assert_eq!(guest.name, "Guest Renamed");
        assert_eq!(guest.role, ROLE_VIEWER, "renaming must not change the role");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn owner_can_save_roles_and_others_are_rejected() {
        let dir = scratch("save_roles");
        let folder = folder_string(&dir);
        load_case_roles(folder.clone(), "owner-1".into(), "Owner".into()).expect("owner");

        let proposed = json!({
            "version": "1.0",
            "ownerId": "owner-1",
            "members": [
                { "editorId": "owner-1", "name": "Owner", "role": "viewer" },
                { "editorId": "editor-2", "name": "Eddie", "role": "editor" }
            ]
        });
        save_case_roles(folder.clone(), proposed.to_string(), "owner-1".into())
            .expect("owner save");

        let roles = read_roles(&dir).expect("read roles").expect("roles exist");
        assert_eq!(role_for(&roles, "owner-1"), ROLE_OWNER, "owner role forced");
        assert_eq!(role_for(&roles, "editor-2"), ROLE_EDITOR);

        // A non-owner cannot write the roles file.
        let err = save_case_roles(folder.clone(), proposed.to_string(), "editor-2".into())
            .expect_err("non-owner rejected");
        assert!(err.contains("owner"), "unexpected error: {err}");

        // The owner cannot remove themselves.
        let without_owner = json!({
            "version": "1.0",
            "ownerId": "owner-1",
            "members": [{ "editorId": "editor-2", "name": "Eddie", "role": "editor" }]
        });
        let err = save_case_roles(folder, without_owner.to_string(), "owner-1".into())
            .expect_err("owner removal rejected");
        assert!(err.contains("owner"), "unexpected error: {err}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_role_is_rejected() {
        let dir = scratch("bad_role");
        let folder = folder_string(&dir);
        load_case_roles(folder.clone(), "owner-1".into(), "Owner".into()).expect("owner");
        let proposed = json!({
            "version": "1.0",
            "ownerId": "owner-1",
            "members": [{ "editorId": "owner-1", "name": "Owner", "role": "admin" }]
        });
        let err = save_case_roles(folder, proposed.to_string(), "owner-1".into())
            .expect_err("invalid role rejected");
        assert!(err.contains("role"), "unexpected error: {err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn presence_write_stamps_server_time_and_list_returns_it() {
        let dir = scratch("presence");
        let folder = folder_string(&dir);

        let before = now_ms();
        let payload = json!({
            "editorId": "ed_1-x",
            "editorName": "Alice",
            "lastSeenMs": 1,
            "activeMomentId": "m1",
            "isPresenting": true
        });
        write_presence(folder.clone(), payload.to_string()).expect("write presence");

        let path = dir.join(PRESENCE_DIR).join("ed_1-x.json");
        assert!(path.is_file(), "heartbeat file written");

        let listed = list_presence(folder.clone()).expect("list presence");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].editor_id, "ed_1-x");
        assert_eq!(listed[0].editor_name, "Alice");
        assert_eq!(listed[0].active_moment_id.as_deref(), Some("m1"));
        assert_eq!(listed[0].is_presenting, Some(true));
        assert!(
            listed[0].last_seen_ms >= before,
            "server timestamp replaces the client value"
        );

        // Missing presence dir simply means nobody is around.
        let empty = scratch("presence_empty");
        assert!(list_presence(folder_string(&empty))
            .expect("list empty")
            .is_empty());

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty);
    }

    #[test]
    fn presence_list_is_sorted_newest_first() {
        let dir = scratch("presence_sort");
        let presence_dir = dir.join(PRESENCE_DIR);
        fs::create_dir_all(&presence_dir).expect("presence dir");
        fs::write(
            presence_dir.join("old.json"),
            json!({ "editorId": "old", "editorName": "Old", "lastSeenMs": 1000 }).to_string(),
        )
        .expect("write old");
        fs::write(
            presence_dir.join("new.json"),
            json!({ "editorId": "new", "editorName": "New", "lastSeenMs": 2000 }).to_string(),
        )
        .expect("write new");
        fs::write(presence_dir.join("garbage.json"), "{not json").expect("write garbage");

        let listed = list_presence(folder_string(&dir)).expect("list presence");
        assert_eq!(listed.len(), 2, "malformed heartbeat skipped");
        assert_eq!(listed[0].editor_id, "new");
        assert_eq!(listed[1].editor_id, "old");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn presence_rejects_unsafe_editor_ids() {
        let dir = scratch("presence_bad_id");
        let folder = folder_string(&dir);
        for bad in ["../escape", "a/b", "..", "", "spaces id"] {
            let payload = json!({
                "editorId": bad,
                "editorName": "Mallory",
                "lastSeenMs": 0
            });
            assert!(
                write_presence(folder.clone(), payload.to_string()).is_err(),
                "editor id {bad:?} must be rejected"
            );
        }
        assert!(!dir.join(PRESENCE_DIR).exists() || fs::read_dir(dir.join(PRESENCE_DIR)).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
