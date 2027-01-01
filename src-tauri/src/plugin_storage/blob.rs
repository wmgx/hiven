//! Filesystem-backed per-plugin blob store and Apple Vision image OCR command.

use super::db::{validate_plugin_storage_source, validate_storage_segment};
use crate::ipc_guard::{require_app_surface_window, require_plugin_namespace_access};
use crate::plugin_http_shell::config_dir;
use crate::telemetry::run_blocking;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

static PLUGIN_BLOB_LOCK: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
#[cfg(target_os = "macos")]
static OCR_CONCURRENCY_LIMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
#[cfg(target_os = "macos")]
const OCR_TIMEOUT: Duration = Duration::from_secs(15);

/// One blob and the whole per-plugin blob directory are bounded so a plugin cannot fill the disk.
pub(crate) const PLUGIN_BLOB_MAX_BYTES: usize = 64 * 1024 * 1024;
const PLUGIN_BLOB_TOTAL_MAX_BYTES: u64 = 1024 * 1024 * 1024;
static PLUGIN_BLOB_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(serde::Serialize)]
pub struct PluginBlobWriteResult {
    #[serde(rename = "blobId")]
    pub blob_id: String,
    #[serde(rename = "byteSize")]
    pub byte_size: usize,
    #[serde(rename = "contentType")]
    pub content_type: String,
}

#[derive(serde::Serialize)]
pub struct PluginBlobReadResult {
    pub bytes: Vec<u8>,
    #[serde(rename = "contentType")]
    pub content_type: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct PluginBlobMetadata {
    #[serde(rename = "contentType")]
    pub(crate) content_type: String,
    pub(crate) extension: String,
    #[serde(rename = "byteSize")]
    pub(crate) byte_size: usize,
    #[serde(rename = "updatedAt")]
    pub(crate) updated_at: u128,
}

/// Strict allowlist of non-executable, non-active-web-document extensions that may
/// be stored under `blobs/**` (which is served through Tauri `asset:` protocol).
const ALLOWED_BLOB_EXTENSIONS: &[&str] = &[
    // Raster images
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff",
    // Passive data, documents, archives, media, fonts
    "bin", "txt", "pdf", "csv", "tsv", "md", "zip", "gz", "tar", "mp3", "wav", "m4a", "ogg",
    "mp4", "webm", "mov", "ttf", "otf", "woff", "woff2",
];

fn sanitize_blob_extension(extension: Option<String>) -> Result<String, String> {
    let value = extension.unwrap_or_else(|| "bin".to_string());
    let trimmed = value.trim().trim_start_matches('.').to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 16
        || !trimmed.chars().all(|ch| ch.is_ascii_alphanumeric())
    {
        return Err("Plugin blob extension must be alphanumeric".to_string());
    }
    if !ALLOWED_BLOB_EXTENSIONS.contains(&trimmed.as_str()) {
        return Err("Plugin blob extension is not allowed".to_string());
    }
    Ok(trimmed)
}

pub(crate) fn plugin_blob_dir(source: &str, plugin_id: &str) -> Result<PathBuf, String> {
    validate_plugin_storage_source(source)?;
    validate_storage_segment(plugin_id, "Plugin id")?;
    let dir = config_dir().map(|root| {
        root.join("plugin-data")
            .join(source)
            .join(plugin_id)
            .join("blobs")
    })?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    dir.canonicalize().map_err(|e| e.to_string())
}

/// Sidecar metadata is `<id>.meta`.
fn plugin_blob_metadata_path(dir: &Path, blob_id: &str) -> PathBuf {
    dir.join(format!("{}.meta", blob_id))
}

fn plugin_blob_paths(
    source: &str,
    plugin_id: &str,
    blob_id: &str,
) -> Result<(PathBuf, PluginBlobMetadata), String> {
    plugin_blob_paths_with_metadata_limit(source, plugin_id, blob_id, None)
}

pub(crate) fn plugin_blob_paths_with_metadata_limit(
    source: &str,
    plugin_id: &str,
    blob_id: &str,
    metadata_limit: Option<usize>,
) -> Result<(PathBuf, PluginBlobMetadata), String> {
    validate_storage_segment(blob_id, "Plugin blob id")?;
    let dir = plugin_blob_dir(source, plugin_id)?;
    let meta_path = plugin_blob_metadata_path(&dir, blob_id);
    let raw = match metadata_limit {
        Some(limit) => {
            let mut raw = String::new();
            fs::File::open(&meta_path)
                .map_err(|e| e.to_string())?
                .take(limit.saturating_add(1) as u64)
                .read_to_string(&mut raw)
                .map_err(|e| e.to_string())?;
            if raw.len() > limit {
                return Err("Plugin blob metadata is too large".into());
            }
            raw
        }
        None => fs::read_to_string(&meta_path).map_err(|e| e.to_string())?,
    };
    let metadata: PluginBlobMetadata = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let data_path = dir.join(format!("{}.{}", blob_id, metadata.extension));
    let canonical_dir = dir.canonicalize().map_err(|e| e.to_string())?;
    let canonical_data = data_path.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_data.starts_with(&canonical_dir) {
        return Err("Plugin blob path escaped its storage directory".to_string());
    }
    Ok((canonical_data, metadata))
}

fn plugin_blob_lock() -> &'static Mutex<HashMap<PathBuf, u64>> {
    PLUGIN_BLOB_LOCK.get_or_init(|| Mutex::new(HashMap::new()))
}

fn write_file_atomic(dir: &Path, target: &Path, tag: &str, bytes: &[u8]) -> Result<(), String> {
    let seq = PLUGIN_BLOB_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(".{}.{}.{}.tmp", tag, std::process::id(), seq));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        std::io::Write::write_all(&mut file, bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    if let Err(error) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    Ok(())
}

fn existing_blob_extensions(dir: &Path, blob_id: &str) -> Vec<String> {
    fs::read_to_string(plugin_blob_metadata_path(dir, blob_id))
        .ok()
        .and_then(|raw| serde_json::from_str::<PluginBlobMetadata>(&raw).ok())
        .map(|meta| meta.extension)
        .filter(|extension| sanitize_blob_extension(Some(extension.clone())).is_ok())
        .into_iter()
        .collect()
}

fn plugin_blob_dir_bytes(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.metadata().ok())
                .filter(|metadata| metadata.is_file())
                .map(|metadata| metadata.len())
                .sum()
        })
        .unwrap_or(0)
}

pub(crate) fn plugin_blob_save_bytes(
    source: &str,
    plugin_id: &str,
    blob_id: String,
    bytes: &[u8],
    content_type: String,
    extension: Option<String>,
) -> Result<PluginBlobWriteResult, String> {
    validate_storage_segment(&blob_id, "Plugin blob id")?;
    let extension = sanitize_blob_extension(extension)?;
    if bytes.len() > PLUGIN_BLOB_MAX_BYTES {
        return Err(format!("Plugin blob exceeds {} bytes", PLUGIN_BLOB_MAX_BYTES));
    }
    if content_type.len() > 200 || !content_type.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return Err("Plugin blob content type must be short printable ASCII".to_string());
    }
    let mut dir_sizes = plugin_blob_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = plugin_blob_dir(source, plugin_id)?;
    let data_path = dir.join(format!("{}.{}", blob_id, extension));
    let metadata_path = dir.join(format!("{}.meta", blob_id));
    let previous_extensions = existing_blob_extensions(&dir, &blob_id);

    // Overwriting an id replaces its existing data file(s), even if the extension changes.
    let mut replaced: u64 = fs::metadata(&data_path).map(|m| m.len()).unwrap_or(0);
    let replaced_meta: u64 = fs::metadata(&metadata_path).map(|m| m.len()).unwrap_or(0);
    for prev_ext in &previous_extensions {
        if prev_ext != &extension {
            replaced = replaced.saturating_add(
                fs::metadata(dir.join(format!("{}.{}", blob_id, prev_ext)))
                    .map(|m| m.len())
                    .unwrap_or(0),
            );
        }
    }
    let current_total = *dir_sizes
        .entry(dir.clone())
        .or_insert_with(|| plugin_blob_dir_bytes(&dir));
    if current_total.saturating_sub(replaced) + bytes.len() as u64 > PLUGIN_BLOB_TOTAL_MAX_BYTES {
        // Re-verify from disk once in case files were removed externally before rejecting.
        let fresh_total = plugin_blob_dir_bytes(&dir);
        dir_sizes.insert(dir.clone(), fresh_total);
        if fresh_total.saturating_sub(replaced) + bytes.len() as u64 > PLUGIN_BLOB_TOTAL_MAX_BYTES {
            return Err("Plugin blob storage quota exceeded".to_string());
        }
    }
    let metadata = PluginBlobMetadata {
        content_type: content_type.clone(),
        extension: extension.clone(),
        byte_size: bytes.len(),
        updated_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis(),
    };
    let metadata_raw = serde_json::to_string(&metadata).map_err(|e| e.to_string())?;
    write_file_atomic(&dir, &data_path, &blob_id, bytes)?;
    write_file_atomic(
        &dir,
        &metadata_path,
        &format!("{}-meta", blob_id),
        metadata_raw.as_bytes(),
    )?;

    // Clean up any stale previous extension files after commit.
    for prev_ext in previous_extensions {
        if prev_ext != extension {
            let _ = fs::remove_file(dir.join(format!("{}.{}", blob_id, prev_ext)));
        }
    }

    let updated_total = dir_sizes
        .get(&dir)
        .copied()
        .unwrap_or(0)
        .saturating_sub(replaced.saturating_add(replaced_meta))
        .saturating_add(bytes.len() as u64)
        .saturating_add(metadata_raw.len() as u64);
    dir_sizes.insert(dir, updated_total);

    Ok(PluginBlobWriteResult {
        blob_id,
        byte_size: metadata.byte_size,
        content_type,
    })
}

pub(crate) fn plugin_blob_read_bytes(
    source: &str,
    plugin_id: &str,
    blob_id: &str,
) -> Result<Option<(Vec<u8>, String)>, String> {
    match plugin_blob_paths(source, plugin_id, blob_id) {
        Ok((data_path, metadata)) => {
            let length = fs::metadata(&data_path).map_err(|e| e.to_string())?.len();
            if length > PLUGIN_BLOB_MAX_BYTES as u64 {
                return Err("Plugin blob is too large to read".to_string());
            }
            let bytes = fs::read(data_path).map_err(|e| e.to_string())?;
            Ok(Some((bytes, metadata.content_type)))
        }
        Err(error) if error.contains("No such file") || error.contains("os error 2") => Ok(None),
        Err(error) => Err(error),
    }
}

fn blob_header(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .ok_or_else(|| format!("Missing {name} header"))
}

/// Raw-bytes IPC: the body is the blob itself, so nothing is inflated into a JSON number array.
/// Identity travels in headers (`x-hiven-source`, `-plugin`, `-blob`, `-content-type`, `-extension`).
#[tauri::command]
pub async fn plugin_blob_save(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<PluginBlobWriteResult, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Plugin blob body must be raw bytes".to_string());
    };
    let source = blob_header(&request, "x-hiven-source")?;
    let plugin_id = blob_header(&request, "x-hiven-plugin")?;
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    let blob_id = blob_header(&request, "x-hiven-blob")?;
    let content_type = blob_header(&request, "x-hiven-content-type")?;
    let extension = blob_header(&request, "x-hiven-extension")
        .ok()
        .filter(|v| !v.is_empty());
    let owned_bytes = bytes.to_vec();
    run_blocking(move || {
        plugin_blob_save_bytes(
            &source,
            &plugin_id,
            blob_id,
            &owned_bytes,
            content_type,
            extension,
        )
    })
    .await
}

/// Response layout: `[u32 BE header length][header JSON {"contentType"}][blob bytes]`;
/// an empty body means the blob does not exist.
#[tauri::command]
pub async fn plugin_blob_read(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    blob_id: String,
) -> Result<tauri::ipc::Response, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    let framed = run_blocking(move || {
        let Some((bytes, content_type)) = plugin_blob_read_bytes(&source, &plugin_id, &blob_id)?
        else {
            return Ok(Vec::<u8>::new());
        };
        let header = serde_json::json!({ "contentType": content_type }).to_string();
        let mut framed = Vec::with_capacity(4 + header.len() + bytes.len());
        framed.extend_from_slice(&(header.len() as u32).to_be_bytes());
        framed.extend_from_slice(header.as_bytes());
        framed.extend_from_slice(&bytes);
        Ok(framed)
    })
    .await?;
    Ok(tauri::ipc::Response::new(framed))
}

#[tauri::command]
pub async fn recognize_image_text(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::apple_vision_ocr::RecognizedTextResult, String> {
    require_app_surface_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
            return Err("Image analysis body must be raw bytes".to_string());
        };
        if bytes.is_empty() || bytes.len() > 10 * 1024 * 1024 {
            return Err("Image analysis input must be between 1 byte and 10 MiB".to_string());
        }
        crate::apple_vision_ocr::validate_ocr_image_dimensions(bytes)?;
        let owned_bytes = bytes.to_vec();
        let _permit = tokio::time::timeout(OCR_TIMEOUT, OCR_CONCURRENCY_LIMIT.acquire())
            .await
            .map_err(|_| "Image analysis timed out waiting for worker slot".to_string())?
            .map_err(|_| "Image analysis worker unavailable".to_string())?;
        tokio::time::timeout(
            OCR_TIMEOUT,
            run_blocking(move || crate::apple_vision_ocr::recognize_text(&owned_bytes)),
        )
        .await
        .map_err(|_| "Image analysis timed out".to_string())?
    }
}

/// JSON twin of the raw commands for the browser validation relay, which can only carry JSON.
#[tauri::command]
pub async fn plugin_blob_save_json(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    blob_id: String,
    bytes: Vec<u8>,
    content_type: String,
    extension: Option<String>,
) -> Result<PluginBlobWriteResult, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || {
        plugin_blob_save_bytes(&source, &plugin_id, blob_id, &bytes, content_type, extension)
    })
    .await
}

#[tauri::command]
pub async fn plugin_blob_read_json(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    blob_id: String,
) -> Result<Option<PluginBlobReadResult>, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || {
        Ok(plugin_blob_read_bytes(&source, &plugin_id, &blob_id)?
            .map(|(bytes, content_type)| PluginBlobReadResult { bytes, content_type }))
    })
    .await
}

#[tauri::command]
pub async fn plugin_blob_path(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    blob_id: String,
) -> Result<Option<String>, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || match plugin_blob_paths(&source, &plugin_id, &blob_id) {
        Ok((data_path, _)) => Ok(Some(data_path.to_string_lossy().to_string())),
        Err(error) if error.contains("No such file") || error.contains("os error 2") => Ok(None),
        Err(error) => Err(error),
    })
    .await
}

pub(crate) fn plugin_blob_delete_blocking(
    source: String,
    plugin_id: String,
    blob_id: String,
) -> Result<(), String> {
    validate_storage_segment(&blob_id, "Plugin blob id")?;
    let mut dir_sizes = plugin_blob_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = plugin_blob_dir(&source, &plugin_id)?;
    let mut removed_bytes = 0u64;
    for ext in existing_blob_extensions(&dir, &blob_id) {
        let p = dir.join(format!("{}.{}", blob_id, ext));
        removed_bytes =
            removed_bytes.saturating_add(fs::metadata(&p).map(|m| m.len()).unwrap_or(0));
        let _ = fs::remove_file(p);
    }
    let meta_path = plugin_blob_metadata_path(&dir, &blob_id);
    removed_bytes =
        removed_bytes.saturating_add(fs::metadata(&meta_path).map(|m| m.len()).unwrap_or(0));
    let _ = fs::remove_file(meta_path);
    if let Some(total) = dir_sizes.get_mut(&dir) {
        *total = total.saturating_sub(removed_bytes);
    }
    Ok(())
}

#[tauri::command]
pub async fn plugin_blob_delete(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    blob_id: String,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_blob_delete_blocking(source, plugin_id, blob_id)).await
}

#[tauri::command]
pub async fn plugin_blob_clear(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || {
        let mut dir_sizes = plugin_blob_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = plugin_blob_dir(&source, &plugin_id)?;
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        }
        dir_sizes.remove(&dir);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_blob_extension_blocks_script_and_web_document_extensions() {
        for blocked in [
            "js",
            "MJS",
            "cjs",
            "es",
            "jsm",
            "html",
            "htm",
            "xhtml",
            "svg",
            "xml",
            "wasm",
            "json",
            "meta",
            "sh",
            "py",
            "exe",
            "app",
            "unknownext",
        ] {
            assert!(
                sanitize_blob_extension(Some(blocked.to_string())).is_err(),
                "expected extension `{blocked}` to be blocked"
            );
        }
        for allowed in [
            "png", "jpg", "jpeg", "webp", "gif", "ico", "bin", "txt", "pdf",
        ] {
            assert_eq!(
                sanitize_blob_extension(Some(allowed.to_string())).unwrap(),
                allowed
            );
        }
    }
}
