//! Optional, fully local Case Room model.
//!
//! The app ships the llama.cpp CPU runtime. On first use the user chooses a
//! free Apache-2.0 quantised Qwen3 model that fits this computer, downloads it
//! into app-local storage, and runs it on 127.0.0.1. No case content leaves the
//! machine.

use std::{
    fs::{self, File},
    io::{Read, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use sysinfo::{Disks, System};
use tauri::{AppHandle, Emitter, Manager};

const SERVER_HOST: &str = "127.0.0.1";
const SERVER_PORT: u16 = 39273;
const SERVER_URL: &str = "http://127.0.0.1:39273";
const MODEL_LICENSE: &str = "Apache-2.0";
const SELECTED_FILE: &str = "selected-model.txt";

#[derive(Clone, Copy)]
struct ModelSpec {
    id: &'static str,
    label: &'static str,
    file: &'static str,
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
    min_ram_gb: f64,
    recommended_ram_gb: f64,
    quality: &'static str,
}

const MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "qwen3-0.6b",
        label: "Qwen3 0.6B · Compact",
        file: "Qwen3-0.6B-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf",
        sha256: "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a",
        bytes: 396_705_472,
        min_ram_gb: 2.0,
        recommended_ram_gb: 4.0,
        quality: "Fastest · lowest memory, best for older laptops",
    },
    ModelSpec {
        id: "qwen3-1.7b",
        label: "Qwen3 1.7B · Balanced",
        file: "Qwen3-1.7B-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf",
        sha256: "b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897",
        bytes: 1_107_409_472,
        min_ram_gb: 4.0,
        recommended_ram_gb: 8.0,
        quality: "Balanced quality and speed on most business laptops",
    },
    ModelSpec {
        id: "qwen3-4b",
        label: "Qwen3 4B Instruct 2507 · Quality",
        file: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        sha256: "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597",
        bytes: 2_497_281_120,
        min_ram_gb: 8.0,
        recommended_ram_gb: 16.0,
        quality: "Best reasoning quality; needs more memory and CPU time",
    },
];

fn model_spec(id: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|model| model.id == id)
}

#[derive(Default)]
pub struct LocalModelState {
    pub child: Mutex<Option<Child>>,
    pub downloading: Mutex<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceReport {
    pub total_ram_gb: f64,
    pub available_ram_gb: f64,
    pub disk_free_gb: f64,
    pub cpu_cores: usize,
    pub platform: String,
    pub recommended_model_id: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub id: String,
    pub label: String,
    pub size_mb: u64,
    pub min_ram_gb: f64,
    pub recommended_ram_gb: f64,
    pub quality: String,
    pub url: String,
    pub installed: bool,
    pub selected: bool,
    pub fits_resources: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelStatus {
    pub model_ready: bool,
    pub model_bytes: u64,
    pub model_total: u64,
    pub binary_ready: bool,
    pub server_ready: bool,
    pub model_name: String,
    pub model_license: String,
    pub model_url: String,
    pub model_folder: String,
    pub endpoint: String,
    pub selected_model_id: String,
    pub recommended_model_id: String,
    pub resources: ResourceReport,
    pub models: Vec<ModelOption>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    downloaded: u64,
    total: u64,
    percent: f64,
    phase: String,
}

fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("could not resolve app data folder: {error}"))?
        .join("local-model");
    fs::create_dir_all(&dir).map_err(|error| format!("could not create model folder: {error}"))?;
    Ok(dir)
}

fn model_path(app: &AppHandle, model: &ModelSpec) -> Result<PathBuf, String> {
    Ok(model_dir(app)?.join(model.file))
}

fn disk_free_bytes(app: &AppHandle) -> u64 {
    let Ok(dir) = model_dir(app) else { return 0; };
    let disks = Disks::new_with_refreshed_list();
    disks
        .iter()
        .find(|disk| dir.starts_with(disk.mount_point()))
        .or_else(|| disks.iter().next())
        .map(|disk| disk.available_space())
        .unwrap_or(0)
}

fn resources(app: &AppHandle) -> ResourceReport {
    let mut system = System::new_all();
    system.refresh_memory();
    let total_ram_gb = system.total_memory() as f64 / 1024.0 / 1024.0 / 1024.0;
    let available_ram_gb = system.available_memory() as f64 / 1024.0 / 1024.0 / 1024.0;
    let disk_free_gb = disk_free_bytes(app) as f64 / 1024.0 / 1024.0 / 1024.0;
    let cpu_cores = thread::available_parallelism().map(|value| value.get()).unwrap_or(1);
    let recommended_model_id = recommended_model(total_ram_gb, available_ram_gb, disk_free_gb, cpu_cores);
    let mut warnings = Vec::new();
    if available_ram_gb < 1.2 {
        warnings.push("Available memory is very low. Close other applications before loading a model.".to_string());
    }
    if disk_free_gb < 1.0 {
        warnings.push("Free disk space is low. The smallest model needs about 400 MB plus working space.".to_string());
    }
    if cpu_cores < 4 {
        warnings.push("This computer has fewer than four CPU cores; generation will be slow.".to_string());
    }
    ResourceReport {
        total_ram_gb,
        available_ram_gb,
        disk_free_gb,
        cpu_cores,
        platform: std::env::consts::OS.to_string(),
        recommended_model_id: recommended_model_id.to_string(),
        warnings,
    }
}

fn recommended_model(total_ram_gb: f64, available_ram_gb: f64, disk_free_gb: f64, cpu_cores: usize) -> &'static str {
    // CPU-only inference: a 4B model is only comfortable on a high-core
    // workstation. Smaller laptops get the balanced model even with 32 GB RAM.
    if cpu_cores >= 12 && available_ram_gb >= 6.5 && disk_free_gb >= 3.2 && total_ram_gb >= 16.0 {
        "qwen3-4b"
    } else if cpu_cores >= 4 && available_ram_gb >= 2.2 && disk_free_gb >= 1.5 && total_ram_gb >= 6.0 {
        "qwen3-1.7b"
    } else {
        "qwen3-0.6b"
    }
}

fn selected_id(app: &AppHandle, resources: &ResourceReport) -> String {
    if let Ok(dir) = model_dir(app) {
        if let Ok(value) = fs::read_to_string(dir.join(SELECTED_FILE)) {
            let id = value.trim();
            if model_spec(id).is_some() {
                return id.to_string();
            }
        }
    }
    resources.recommended_model_id.clone()
}

fn set_selected_id(app: &AppHandle, id: &str) -> Result<(), String> {
    fs::write(model_dir(app)?.join(SELECTED_FILE), id)
        .map_err(|error| format!("could not save the selected model: {error}"))
}

fn sidecar_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let platform = if cfg!(target_os = "windows") {
        "win-x64"
    } else if cfg!(target_os = "macos") {
        "mac-x64"
    } else {
        return Err("The local model is supported on Windows and macOS.".to_string());
    };

    let mut candidates = Vec::new();
    if let Ok(resource) = app.path().resource_dir() {
        candidates.push(resource.join("resources").join("bin").join(platform));
        candidates.push(resource.join("bin").join(platform));
        candidates.push(resource.join(platform));
    }
    #[cfg(debug_assertions)]
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("bin").join(platform));

    candidates
        .into_iter()
        .find(|dir| {
            if cfg!(target_os = "windows") {
                dir.join("llama-server.exe").is_file()
            } else {
                dir.join("llama-server").is_file()
            }
        })
        .ok_or_else(|| "The bundled local-model runtime is missing. Reinstall LexChrono.".to_string())
}

fn server_healthy() -> bool {
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    client
        .get(format!("{SERVER_URL}/health"))
        .send()
        .map(|response| response.status().is_success())
        .unwrap_or(false)
}

pub fn status(app: &AppHandle, state: &LocalModelState) -> LocalModelStatus {
    let resources = resources(app);
    let selected = selected_id(app, &resources);
    let model = model_spec(&selected).unwrap_or(&MODELS[1]);
    let path = model_path(app, model).ok();
    let bytes = path
        .as_ref()
        .and_then(|path| fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    let model_ready = bytes == model.bytes;
    let binary_ready = sidecar_dir(app).is_ok();
    let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let running = guard
        .as_mut()
        .map(|child| matches!(child.try_wait(), Ok(None)))
        .unwrap_or(false);
    if !running {
        *guard = None;
    }
    let options = MODELS
        .iter()
        .map(|option| ModelOption {
            id: option.id.to_string(),
            label: option.label.to_string(),
            size_mb: option.bytes / 1024 / 1024,
            min_ram_gb: option.min_ram_gb,
            recommended_ram_gb: option.recommended_ram_gb,
            quality: option.quality.to_string(),
            url: option.url.to_string(),
            installed: fs::metadata(model_dir(app).map(|dir| dir.join(option.file)).unwrap_or_default())
                .map(|metadata| metadata.len() == option.bytes)
                .unwrap_or(false),
            selected: option.id == selected,
            fits_resources: resources.available_ram_gb >= option.min_ram_gb
                && resources.disk_free_gb >= (option.bytes as f64 / 1024.0 / 1024.0 / 1024.0) + 0.5,
        })
        .collect();
    LocalModelStatus {
        model_ready,
        model_bytes: bytes,
        model_total: model.bytes,
        binary_ready,
        server_ready: server_healthy(),
        model_name: model.label.to_string(),
        model_license: MODEL_LICENSE.to_string(),
        model_url: model.url.to_string(),
        model_folder: path.and_then(|path| path.parent().map(|parent| parent.to_string_lossy().into_owned())).unwrap_or_default(),
        endpoint: format!("{SERVER_URL}/v1/chat/completions"),
        selected_model_id: selected.clone(),
        recommended_model_id: resources.recommended_model_id.clone(),
        resources,
        models: options,
    }
}

#[tauri::command]
pub async fn local_model_status(app: AppHandle) -> Result<LocalModelStatus, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_task.state::<LocalModelState>();
        Ok(status(&app_for_task, &state))
    })
    .await
    .map_err(|error| format!("Model status task failed: {error}"))?
}

#[tauri::command]
pub async fn local_model_select_model(app: AppHandle, model_id: String) -> Result<LocalModelStatus, String> {
    if model_spec(&model_id).is_none() {
        return Err("Unknown model selection.".to_string());
    }
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        set_selected_id(&app_for_task, &model_id)?;
        {
            let state = app_for_task.state::<LocalModelState>();
            let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        let state = app_for_task.state::<LocalModelState>();
        Ok(status(&app_for_task, &state))
    })
    .await
    .map_err(|error| format!("Model selection task failed: {error}"))?
}

#[tauri::command]
pub async fn local_model_download(
    app: AppHandle,
    state: tauri::State<'_, LocalModelState>,
) -> Result<LocalModelStatus, String> {
    {
        let mut downloading = state.downloading.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if *downloading {
            return Err("The model is already downloading.".to_string());
        }
        *downloading = true;
    }
    let app_for_task = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || download_blocking(&app_for_task)).await;
    {
        let mut downloading = state.downloading.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *downloading = false;
    }
    match result {
        Ok(Ok(())) => Ok(status(&app, &state)),
        Ok(Err(error)) => Err(error),
        Err(error) => Err(format!("Model download task failed: {error}")),
    }
}

fn download_blocking(app: &AppHandle) -> Result<(), String> {
    let resources = resources(app);
    let selected = selected_id(app, &resources);
    let model = model_spec(&selected).ok_or_else(|| "Choose a model first.".to_string())?;
    let target = model_path(app, model)?;
    if fs::metadata(&target).map(|metadata| metadata.len()).unwrap_or(0) == model.bytes {
        return Ok(());
    }
    let free = disk_free_bytes(app) as f64 / 1024.0 / 1024.0 / 1024.0;
    if free < (model.bytes as f64 / 1024.0 / 1024.0 / 1024.0) + 0.5 {
        return Err("Not enough free disk space for this model.".to_string());
    }
    let partial = target.with_extension("gguf.part");
    let existing = fs::metadata(&partial).map(|metadata| metadata.len()).unwrap_or(0);

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60 * 30))
        .build()
        .map_err(|error| format!("could not start model download: {error}"))?;
    let mut request = client.get(model.url);
    if existing > 0 && existing < model.bytes {
        request = request.header(reqwest::header::RANGE, format!("bytes={existing}-"));
    }
    let response = request.send().map_err(|error| format!("model download failed: {error}"))?;
    let resuming = response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    if !response.status().is_success() && !resuming {
        return Err(format!("model download returned HTTP {}", response.status().as_u16()));
    }
    let mut response = response;
    let mut downloaded: u64 = if resuming { existing } else { 0 };
    let total = if resuming {
        existing.saturating_add(response.content_length().unwrap_or(model.bytes.saturating_sub(existing)))
    } else {
        response.content_length().unwrap_or(model.bytes)
    };
    let mut hasher = Sha256::new();
    if resuming && existing > 0 {
        let mut prior = File::open(&partial).map_err(|error| format!("could not resume model download: {error}"))?;
        let mut prior_buffer = vec![0u8; 1024 * 1024];
        loop {
            let read = prior.read(&mut prior_buffer).map_err(|error| format!("could not read partial model: {error}"))?;
            if read == 0 { break; }
            hasher.update(&prior_buffer[..read]);
        }
    }
    let mut file = if resuming {
        fs::OpenOptions::new().append(true).open(&partial)
    } else {
        File::create(&partial)
    }
    .map_err(|error| format!("could not create model file: {error}"))?;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = response.read(&mut buffer).map_err(|error| format!("model download interrupted: {error}"))?;
        if read == 0 { break; }
        file.write_all(&buffer[..read]).map_err(|error| format!("could not write model file: {error}"))?;
        hasher.update(&buffer[..read]);
        downloaded += read as u64;
        if last_emit.elapsed() >= Duration::from_millis(750) {
            last_emit = Instant::now();
            let percent = if total > 0 { downloaded as f64 / total as f64 * 100.0 } else { 0.0 };
            let _ = app.emit("local-model-progress", DownloadProgress {
                downloaded,
                total,
                percent,
                phase: "downloading".into(),
            });
        }
    }
    file.flush().map_err(|error| format!("could not finish model file: {error}"))?;
    drop(file);
    let digest = format!("{:x}", hasher.finalize());
    if digest != model.sha256 {
        let _ = fs::remove_file(&partial);
        return Err("The downloaded model failed its integrity check. Please try again.".to_string());
    }
    fs::rename(&partial, &target).map_err(|error| format!("could not install model: {error}"))?;
    let _ = app.emit("local-model-progress", DownloadProgress { downloaded, total, percent: 100.0, phase: "ready".into() });
    Ok(())
}

#[tauri::command]
pub async fn local_model_start(app: AppHandle) -> Result<LocalModelStatus, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_task.state::<LocalModelState>();
        start_blocking(&app_for_task, &state)
    })
    .await
    .map_err(|error| format!("Local model task failed: {error}"))?
}

fn start_blocking(app: &AppHandle, state: &LocalModelState) -> Result<LocalModelStatus, String> {
    if server_healthy() {
        return Ok(status(app, state));
    }
    let resources = resources(app);
    let selected = selected_id(app, &resources);
    let model = model_spec(&selected).ok_or_else(|| "Choose a model first.".to_string())?;
    let path = model_path(app, model)?;
    let metadata = fs::metadata(&path).map_err(|_| format!("Download the selected model first: {}", model.label))?;
    if metadata.len() != model.bytes {
        return Err("The selected model is incomplete. Download it again.".to_string());
    }
    let dir = sidecar_dir(app)?;
    let binary = if cfg!(target_os = "windows") { dir.join("llama-server.exe") } else { dir.join("llama-server") };
    if !cfg!(target_os = "windows") {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&binary, fs::Permissions::from_mode(0o755));
        }
    }
    let mut command = Command::new(&binary);
    command
        .arg("--model").arg(&path)
        .arg("--host").arg(SERVER_HOST)
        .arg("--port").arg(SERVER_PORT.to_string())
        .arg("--ctx-size").arg("8192")
        .arg("--threads").arg("4")
        .arg("--parallel").arg("1")
        .arg("--no-webui")
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if cfg!(target_os = "macos") {
        command.env("DYLD_LIBRARY_PATH", &dir);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let child = command.spawn().map_err(|error| format!("could not start local model runtime: {error}"))?;
    {
        let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut previous) = guard.take() { let _ = previous.kill(); }
        *guard = Some(child);
    }
    let deadline = Instant::now() + Duration::from_secs(150);
    while Instant::now() < deadline {
        if server_healthy() {
            return Ok(status(app, state));
        }
        {
            let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(child) = guard.as_mut() {
                if let Ok(Some(exit)) = child.try_wait() {
                    *guard = None;
                    return Err(format!("Local model runtime stopped while loading (exit {exit})."));
                }
            }
        }
        thread::sleep(Duration::from_millis(750));
    }
    Err("Local model took too long to start. Try again on a machine with more free memory.".to_string())
}

#[tauri::command]
pub async fn local_model_import(app: AppHandle, source_path: String) -> Result<LocalModelStatus, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || import_blocking(&app_for_task, &source_path))
        .await
        .map_err(|error| format!("Model import task failed: {error}"))?
}

fn import_blocking(app: &AppHandle, source_path: &str) -> Result<LocalModelStatus, String> {
    let resources = resources(app);
    let selected = selected_id(app, &resources);
    let model = model_spec(&selected).ok_or_else(|| "Choose a model first.".to_string())?;
    let source = std::path::Path::new(source_path.trim());
    if !source.is_file() {
        return Err("Choose the downloaded GGUF model file.".to_string());
    }
    let metadata = fs::metadata(source).map_err(|error| format!("could not read the selected model: {error}"))?;
    if metadata.len() != model.bytes {
        return Err(format!("The selected file is not the expected model. Expected {} MB.", model.bytes / 1024 / 1024));
    }
    let mut file = File::open(source).map_err(|error| format!("could not open the selected model: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| format!("could not verify the selected model: {error}"))?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    let digest = format!("{:x}", hasher.finalize());
    if digest != model.sha256 {
        return Err("The selected model failed its SHA-256 integrity check.".to_string());
    }
    let target = model_path(app, model)?;
    fs::copy(source, &target).map_err(|error| format!("could not install the selected model: {error}"))?;
    let state = app.state::<LocalModelState>();
    Ok(status(app, &state))
}

#[tauri::command]
pub fn local_model_stop(state: tauri::State<'_, LocalModelState>) -> Result<(), String> {
    let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

pub fn stop_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<LocalModelState>() {
        let mut guard = state.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_recommendation_uses_memory_and_disk() {
        assert_eq!(recommended_model(32.0, 8.0, 10.0, 16), "qwen3-4b");
        assert_eq!(recommended_model(32.0, 7.0, 10.0, 8), "qwen3-1.7b");
        assert_eq!(recommended_model(8.0, 3.0, 2.0, 8), "qwen3-1.7b");
        assert_eq!(recommended_model(4.0, 1.0, 1.0, 4), "qwen3-0.6b");
        assert_eq!(recommended_model(32.0, 2.0, 50.0, 16), "qwen3-0.6b");
    }

    #[test]
    fn every_catalog_entry_has_a_unique_file_and_hash() {
        for (index, model) in MODELS.iter().enumerate() {
            assert!(model.bytes > 0);
            assert_eq!(model.sha256.len(), 64);
            assert!(!MODELS.iter().skip(index + 1).any(|other| other.file == model.file));
        }
    }
}
