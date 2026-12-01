use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

const STAGE_LABEL: &str = "stage";
const PREVIEW_LABEL: &str = "preview";
const MAIN_LABEL: &str = "main";

/// Monitor description surfaced to the frontend. Serialized in camelCase so the
/// TypeScript `MonitorInfo` interface (`index`, `name`, `width`, `height`,
/// `isPrimary`) matches directly.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    index: usize,
    name: String,
    width: u32,
    height: u32,
    is_primary: bool,
}

fn monitor_list(app: &AppHandle) -> Result<Vec<tauri::Monitor>, String> {
    app.available_monitors().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_monitors(app: AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let monitors = monitor_list(&app)?;
    let primary_position = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| *monitor.position());

    Ok(monitors
        .iter()
        .enumerate()
        .map(|(index, monitor)| MonitorInfo {
            index,
            name: monitor
                .name()
                .cloned()
                .unwrap_or_else(|| format!("Display {}", index + 1)),
            width: monitor.size().width,
            height: monitor.size().height,
            is_primary: primary_position == Some(*monitor.position()),
        })
        .collect())
}

#[tauri::command]
pub async fn launch_courtroom_stage(
    app: AppHandle,
    monitor_index: usize,
) -> Result<bool, String> {
    let monitors = monitor_list(&app)?;
    // Fall back to the first/primary display if the chosen index disappeared
    // (monitors can be unplugged between listing and launching).
    let monitor = monitors
        .get(monitor_index)
        .or_else(|| monitors.first())
        .ok_or_else(|| "No monitors available".to_string())?;
    let position = *monitor.position();
    let size = *monitor.size();

    // Only one stage window may exist at a time.
    if let Some(existing) = app.get_webview_window(STAGE_LABEL) {
        let _ = existing.close();
    }

    let app_for_events = app.clone();
    let window = WebviewWindowBuilder::new(
        &app,
        STAGE_LABEL,
        WebviewUrl::App("stage.html".into()),
    )
    .title("LexChrono — Courtroom Stage")
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .build()
    .map_err(|e| e.to_string())?;

    // Monitor geometry is physical, while the builder's position/size setters
    // are logical, so placement is applied after the window exists.
    window
        .set_position(PhysicalPosition::new(position.x, position.y))
        .map_err(|e| e.to_string())?;
    window
        .set_size(PhysicalSize::new(size.width, size.height))
        .map_err(|e| e.to_string())?;

    window.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            let _ = app_for_events.emit_to(MAIN_LABEL, "stage-closed", ());
        }
    });

    Ok(true)
}

#[tauri::command]
pub fn close_courtroom_stage(app: AppHandle) {
    if let Some(window) = app.get_webview_window(STAGE_LABEL) {
        let _ = window.close();
    }
}

/// Launch a decorated, resizable window on this machine showing exactly what the
/// jury stage will display. It is driven by the same events as the real stage, so
/// blackout, zoom, ink, laser, page turns and video can be rehearsed before court.
#[tauri::command]
pub async fn launch_preview_window(app: AppHandle) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window(PREVIEW_LABEL) {
        let _ = existing.close();
    }

    let monitor = app
        .get_webview_window(MAIN_LABEL)
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());

    let (width, height, x, y) = match monitor {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let size = monitor.size().to_logical::<f64>(scale);
            let position = monitor.position().to_logical::<f64>(scale);
            let width = (size.width * 0.85).max(960.0);
            let height = (size.height * 0.85).max(600.0);
            (
                width,
                height,
                position.x + (size.width - width) / 2.0,
                position.y + (size.height - height) / 2.0,
            )
        }
        None => (1280.0, 820.0, 80.0, 80.0),
    };

    let app_for_events = app.clone();
    let window = WebviewWindowBuilder::new(
        &app,
        PREVIEW_LABEL,
        WebviewUrl::App("preview.html".into()),
    )
    .title("LexChrono — Audience (share this window)")
    .inner_size(width, height)
    .position(x, y)
    .resizable(true)
    .decorations(true)
    .always_on_top(false)
    .skip_taskbar(false)
    .build()
    .map_err(|e| e.to_string())?;

    window.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            let _ = app_for_events.emit_to(MAIN_LABEL, "preview-closed", ());
        }
    });

    Ok(true)
}

#[tauri::command]
pub fn close_preview_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window(PREVIEW_LABEL) {
        let _ = window.close();
    }
}

/// Emit a presentation event to every live display window (jury stage and/or
/// rehearsal preview). Same event names/payloads in both, so preview matches the
/// stage exactly.
fn emit_to_display_windows(app: &AppHandle, event: &str, payload: String) {
    for label in [STAGE_LABEL, PREVIEW_LABEL] {
        if app.get_webview_window(label).is_some() {
            let _ = app.emit_to(label, event, payload.clone());
        }
    }
}

#[tauri::command]
pub fn broadcast_stage_state(app: AppHandle, state_json: String) {
    emit_to_display_windows(&app, "courtroom-state-sync", state_json);
}

#[tauri::command]
pub fn emit_full_case_to_stage(app: AppHandle, case_json: String) {
    emit_to_display_windows(&app, "case-data-sync", case_json);
}

/// Send the active transcript document (pages/lines/designations) to every
/// display window for the transcript presentation layout.
#[tauri::command]
pub fn emit_transcript_to_stage(app: AppHandle, transcript_json: String) {
    emit_to_display_windows(&app, "transcript-sync", transcript_json);
}
