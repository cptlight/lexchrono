//! Three-way merge of `timeline.lex.json` for shared / cloud-synced case
//! folders.
//!
//! The frontend keeps a *base* snapshot (the document it last loaded or saved)
//! and its current *local* document. Before writing, the on-disk *remote*
//! document is read and the three are merged per moment id. This lets two
//! editors work in the same folder without stomping on each other.
//!
//! Documented policy (kept intentionally conservative — data is never silently
//! destroyed):
//!
//! * Moments are matched by `id`. A side "changed" when its moment differs from
//!   the base moment.
//! * Remote-only moments are added; local-only moments are kept; remote-only
//!   changes are taken; local-only changes are kept.
//! * When both sides changed the same moment differently, the **local** version
//!   wins and the remote variant is written to
//!   `<folder>/.lex_conflicts/<unix_ms>_<sanitized-moment-id>.json` (pretty
//!   JSON) and reported in [`ConflictInfo`] with `kind = "modified"`.
//! * `deletedMoments` tombstones are unioned; when both sides tombstone the
//!   same id the *earliest* deletion time wins.
//! * A tombstoned moment is deleted in the merge when the other side did not
//!   modify it after the deletion time (`updatedAt <= deletedAt` or missing).
//!   When a side *did* edit after deletion the merge reports `kind = "deleted"`,
//!   keeps the local version, records the remote variant in a conflict sidecar
//!   and drops the tombstone for that id so the surviving moment is not deleted
//!   again by the next merge.
//! * `caseTitle` is three-way merged. Divergent titles keep the local title and
//!   report `kind = "caseTitle"` (no sidecar file is written).
//! * The merged document is normalised to schema version 1.3, `updatedAt` is
//!   stamped with the current time and `updatedBy` with the editor's display
//!   name, and moments are sorted by `date` then `title` (stable sort) so both
//!   sides converge on the same order.
//!
//! `read_and_merge_case` performs the same merge but never writes the case
//! document (`written = false`). It is used by the folder-watcher path. Note
//! that it *may* write conflict sidecars, which is the whole point of never
//! losing a remote variant; it does not touch `timeline.lex.json`.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::{backups, presence};

pub const TIMELINE_FILE: &str = "timeline.lex.json";
/// Directory (inside the case folder) holding preserved remote conflict copies.
pub const CONFLICTS_DIR: &str = ".lex_conflicts";
pub const SCHEMA_VERSION: &str = "2.0";

const READ_ONLY_MESSAGE: &str = "This case is read-only for your profile (viewer role).";
const MAX_CONFLICT_ID_LEN: usize = 80;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    pub moment_id: String,
    pub exhibit_number: String,
    pub title: String,
    /// `"modified"`, `"deleted"` or `"caseTitle"`.
    pub kind: String,
    /// Compact JSON of the local version (`""` when the moment is absent).
    pub local_json: String,
    /// Compact JSON of the remote version (`""` when the moment is absent).
    pub remote_json: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    /// Pretty JSON of the merged case document.
    pub json: String,
    /// Remote-side changes folded into the merged document.
    pub merged_from_remote: usize,
    /// Local-side changes retained in the merged document.
    pub local_changes: usize,
    pub conflicts: Vec<ConflictInfo>,
    /// `true` when `save_case_merged` wrote the document.
    pub written: bool,
    /// Effective role of the requesting editor: `owner` / `editor` / `viewer`.
    pub role: String,
}

/// Moment lookup table plus the document's original moment order.
struct Moments {
    values: HashMap<String, Value>,
    order: Vec<String>,
}

fn parse_document(raw: &str, label: &str) -> Result<Value, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("{label} is not valid JSON: {e}"))?;
    if !value.is_object() {
        return Err(format!("{label} must be a JSON object."));
    }
    normalize_document(value)
}

/// Normalise a v1.2/v1.3 case document so all three merge inputs share the same
/// shape. Only top-level structure is normalised; moments are left untouched so
/// a side's actual edits stay detectable.
fn normalize_document(mut document: Value) -> Result<Value, String> {
    let Some(object) = document.as_object_mut() else {
        return Err("Case document must be a JSON object.".to_string());
    };

    object.insert("version".to_string(), json!(SCHEMA_VERSION));

    match object.get("moments") {
        None => {
            object.insert("moments".to_string(), json!([]));
        }
        Some(Value::Array(_)) => {}
        Some(_) => return Err("Case document `moments` must be an array.".to_string()),
    }
    match object.get("deletedMoments") {
        None => {
            object.insert("deletedMoments".to_string(), json!({}));
        }
        Some(Value::Object(_)) => {}
        Some(_) => return Err("Case document `deletedMoments` must be an object.".to_string()),
    }

    for key in ["createdAt", "updatedAt", "updatedBy"] {
        let needs_default = !matches!(object.get(key), Some(Value::String(_)));
        if needs_default {
            object.insert(key.to_string(), json!(""));
        }
    }

    Ok(document)
}

fn read_moments(document: &Value) -> Result<Moments, String> {
    let moments = document
        .get("moments")
        .and_then(Value::as_array)
        .ok_or_else(|| "Case document `moments` must be an array.".to_string())?;

    let mut values = HashMap::with_capacity(moments.len());
    let mut order = Vec::with_capacity(moments.len());
    for (index, moment) in moments.iter().enumerate() {
        let id = moment
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| format!("Moment #{index} is missing a non-empty `id`."))?;
        if values.insert(id.to_string(), moment.clone()).is_none() {
            order.push(id.to_string());
        }
    }
    Ok(Moments { values, order })
}

fn read_tombstones(document: &Value) -> Result<BTreeMap<String, String>, String> {
    let mut tombstones = BTreeMap::new();
    let Some(value) = document.get("deletedMoments") else {
        return Ok(tombstones);
    };
    let Some(object) = value.as_object() else {
        return Err("Case document `deletedMoments` must be an object.".to_string());
    };
    for (id, timestamp) in object {
        if let Some(timestamp) = timestamp.as_str() {
            if !id.trim().is_empty() && !timestamp.trim().is_empty() {
                tombstones.insert(id.clone(), timestamp.to_string());
            }
        }
    }
    Ok(tombstones)
}

fn parse_timestamp_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|timestamp| timestamp.timestamp_millis())
}

/// True when `candidate` is earlier than `existing` (falling back to string
/// comparison for non-RFC3339 timestamps).
fn is_earlier(candidate: &str, existing: &str) -> bool {
    match (
        parse_timestamp_ms(candidate),
        parse_timestamp_ms(existing),
    ) {
        (Some(candidate_ms), Some(existing_ms)) => candidate_ms < existing_ms,
        _ => candidate < existing,
    }
}

/// True when the moment was edited strictly after the deletion timestamp.
/// Missing or unparseable `updatedAt` counts as "not edited after deletion".
fn modified_after(moment: Option<&Value>, deleted_at: &str) -> bool {
    let Some(moment) = moment else {
        return false;
    };
    let updated_at = moment
        .get("updatedAt")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match (
        parse_timestamp_ms(updated_at),
        parse_timestamp_ms(deleted_at),
    ) {
        (Some(updated_ms), Some(deleted_ms)) => updated_ms > deleted_ms,
        _ => false,
    }
}

fn union_tombstones(
    base: &BTreeMap<String, String>,
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut merged = base.clone();
    for source in [local, remote] {
        for (id, timestamp) in source {
            let replace = match merged.get(id) {
                Some(existing) => is_earlier(timestamp, existing),
                None => true,
            };
            if replace {
                merged.insert(id.clone(), timestamp.clone());
            }
        }
    }
    merged
}

fn moment_string(moment: Option<&Value>, key: &str) -> String {
    moment
        .and_then(|moment| moment.get(key))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn conflict_for(
    moment_id: &str,
    kind: &str,
    local: Option<&Value>,
    remote: Option<&Value>,
) -> ConflictInfo {
    let exhibit_number = {
        let local_value = moment_string(local, "exhibitNumber");
        if local_value.is_empty() {
            moment_string(remote, "exhibitNumber")
        } else {
            local_value
        }
    };
    let title = {
        let local_value = moment_string(local, "title");
        if local_value.is_empty() {
            moment_string(remote, "title")
        } else {
            local_value
        }
    };
    ConflictInfo {
        moment_id: moment_id.to_string(),
        exhibit_number,
        title,
        kind: kind.to_string(),
        local_json: local.map(Value::to_string).unwrap_or_default(),
        remote_json: remote.map(Value::to_string).unwrap_or_default(),
    }
}

fn sanitize_conflict_id(moment_id: &str) -> String {
    let mut safe: String = moment_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(MAX_CONFLICT_ID_LEN)
        .collect();
    if safe.is_empty() {
        safe.push_str("moment");
    }
    safe
}

/// Preserve the remote variant of a conflicting moment inside
/// `<folder>/.lex_conflicts/<unix_ms>_<sanitized-id>.json`.
fn persist_remote_variant(
    folder: &Path,
    moment_id: &str,
    remote_moment: &Value,
) -> Result<(), String> {
    let conflicts_dir = folder.join(CONFLICTS_DIR);
    fs::create_dir_all(&conflicts_dir).map_err(|e| {
        format!(
            "Failed to create conflict folder {}: {e}",
            conflicts_dir.display()
        )
    })?;

    let stamp = chrono::Utc::now().timestamp_millis();
    let safe_id = sanitize_conflict_id(moment_id);
    let mut path = conflicts_dir.join(format!("{stamp}_{safe_id}.json"));
    let mut suffix = 1_u32;
    while path.exists() {
        path = conflicts_dir.join(format!("{stamp}_{safe_id}_{suffix}.json"));
        suffix += 1;
    }

    let pretty = serde_json::to_string_pretty(remote_moment)
        .map_err(|e| format!("Failed to serialise conflict copy: {e}"))?;
    fs::write(&path, pretty.as_bytes()).map_err(|e| {
        format!(
            "Failed to preserve remote conflict copy {}: {e}",
            path.display()
        )
    })?;
    Ok(())
}

fn count_deletion(
    id: &str,
    base_deleted: &BTreeMap<String, String>,
    local_deleted: &BTreeMap<String, String>,
    remote_deleted: &BTreeMap<String, String>,
    merged_from_remote: &mut usize,
    local_changes: &mut usize,
) {
    if remote_deleted.contains_key(id) && !base_deleted.contains_key(id) {
        *merged_from_remote += 1;
    }
    if local_deleted.contains_key(id) && !base_deleted.contains_key(id) {
        *local_changes += 1;
    }
}

fn moment_sort_key(moment: &Value) -> (String, String) {
    (
        moment
            .get("date")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        moment
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    )
}

fn read_remote_document(folder: &Path) -> Result<Option<Value>, String> {
    let path = folder.join(TIMELINE_FILE);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let value: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Remote case file is not valid JSON: {e}"))?;
    if !value.is_object() {
        return Err("Remote case file must be a JSON object.".to_string());
    }
    Ok(Some(normalize_document(value)?))
}

fn clean_editor_name(editor_name: &str, editor_id: &str) -> String {
    let trimmed = editor_name.trim();
    let chosen = if trimmed.is_empty() { editor_id } else { trimmed };
    chosen.chars().take(120).collect()
}

fn resolve_role(folder: &Path, editor_id: &str, editor_name: &str) -> Result<String, String> {
    // Also creates `.lex_roles.json` (owner) for the first editor of a folder.
    let roles = presence::load_case_roles(
        folder.to_string_lossy().into_owned(),
        editor_id.to_string(),
        editor_name.to_string(),
    )?;
    Ok(presence::role_for(&roles, editor_id))
}

/// Merge the three documents. Returns the merged document, the two change
/// counters, and the conflicts (whose remote variants are already preserved in
/// `.lex_conflicts/`).
fn merge_documents(
    folder: &Path,
    base: &Value,
    local: &Value,
    remote: &Value,
    editor_name: &str,
) -> Result<(Value, usize, usize, Vec<ConflictInfo>), String> {
    let base_moments = read_moments(base)?;
    let local_moments = read_moments(local)?;
    let remote_moments = read_moments(remote)?;
    let base_deleted = read_tombstones(base)?;
    let local_deleted = read_tombstones(local)?;
    let remote_deleted = read_tombstones(remote)?;
    let mut merged_deleted = union_tombstones(&base_deleted, &local_deleted, &remote_deleted);

    let mut merged_from_remote = 0_usize;
    let mut local_changes = 0_usize;
    let mut conflicts: Vec<ConflictInfo> = Vec::new();

    // Moment ids kept live in the merged document.
    let mut live: HashMap<String, Value> = HashMap::new();

    let mut all_ids: BTreeSet<String> = BTreeSet::new();
    for moments in [&base_moments, &local_moments, &remote_moments] {
        all_ids.extend(moments.values.keys().cloned());
    }
    for id in merged_deleted.keys() {
        all_ids.insert(id.clone());
    }

    for id in &all_ids {
        let base_moment = base_moments.values.get(id);
        let local_moment = local_moments.values.get(id);
        let remote_moment = remote_moments.values.get(id);
        let local_changed = local_moment != base_moment;
        let remote_changed = remote_moment != base_moment;

        let Some(deletion_time) = merged_deleted.get(id) else {
            // No tombstone: classic three-way merge for this moment.
            match (local_moment, remote_moment) {
                (None, None) => {}
                (None, Some(remote_value)) => {
                    // Remote-only moment (or the local copy was removed without
                    // a tombstone — never drop the only copy).
                    if remote_changed {
                        merged_from_remote += 1;
                    }
                    live.insert(id.clone(), remote_value.clone());
                }
                (Some(local_value), None) => {
                    // Local-only moment; keep it.
                    if local_changed {
                        local_changes += 1;
                    }
                    live.insert(id.clone(), local_value.clone());
                }
                (Some(local_value), Some(remote_value)) => {
                    if local_changed && remote_changed {
                        if local_value == remote_value {
                            // Converged edits: count once as remote-side.
                            merged_from_remote += 1;
                        } else {
                            conflicts.push(conflict_for(
                                id,
                                "modified",
                                Some(local_value),
                                Some(remote_value),
                            ));
                            persist_remote_variant(folder, id, remote_value)?;
                            local_changes += 1;
                        }
                        live.insert(id.clone(), local_value.clone());
                    } else if local_changed {
                        local_changes += 1;
                        live.insert(id.clone(), local_value.clone());
                    } else if remote_changed {
                        merged_from_remote += 1;
                        live.insert(id.clone(), remote_value.clone());
                    } else {
                        live.insert(id.clone(), local_value.clone());
                    }
                }
            }
            continue;
        };

        // Tombstoned id: decide between applying the deletion and keeping data
        // that a side edited after the deletion.
        let local_after = modified_after(local_moment, deletion_time);
        let remote_after = modified_after(remote_moment, deletion_time);

        match (local_moment, remote_moment) {
            (Some(local_value), Some(remote_value)) => {
                if local_after && remote_after {
                    if local_value == remote_value {
                        // Both sides resurrected it identically: keep it alive.
                        if remote_changed {
                            merged_from_remote += 1;
                        }
                        live.insert(id.clone(), local_value.clone());
                    } else {
                        // Both resurrected it differently; treat as a normal
                        // content conflict (the deletion is stale).
                        conflicts.push(conflict_for(
                            id,
                            "modified",
                            Some(local_value),
                            Some(remote_value),
                        ));
                        persist_remote_variant(folder, id, remote_value)?;
                        local_changes += 1;
                        live.insert(id.clone(), local_value.clone());
                    }
                } else if local_after {
                    // Remote deleted, local edited after the deletion.
                    conflicts.push(conflict_for(
                        id,
                        "deleted",
                        Some(local_value),
                        Some(remote_value),
                    ));
                    persist_remote_variant(folder, id, remote_value)?;
                    local_changes += 1;
                    live.insert(id.clone(), local_value.clone());
                } else if remote_after {
                    // Local deleted, remote edited after the deletion. Keep the
                    // local version but preserve the remote edit.
                    conflicts.push(conflict_for(
                        id,
                        "deleted",
                        Some(local_value),
                        Some(remote_value),
                    ));
                    persist_remote_variant(folder, id, remote_value)?;
                    local_changes += 1;
                    live.insert(id.clone(), local_value.clone());
                } else {
                    // Neither side touched it after the deletion: delete.
                    count_deletion(
                        id,
                        &base_deleted,
                        &local_deleted,
                        &remote_deleted,
                        &mut merged_from_remote,
                        &mut local_changes,
                    );
                }
            }
            (Some(local_value), None) => {
                if local_after {
                    // Remote deleted it, local edited after the deletion.
                    conflicts.push(conflict_for(id, "deleted", Some(local_value), None));
                    local_changes += 1;
                    live.insert(id.clone(), local_value.clone());
                } else {
                    count_deletion(
                        id,
                        &base_deleted,
                        &local_deleted,
                        &remote_deleted,
                        &mut merged_from_remote,
                        &mut local_changes,
                    );
                }
            }
            (None, Some(remote_value)) => {
                if remote_after {
                    // Local deleted it, remote edited after the deletion. Keep
                    // the local deletion but save the remote edit.
                    conflicts.push(conflict_for(id, "deleted", None, Some(remote_value)));
                    persist_remote_variant(folder, id, remote_value)?;
                    local_changes += 1;
                } else {
                    count_deletion(
                        id,
                        &base_deleted,
                        &local_deleted,
                        &remote_deleted,
                        &mut merged_from_remote,
                        &mut local_changes,
                    );
                }
            }
            (None, None) => {
                count_deletion(
                    id,
                    &base_deleted,
                    &local_deleted,
                    &remote_deleted,
                    &mut merged_from_remote,
                    &mut local_changes,
                );
            }
        }
    }

    // A moment kept alive by a delete-vs-edit conflict must not stay
    // tombstoned, or the next merge would delete it again.
    let live_ids: HashSet<String> = live.keys().cloned().collect();
    for id in &live_ids {
        merged_deleted.remove(id);
    }
    // "Ignore tombstone if the id is absent everywhere": a tombstone for a
    // moment no document even remembers is dead weight.
    merged_deleted.retain(|id, _| {
        base_moments.values.contains_key(id)
            || local_moments.values.contains_key(id)
            || remote_moments.values.contains_key(id)
    });

    // Build the merged moment order from the local document first (the editor's
    // current order), then remote/base additions.
    let mut ordered_ids: Vec<String> = Vec::with_capacity(live_ids.len());
    let mut seen: HashSet<String> = HashSet::new();
    let order_candidates = local_moments
        .order
        .iter()
        .chain(remote_moments.order.iter())
        .chain(base_moments.order.iter());
    for id in order_candidates {
        if live.contains_key(id) && seen.insert(id.clone()) {
            ordered_ids.push(id.clone());
        }
    }
    let mut leftovers: Vec<String> = live_ids
        .iter()
        .filter(|id| !seen.contains(*id))
        .cloned()
        .collect();
    leftovers.sort();
    ordered_ids.extend(leftovers);

    let mut keyed_moments: Vec<((String, String), Value)> = ordered_ids
        .iter()
        .filter_map(|id| {
            live.get(id)
                .map(|moment| (moment_sort_key(moment), moment.clone()))
        })
        .collect();
    // Stable sort: equal (date, title) pairs keep the order built above.
    keyed_moments.sort_by(|a, b| a.0.cmp(&b.0));
    let merged_moments: Vec<Value> = keyed_moments
        .into_iter()
        .map(|(_, moment)| moment)
        .collect();

    // Metadata: remote wins unless the local side changed it.
    let created = {
        let base_value = base.get("createdAt").cloned().unwrap_or_else(|| json!(""));
        let local_value = local.get("createdAt").cloned().unwrap_or_else(|| json!(""));
        let remote_value = remote.get("createdAt").cloned().unwrap_or_else(|| json!(""));
        if local_value == remote_value {
            local_value
        } else if local_value == base_value {
            remote_value
        } else {
            local_value
        }
    };

    // Older documents may have an empty/missing createdAt; stamp it on first merge.
    let created = match created.as_str() {
        Some(value) if !value.trim().is_empty() => created,
        _ => json!(chrono::Utc::now().to_rfc3339()),
    };

    let title = {
        let base_value = base.get("caseTitle").cloned().unwrap_or_else(|| json!(""));
        let local_value = local.get("caseTitle").cloned().unwrap_or_else(|| json!(""));
        let remote_value = remote.get("caseTitle").cloned().unwrap_or_else(|| json!(""));
        if local_value == remote_value {
            local_value
        } else if local_value == base_value {
            merged_from_remote += 1;
            remote_value
        } else if remote_value == base_value {
            local_changes += 1;
            local_value
        } else {
            conflicts.push(ConflictInfo {
                moment_id: String::new(),
                exhibit_number: String::new(),
                title: "caseTitle".to_string(),
                kind: "caseTitle".to_string(),
                local_json: local_value.to_string(),
                remote_json: remote_value.to_string(),
            });
            local_changes += 1;
            local_value
        }
    };

    let mut merged = local.clone();
    let Some(merged_object) = merged.as_object_mut() else {
        return Err("Local case document must be a JSON object.".to_string());
    };
    // Adopt top-level keys that only the remote document has (forward compat).
    if let Some(remote_object) = remote.as_object() {
        for (key, value) in remote_object {
            if !merged_object.contains_key(key) {
                merged_object.insert(key.clone(), value.clone());
            }
        }
    }

    let deleted_object: Map<String, Value> = merged_deleted
        .iter()
        .map(|(id, timestamp)| (id.clone(), json!(timestamp)))
        .collect();

    merged_object.insert("version".to_string(), json!(SCHEMA_VERSION));
    merged_object.insert("caseTitle".to_string(), title);
    merged_object.insert("moments".to_string(), Value::Array(merged_moments));
    merged_object.insert("deletedMoments".to_string(), Value::Object(deleted_object));
    merged_object.insert("createdAt".to_string(), created);
    merged_object.insert(
        "updatedAt".to_string(),
        json!(chrono::Utc::now().to_rfc3339()),
    );
    merged_object.insert("updatedBy".to_string(), json!(editor_name));

    Ok((merged, merged_from_remote, local_changes, conflicts))
}

fn load_and_merge(
    folder: &Path,
    base_json: &str,
    local_json: &str,
    editor_name: &str,
) -> Result<(MergeResult, Value), String> {
    let base = parse_document(base_json, "Base case JSON")?;
    let local = parse_document(local_json, "Local case JSON")?;
    // A brand-new folder has no case file yet: merge against the base so the
    // local document wins cleanly.
    let remote = read_remote_document(folder)?.unwrap_or_else(|| base.clone());

    let (merged, merged_from_remote, local_changes, conflicts) =
        merge_documents(folder, &base, &local, &remote, editor_name)?;
    let json = serde_json::to_string_pretty(&merged)
        .map_err(|e| format!("Failed to serialise merged case: {e}"))?;

    Ok((
        MergeResult {
            json,
            merged_from_remote,
            local_changes,
            conflicts,
            written: false,
            role: String::new(),
        },
        merged,
    ))
}

/// Merge the local document with the on-disk case file and write the result.
///
/// The viewer role is rejected before anything is written. The previous case
/// file is snapshotted into `.lex_history/` first, then the merged document is
/// written via a sibling temp file + rename.
#[tauri::command]
pub fn save_case_merged(
    folder_path: String,
    base_json: String,
    local_json: String,
    editor_id: String,
    editor_name: String,
) -> Result<MergeResult, String> {
    let folder = PathBuf::from(&folder_path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }
    let editor_id = editor_id.trim().to_string();
    if editor_id.is_empty() {
        return Err("Missing editor id.".to_string());
    }
    let editor_name = clean_editor_name(&editor_name, &editor_id);

    let role = resolve_role(&folder, &editor_id, &editor_name)?;
    if role == presence::ROLE_VIEWER {
        return Err(READ_ONLY_MESSAGE.to_string());
    }

    let (mut result, merged) =
        load_and_merge(&folder, &base_json, &local_json, &editor_name)?;

    // Snapshot the previous version before touching the live file.
    let timeline_path = folder.join(TIMELINE_FILE);
    backups::snapshot(&folder, &timeline_path)?;

    let pretty = serde_json::to_string_pretty(&merged)
        .map_err(|e| format!("Failed to serialise merged case: {e}"))?;
    presence::atomic_write_bytes(&timeline_path, pretty.as_bytes())?;

    result.json = pretty;
    result.written = true;
    result.role = role;
    Ok(result)
}

/// Merge the local document with the on-disk case file **without** writing the
/// case document. Used by the folder-watcher path so a remote change can be
/// folded into the open editor before it decides to save.
///
/// Conflict sidecars may still be created under `.lex_conflicts/`; the case
/// document itself is never touched.
#[tauri::command]
pub fn read_and_merge_case(
    folder_path: String,
    base_json: String,
    local_json: String,
    editor_id: String,
    editor_name: String,
) -> Result<MergeResult, String> {
    let folder = PathBuf::from(&folder_path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {folder_path}"));
    }
    let editor_id = editor_id.trim().to_string();
    if editor_id.is_empty() {
        return Err("Missing editor id.".to_string());
    }
    let editor_name = clean_editor_name(&editor_name, &editor_id);

    let role = resolve_role(&folder, &editor_id, &editor_name)?;
    let (mut result, _merged) =
        load_and_merge(&folder, &base_json, &local_json, &editor_name)?;
    result.written = false;
    result.role = role;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "lexchrono_merge_{name}_{}_{stamp}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn folder_string(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    fn moment(id: &str, title: &str, updated_at: &str) -> Value {
        json!({
            "id": id,
            "exhibitNumber": format!("Exhibit {id}"),
            "date": "2024-01-01",
            "title": title,
            "filePath": format!("exhibits/{id}.pdf"),
            "fileType": "pdf",
            "sticker": "none",
            "highlights": [],
            "updatedAt": updated_at,
            "updatedBy": "tester",
        })
    }

    fn document(case_title: &str, moments: Vec<Value>) -> Value {
        json!({
            "version": "1.3",
            "caseTitle": case_title,
            "moments": moments,
            "deletedMoments": {},
        })
    }

    fn write_case_file(dir: &Path, document: &Value) {
        fs::write(
            dir.join(TIMELINE_FILE),
            serde_json::to_string_pretty(document).expect("serialise case"),
        )
        .expect("write case file");
    }

    fn conflict_files(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir.join(CONFLICTS_DIR))
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .map(|entry| entry.path())
                    .filter(|path| path.is_file())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn parse_json(result: &MergeResult) -> Value {
        serde_json::from_str(&result.json).expect("merge result json")
    }

    #[test]
    fn remote_only_addition_is_merged() {
        let dir = scratch("remote_add");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        write_case_file(
            &dir,
            &document(
                "Case",
                vec![
                    moment("m1", "Base", "2024-01-01T00:00:00Z"),
                    moment("m2", "Remote add", "2024-01-02T00:00:00Z"),
                ],
            ),
        );

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            base.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert!(result.written);
        assert_eq!(result.merged_from_remote, 1);
        assert_eq!(result.local_changes, 0);
        assert!(result.conflicts.is_empty());

        let merged = parse_json(&result);
        assert_eq!(merged["version"], SCHEMA_VERSION);
        let ids: Vec<&str> = merged["moments"]
            .as_array()
            .expect("moments")
            .iter()
            .filter_map(|value| value["id"].as_str())
            .collect();
        assert_eq!(ids, vec!["m1", "m2"]);
        assert_eq!(merged["updatedBy"], "Alice");

        // The merged document is on disk and the previous copy was snapshotted.
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(TIMELINE_FILE)).expect("read case"))
                .expect("parse case");
        assert_eq!(on_disk["moments"].as_array().map(Vec::len), Some(2));
        assert!(dir.join(".lex_history").is_dir(), "backup snapshot written");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_only_edit_is_kept() {
        let dir = scratch("local_edit");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        write_case_file(&dir, &base);
        let local = document(
            "Case",
            vec![moment("m1", "Local edit", "2024-01-05T00:00:00Z")],
        );

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            local.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert_eq!(result.merged_from_remote, 0);
        assert_eq!(result.local_changes, 1);
        assert!(result.conflicts.is_empty());
        let merged = parse_json(&result);
        assert_eq!(merged["moments"][0]["title"], "Local edit");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn both_edit_conflict_keeps_local_and_preserves_remote() {
        let dir = scratch("conflict");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        write_case_file(
            &dir,
            &document("Case", vec![moment("m1", "Remote edit", "2024-01-06T00:00:00Z")]),
        );
        let local = document(
            "Case",
            vec![moment("m1", "Local edit", "2024-01-05T00:00:00Z")],
        );

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            local.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert_eq!(result.merged_from_remote, 0);
        assert_eq!(result.local_changes, 1);
        assert_eq!(result.conflicts.len(), 1);
        let conflict = &result.conflicts[0];
        assert_eq!(conflict.moment_id, "m1");
        assert_eq!(conflict.kind, "modified");
        assert!(conflict.local_json.contains("Local edit"));
        assert!(conflict.remote_json.contains("Remote edit"));

        let merged = parse_json(&result);
        assert_eq!(merged["moments"][0]["title"], "Local edit");

        let sidecars = conflict_files(&dir);
        assert_eq!(sidecars.len(), 1, "remote variant preserved on disk");
        let preserved: Value =
            serde_json::from_str(&fs::read_to_string(&sidecars[0]).expect("read sidecar"))
                .expect("parse sidecar");
        assert_eq!(preserved["title"], "Remote edit");
        let sidecar_name = sidecars[0]
            .file_name()
            .and_then(|name| name.to_str())
            .expect("sidecar name");
        assert!(sidecar_name.ends_with("_m1.json"), "sidecar name: {sidecar_name}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_deletion_tombstone_is_applied() {
        let dir = scratch("remote_delete");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        let mut remote = document("Case", vec![]);
        remote["deletedMoments"] = json!({ "m1": "2024-01-10T00:00:00Z" });
        write_case_file(&dir, &remote);

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            base.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert_eq!(result.merged_from_remote, 1);
        assert_eq!(result.local_changes, 0);
        assert!(result.conflicts.is_empty());
        let merged = parse_json(&result);
        assert_eq!(merged["moments"].as_array().map(Vec::len), Some(0));
        assert_eq!(
            merged["deletedMoments"]["m1"],
            "2024-01-10T00:00:00Z",
            "tombstone carried into the merged document"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_vs_edit_conflict_keeps_local_data() {
        let dir = scratch("delete_edit");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        let mut remote = document("Case", vec![]);
        remote["deletedMoments"] = json!({ "m1": "2024-01-10T00:00:00Z" });
        write_case_file(&dir, &remote);
        let local = document(
            "Case",
            vec![moment("m1", "Edited after delete", "2024-01-12T00:00:00Z")],
        );

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            local.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert_eq!(result.conflicts.len(), 1);
        assert_eq!(result.conflicts[0].kind, "deleted");
        assert_eq!(result.conflicts[0].remote_json, "");
        assert!(result.conflicts[0].local_json.contains("Edited after delete"));
        assert_eq!(result.local_changes, 1, "local edit retained");

        let merged = parse_json(&result);
        assert_eq!(merged["moments"][0]["title"], "Edited after delete");
        assert!(
            merged["deletedMoments"].get("m1").is_none() || merged["deletedMoments"]["m1"].is_null(),
            "tombstone dropped so the surviving moment is not deleted again"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn case_title_conflict_keeps_local_without_sidecar() {
        let dir = scratch("title_conflict");
        let base = document("Base title", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        write_case_file(&dir, &document("Remote title", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]));
        let local = document("Local title", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);

        let result = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            local.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        let merged = parse_json(&result);
        assert_eq!(merged["caseTitle"], "Local title");
        let title_conflicts: Vec<&ConflictInfo> = result
            .conflicts
            .iter()
            .filter(|conflict| conflict.kind == "caseTitle")
            .collect();
        assert_eq!(title_conflicts.len(), 1);
        assert_eq!(title_conflicts[0].moment_id, "");
        assert_eq!(title_conflicts[0].title, "caseTitle");
        assert_eq!(title_conflicts[0].local_json, "\"Local title\"");
        assert_eq!(title_conflicts[0].remote_json, "\"Remote title\"");
        assert_eq!(result.local_changes, 1);
        assert_eq!(result.merged_from_remote, 0);
        assert!(
            conflict_files(&dir).iter().all(|path| !path.is_file())
                || conflict_files(&dir).is_empty(),
            "caseTitle conflicts do not write sidecars"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_documents_are_a_no_op() {
        let dir = scratch("noop");
        let document = document("Case", vec![moment("m1", "Same", "2024-01-01T00:00:00Z")]);
        write_case_file(&dir, &document);

        let result = save_case_merged(
            folder_string(&dir),
            document.to_string(),
            document.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("merge save");

        assert_eq!(result.merged_from_remote, 0);
        assert_eq!(result.local_changes, 0);
        assert!(result.conflicts.is_empty());
        assert!(result.written);
        let merged = parse_json(&result);
        assert_eq!(merged["moments"].as_array().map(Vec::len), Some(1));
        assert_eq!(merged["moments"][0]["title"], "Same");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_and_merge_never_writes_the_case_file() {
        let dir = scratch("read_merge");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        let remote = document(
            "Case",
            vec![
                moment("m1", "Base", "2024-01-01T00:00:00Z"),
                moment("m2", "Remote add", "2024-01-02T00:00:00Z"),
            ],
        );
        write_case_file(&dir, &remote);
        let before = fs::read(dir.join(TIMELINE_FILE)).expect("read case");

        let result = read_and_merge_case(
            folder_string(&dir),
            base.to_string(),
            base.to_string(),
            "ed-1".into(),
            "Alice".into(),
        )
        .expect("read merge");

        assert!(!result.written);
        assert_eq!(result.merged_from_remote, 1);
        assert_eq!(result.role, "owner");
        let merged = parse_json(&result);
        assert_eq!(merged["moments"].as_array().map(Vec::len), Some(2));
        let after = fs::read(dir.join(TIMELINE_FILE)).expect("read case");
        assert_eq!(before, after, "read_and_merge_case does not touch the case file");
        assert!(
            !dir.join(".lex_history").exists(),
            "read-only merge makes no backups"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn viewer_role_is_rejected() {
        let dir = scratch("viewer");
        let base = document("Case", vec![moment("m1", "Base", "2024-01-01T00:00:00Z")]);
        write_case_file(&dir, &base);
        let roles = json!({
            "version": "1.0",
            "ownerId": "owner-1",
            "members": [
                { "editorId": "owner-1", "name": "Owner", "role": "owner" },
                { "editorId": "viewer-1", "name": "Viewer", "role": "viewer" }
            ]
        });
        fs::write(dir.join(presence::ROLES_FILE), roles.to_string()).expect("write roles");
        let before = fs::read(dir.join(TIMELINE_FILE)).expect("read case");
        let local = document(
            "Case",
            vec![moment("m1", "Viewer attempt", "2024-01-05T00:00:00Z")],
        );

        let error = save_case_merged(
            folder_string(&dir),
            base.to_string(),
            local.to_string(),
            "viewer-1".into(),
            "Viewer".into(),
        )
        .expect_err("viewer save rejected");

        assert_eq!(error, READ_ONLY_MESSAGE);
        let after = fs::read(dir.join(TIMELINE_FILE)).expect("read case");
        assert_eq!(before, after, "rejected save left the case file untouched");
        assert_eq!(
            conflict_files(&dir).len(),
            0,
            "rejected save wrote no conflict sidecars"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
