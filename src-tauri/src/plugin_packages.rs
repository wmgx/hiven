//! Plugin directory management, security isolation (`bridge-token.json` deny,
//! `builtin/` read-only barrier), zip / GitHub installation, and bundled
//! Chromium extension package preparation.

use crate::desktop_bridge;
use crate::plugin_http_shell::{
    config_dir, expand_path, http_get_capped, init_config_dir_blocking, validate_public_http_url,
    HTTP_MAX_ARCHIVE_BYTES,
};
use crate::ipc_guard::{
    parse_plugin_surface_label, reject_toast_hud, require_host_window, require_launcher_window,
};
use crate::system_actions::spawn_and_reap;
use crate::telemetry::run_blocking;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::ZipArchive;

#[derive(serde::Serialize)]
pub struct PluginDirSummary {
    #[serde(rename = "pluginId")]
    pub plugin_id: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    #[serde(rename = "displayNameI18n", skip_serializing_if = "Option::is_none")]
    pub display_name_i18n: Option<serde_json::Value>,
    pub version: String,
    pub entry: String,
    pub capabilities: Vec<String>,
    pub permissions: Vec<String>,
    #[serde(rename = "folderPath")]
    pub folder_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub(crate) fn list_plugin_dirs_blocking(path: String) -> Result<Vec<PluginDirSummary>, String> {
    let root = expand_path(&path);
    ensure_plugin_path_for_write(&root)?;
    if !root.exists() {
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    }
    let root = ensure_existing_plugin_path(&root)?;

    let mut plugins = Vec::new();
    for entry in fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let folder = entry.path();
        // `.plugin-tmp-*` / `.plugin-backup-*` are install scratch dirs, never plugins.
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        if folder.is_dir() && folder.join("manifest.json").exists() {
            match read_plugin_manifest_summary(&folder) {
                Ok(summary) => plugins.push(summary),
                Err(error) => {
                    let plugin_id = folder
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("invalid-plugin")
                        .to_string();
                    plugins.push(PluginDirSummary {
                        plugin_id: plugin_id.clone(),
                        display_name: plugin_id,
                        display_name_i18n: None,
                        version: "0.0.0".to_string(),
                        entry: "".to_string(),
                        capabilities: Vec::new(),
                        permissions: Vec::new(),
                        folder_path: folder.to_string_lossy().to_string(),
                        error: Some(error),
                    });
                }
            }
        }
    }
    Ok(plugins)
}

#[tauri::command]
pub async fn list_plugin_dirs(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<Vec<PluginDirSummary>, String> {
    reject_toast_hud(&window)?;
    run_blocking(move || list_plugin_dirs_blocking(path)).await
}

pub(crate) fn remove_plugin_dir_blocking(
    root_path: String,
    plugin_id: String,
    allow_builtin: bool,
) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let plugins_root = plugin_root_dir()?;
    let root = ensure_existing_plugin_path_with_policy(&expand_path(&root_path), allow_builtin)?;
    if !root.is_dir() {
        return Err("Plugin root path is not a directory".to_string());
    }
    let target = root.join(plugin_id);
    ensure_builtin_plugin_access(&target, &plugins_root, allow_builtin)?;
    if !target.exists() {
        return Ok(());
    }
    let target = ensure_existing_plugin_path_with_policy(&target, allow_builtin)?;
    if !target.starts_with(&root) || target == root {
        return Err("Plugin removal target must stay inside the plugin root".to_string());
    }
    if !target.is_dir() {
        return Err("Plugin removal target is not a directory".to_string());
    }
    fs::remove_dir_all(target).map_err(|e| e.to_string())
}

/// Locates the canonical folder for `(source, plugin_id)` under `plugins_root`.
/// Tries `<source>/<plugin_id>` first, then scans `<source>/*` for a manifest matching `pluginId`
/// (handles mismatched folder names like `textDiff` -> `text-diff`).
pub(crate) fn find_plugin_dir_for_identity(
    source: &str,
    plugin_id: &str,
) -> Result<Option<PathBuf>, String> {
    if !matches!(source, "builtin" | "installed" | "dev") {
        return Ok(None);
    }
    validate_plugin_id(plugin_id)?;
    let source_dir = plugin_root_dir()?.join(source);
    if !source_dir.is_dir() {
        return Ok(None);
    }
    let direct = source_dir.join(plugin_id);
    if direct.is_dir() && direct.join("manifest.json").is_file() {
        if let Ok(summary) = read_plugin_manifest_summary(&direct) {
            if summary.plugin_id == plugin_id {
                return Ok(Some(direct.canonicalize().map_err(|e| e.to_string())?));
            }
        }
    }
    for entry in fs::read_dir(&source_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let folder = entry.path();
        if !folder.is_dir() || !folder.join("manifest.json").is_file() {
            continue;
        }
        if let Ok(summary) = read_plugin_manifest_summary(&folder) {
            if summary.plugin_id == plugin_id {
                return Ok(Some(folder.canonicalize().map_err(|e| e.to_string())?));
            }
        }
    }
    Ok(None)
}

/// Checks whether the on-disk manifest for `(source, plugin_id)` explicitly declares `permission`.
pub(crate) fn plugin_manifest_declares_permission(
    source: &str,
    plugin_id: &str,
    permission: &str,
) -> Result<bool, String> {
    let Some(folder) = find_plugin_dir_for_identity(source, plugin_id)? else {
        return Ok(false);
    };
    let summary = read_plugin_manifest_summary(&folder)?;
    Ok(summary.permissions.iter().any(|p| p == permission))
}

fn ensure_path_allowed_for_window(label: &str, target: &Path) -> Result<(), String> {
    if !label.starts_with("plugin-surface:") {
        return Ok(());
    }
    let Some((source, plugin_id, _)) = parse_plugin_surface_label(label) else {
        return Err("Invalid plugin-surface window identity".to_string());
    };
    let Some(own_dir) = find_plugin_dir_for_identity(source, plugin_id)? else {
        return Err("Plugin directory could not be resolved for this window".to_string());
    };
    if !target.starts_with(&own_dir) {
        return Err("Plugin surface may only read files inside its own plugin directory".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn remove_plugin_dir(
    window: tauri::WebviewWindow,
    root_path: String,
    plugin_id: String,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || remove_plugin_dir_blocking(root_path, plugin_id, true)).await
}

pub(crate) fn replace_plugin_dir_blocking(
    source_path: String,
    root_path: String,
    plugin_id: String,
    allow_builtin: bool,
) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let plugins_root = plugin_root_dir()?;
    let source = ensure_existing_plugin_path_with_policy(&expand_path(&source_path), allow_builtin)?;
    if !source.is_dir() {
        return Err("Plugin replacement source is not a directory".to_string());
    }
    let summary = read_plugin_manifest_summary(&source)?;
    if summary.plugin_id != plugin_id {
        return Err("Plugin replacement source manifest does not match pluginId".to_string());
    }

    let root = ensure_existing_plugin_path_with_policy(&expand_path(&root_path), allow_builtin)?;
    if !root.is_dir() {
        return Err("Plugin root path is not a directory".to_string());
    }
    let destination = root.join(&plugin_id);
    ensure_builtin_plugin_access(&destination, &plugins_root, allow_builtin)?;
    if !destination.starts_with(&root) || destination == root {
        return Err("Plugin replacement target must stay inside the plugin root".to_string());
    }

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let backup = root.join(format!(".plugin-backup-{}-{}", plugin_id, millis));
    if backup.exists() {
        fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
    }

    let had_existing = destination.exists();
    if had_existing {
        fs::rename(&destination, &backup).map_err(|e| e.to_string())?;
    }

    let replace_result: Result<(), String> = match fs::rename(&source, &destination) {
        Ok(()) => Ok(()),
        Err(_) => {
            copy_dir_all(&source, &destination)?;
            fs::remove_dir_all(&source).map_err(|e| e.to_string())
        }
    };

    match replace_result {
        Ok(()) => {
            if backup.exists() {
                let _ = fs::remove_dir_all(&backup);
            }
            Ok(())
        }
        Err(error) => {
            let _ = if destination.exists() {
                fs::remove_dir_all(&destination)
            } else {
                Ok(())
            };
            if had_existing && backup.exists() {
                let _ = fs::rename(&backup, &destination);
            }
            Err(error.to_string())
        }
    }
}

#[tauri::command]
pub async fn replace_plugin_dir(
    window: tauri::WebviewWindow,
    source_path: String,
    root_path: String,
    plugin_id: String,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || replace_plugin_dir_blocking(source_path, root_path, plugin_id, true)).await
}

#[tauri::command]
pub async fn open_plugin_dir(window: tauri::WebviewWindow, path: String) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || {
        let dir = ensure_existing_plugin_path(&expand_path(&path))?;
        if !dir.is_dir() {
            return Err("Plugin path is not a directory".to_string());
        }
        let dir_str = dir.to_string_lossy().to_string();

        // Prefer opening in VS Code (`code` CLI) when available.
        if spawn_and_reap(Command::new("code").arg(&dir_str)).is_ok() {
            return Ok(());
        }

        // Fall back to the system file manager.
        reveal_path_in_file_manager_impl(&dir_str)
    })
    .await
}

/// Open a path in the OS file manager (Finder). Used by desktop-bridge
/// extension install guides — do not prefer VS Code here.
#[tauri::command]
pub async fn reveal_path_in_file_manager(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<(), String> {
    require_host_window(&window)?;
    run_blocking(move || {
        let expanded = expand_path(&path);
        if !expanded.exists() {
            return Err(format!("Path does not exist: {}", expanded.display()));
        }
        // Only Hiven's own config tree (extension folder, plugin directories) may be revealed:
        // opening arbitrary paths would let any plugin launch apps or installers.
        let root = config_dir()?.canonicalize().map_err(|e| e.to_string())?;
        let target = expanded.canonicalize().map_err(|e| e.to_string())?;
        if !target.starts_with(&root) {
            return Err("Path is outside the Hiven config directory".to_string());
        }
        reveal_path_in_file_manager_impl(&target.to_string_lossy())
    })
    .await
}

fn reveal_path_in_file_manager_impl(path: &str) -> Result<(), String> {
    // -R reveals in Finder instead of opening, so a bundle is never launched.
    spawn_and_reap(Command::new("open").args(["-R", path])).map_err(|e| e.to_string())
}

/// Chromium extension is part of the first-party `web-open` (Browser) plugin
/// package (merged from the former `browser-tabs`). Embedded at compile time so
/// prepare works even when the app cwd is not the repo and even when an older
/// builtin release missed the `extension/` folder.
const WEB_OPEN_PLUGIN_MANIFEST: &str = include_str!("../../src/plugins/web-open/manifest.json");
pub(crate) const BROWSER_TABS_EXTENSION_MANIFEST: &str =
    include_str!("../../src/plugins/web-open/extension/manifest.json");
const BROWSER_TABS_EXTENSION_BACKGROUND: &str =
    include_str!("../../src/plugins/web-open/extension/background.js");
/// `default_locale` in the manifest makes these mandatory — Chrome refuses to load without them.
const BROWSER_TABS_EXTENSION_LOCALES: &[(&str, &str)] = &[
    (
        "en",
        include_str!("../../src/plugins/web-open/extension/_locales/en/messages.json"),
    ),
    (
        "zh_CN",
        include_str!("../../src/plugins/web-open/extension/_locales/zh_CN/messages.json"),
    ),
];

/// Ensure `plugins/builtin/web-open/extension` exists (plugin dir, not bridges/)
/// and return that path for Chrome “Load unpacked”.
#[tauri::command]
pub async fn prepare_chromium_extension_package(
    window: tauri::WebviewWindow,
) -> Result<String, String> {
    require_host_window(&window)?;
    run_blocking(|| {
        let config = init_config_dir_blocking()?;
        let plugin_root = PathBuf::from(&config)
            .join("plugins")
            .join("builtin")
            .join("web-open");
        let dest = plugin_root.join("extension");
        fs::create_dir_all(&dest).map_err(|e| e.to_string())?;

        // Always (re)write core files so Load unpacked never opens an empty folder
        // after version bumps or incomplete prior releases.
        fs::write(dest.join("manifest.json"), BROWSER_TABS_EXTENSION_MANIFEST)
            .map_err(|e| e.to_string())?;
        fs::write(dest.join("background.js"), BROWSER_TABS_EXTENSION_BACKGROUND)
            .map_err(|e| e.to_string())?;
        for (locale, messages) in BROWSER_TABS_EXTENSION_LOCALES {
            let dir = dest.join("_locales").join(locale);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            fs::write(dir.join("messages.json"), messages).map_err(|e| e.to_string())?;
        }

        // Per-machine bridge token: the extension must send it with every request.
        desktop_bridge::write_extension_token(&dest)?;

        // Best-effort: also copy any extra files from an on-disk plugin package.
        if let Ok(source) = resolve_chromium_extension_source_dir() {
            if source != dest {
                let _ = copy_dir_recursive(&source, &dest);
            }
        }

        // Ensure parent plugin package has a manifest so the path is clearly under plugins/.
        let plugin_manifest = plugin_root.join("manifest.json");
        if !plugin_manifest.is_file() {
            let _ = fs::write(&plugin_manifest, WEB_OPEN_PLUGIN_MANIFEST);
        }

        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

fn resolve_chromium_extension_source_dir() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(
            cwd.join("src")
                .join("plugins")
                .join("web-open")
                .join("extension"),
        );
        candidates.push(
            cwd.join("plugins")
                .join("builtin")
                .join("web-open")
                .join("extension"),
        );
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(
                dir.join("..")
                    .join("..")
                    .join("..")
                    .join("src")
                    .join("plugins")
                    .join("web-open")
                    .join("extension"),
            );
        }
    }
    for path in candidates {
        let canonical = path.canonicalize().unwrap_or(path);
        if canonical.is_dir() && canonical.join("manifest.json").is_file() {
            return Ok(canonical);
        }
    }
    Err("on-disk extension source not found (embedded files still written)".to_string())
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dest.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if ty.is_file() {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub(crate) const PLUGIN_FILE_MAX_WRITE_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn read_plugin_file_blocking(path: String, allow_builtin: bool) -> Result<String, String> {
    let expanded = expand_path(&path);
    ensure_not_sensitive_plugin_secret_path(&expanded)?;
    let file_path = ensure_existing_plugin_path_with_policy(&expanded, allow_builtin)?;
    ensure_not_sensitive_plugin_secret_path(&file_path)?;
    ensure_plugin_text_file(&file_path)?;
    fs::read_to_string(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_plugin_file(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<String, String> {
    reject_toast_hud(&window)?;
    let label = window.label().to_string();
    let allow_builtin = label == "launcher";
    run_blocking(move || {
        let canonical = ensure_existing_plugin_path_with_policy(&expand_path(&path), allow_builtin)?;
        ensure_path_allowed_for_window(&label, &canonical)?;
        read_plugin_file_blocking(path, allow_builtin)
    })
    .await
}

pub(crate) fn save_plugin_file_blocking(
    path: String,
    content: String,
    allow_builtin: bool,
) -> Result<(), String> {
    if content.len() > PLUGIN_FILE_MAX_WRITE_BYTES {
        return Err(format!(
            "Plugin file exceeds maximum allowed size of {} bytes",
            PLUGIN_FILE_MAX_WRITE_BYTES
        ));
    }
    let file_path = expand_path(&path);
    ensure_not_sensitive_plugin_secret_path(&file_path)?;
    ensure_plugin_path_for_write_with_policy(&file_path, allow_builtin)?;
    ensure_plugin_text_file(&file_path)?;
    let parent = file_path
        .parent()
        .ok_or_else(|| "Cannot resolve plugin file parent".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let plugins_root = plugin_root_dir()?;
    let canonical_parent = ensure_existing_plugin_path_with_policy(parent, allow_builtin)?;
    let file_name = file_path
        .file_name()
        .ok_or_else(|| "Plugin file path is missing a file name".to_string())?;
    let destination = canonical_parent.join(file_name);
    ensure_not_sensitive_plugin_secret_path(&destination)?;
    ensure_builtin_plugin_access(&destination, &plugins_root, allow_builtin)?;
    if let Ok(metadata) = fs::symlink_metadata(&destination) {
        if metadata.file_type().is_symlink() {
            return Err("Plugin file writes may not target symlinks".to_string());
        }
    }
    let mut temp = tempfile::NamedTempFile::new_in(&canonical_parent).map_err(|e| e.to_string())?;
    std::io::Write::write_all(temp.as_file_mut(), content.as_bytes())
        .map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(&destination)
        .map_err(|e| e.error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn save_plugin_file(
    window: tauri::WebviewWindow,
    path: String,
    content: String,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || save_plugin_file_blocking(path, content, true)).await
}

#[tauri::command]
pub async fn install_plugin_zip(
    window: tauri::WebviewWindow,
    zip_path: String,
    destination_root: String,
) -> Result<String, String> {
    require_launcher_window(&window)?;
    run_blocking(move || {
        let zip_path = expand_path(&zip_path);
        let destination_root = expand_path(&destination_root);
        ensure_plugin_path_for_write(&destination_root)?;
        fs::create_dir_all(&destination_root).map_err(|e| e.to_string())?;
        let destination_root = ensure_existing_plugin_path(&destination_root)?;
        let temp_dir = make_temp_dir(&destination_root)?;
        let result = extract_zip_to_dir(&zip_path, &temp_dir)
            .and_then(|_| install_package_from_extracted_dir(&temp_dir, &destination_root));
        let _ = fs::remove_dir_all(&temp_dir);
        result
    })
    .await
}

#[tauri::command]
pub async fn install_plugin_zip_url(
    window: tauri::WebviewWindow,
    url: String,
    destination_root: String,
) -> Result<String, String> {
    require_launcher_window(&window)?;
    let parsed = validate_public_http_url(&url, "Plugin zip URL")?;
    let destination_root = run_blocking(move || {
        let destination_root = expand_path(&destination_root);
        ensure_plugin_path_for_write(&destination_root)?;
        fs::create_dir_all(&destination_root).map_err(|e| e.to_string())?;
        ensure_existing_plugin_path(&destination_root)
    })
    .await?;
    let bytes = http_get_capped(parsed, HTTP_MAX_ARCHIVE_BYTES, 120_000)
        .await
        .map_err(|e| format!("Plugin zip download failed: {}", e))?;
    run_blocking(move || {
        let temp_dir = make_temp_dir(&destination_root)?;
        let result = extract_zip_bytes_to_dir(bytes.as_slice(), &temp_dir)
            .and_then(|_| install_package_from_extracted_dir(&temp_dir, &destination_root));
        let _ = fs::remove_dir_all(&temp_dir);
        result
    })
    .await
}

#[tauri::command]
pub async fn install_plugin_dir(
    window: tauri::WebviewWindow,
    source_path: String,
    destination_root: String,
) -> Result<String, String> {
    require_launcher_window(&window)?;
    run_blocking(move || {
        let source_path = expand_path(&source_path);
        if !source_path.is_dir() {
            return Err("Plugin source path is not a directory".to_string());
        }
        let destination_root = expand_path(&destination_root);
        ensure_plugin_path_for_write(&destination_root)?;
        fs::create_dir_all(&destination_root).map_err(|e| e.to_string())?;
        let destination_root = ensure_existing_plugin_path(&destination_root)?;
        let package_root = if source_path.join("manifest.json").exists() {
            source_path
        } else {
            find_manifest_root(&source_path)?
        };
        let summary = read_plugin_manifest_summary(&package_root)?;
        validate_plugin_id(&summary.plugin_id)?;
        let destination = destination_root.join(&summary.plugin_id);
        if destination.exists() {
            return Err(format!("Plugin {} is already installed", summary.plugin_id));
        }
        copy_dir_all(&package_root, &destination)?;
        Ok(destination.to_string_lossy().to_string())
    })
    .await
}

/// GitHub names are interpolated into a URL, so only plain characters are accepted.
/// Branches may contain `/` (e.g. `feature/x`) but never `..` or empty segments.
pub(crate) fn validate_github_segment(value: &str, label: &str, allow_slash: bool) -> Result<(), String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    let valid = !value.is_empty()
        && value.len() <= 200
        && value.chars().all(|c| plain(c) || (allow_slash && c == '/'))
        && !value.contains("..")
        && value.split('/').all(|part| !part.is_empty());
    if valid {
        Ok(())
    } else {
        Err(format!("Invalid GitHub {label}"))
    }
}

#[tauri::command]
pub async fn fetch_github_directory(
    window: tauri::WebviewWindow,
    owner: String,
    repo: String,
    branch: String,
    path: String,
    destination_root: String,
) -> Result<String, String> {
    require_launcher_window(&window)?;
    validate_github_segment(&owner, "owner", false)?;
    validate_github_segment(&repo, "repository", false)?;
    validate_github_segment(&branch, "branch", true)?;
    let archive_url = format!(
        "https://codeload.github.com/{}/{}/zip/refs/heads/{}",
        owner, repo, branch
    );
    let archive_url = reqwest::Url::parse(&archive_url).map_err(|e| e.to_string())?;
    let destination_root = run_blocking(move || {
        let destination_root = expand_path(&destination_root);
        ensure_plugin_path_for_write(&destination_root)?;
        fs::create_dir_all(&destination_root).map_err(|e| e.to_string())?;
        ensure_existing_plugin_path(&destination_root)
    })
    .await?;
    let bytes = http_get_capped(archive_url, HTTP_MAX_ARCHIVE_BYTES, 120_000)
        .await
        .map_err(|e| format!("GitHub download failed: {}", e))?;

    run_blocking(move || {
        let temp_dir = make_temp_dir(&destination_root)?;
        let result = extract_zip_bytes_to_dir(bytes.as_slice(), &temp_dir).and_then(|_| {
            let package_root = if path.trim().is_empty() {
                find_manifest_root(&temp_dir)?
            } else {
                validate_plugin_relative_path(&path, "GitHub directory path")?;
                let top = first_child_dir(&temp_dir)?;
                let candidate = top.join(path.trim_start_matches('/'));
                let canonical_candidate = candidate.canonicalize().map_err(|e| e.to_string())?;
                let canonical_top = top.canonicalize().map_err(|e| e.to_string())?;
                if !canonical_candidate.starts_with(&canonical_top) {
                    return Err(
                        "GitHub directory path must stay inside the repository archive".to_string(),
                    );
                }
                if !candidate.join("manifest.json").exists() {
                    return Err("GitHub directory does not contain manifest.json".to_string());
                }
                candidate
            };
            install_package_dir(&package_root, &destination_root)
        });
        let _ = fs::remove_dir_all(&temp_dir);
        result
    })
    .await
}

fn read_plugin_manifest_summary(folder: &Path) -> Result<PluginDirSummary, String> {
    let raw = fs::read_to_string(folder.join("manifest.json")).map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let plugin_id = value
        .get("pluginId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "manifest.json is missing pluginId".to_string())?
        .to_string();
    validate_plugin_id(&plugin_id)?;
    let display_name = value
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&plugin_id)
        .to_string();
    let display_name_i18n = value.get("displayNameI18n").cloned();
    let version = value
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0")
        .to_string();
    if value.get("entry").is_some() {
        return Err(
            "manifest.json must not declare entry; use a fixed index.* plugin entry".to_string(),
        );
    }
    let entry = find_fixed_plugin_entry(folder)?;
    let capabilities = value
        .get("capabilities")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let permissions = value
        .get("permissions")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    Ok(PluginDirSummary {
        plugin_id,
        display_name,
        display_name_i18n,
        version,
        entry,
        capabilities,
        permissions,
        folder_path: folder.to_string_lossy().to_string(),
        error: None,
    })
}

fn is_sensitive_plugin_secret_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("bridge-token.json") || name.eq_ignore_ascii_case("bridge-token")
}

fn ensure_not_sensitive_plugin_secret_path(path: &Path) -> Result<(), String> {
    for component in path.components() {
        if let Component::Normal(segment) = component {
            if segment
                .to_str()
                .is_some_and(is_sensitive_plugin_secret_name)
            {
                return Err("Access to bridge token files is not allowed".to_string());
            }
        }
    }
    Ok(())
}

fn is_allowed_plugin_text_file(path: &Path) -> bool {
    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
        if matches!(name, ".keep") {
            return true;
        }
    }
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default(),
        "js" | "ts" | "jsx" | "tsx" | "json" | "css" | "md" | "txt" | "html" | "yml" | "yaml"
    )
}

fn ensure_plugin_text_file(path: &Path) -> Result<(), String> {
    if is_allowed_plugin_text_file(path) {
        Ok(())
    } else {
        Err("Plugin file type is not editable as text".to_string())
    }
}

fn validate_plugin_id(plugin_id: &str) -> Result<(), String> {
    if plugin_id.is_empty()
        || plugin_id == "."
        || plugin_id == ".."
        || plugin_id.contains('/')
        || plugin_id.contains('\\')
        || !plugin_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err("Plugin manifest pluginId must be a plain package id".to_string());
    }
    Ok(())
}

fn validate_plugin_relative_path(value: &str, label: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains(':')
        || trimmed
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(format!("{} must be a package-relative path", label));
    }

    let path = Path::new(trimmed);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(format!("{} must be a package-relative path", label));
    }
    Ok(())
}

fn find_fixed_plugin_entry(folder: &Path) -> Result<String, String> {
    for entry in [
        "index.tsx",
        "index.ts",
        "index.jsx",
        "index.js",
        "index.mjs",
    ] {
        let candidate = folder.join(entry);
        if candidate.exists() && candidate.is_file() {
            validate_plugin_relative_path(entry, "plugin entry")?;
            return Ok(entry.to_string());
        }
    }
    Err("Plugin package must include one fixed entry file: index.tsx, index.ts, index.jsx, index.js, or index.mjs".to_string())
}

fn plugin_root_dir() -> Result<PathBuf, String> {
    let root = config_dir()?.join("plugins");
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    root.canonicalize().map_err(|e| e.to_string())
}

fn has_parent_component(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir))
}

fn is_under_builtin_plugins_dir(path: &Path, plugins_root: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(plugins_root) else {
        return false;
    };
    matches!(
        relative.components().next(),
        Some(Component::Normal(first))
            if first.to_str().is_some_and(|s| s.eq_ignore_ascii_case("builtin"))
    )
}

fn ensure_builtin_plugin_access(
    path: &Path,
    plugins_root: &Path,
    allow_builtin: bool,
) -> Result<(), String> {
    if !allow_builtin && is_under_builtin_plugins_dir(path, plugins_root) {
        return Err(
            "Builtin plugin directory access is restricted to the launcher window".to_string(),
        );
    }
    Ok(())
}

fn ensure_existing_plugin_path_with_policy(
    path: &Path,
    allow_builtin: bool,
) -> Result<PathBuf, String> {
    ensure_not_sensitive_plugin_secret_path(path)?;
    let root = plugin_root_dir()?;
    let canonical = path.canonicalize().map_err(|e| e.to_string())?;
    ensure_not_sensitive_plugin_secret_path(&canonical)?;
    if !canonical.starts_with(&root) {
        return Err("Plugin file access is restricted to the hiven plugins directory".to_string());
    }
    ensure_builtin_plugin_access(&canonical, &root, allow_builtin)?;
    Ok(canonical)
}

fn ensure_existing_plugin_path(path: &Path) -> Result<PathBuf, String> {
    ensure_existing_plugin_path_with_policy(path, true)
}

fn ensure_plugin_path_for_write_with_policy(
    path: &Path,
    allow_builtin: bool,
) -> Result<(), String> {
    ensure_not_sensitive_plugin_secret_path(path)?;
    if has_parent_component(path) {
        return Err("Plugin paths may not contain parent directory components".to_string());
    }
    let root = plugin_root_dir()?;
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if metadata.file_type().is_symlink() {
            return Err("Plugin file writes may not target symlinks".to_string());
        }
        return ensure_existing_plugin_path_with_policy(path, allow_builtin).map(|_| ());
    }
    let mut ancestor = path.parent().unwrap_or(path).to_path_buf();
    while !ancestor.exists() {
        let Some(parent) = ancestor.parent() else {
            return Err("Cannot resolve plugin path parent".to_string());
        };
        ancestor = parent.to_path_buf();
    }
    let canonical_parent = ancestor.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_parent.starts_with(&root) {
        return Err("Plugin file writes are restricted to the hiven plugins directory".to_string());
    }
    let logical_target = match path.strip_prefix(&ancestor) {
        Ok(suffix) => canonical_parent.join(suffix),
        Err(_) => canonical_parent.clone(),
    };
    ensure_builtin_plugin_access(&logical_target, &root, allow_builtin)?;
    Ok(())
}

fn ensure_plugin_path_for_write(path: &Path) -> Result<(), String> {
    ensure_plugin_path_for_write_with_policy(path, true)
}

pub(crate) fn make_temp_dir(parent: &Path) -> Result<PathBuf, String> {
    // Random suffix: two installs in the same millisecond (or a stale crash leftover) must not collide.
    tempfile::Builder::new()
        .prefix(".plugin-tmp-")
        .tempdir_in(parent)
        .map(|dir| dir.keep())
        .map_err(|e| e.to_string())
}

fn extract_zip_to_dir(zip_path: &Path, target: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    extract_zip_archive(&mut archive, target)
}

pub(crate) fn extract_zip_bytes_to_dir(bytes: &[u8], target: &Path) -> Result<(), String> {
    let reader = Cursor::new(bytes);
    let mut archive = ZipArchive::new(reader).map_err(|e| e.to_string())?;
    extract_zip_archive(&mut archive, target)
}

pub(crate) const ZIP_MAX_ENTRIES: usize = 5_000;
const ZIP_MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

fn extract_zip_archive<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    target: &Path,
) -> Result<(), String> {
    if archive.len() > ZIP_MAX_ENTRIES {
        return Err(format!("Zip archive has more than {ZIP_MAX_ENTRIES} entries"));
    }
    let mut total_bytes: u64 = 0;
    let mut written_bytes: u64 = 0;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
        // Declared sizes can lie, so the copy below is capped by the remaining budget as well.
        total_bytes = total_bytes.saturating_add(file.size());
        if total_bytes > ZIP_MAX_TOTAL_BYTES {
            return Err("Zip archive expands beyond the allowed size".to_string());
        }
        let enclosed = file
            .enclosed_name()
            .ok_or_else(|| "Zip archive contains an unsafe path".to_string())?
            .to_owned();
        let out_path = target.join(enclosed);
        if file.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = fs::File::create(&out_path).map_err(|e| e.to_string())?;
        let budget = ZIP_MAX_TOTAL_BYTES.saturating_sub(written_bytes);
        let copied = std::io::copy(&mut (&mut file).take(budget + 1), &mut out)
            .map_err(|e| e.to_string())?;
        written_bytes += copied;
        if written_bytes > ZIP_MAX_TOTAL_BYTES {
            return Err("Zip archive expands beyond the allowed size".to_string());
        }
    }
    Ok(())
}

fn install_package_from_extracted_dir(
    extracted_root: &Path,
    destination_root: &Path,
) -> Result<String, String> {
    let package_root = find_manifest_root(extracted_root)?;
    install_package_dir(&package_root, destination_root)
}

pub(crate) const PLUGIN_MANIFEST_MAX_DEPTH: usize = 8;

pub(crate) fn find_manifest_root(root: &Path) -> Result<PathBuf, String> {
    find_manifest_root_with_depth(root, 0)
}

fn find_manifest_root_with_depth(root: &Path, depth: usize) -> Result<PathBuf, String> {
    if depth > PLUGIN_MANIFEST_MAX_DEPTH {
        return Err("Plugin package directory nesting exceeds maximum depth".to_string());
    }
    let manifest = root.join("manifest.json");
    if fs::symlink_metadata(&manifest)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
    {
        return Ok(root.to_path_buf());
    }
    if depth == PLUGIN_MANIFEST_MAX_DEPTH {
        return Err("Plugin package manifest.json was not found".to_string());
    }
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let path = entry.path();
        if let Ok(found) = find_manifest_root_with_depth(&path, depth + 1) {
            return Ok(found);
        }
    }
    Err("Plugin package manifest.json was not found".to_string())
}

fn first_child_dir(root: &Path) -> Result<PathBuf, String> {
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.is_dir() {
            return Ok(path);
        }
    }
    Err("Archive did not contain a directory".to_string())
}

fn install_package_dir(package_root: &Path, destination_root: &Path) -> Result<String, String> {
    let summary = read_plugin_manifest_summary(package_root)?;
    validate_plugin_id(&summary.plugin_id)?;
    let destination = destination_root.join(&summary.plugin_id);
    if destination.exists() {
        return Err(format!("Plugin {} is already installed", summary.plugin_id));
    }
    match fs::rename(package_root, &destination) {
        Ok(()) => {}
        Err(_) => {
            copy_dir_all(package_root, &destination)?;
            fs::remove_dir_all(package_root).map_err(|e| e.to_string())?;
        }
    }
    Ok(destination.to_string_lossy().to_string())
}

fn copy_dir_all(source: &Path, destination: &Path) -> Result<(), String> {
    fs::create_dir_all(destination).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let source_path = entry.path();
        let metadata = fs::symlink_metadata(&source_path).map_err(|e| e.to_string())?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let destination_path = destination.join(entry.file_name());
        if metadata.is_dir() {
            copy_dir_all(&source_path, &destination_path)?;
        } else {
            fs::copy(&source_path, &destination_path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_segments_reject_path_tricks_but_allow_slashed_branches() {
        assert!(validate_github_segment("feature/new-ui", "branch", true).is_ok());
        assert!(validate_github_segment("feature/new-ui", "repository", false).is_err());
        for bad in ["a/../b", "", "/lead", "trail/", "a b", "a?x=1", "a#b"] {
            assert!(validate_github_segment(bad, "branch", true).is_err(), "{bad}");
        }
    }
}
