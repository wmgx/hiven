//! Cross-platform installed application discovery, macOS Info.plist & localized
//! metadata parsing, 64px PNG icon rendering with mtime-bounded disk cache, and
//! app launch / toggle commands.

use crate::clear_previous_foreground_app;
#[cfg(target_os = "macos")]
use crate::macos_panel::{nsstring_utf8, LauncherFrame};
use crate::plugin_http_shell::{config_dir, dirs_next_home};
use crate::ipc_guard::{require_host_window, require_launcher_window};
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_sync;
use crate::telemetry::run_blocking;
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::ffi::{CStr, CString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(target_os = "macos")]
use tauri::Manager;

static INSTALLED_APP_TARGETS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
const MAX_APP_ICON_CACHE_WARM_COUNT: usize = 20;

#[derive(Clone)]
pub(crate) struct InstalledAppEntry {
    pub(crate) app_id: String,
    pub(crate) name: String,
    pub(crate) name_i18n: Option<HashMap<String, String>>,
    pub(crate) aliases: Vec<String>,
    pub(crate) platform: String,
    pub(crate) source: String,
    pub(crate) display_path: Option<String>,
    pub(crate) installed_at: Option<u64>,
    pub(crate) launch_target: String,
}

#[derive(Default)]
struct InstalledAppDedupeGroups {
    by_id: HashMap<String, InstalledAppEntry>,
    by_normalized_name: HashMap<String, String>,
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct DiscoveredAppIcon {
    bytes: Vec<u8>,
    #[serde(rename = "contentType")]
    content_type: String,
    hash: String,
}

#[derive(serde::Serialize)]
pub struct DiscoveredApp {
    #[serde(rename = "appId")]
    pub(crate) app_id: String,
    pub(crate) name: String,
    #[serde(rename = "nameI18n", skip_serializing_if = "Option::is_none")]
    pub(crate) name_i18n: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) aliases: Vec<String>,
    pub(crate) platform: String,
    pub(crate) source: String,
    #[serde(rename = "displayPath", skip_serializing_if = "Option::is_none")]
    pub(crate) display_path: Option<String>,
    #[serde(rename = "installedAt", skip_serializing_if = "Option::is_none")]
    pub(crate) installed_at: Option<u64>,
}

fn system_time_millis(time: SystemTime) -> Option<u64> {
    let millis = time.duration_since(UNIX_EPOCH).ok()?.as_millis();
    u64::try_from(millis).ok()
}

fn installed_at_from_path(path: &Path) -> Option<u64> {
    let metadata = fs::metadata(path).ok()?;
    metadata
        .created()
        .ok()
        .and_then(system_time_millis)
        .or_else(|| metadata.modified().ok().and_then(system_time_millis))
}

pub(crate) fn installed_app_targets() -> &'static Mutex<HashMap<String, String>> {
    INSTALLED_APP_TARGETS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn stable_hash(value: &str) -> String {
    stable_hash_bytes(value.as_bytes())
}

pub(crate) fn stable_hash_bytes(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

fn normalized_app_name(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn app_dedupe_aliases(app: &InstalledAppEntry) -> Vec<String> {
    let mut values = vec![app.name.clone()];
    values.extend(
        app.name_i18n
            .as_ref()
            .into_iter()
            .flat_map(|names| names.values().cloned()),
    );
    values.extend(app.aliases.iter().cloned());
    values
}

fn app_dedupe_name_keys(app: &InstalledAppEntry) -> Vec<String> {
    let mut keys = Vec::new();
    for value in app_dedupe_aliases(app) {
        let key = normalized_app_name(&value);
        if !key.is_empty() && !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

fn app_dedupe_rank(app: &InstalledAppEntry) -> u8 {
    match app.source.as_str() {
        "applications" => {
            let path = app.display_path.as_deref().unwrap_or_default();
            if path.starts_with("/Applications/") {
                0
            } else if path.starts_with("/System/Applications/") {
                1
            } else {
                2
            }
        }
        _ => 3,
    }
}

fn prefer_installed_app(candidate: &InstalledAppEntry, existing: &InstalledAppEntry) -> bool {
    let candidate_rank = app_dedupe_rank(candidate);
    let existing_rank = app_dedupe_rank(existing);
    if candidate_rank != existing_rank {
        return candidate_rank < existing_rank;
    }
    candidate.display_path.as_deref().unwrap_or_default()
        < existing.display_path.as_deref().unwrap_or_default()
}

fn insert_installed_app(groups: &mut InstalledAppDedupeGroups, app: InstalledAppEntry) {
    let mut keys = app_dedupe_name_keys(&app);
    keys.push(app.app_id.clone());

    let existing_ids: Vec<String> = keys
        .iter()
        .filter_map(|key| groups.by_normalized_name.get(key).cloned())
        .collect();
    let target_id = existing_ids
        .first()
        .cloned()
        .unwrap_or_else(|| app.app_id.clone());

    let should_replace = groups
        .by_id
        .get(&target_id)
        .map(|existing| prefer_installed_app(&app, existing))
        .unwrap_or(true);

    if should_replace {
        groups.by_id.insert(target_id.clone(), app);
    }
    for key in keys {
        groups.by_normalized_name.insert(key, target_id.clone());
    }
    for old_id in existing_ids {
        if old_id != target_id {
            groups.by_id.remove(&old_id);
        }
    }
}

pub(crate) fn installed_app_from_entry(entry: &InstalledAppEntry) -> DiscoveredApp {
    DiscoveredApp {
        app_id: entry.app_id.clone(),
        name: entry.name.clone(),
        name_i18n: entry.name_i18n.clone(),
        aliases: entry.aliases.clone(),
        platform: entry.platform.clone(),
        source: entry.source.clone(),
        display_path: entry.display_path.clone(),
        installed_at: entry.installed_at,
    }
}

const APP_ICON_CACHE_MAX_FILES: usize = 300;

pub(crate) fn write_app_icon_cache_file(
    cache_path: &Path,
    bytes: &[u8],
    max_files: usize,
) -> Result<(), String> {
    use std::io::Write;
    let parent = cache_path
        .parent()
        .ok_or_else(|| "invalid app icon cache path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    temp.persist(cache_path).map_err(|e| e.error.to_string())?;
    let _ = prune_app_icon_cache_dir(parent, max_files, Some(cache_path));
    Ok(())
}

fn prune_app_icon_cache_dir(
    dir: &Path,
    max_files: usize,
    keep_path: Option<&Path>,
) -> Result<usize, String> {
    let mut entries: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        // Only manage `.png` icon cache entries so concurrent temp files are untouched.
        if path.extension().and_then(|ext| ext.to_str()) != Some("png") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        if !metadata.is_file() {
            continue;
        }
        let mtime = metadata.modified().unwrap_or(UNIX_EPOCH);
        entries.push((mtime, path));
    }
    if entries.len() <= max_files {
        return Ok(0);
    }
    entries.sort_by(|(a_time, a_path), (b_time, b_path)| {
        a_time.cmp(b_time).then_with(|| a_path.cmp(b_path))
    });
    let to_remove = entries.len().saturating_sub(max_files);
    let mut removed = 0usize;
    for (_, path) in entries {
        if removed >= to_remove {
            break;
        }
        if keep_path.is_some_and(|keep| keep == path) {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

async fn read_installed_app_icon_url_inner(
    app: tauri::AppHandle,
    app_id: String,
) -> Option<String> {
    let (entry, cache_path, already_cached) = run_blocking(move || {
        let Some(entry) = resolve_installed_app_entry(&app_id) else {
            return Ok(None);
        };
        let cache_path = cached_app_icon_path(&entry)?;
        let exists = cache_path.exists();
        Ok(Some((entry, cache_path, exists)))
    })
    .await
    .ok()
    .flatten()?;

    if already_cached {
        return Some(cache_path.to_string_lossy().to_string());
    }

    let icon = extract_app_icon_for_command(app, entry).await?;
    let written_path = run_blocking(move || {
        write_app_icon_cache_file(&cache_path, &icon.bytes, APP_ICON_CACHE_MAX_FILES)?;
        Ok(cache_path.to_string_lossy().to_string())
    })
    .await
    .ok()?;
    Some(written_path)
}

#[tauri::command]
pub async fn read_installed_app_icon_url(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    app_id: String,
) -> Option<String> {
    if require_host_window(&window).is_err() {
        return None;
    }
    read_installed_app_icon_url_inner(app, app_id).await
}

#[tauri::command]
pub async fn read_installed_app_icon_png(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    app_id: String,
) -> Option<Vec<u8>> {
    if require_host_window(&window).is_err() {
        return None;
    }
    let path = read_installed_app_icon_url_inner(app, app_id).await?;
    run_blocking(move || fs::read(path).map_err(|e| e.to_string()))
        .await
        .ok()
}

#[tauri::command]
pub async fn cache_installed_app_icons(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    app_ids: Vec<String>,
) -> usize {
    if require_host_window(&window).is_err() {
        return 0;
    }
    let mut cached = 0usize;
    for app_id in app_ids.into_iter().take(MAX_APP_ICON_CACHE_WARM_COUNT) {
        if read_installed_app_icon_url_inner(app.clone(), app_id)
            .await
            .is_some()
        {
            cached += 1;
        }
    }
    cached
}

fn resolve_installed_app_entry(app_id: &str) -> Option<InstalledAppEntry> {
    let cached_target = installed_app_targets()
        .lock()
        .ok()
        .and_then(|targets| targets.get(app_id).cloned());
    if let Some(target) = cached_target {
        return Some(InstalledAppEntry {
            app_id: app_id.to_string(),
            name: String::new(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: current_platform_name().to_string(),
            source: "applications".to_string(),
            display_path: Some(target.clone()),
            installed_at: installed_at_from_path(Path::new(&target)),
            launch_target: target,
        });
    }

    let apps = discover_platform_apps();
    if let Ok(mut targets) = installed_app_targets().lock() {
        for app in &apps {
            targets.insert(app.app_id.clone(), app.launch_target.clone());
        }
    }
    apps.into_iter()
        .find(|candidate| candidate.app_id == app_id)
}

fn app_icon_cache_dir() -> Result<PathBuf, String> {
    let dir = config_dir()?.join("cache").join("app-icons");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn app_icon_target_mtime(entry: &InstalledAppEntry) -> u128 {
    entry
        .display_path
        .as_ref()
        .and_then(|path| fs::metadata(path).ok())
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn cached_app_icon_path(entry: &InstalledAppEntry) -> Result<PathBuf, String> {
    let target = entry
        .display_path
        .as_deref()
        .unwrap_or(&entry.launch_target);
    let cache_key = stable_hash(&format!(
        "{}|{}|{}|64",
        entry.app_id,
        target,
        app_icon_target_mtime(entry)
    ));
    Ok(app_icon_cache_dir()?.join(format!("{}.png", cache_key)))
}

#[cfg(target_os = "macos")]
async fn extract_app_icon_for_command(
    app: tauri::AppHandle,
    entry: InstalledAppEntry,
) -> Option<DiscoveredAppIcon> {
    if objc2::MainThreadMarker::new().is_some() {
        return extract_app_icon(&entry);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(extract_app_icon(&entry));
    })
    .ok()?;
    tokio::time::timeout(Duration::from_secs(2), rx)
        .await
        .ok()?
        .ok()?
}

pub(crate) fn current_platform_name() -> &'static str {
    "macos"
}

pub(crate) fn app_name_from_path(path: &Path) -> Option<String> {
    path.file_stem()
        .or_else(|| path.file_name())
        .and_then(|name| name.to_str())
        .map(|name| name.trim_end_matches(".app").to_string())
        .filter(|name| !name.trim().is_empty())
}

fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

pub(crate) fn parse_plist_string(raw: &str, key: &str) -> Option<String> {
    let key_marker = format!("<key>{}</key>", key);
    let key_index = raw.find(&key_marker)?;
    // The value immediately following `<key>` must be `<string>` — never skip past `<false/>` or `<dict>` into another key.
    let rest = raw[key_index + key_marker.len()..].trim_start();
    let after_open = rest.strip_prefix("<string>")?;
    let end = after_open.find("</string>")?;
    Some(decode_xml_entities(after_open[..end].trim()))
}

#[cfg(target_os = "macos")]
fn convert_binary_plist_to_xml_native(bytes: &[u8]) -> Option<String> {
    use objc2::runtime::{AnyClass, AnyObject};
    const NS_PROPERTY_LIST_XML_FORMAT_V1_0: usize = 100;
    objc2::rc::autoreleasepool(|_| unsafe {
        let data_cls = AnyClass::get(c"NSData")?;
        let ns_data: *mut AnyObject =
            objc2::msg_send![data_cls, dataWithBytes: bytes.as_ptr(), length: bytes.len()];
        if ns_data.is_null() {
            return None;
        }
        let plist_cls = AnyClass::get(c"NSPropertyListSerialization")?;
        let mut error: *mut AnyObject = std::ptr::null_mut();
        let plist: *mut AnyObject = objc2::msg_send![
            plist_cls,
            propertyListWithData: ns_data,
            options: 0usize,
            format: std::ptr::null_mut::<usize>(),
            error: &mut error
        ];
        if plist.is_null() {
            return None;
        }
        let mut serialize_err: *mut AnyObject = std::ptr::null_mut();
        let xml_data: *mut AnyObject = objc2::msg_send![
            plist_cls,
            dataWithPropertyList: plist,
            format: NS_PROPERTY_LIST_XML_FORMAT_V1_0,
            options: 0usize,
            error: &mut serialize_err
        ];
        if xml_data.is_null() {
            return None;
        }
        let len: usize = objc2::msg_send![xml_data, length];
        let ptr: *const u8 = objc2::msg_send![xml_data, bytes];
        if ptr.is_null() || len == 0 {
            return None;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        std::str::from_utf8(slice).ok().map(str::to_string)
    })
}

/// Read Info.plist as XML text. Binary plists are converted in-memory via
/// `NSPropertyListSerialization` on macOS (avoiding per-app `plutil` subprocess storms).
pub(crate) fn read_info_plist_xml(info_plist: &Path) -> String {
    let Ok(bytes) = fs::read(info_plist) else {
        return String::new();
    };
    if bytes.starts_with(b"bplist") {
        #[cfg(target_os = "macos")]
        {
            if let Some(xml) = convert_binary_plist_to_xml_native(&bytes) {
                return xml;
            }
        }
        return String::new();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn text_contains_cjk(value: &str) -> bool {
    value.chars().any(|ch| {
        ('\u{4e00}'..='\u{9fff}').contains(&ch)
            || ('\u{3400}'..='\u{4dbf}').contains(&ch)
            || ('\u{f900}'..='\u{faff}').contains(&ch)
    })
}

fn decode_text_file(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xfe, 0xff]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).to_string()
}

fn parse_apple_strings_value(raw: &str, key: &str) -> Option<String> {
    let quoted_key_marker = format!("\"{}\"", key);
    let rest = if let Some(key_index) = raw.find(&quoted_key_marker) {
        &raw[key_index + quoted_key_marker.len()..]
    } else {
        let key_index = raw.find(key)?;
        let rest = &raw[key_index + key.len()..];
        if rest.trim_start().starts_with('=') {
            rest
        } else {
            return None;
        }
    };
    let value_start = rest.find('"')? + 1;
    let mut escaped = false;
    let mut value = String::new();
    for ch in rest[value_start..].chars() {
        if escaped {
            match ch {
                'n' => value.push('\n'),
                'r' => value.push('\r'),
                't' => value.push('\t'),
                '"' => value.push('"'),
                '\\' => value.push('\\'),
                other => value.push(other),
            }
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            let trimmed = value.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        value.push(ch);
    }
    None
}

fn macos_locale_candidates(locale: Option<&str>) -> Vec<String> {
    let normalized = locale.unwrap_or("").replace('_', "-");
    let lower = normalized.to_lowercase();
    let mut candidates = Vec::new();
    if lower.starts_with("zh") {
        if lower.contains("hant") || lower.ends_with("-tw") || lower.ends_with("-hk") {
            candidates.extend(["zh-Hant", "zh_TW", "zh_HK", "zh"]);
        } else {
            candidates.extend(["zh-Hans", "zh_CN", "zh"]);
        }
    }
    if !normalized.is_empty() {
        candidates.push(normalized.as_str());
        if let Some(language) = normalized.split('-').next() {
            candidates.push(language);
        }
    }
    candidates.push("Base");
    candidates.push("en");

    let mut deduped = Vec::new();
    for candidate in candidates {
        let candidate = candidate.to_string();
        if !deduped.contains(&candidate) {
            deduped.push(candidate);
        }
    }
    deduped
}

/// Localized bundle names from `InfoPlist.loctable`, where Apple's own apps keep every
/// locale in one property list instead of per-locale `InfoPlist.strings` files.
#[cfg(target_os = "macos")]
fn read_macos_loctable_name(loctable: &Path, locale: &str) -> Option<String> {
    use objc2::runtime::{AnyClass, AnyObject};
    let path = CString::new(loctable.to_string_lossy().as_bytes()).ok()?;
    let locale = CString::new(locale).ok()?;
    objc2::rc::autoreleasepool(|_| unsafe {
        let string_cls = AnyClass::get(c"NSString")?;
        let dictionary_cls = AnyClass::get(c"NSDictionary")?;
        let ns_string = |value: &CStr| -> *mut AnyObject {
            objc2::msg_send![string_cls, stringWithUTF8String: value.as_ptr()]
        };
        let is_kind = |object: *mut AnyObject, class: &AnyClass| -> bool {
            !object.is_null() && objc2::msg_send![object, isKindOfClass: class]
        };
        let ns_path = ns_string(&path);
        let ns_locale = ns_string(&locale);
        if ns_path.is_null() || ns_locale.is_null() {
            return None;
        }
        let table: *mut AnyObject =
            objc2::msg_send![dictionary_cls, dictionaryWithContentsOfFile: ns_path];
        if table.is_null() {
            return None;
        }
        let strings: *mut AnyObject = objc2::msg_send![table, objectForKey: ns_locale];
        if !is_kind(strings, dictionary_cls) {
            return None;
        }
        [c"CFBundleDisplayName", c"CFBundleName"]
            .into_iter()
            .find_map(|key| {
                let value: *mut AnyObject =
                    objc2::msg_send![strings, objectForKey: ns_string(key)];
                if !is_kind(value, string_cls) {
                    return None;
                }
                let utf8: *const std::ffi::c_char = objc2::msg_send![value, UTF8String];
                if utf8.is_null() {
                    return None;
                }
                let name = CStr::from_ptr(utf8).to_string_lossy().trim().to_string();
                (!name.is_empty()).then_some(name)
            })
    })
}

/// The legacy per-locale `InfoPlist.strings`, still used by most third-party apps.
fn read_macos_strings_name(strings: &Path) -> Option<String> {
    let bytes = fs::read(strings).ok()?;
    if bytes.starts_with(b"bplist") {
        #[cfg(target_os = "macos")]
        {
            let xml = convert_binary_plist_to_xml_native(&bytes)?;
            return parse_plist_string(&xml, "CFBundleDisplayName")
                .or_else(|| parse_plist_string(&xml, "CFBundleName"));
        }
        #[cfg(not(target_os = "macos"))]
        return None;
    }
    let raw = decode_text_file(&bytes);
    parse_apple_strings_value(&raw, "CFBundleDisplayName")
        .or_else(|| parse_apple_strings_value(&raw, "CFBundleName"))
}

fn read_macos_localized_bundle_name(path: &Path, locale: Option<&str>) -> Option<String> {
    let resources = path.join("Contents").join("Resources");
    let loctable = resources.join("InfoPlist.loctable");
    let has_loctable = loctable.is_file();
    macos_locale_candidates(locale)
        .into_iter()
        .find_map(|candidate| {
            let strings = resources
                .join(format!("{}.lproj", candidate))
                .join("InfoPlist.strings");
            read_macos_strings_name(&strings).or_else(|| {
                has_loctable
                    .then(|| read_macos_loctable_name(&loctable, &candidate))
                    .flatten()
            })
        })
}

#[cfg(target_os = "macos")]
fn read_macos_system_display_name(path: &Path) -> Option<String> {
    let path = CString::new(path.to_string_lossy().as_bytes()).ok()?;
    objc2::rc::autoreleasepool(|_| unsafe {
        let ns_string_cls = objc2::runtime::AnyClass::get(c"NSString")?;
        let ns_path: *mut objc2::runtime::AnyObject =
            objc2::msg_send![ns_string_cls, stringWithUTF8String: path.as_ptr()];
        if ns_path.is_null() {
            return None;
        }
        // Use a dedicated local NSFileManager instance rather than shared `defaultManager`:
        // Apple documents unique instances as thread-safe on background threads.
        let file_manager_cls = objc2::runtime::AnyClass::get(c"NSFileManager")?;
        let file_manager: *mut objc2::runtime::AnyObject =
            objc2::msg_send![file_manager_cls, new];
        if file_manager.is_null() {
            return None;
        }
        let _: *mut objc2::runtime::AnyObject = objc2::msg_send![file_manager, autorelease];
        let name: *mut objc2::runtime::AnyObject =
            objc2::msg_send![file_manager, displayNameAtPath: ns_path];
        if name.is_null() {
            return None;
        }
        let utf8: *const std::ffi::c_char = objc2::msg_send![name, UTF8String];
        if utf8.is_null() {
            return None;
        }
        let value = CStr::from_ptr(utf8).to_string_lossy().trim().to_string();
        (!value.is_empty()).then_some(value)
    })
}

type MacosBundleMetadata = (
    Option<String>,
    Option<String>,
    Option<HashMap<String, String>>,
    Vec<String>,
);

pub(crate) fn read_macos_bundle_metadata(path: &Path) -> MacosBundleMetadata {
    let info = path.join("Contents").join("Info.plist");
    // Prefer XML text; convert binary Info.plist via plutil so Office apps keep stable bundle ids.
    let raw = read_info_plist_xml(&info);
    let bundle_id = parse_plist_string(&raw, "CFBundleIdentifier");
    let plist_display_name = parse_plist_string(&raw, "CFBundleDisplayName");
    let plist_bundle_name = parse_plist_string(&raw, "CFBundleName");
    let plist_name = plist_display_name
        .clone()
        .or_else(|| plist_bundle_name.clone());
    let zh_name = read_macos_localized_bundle_name(path, Some("zh"));
    let en_name = read_macos_localized_bundle_name(path, Some("en"));
    let system_name = read_macos_system_display_name(path);

    // Canonical `name` must be locale-stable (plist/en), not NSFileManager's UI language.
    // Otherwise Global Launcher mixes Chinese system names with English catalog names.
    let name = plist_name
        .clone()
        .or_else(|| en_name.clone())
        .or_else(|| {
            system_name
                .clone()
                .filter(|value| !text_contains_cjk(value))
        })
        .or_else(|| system_name.clone())
        .or_else(|| zh_name.clone());

    let mut name_i18n = HashMap::new();
    if let Some(ref zh) = zh_name {
        if name.as_deref() != Some(zh.as_str()) {
            name_i18n.insert("zh".to_string(), zh.clone());
        }
    }
    // If the only Chinese label comes from the system display name, keep it under zh.
    if let Some(ref sys) = system_name {
        if text_contains_cjk(sys) && name.as_deref() != Some(sys.as_str()) {
            name_i18n
                .entry("zh".to_string())
                .or_insert_with(|| sys.clone());
        }
    }
    if let Some(ref en) = en_name {
        if name.as_deref() != Some(en.as_str()) {
            name_i18n.insert("en".to_string(), en.clone());
        }
    }

    let mut aliases = Vec::new();
    // Human-readable name variants only — never bundle ids (avoid "com"/"microsoft" noise).
    for alias in [
        plist_display_name,
        plist_bundle_name,
        en_name,
        zh_name.clone(),
        system_name,
    ] {
        let Some(alias) = alias else {
            continue;
        };
        if name.as_deref() == Some(alias.as_str()) {
            continue;
        }
        if name_i18n.values().any(|value| value == &alias) {
            continue;
        }
        if !aliases.iter().any(|item| item == &alias) {
            aliases.push(alias);
        }
    }
    let name_i18n = (!name_i18n.is_empty()).then_some(name_i18n);
    (bundle_id, name, name_i18n, aliases)
}

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct AppIconSize {
    width: f64,
    height: f64,
}

#[cfg(target_os = "macos")]
unsafe impl objc2::encode::Encode for AppIconSize {
    const ENCODING: objc2::encode::Encoding =
        objc2::encode::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}

#[cfg(target_os = "macos")]
pub(crate) fn read_macos_app_icon_png(app_path: &Path) -> Option<Vec<u8>> {
    if !app_path.exists() {
        return None;
    }

    const TARGET_PX: isize = 64;
    const TARGET_PT: f64 = 64.0;
    let path = CString::new(app_path.to_string_lossy().as_bytes()).ok()?;
    crate::telemetry::catch_objc_exception("app-icon", || {
    objc2::rc::autoreleasepool(|_| unsafe {
        let ns_string_cls = objc2::runtime::AnyClass::get(c"NSString")?;
        let ns_path: *mut objc2::runtime::AnyObject =
            objc2::msg_send![ns_string_cls, stringWithUTF8String: path.as_ptr()];
        if ns_path.is_null() {
            return None;
        }

        let workspace_cls = objc2::runtime::AnyClass::get(c"NSWorkspace")?;
        let workspace: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace_cls, sharedWorkspace];
        if workspace.is_null() {
            return None;
        }

        let image: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace, iconForFile: ns_path];
        if image.is_null() {
            return None;
        }

        // Render into a fixed 64x64 (32pt@2x) bitmap instead of encoding the
        // raw full-resolution multi-megabyte TIFF representation.
        let bitmap_cls = objc2::runtime::AnyClass::get(c"NSBitmapImageRep")?;
        let color_space = nsstring_utf8("NSCalibratedRGBColorSpace")?;
        let bitmap: *mut objc2::runtime::AnyObject = objc2::msg_send![bitmap_cls, alloc];
        if bitmap.is_null() {
            return None;
        }
        let bitmap: *mut objc2::runtime::AnyObject = objc2::msg_send![
            bitmap,
            initWithBitmapDataPlanes: std::ptr::null_mut::<*mut u8>(),
            pixelsWide: TARGET_PX,
            pixelsHigh: TARGET_PX,
            bitsPerSample: 8isize,
            samplesPerPixel: 4isize,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: color_space,
            bytesPerRow: 0isize,
            bitsPerPixel: 0isize
        ];
        if bitmap.is_null() {
            return None;
        }
        let bitmap: *mut objc2::runtime::AnyObject = objc2::msg_send![bitmap, autorelease];
        let _: () = objc2::msg_send![
            bitmap,
            setSize: AppIconSize {
                width: TARGET_PT,
                height: TARGET_PT,
            }
        ];

        let ctx_cls = objc2::runtime::AnyClass::get(c"NSGraphicsContext")?;
        let ctx: *mut objc2::runtime::AnyObject =
            objc2::msg_send![ctx_cls, graphicsContextWithBitmapImageRep: bitmap];
        if ctx.is_null() {
            return None;
        }
        let _: () = objc2::msg_send![ctx_cls, saveGraphicsState];
        let draw_result = crate::telemetry::catch_objc_exception("app-icon.draw", || {
            let _: () = objc2::msg_send![ctx_cls, setCurrentContext: ctx];
            // NSImageInterpolationHigh = 3
            let _: () = objc2::msg_send![ctx, setImageInterpolation: 3usize];
            let dest_rect = LauncherFrame {
                origin: [0.0, 0.0],
                size: [TARGET_PT, TARGET_PT],
            };
            let zero_rect = LauncherFrame {
                origin: [0.0, 0.0],
                size: [0.0, 0.0],
            };
            // NSCompositingOperationCopy = 1
            let _: () = objc2::msg_send![
                image,
                drawInRect: dest_rect,
                fromRect: zero_rect,
                operation: 1usize,
                fraction: 1.0f64
            ];
            let _: () = objc2::msg_send![ctx, flushGraphics];
        });
        let _: () = objc2::msg_send![ctx_cls, restoreGraphicsState];
        draw_result.ok()?;

        let dict_cls = objc2::runtime::AnyClass::get(c"NSDictionary")?;
        let properties: *mut objc2::runtime::AnyObject = objc2::msg_send![dict_cls, dictionary];
        let png_data: *mut objc2::runtime::AnyObject =
            objc2::msg_send![bitmap, representationUsingType: 4usize, properties: properties];
        if png_data.is_null() {
            return None;
        }

        let len: usize = objc2::msg_send![png_data, length];
        let bytes: *const u8 = objc2::msg_send![png_data, bytes];
        if bytes.is_null() || len == 0 {
            return None;
        }
        Some(std::slice::from_raw_parts(bytes, len).to_vec())
    })
    }).ok().flatten()
}

#[cfg(target_os = "macos")]
pub(crate) fn extract_app_icon(entry: &InstalledAppEntry) -> Option<DiscoveredAppIcon> {
    let display_path = entry.display_path.as_ref()?;
    let bytes = read_macos_app_icon_png(Path::new(display_path))?;
    Some(DiscoveredAppIcon {
        hash: stable_hash_bytes(&bytes),
        bytes,
        content_type: "image/png".to_string(),
    })
}

#[cfg(target_os = "macos")]
fn system_open_app_target(target: &str) -> Result<(), String> {
    // Wait for `open` so a missing/stale path fails the launcher item instead of
    // looking like a successful click that did nothing.
    let status = std::process::Command::new("open")
        .arg(target)
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "Failed to open application (exit {})",
            status.code().unwrap_or(-1)
        ))
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_app_discovery_roots() -> Vec<PathBuf> {
    let mut roots = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/Applications/Utilities"),
        PathBuf::from("/Applications/Setapp"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Some(home) = dirs_next_home() {
        roots.push(home.join("Applications"));
        roots.push(home.join("Applications").join("Chrome Apps.localized"));
        roots.push(home.join("Applications").join("Edge Apps.localized"));
    }
    roots
}

#[cfg(target_os = "macos")]
fn collect_macos_app_entry(path: &Path) -> Option<InstalledAppEntry> {
    if path.extension().and_then(|ext| ext.to_str()) != Some("app") {
        return None;
    }
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let canonical_str = canonical.to_string_lossy().to_string();
    let (bundle_id, bundle_name, name_i18n, aliases) = read_macos_bundle_metadata(&canonical);
    let app_id = bundle_id
        .map(|id| format!("macos:bundle:{}", id))
        .unwrap_or_else(|| format!("macos:path:{}", stable_hash(&canonical_str)));
    let name = bundle_name.or_else(|| app_name_from_path(&canonical))?;
    Some(InstalledAppEntry {
        app_id,
        name,
        name_i18n,
        aliases,
        platform: "macos".to_string(),
        source: "applications".to_string(),
        display_path: Some(canonical_str.clone()),
        installed_at: installed_at_from_path(&canonical),
        launch_target: canonical_str,
    })
}

#[cfg(target_os = "macos")]
fn discover_platform_apps() -> Vec<InstalledAppEntry> {
    let roots = macos_app_discovery_roots();

    let mut apps = Vec::new();
    for root in roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            if let Some(app) = collect_macos_app_entry(&entry.path()) {
                apps.push(app);
            }
        }
    }
    let finder = PathBuf::from("/System/Library/CoreServices/Finder.app");
    if finder.exists() {
        if let Some(app) = collect_macos_app_entry(&finder) {
            apps.push(app);
        }
    }
    dedupe_installed_apps(apps)
}

pub(crate) fn dedupe_installed_apps(apps: Vec<InstalledAppEntry>) -> Vec<InstalledAppEntry> {
    let mut groups = InstalledAppDedupeGroups::default();
    for app in apps {
        insert_installed_app(&mut groups, app);
    }
    let mut result: Vec<InstalledAppEntry> = groups.by_id.into_values().collect();
    result.sort_by_key(|a| a.name.to_lowercase());
    result
}

#[tauri::command]
pub async fn discover_installed_apps(
    window: tauri::WebviewWindow,
) -> Result<Vec<DiscoveredApp>, String> {
    require_host_window(&window)?;
    run_blocking(discover_installed_apps_blocking).await
}

fn discover_installed_apps_blocking() -> Result<Vec<DiscoveredApp>, String> {
    let apps = discover_platform_apps();
    if let Ok(mut targets) = installed_app_targets().lock() {
        targets.clear();
        for app in &apps {
            targets.insert(app.app_id.clone(), app.launch_target.clone());
        }
    }
    Ok(apps.iter().map(installed_app_from_entry).collect())
}

fn installed_app_target(app_id: &str) -> Result<String, String> {
    let cached_target = installed_app_targets()
        .lock()
        .ok()
        .and_then(|targets| targets.get(app_id).cloned())
        // An uninstalled or moved app leaves a stale path behind: rediscover instead of failing.
        .filter(|target| {
            let path = Path::new(target);
            !path.is_absolute() || path.exists()
        });
    let target = if let Some(target) = cached_target {
        target
    } else {
        let apps = discover_platform_apps();
        let target = apps
            .iter()
            .find(|app| app.app_id == app_id)
            .map(|app| app.launch_target.clone())
            .ok_or_else(|| "Application is no longer available".to_string())?;
        if let Ok(mut targets) = installed_app_targets().lock() {
            for app in &apps {
                targets.insert(app.app_id.clone(), app.launch_target.clone());
            }
        }
        target
    };
    Ok(target)
}

fn launch_installed_app_blocking(app_id: &str) -> Result<(), String> {
    let target = installed_app_target(app_id)?;
    system_open_app_target(&target)?;
    // Same as focus_desktop_window: hide_launcher must not restore the prior app.
    clear_previous_foreground_app();
    Ok(())
}

#[tauri::command]
pub async fn launch_installed_app(
    window: tauri::WebviewWindow,
    app_id: String,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || launch_installed_app_blocking(&app_id)).await
}

/// Tinycast-style per-app hotkey: if the app is already frontmost, hide it;
/// otherwise launch/activate. Returns `"hidden" | "launched"`.
fn toggle_installed_app_blocking(app: &tauri::AppHandle, app_id: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(bundle_id) = macos_bundle_id_from_app_id(app_id) {
            let hidden = run_on_main_thread_sync(app, move || {
                macos_frontmost_bundle_id()
                    .as_deref()
                    .is_some_and(|front| front.eq_ignore_ascii_case(&bundle_id))
                    && macos_hide_frontmost_app()
            })
            .unwrap_or(false);
            if hidden {
                clear_previous_foreground_app();
                return Ok("hidden".into());
            }
        }
    }
    launch_installed_app_blocking(app_id)?;
    Ok("launched".into())
}

#[tauri::command]
pub async fn toggle_installed_app(
    window: tauri::WebviewWindow,
    app_id: String,
) -> Result<String, String> {
    require_launcher_window(&window)?;
    let app = window.app_handle().clone();
    run_blocking(move || toggle_installed_app_blocking(&app, &app_id)).await
}

#[cfg(target_os = "macos")]
fn macos_bundle_id_from_app_id(app_id: &str) -> Option<String> {
    const PREFIX: &str = "macos:bundle:";
    app_id
        .strip_prefix(PREFIX)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_frontmost_bundle_id() -> Option<String> {
    objc2::rc::autoreleasepool(|_| unsafe {
        let workspace_cls = objc2::runtime::AnyClass::get(c"NSWorkspace")?;
        let workspace: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace_cls, sharedWorkspace];
        if workspace.is_null() {
            return None;
        }
        let front: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace, frontmostApplication];
        if front.is_null() {
            return None;
        }
        let bundle: *mut objc2::runtime::AnyObject = objc2::msg_send![front, bundleIdentifier];
        if bundle.is_null() {
            return None;
        }
        let utf8: *const std::ffi::c_char = objc2::msg_send![bundle, UTF8String];
        if utf8.is_null() {
            return None;
        }
        Some(std::ffi::CStr::from_ptr(utf8).to_string_lossy().into_owned())
    })
}

#[cfg(target_os = "macos")]
fn macos_hide_frontmost_app() -> bool {
    objc2::rc::autoreleasepool(|_| unsafe {
        let workspace_cls = match objc2::runtime::AnyClass::get(c"NSWorkspace") {
            Some(cls) => cls,
            None => return false,
        };
        let workspace: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace_cls, sharedWorkspace];
        if workspace.is_null() {
            return false;
        }
        let front: *mut objc2::runtime::AnyObject =
            objc2::msg_send![workspace, frontmostApplication];
        if front.is_null() {
            return false;
        }
        let ok: bool = objc2::msg_send![front, hide];
        ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_icon_cache_writes_atomically_and_evicts_oldest_by_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let base_time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);

        for (index, name) in ["a.png", "b.png", "c.png", "d.png"].iter().enumerate() {
            let path = dir.path().join(name);
            fs::write(&path, [index as u8; 4]).unwrap();
            let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_modified(base_time + Duration::from_secs(index as u64 * 10))
                .unwrap();
        }
        // Unrelated temp file must not be evicted or counted as a png cache entry.
        let non_png = dir.path().join(".tmp-in-flight");
        fs::write(&non_png, b"tmp").unwrap();

        let newest = dir.path().join("e.png");
        write_app_icon_cache_file(&newest, b"png-bytes", 3).unwrap();

        assert!(newest.exists());
        assert_eq!(fs::read(&newest).unwrap(), b"png-bytes");
        assert!(non_png.exists());
        assert!(!dir.path().join("a.png").exists(), "oldest entry should be evicted");
        assert!(!dir.path().join("b.png").exists(), "second-oldest entry should be evicted");
        assert!(dir.path().join("c.png").exists());
        assert!(dir.path().join("d.png").exists());
        assert_eq!(APP_ICON_CACHE_MAX_FILES, 300);
    }
}
