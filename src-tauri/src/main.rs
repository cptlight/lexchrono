#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::{
    atomic::AtomicBool,
    Arc, Mutex,
};

use tauri::Manager;

mod activity;
mod agents;
mod ai;
mod backups;
mod bundle;
mod caseroom_io;
mod courtroom;
mod date_guesser;
mod evidence;
mod export_io;
mod folder_sync;
mod history;
mod ingest;
mod library;
mod local_model;
mod merge;
mod notes_crypto;
mod ocr;
mod presence;
mod remote;
mod research;
mod transcript;

/// Process-wide state shared by the folder-sync commands.
///
/// The OS watcher is kept alive here for as long as a case folder is open; the
/// `AtomicBool` is the cooperative stop flag for the SHA-256 polling fallback.
pub struct AppState {
    pub watcher: Mutex<Option<notify::RecommendedWatcher>>,
    pub watch_stop: Mutex<Option<Arc<AtomicBool>>>,
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(AppState {
            watcher: Mutex::new(None),
            watch_stop: Mutex::new(None),
        })
        .manage(local_model::LocalModelState::default())
        .invoke_handler(tauri::generate_handler![
            folder_sync::load_or_init_case,
            agents::save_autopilot_run,
            agents::list_autopilot_runs,
            agents::delete_autopilot_run,
            folder_sync::save_case_with_backup,
            folder_sync::start_folder_watcher,
            folder_sync::stop_folder_watcher,
            folder_sync::poll_case_json_hash,
            date_guesser::guess_date_from_file,
            courtroom::list_monitors,
            courtroom::launch_courtroom_stage,
            courtroom::close_courtroom_stage,
            courtroom::launch_preview_window,
            courtroom::close_preview_window,
            courtroom::broadcast_stage_state,
            courtroom::emit_full_case_to_stage,
            courtroom::emit_transcript_to_stage,
            notes_crypto::encrypt_notes,
            notes_crypto::decrypt_notes,
            notes_crypto::new_salt,
            // Multi-user merge + identity + permissions
            merge::save_case_merged,
            merge::read_and_merge_case,
            presence::load_case_roles,
            presence::save_case_roles,
            presence::write_presence,
            presence::list_presence,
            // Case bundle export
            bundle::export_case_bundle,
            // Offline OCR + document ingestion
            ocr::ocr_image_file,
            ocr::ocr_image_png,
            ingest::scan_import_folder,
            ingest::draft_moments,
            // v2: evidence library + search
            library::scan_library,
            library::load_library_index,
            library::save_library_index,
            library::extract_pdf_text,
            library::save_text_index,
            library::load_text_index,
            library::search_library,
            library::extract_document_text,
            library::extract_texts_batch,
            library::ocr_images_batch,
            library::build_timeline_drafts,
            // v2: evidence metadata + document-date audit
            evidence::analyze_evidence,
            // v2: version history
            history::list_history,
            history::read_history,
            history::restore_history,
            // v2: transcripts
            transcript::parse_transcript,
            transcript::save_transcript,
            transcript::load_transcript,
            transcript::list_transcripts,
            transcript::delete_transcript,
            // v2: activity log + export file IO
            activity::append_activity,
            activity::read_activity,
            export_io::save_export_text,
            export_io::save_export_binary,
            // v2: LAN tablet remote
            remote::remote_start,
            remote::remote_stop,
            remote::remote_status,
            // v2: optional AI assist
            ai::ai_generate,
            // Local Case Room model
            local_model::local_model_status,
            local_model::local_model_select_model,
            local_model::local_model_download,
            local_model::local_model_start,
            local_model::local_model_stop,
            local_model::local_model_import,
            caseroom_io::caseroom_import_external,
            research::research_search,
        ])
        .setup(|app| {
            // The control window is declared in tauri.conf.json; bring it forward
            // when the app starts so double-clicking a case folder feels immediate.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building LexChrono")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                local_model::stop_on_exit(app_handle);
            }
        });
}
