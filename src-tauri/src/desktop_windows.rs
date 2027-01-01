//! Desktop window enumeration, native AXUIElement title enrichment,
//! AXUIElement raise/close actions, and TTL-bounded PID-to-appId cache.

#[cfg(target_os = "macos")]
use crate::app_discovery::{installed_app_targets, parse_plist_string, read_info_plist_xml};
#[cfg(target_os = "macos")]
use crate::clear_previous_foreground_app;
use crate::ipc_guard::{reject_toast_hud, require_host_window};
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_sync;
use crate::telemetry::run_blocking;
#[cfg(target_os = "macos")]
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use tauri::Manager;

#[derive(Clone, serde::Serialize)]
pub struct DesktopWindow {
    pub id: String,
    #[serde(rename = "appName")]
    pub app_name: String,
    pub title: String,
    pub pid: u32,
    /// Installed-app id for `app-icon:` when resolvable (bundle / path hash).
    #[serde(rename = "appId", skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    /// CG global bounds (points) for precise AX raise when titles collide/empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

/// Cap AX enrich batch size so offline enrichment stays bounded.
const AX_TITLE_ENRICH_MAX_PIDS: usize = 28;
#[cfg(target_os = "macos")]
const PID_APP_ID_CACHE_MAX_ENTRIES: usize = 2048;
#[cfg(target_os = "macos")]
const PID_APP_ID_CACHE_TTL: Duration = Duration::from_secs(30);

/// PID → (app_id, cached_at) cache with TTL to guard against PID reuse.
#[cfg(target_os = "macos")]
static PID_APP_ID_CACHE: OnceLock<Mutex<HashMap<u32, (String, Instant)>>> = OnceLock::new();

#[cfg(target_os = "macos")]
fn pid_app_id_cache() -> &'static Mutex<HashMap<u32, (String, Instant)>> {
    PID_APP_ID_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Thread-safe process path via libproc.
/// **Never call AppKit (NSRunningApplication / NSFileManager) from Tauri command threads** —
/// that was crashing the process on first Global Launcher open.
#[cfg(target_os = "macos")]
fn process_executable_path(pid: u32) -> Option<PathBuf> {
    crate::macos_ffi::proc_pidpath_string(pid).map(PathBuf::from)
}

#[cfg(target_os = "macos")]
fn find_app_bundle_path(path: &Path) -> Option<PathBuf> {
    if path.extension().and_then(|e| e.to_str()) == Some("app") {
        return Some(path.to_path_buf());
    }
    path.ancestors()
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .map(|p| p.to_path_buf())
}

/// Register path in icon target map and return a stable app id.
/// **Plist-only** (no AppKit) so it is safe off the main thread.
#[cfg(target_os = "macos")]
fn app_id_for_bundle_path(path: &Path) -> String {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let canonical_str = canonical.to_string_lossy().to_string();
    let info = canonical.join("Contents").join("Info.plist");
    let raw = read_info_plist_xml(&info);
    let bundle_id = parse_plist_string(&raw, "CFBundleIdentifier");
    let app_id = bundle_id
        .map(|id| format!("macos:bundle:{id}"))
        .unwrap_or_else(|| format!("macos:path:{}", crate::app_discovery::stable_hash(&canonical_str)));
    let mut targets = installed_app_targets()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    targets.insert(app_id.clone(), canonical_str);
    app_id
}

#[cfg(target_os = "macos")]
pub(crate) fn app_id_for_pid(pid: u32) -> Option<String> {
    let now = Instant::now();
    {
        let cache = pid_app_id_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((hit, cached_at)) = cache.get(&pid) {
            if now.duration_since(*cached_at) < PID_APP_ID_CACHE_TTL {
                return Some(hit.clone());
            }
        }
    }
    let resolved = (|| {
        let exe = process_executable_path(pid)?;
        let bundle = find_app_bundle_path(&exe)?;
        Some(app_id_for_bundle_path(&bundle))
    })();
    if let Some(ref app_id) = resolved {
        let mut cache = pid_app_id_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if cache.len() >= PID_APP_ID_CACHE_MAX_ENTRIES {
            cache.retain(|_, (_, cached_at)| now.duration_since(*cached_at) < PID_APP_ID_CACHE_TTL);
            if cache.len() >= PID_APP_ID_CACHE_MAX_ENTRIES {
                cache.clear();
            }
        }
        cache.insert(pid, (app_id.clone(), now));
    }
    resolved
}

#[cfg(target_os = "macos")]
struct AxTitleLookup {
    by_cg_id: HashMap<u32, String>,
    by_pid: HashMap<u32, Vec<String>>,
}

/// Native AXUIElement title lookup (replaces `osascript` + `System Events`, avoiding
/// Automation TCC prompts and 20ms subprocess polling).
#[cfg(target_os = "macos")]
fn ax_window_titles_for_pids_native(pids: &[u32]) -> AxTitleLookup {
    use crate::macos_ffi::{
        AXUIElementCopyAttributeValue, AXUIElementCreateApplication, AXUIElementGetTypeID,
        AXUIElementRef, AXUIElementSetMessagingTimeout, AX_SUCCESS,
    };
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::string::CFString;

    let mut out = AxTitleLookup {
        by_cg_id: HashMap::new(),
        by_pid: HashMap::new(),
    };
    if pids.is_empty() || !crate::ax_is_trusted(false) {
        return out;
    }
    let windows_attr = CFString::new("AXWindows");
    let title_attr = CFString::new("AXTitle");
    let ax_type_id = unsafe { AXUIElementGetTypeID() };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(800);

    for &pid in pids {
        if std::time::Instant::now() >= deadline {
            break;
        }
        unsafe {
            let app = AXUIElementCreateApplication(pid as i32);
            if app.is_null() {
                continue;
            }
            let _app_guard = CFType::wrap_under_create_rule(app as CFTypeRef);
            // Short timeout so a hung/modal app cannot stall enrichment.
            let _ = AXUIElementSetMessagingTimeout(app, 0.35);

            let mut raw_windows: CFTypeRef = std::ptr::null();
            let err = AXUIElementCopyAttributeValue(
                app,
                windows_attr.as_concrete_TypeRef(),
                &mut raw_windows,
            );
            if err != AX_SUCCESS || raw_windows.is_null() {
                continue;
            }
            let windows_cf = CFType::wrap_under_create_rule(raw_windows);
            let Some(windows_array) = windows_cf.downcast::<CFArray>() else {
                continue;
            };
            let mut names = Vec::new();
            for value in windows_array.get_all_values() {
                if std::time::Instant::now() >= deadline {
                    break;
                }
                if value.is_null() || core_foundation::base::CFGetTypeID(value) != ax_type_id {
                    continue;
                }
                let win_ref = value as AXUIElementRef;
                let _ = AXUIElementSetMessagingTimeout(win_ref, 0.35);
                let mut raw_title: CFTypeRef = std::ptr::null();
                let title_err = AXUIElementCopyAttributeValue(
                    win_ref,
                    title_attr.as_concrete_TypeRef(),
                    &mut raw_title,
                );
                if title_err != AX_SUCCESS || raw_title.is_null() {
                    continue;
                }
                let title_cf = CFType::wrap_under_create_rule(raw_title);
                let Some(title_str) = title_cf.downcast::<CFString>() else {
                    continue;
                };
                let title = title_str.to_string().trim().to_string();
                if title.is_empty() {
                    continue;
                }
                if let Some(cg_id) = cached_ax_window_cg_id(win_ref) {
                    out.by_cg_id.insert(cg_id, title);
                } else {
                    names.push(title);
                }
            }
            if !names.is_empty() {
                out.by_pid.insert(pid, names);
            }
        }
    }
    out
}

/// Apply AX titles onto windows that still have empty CG titles (preferring exact CGWindowID match).
#[cfg(target_os = "macos")]
fn apply_ax_titles_to_windows(windows: &mut [DesktopWindow], lookup: &AxTitleLookup) {
    let mut ax_index: HashMap<u32, usize> = HashMap::new();
    for w in windows.iter_mut() {
        if !w.title.trim().is_empty() {
            continue;
        }
        if let Ok(cg_id) = w.id.parse::<u32>() {
            if let Some(exact) = lookup.by_cg_id.get(&cg_id) {
                w.title = exact.clone();
                continue;
            }
        }
        if let Some(names) = lookup.by_pid.get(&w.pid) {
            let idx = ax_index.entry(w.pid).or_insert(0);
            if *idx < names.len() {
                w.title = names[*idx].clone();
                *idx += 1;
            }
        }
    }
}

/// Fast dedupe for switch UX.
///
/// macOS often leaves `kCGWindowName` empty without Screen Recording. Keep the
/// row with a **stable** app-name label (not "窗口 N" placeholders that later
/// flash to a real title). Real titles from CG/AX win when present.
#[cfg(target_os = "macos")]
fn dedupe_desktop_windows_fast(windows: Vec<DesktopWindow>) -> Vec<DesktopWindow> {
    use std::collections::{HashMap, HashSet};
    let mut seen_key: HashSet<String> = HashSet::new();
    let mut titled_pids: HashSet<u32> = HashSet::new();
    for w in &windows {
        if !w.title.trim().is_empty() {
            titled_pids.insert(w.pid);
        }
    }
    let mut out = Vec::new();
    let mut empty_index_by_app: HashMap<String, usize> = HashMap::new();
    for mut w in windows {
        let title_trim = w.title.trim().to_string();
        if title_trim.is_empty() {
            // Same pid already has a real title → skip empty shell.
            if titled_pids.contains(&w.pid) {
                continue;
            }
            // Stable label: app name (+ ordinal only when multiple untitled of same app).
            // Avoid "窗口 N" which later morphs into document titles (jarring UX).
            let n = empty_index_by_app.entry(w.app_name.clone()).or_insert(0);
            *n += 1;
            w.title = if *n == 1 {
                w.app_name.clone()
            } else {
                format!("{} ({})", w.app_name, *n)
            };
        } else {
            let key = format!(
                "{}||{}",
                w.app_name.to_lowercase(),
                title_trim.to_lowercase()
            );
            if !seen_key.insert(key) {
                continue;
            }
        }
        out.push(w);
    }
    out
}

/// CG list + app icons. AX titles stay on the enrich path.
#[cfg(target_os = "macos")]
fn list_macos_desktop_windows(_query: Option<&str>) -> Result<Vec<DesktopWindow>, String> {
    let mut raw = list_macos_desktop_windows_raw()?;
    // Resolve app_id once per pid (pid cache) so every window row can use app-icon:.
    let mut pid_to_app: HashMap<u32, Option<String>> = HashMap::new();
    for w in &mut raw {
        let app_id = pid_to_app
            .entry(w.pid)
            .or_insert_with(|| app_id_for_pid(w.pid));
        w.app_id = app_id.clone();
    }
    Ok(dedupe_desktop_windows_fast(raw))
}

/// Offline path: CG + one batched AX enrich for empty titles (Mission Control-like names).
/// Must NOT be called on the typing hot path.
#[cfg(target_os = "macos")]
fn list_macos_desktop_windows_enriched() -> Result<Vec<DesktopWindow>, String> {
    use std::collections::HashSet;
    let mut raw = list_macos_desktop_windows_raw()?;
    for w in &mut raw {
        if w.app_id.is_none() {
            w.app_id = app_id_for_pid(w.pid);
        }
    }
    let mut pids_needing: Vec<u32> = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    for w in &raw {
        if w.title.trim().is_empty() && seen.insert(w.pid) {
            pids_needing.push(w.pid);
            if pids_needing.len() >= AX_TITLE_ENRICH_MAX_PIDS {
                break;
            }
        }
    }
    if !pids_needing.is_empty() {
        let titles = ax_window_titles_for_pids_native(&pids_needing);
        apply_ax_titles_to_windows(&mut raw, &titles);
    }
    Ok(dedupe_desktop_windows_fast(raw))
}

/// CG-only list without enrich.
#[cfg(target_os = "macos")]
fn list_macos_desktop_windows_raw() -> Result<Vec<DesktopWindow>, String> {
    use core_foundation::base::{CFType, TCFType, ToVoid};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use core_graphics::display::CGWindowListCopyWindowInfo;
    use core_graphics::window::{kCGNullWindowID, kCGWindowListExcludeDesktopElements};
    use std::os::raw::c_void;

    fn dict_string(dict: &CFDictionary, key: &str) -> Option<String> {
        let cf_key = CFString::new(key);
        let value_ptr = *dict.find(cf_key.to_void())?;
        if value_ptr.is_null() {
            return None;
        }
        let cftype = unsafe { CFType::wrap_under_get_rule(value_ptr as *const c_void) };
        cftype.downcast::<CFString>().map(|s| s.to_string())
    }

    fn dict_i64(dict: &CFDictionary, key: &str) -> Option<i64> {
        let cf_key = CFString::new(key);
        let value_ptr = *dict.find(cf_key.to_void())?;
        if value_ptr.is_null() {
            return None;
        }
        let cftype = unsafe { CFType::wrap_under_get_rule(value_ptr as *const c_void) };
        cftype.downcast::<CFNumber>().and_then(|n| n.to_i64())
    }

    fn dict_f64(dict: &CFDictionary, key: &str) -> Option<f64> {
        let cf_key = CFString::new(key);
        let value_ptr = *dict.find(cf_key.to_void())?;
        if value_ptr.is_null() {
            return None;
        }
        let cftype = unsafe { CFType::wrap_under_get_rule(value_ptr as *const c_void) };
        let num = cftype.downcast::<CFNumber>()?;
        num.to_f64()
            .or_else(|| num.to_i64().map(|v| v as f64))
    }

    /// Real user windows have a positive CG bounds; helpers often report 0×0.
    fn window_bounds_size(dict: &CFDictionary) -> Option<(f64, f64)> {
        let (_x, _y, w, h) = window_bounds_rect(dict)?;
        Some((w, h))
    }

    fn window_bounds_rect(dict: &CFDictionary) -> Option<(f64, f64, f64, f64)> {
        let cf_key = CFString::new("kCGWindowBounds");
        let value_ptr = *dict.find(cf_key.to_void())?;
        if value_ptr.is_null() {
            return None;
        }
        let cftype = unsafe { CFType::wrap_under_get_rule(value_ptr as *const c_void) };
        let bounds: CFDictionary = cftype.downcast::<CFDictionary>()?;
        let x = dict_f64(&bounds, "X").unwrap_or(0.0);
        let y = dict_f64(&bounds, "Y").unwrap_or(0.0);
        let w = dict_f64(&bounds, "Width")?;
        let h = dict_f64(&bounds, "Height")?;
        Some((x, y, w, h))
    }

    // Include off-screen windows (minimized and other Spaces) while filtering out
    // desktop elements, overlays (layer != 0), zero-size helpers, and transparent shells.
    let options = kCGWindowListExcludeDesktopElements;
    let array_ref = unsafe { CGWindowListCopyWindowInfo(options, kCGNullWindowID) };
    if array_ref.is_null() {
        return Ok(Vec::new());
    }
    let array: core_foundation::array::CFArray =
        unsafe { TCFType::wrap_under_create_rule(array_ref) };
    let self_pid = std::process::id();
    let mut windows = Vec::new();
    for raw in array.get_all_values() {
        if raw.is_null() {
            continue;
        }
        let dict: CFDictionary = unsafe {
            CFDictionary::wrap_under_get_rule(raw as core_foundation::dictionary::CFDictionaryRef)
        };
        let layer = dict_i64(&dict, "kCGWindowLayer").unwrap_or(-1);
        // Normal app windows are layer 0; skip overlays / menubar / dock helpers.
        if layer != 0 {
            continue;
        }
        let owner = dict_string(&dict, "kCGWindowOwnerName").unwrap_or_default();
        let title = dict_string(&dict, "kCGWindowName").unwrap_or_default();
        if owner.trim().is_empty() && title.trim().is_empty() {
            continue;
        }
        if title.trim().is_empty() && owner.eq_ignore_ascii_case("Window Server") {
            continue;
        }
        let pid = match dict_i64(&dict, "kCGWindowOwnerPID") {
            Some(value) if value > 0 => value as u32,
            _ => continue,
        };
        // Never list our own process (launcher / app chrome is not a switch target).
        if pid == self_pid {
            continue;
        }
        // Drop zero-size / invisible shells that look like "process without a window".
        if let Some((w, h)) = window_bounds_size(&dict) {
            if w < 2.0 || h < 2.0 {
                continue;
            }
        } else {
            // No bounds → not a real user window for switch UX.
            continue;
        }
        // Alpha 0 = fully transparent non-window (rare but noisy).
        if let Some(alpha) = dict_i64(&dict, "kCGWindowAlpha") {
            if alpha == 0 {
                continue;
            }
        }
        let number = match dict_i64(&dict, "kCGWindowNumber") {
            Some(value) if value > 0 => value as u32,
            _ => continue,
        };
        let app_name = if owner.trim().is_empty() {
            "Unknown".to_string()
        } else {
            owner
        };
        let (x, y, width, height) = window_bounds_rect(&dict).unwrap_or((0.0, 0.0, 0.0, 0.0));
        windows.push(DesktopWindow {
            id: number.to_string(),
            app_name,
            title,
            pid,
            app_id: None,
            x: Some(x),
            y: Some(y),
            width: Some(width),
            height: Some(height),
        });
    }
    Ok(windows)
}

/// Capability routing only: never enumerates desktop windows.
#[tauri::command]
pub fn get_desktop_window_platform(window: tauri::WebviewWindow) -> &'static str {
    if reject_toast_hud(&window).is_err() {
        return "unsupported";
    }
    if cfg!(target_os = "macos") {
        "macos"
    } else {
        "unsupported"
    }
}

#[tauri::command]
pub async fn list_desktop_windows(
    window: tauri::WebviewWindow,
    query: Option<String>,
) -> Result<Vec<DesktopWindow>, String> {
    require_host_window(&window)?;
    run_blocking(move || {
        let q = query.as_deref().map(str::trim).filter(|s| !s.is_empty());
        // Hot path always CG-only (query is filtered client-side).
        // catch_unwind: never let a list panic take down the whole app on first open.
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            list_macos_desktop_windows(q)
        })) {
            Ok(result) => result,
            Err(_) => Err("list_desktop_windows panicked".to_string()),
        }
    })
    .await
}

/// Offline / open-path enrich: CG + batched Accessibility titles. Do not call per keystroke.
#[tauri::command]
pub async fn list_desktop_windows_enriched(
    window: tauri::WebviewWindow,
) -> Result<Vec<DesktopWindow>, String> {
    require_host_window(&window)?;
    run_blocking(list_desktop_windows_enriched_blocking).await
}

fn list_desktop_windows_enriched_blocking() -> Result<Vec<DesktopWindow>, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(list_macos_desktop_windows_enriched)) {
        Ok(result) => result,
        Err(_) => Err("list_desktop_windows_enriched panicked".to_string()),
    }
}

fn find_desktop_window_in(windows: Vec<DesktopWindow>, id: &str) -> Result<DesktopWindow, String> {
    windows
        .into_iter()
        .find(|window| window.id == id)
        .ok_or_else(|| "Window is no longer available".to_string())
}

fn find_desktop_window(id: &str) -> Result<DesktopWindow, String> {
    // Focus/close path: resolve directly from raw CG windows by stable kCGWindowNumber id.
    // Never run un-enriched title dedupe here — list_desktop_windows_enriched() dedupes
    // after AX title enrichment, so CG-only dedupe drops live multi-window entries whose
    // kCGWindowName is empty or identical across windows.
    find_desktop_window_in(list_macos_desktop_windows_raw()?, id)
}

/// Raise one CG window via the Accessibility C API and report which match path
/// worked. System Events title/position matching proved unreliable for
/// multi-window apps (empty or duplicate titles raise the wrong window), so the
/// target AXWindow is resolved by CGWindowNumber via the private-but-stable
/// `_AXUIElementGetWindow` bridge (same as AltTab / yabai), with CG-bounds
/// matching as the public-API fallback.
#[cfg(target_os = "macos")]
fn ax_raise_window(
    pid: u32,
    target_cg_id: u32,
    cg_bounds: Option<(f64, f64, f64, f64)>,
) -> Result<&'static str, String> {
    ax_window_action(pid, target_cg_id, cg_bounds, false)
}

/// Presses the close button of the exact CG window (never matched by title).
#[cfg(target_os = "macos")]
fn ax_close_window(
    pid: u32,
    target_cg_id: u32,
    cg_bounds: Option<(f64, f64, f64, f64)>,
) -> Result<&'static str, String> {
    ax_window_action(pid, target_cg_id, cg_bounds, true)
}

#[cfg(target_os = "macos")]
unsafe fn cached_ax_window_cg_id(window: *mut std::os::raw::c_void) -> Option<u32> {
    use std::os::raw::c_void;
    type AxGetWindowFn = unsafe extern "C" fn(*mut c_void, *mut u32) -> i32;
    static FN_PTR: OnceLock<Option<AxGetWindowFn>> = OnceLock::new();
    let get_window = (*FN_PTR.get_or_init(|| {
        let sym = libc::dlsym(libc::RTLD_DEFAULT, c"_AXUIElementGetWindow".as_ptr());
        if sym.is_null() {
            None
        } else {
            Some(std::mem::transmute::<*mut c_void, AxGetWindowFn>(sym))
        }
    }))?;
    let mut id: u32 = 0;
    if get_window(window, &mut id) == 0 && id != 0 {
        Some(id)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn ax_window_action(
    pid: u32,
    target_cg_id: u32,
    cg_bounds: Option<(f64, f64, f64, f64)>,
    close: bool,
) -> Result<&'static str, String> {
    use crate::macos_ffi::{
        AXError, AXUIElementCopyAttributeValue, AXUIElementCreateApplication, AXUIElementGetTypeID,
        AXUIElementPerformAction, AXUIElementRef, AXUIElementSetAttributeValue,
        AXUIElementSetMessagingTimeout, AXValueGetValue, AX_SUCCESS, AX_VALUE_TYPE_CGPOINT,
        AX_VALUE_TYPE_CGSIZE,
    };
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFGetTypeID, CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::string::CFString;
    use core_graphics::geometry::{CGPoint, CGSize};
    use std::os::raw::c_void;

    // CG bounds and AXPosition/AXSize are both top-left global coordinates, so a
    // real match is exact; tolerances only absorb rounding.
    const BOUNDS_POS_TOLERANCE: f64 = 8.0;
    const BOUNDS_SIZE_TOLERANCE: f64 = 4.0;

    unsafe fn copy_attribute(element: AXUIElementRef, name: &str) -> Result<CFType, AXError> {
        let attr = CFString::new(name);
        let mut value: CFTypeRef = std::ptr::null();
        let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
        if err != AX_SUCCESS || value.is_null() {
            return Err(err);
        }
        Ok(CFType::wrap_under_create_rule(value))
    }

    unsafe fn ax_window_frame(window: AXUIElementRef) -> Option<(f64, f64, f64, f64)> {
        let pos_value = copy_attribute(window, "AXPosition").ok()?;
        let mut pos = CGPoint::new(0.0, 0.0);
        if !AXValueGetValue(
            pos_value.as_CFTypeRef(),
            AX_VALUE_TYPE_CGPOINT,
            &mut pos as *mut CGPoint as *mut c_void,
        ) {
            return None;
        }
        let size_value = copy_attribute(window, "AXSize").ok()?;
        let mut size = CGSize::new(0.0, 0.0);
        if !AXValueGetValue(
            size_value.as_CFTypeRef(),
            AX_VALUE_TYPE_CGSIZE,
            &mut size as *mut CGSize as *mut c_void,
        ) {
            return None;
        }
        Some((pos.x, pos.y, size.width, size.height))
    }

    unsafe {
        let app = AXUIElementCreateApplication(pid as i32);
        if app.is_null() {
            return Err(format!("AXUIElementCreateApplication failed for pid {pid}"));
        }
        let _app_guard = CFType::wrap_under_create_rule(app as CFTypeRef);
        let _ = AXUIElementSetMessagingTimeout(app, 0.5);

        let windows_value = copy_attribute(app, "AXWindows")
            .map_err(|err| format!("reading AXWindows of pid {pid} failed (AXError {err})"))?;
        let Some(windows) = windows_value.downcast::<CFArray>() else {
            return Err(format!("AXWindows of pid {pid} did not return a CFArray"));
        };
        let ax_type_id = AXUIElementGetTypeID();
        let window_refs: Vec<AXUIElementRef> = windows
            .get_all_values()
            .into_iter()
            .filter(|value| !value.is_null() && CFGetTypeID(*value) == ax_type_id)
            .map(|value| {
                let win_ref = value as AXUIElementRef;
                let _ = AXUIElementSetMessagingTimeout(win_ref, 0.5);
                win_ref
            })
            .collect();
        if window_refs.is_empty() {
            return Err(format!("pid {pid} exposes no AX windows"));
        }

        let mut matched: Option<(AXUIElementRef, &'static str)> = None;
        for &window in &window_refs {
            if cached_ax_window_cg_id(window) == Some(target_cg_id) {
                matched = Some((window, "cg-window-id"));
                break;
            }
        }
        if matched.is_none() {
            if let Some((tx, ty, tw, th)) = cg_bounds {
                let mut best: Option<(f64, AXUIElementRef)> = None;
                for &window in &window_refs {
                    let Some((x, y, w, h)) = ax_window_frame(window) else {
                        continue;
                    };
                    if (w - tw).abs() > BOUNDS_SIZE_TOLERANCE
                        || (h - th).abs() > BOUNDS_SIZE_TOLERANCE
                    {
                        continue;
                    }
                    let distance = (x - tx).abs() + (y - ty).abs();
                    if distance <= BOUNDS_POS_TOLERANCE
                        && best.is_none_or(|(b, _)| distance < b)
                    {
                        best = Some((distance, window));
                    }
                }
                matched = best.map(|(_, window)| (window, "bounds"));
            }
        }
        if matched.is_none() && !close && window_refs.len() == 1 {
            matched = Some((window_refs[0], "single-window"));
        }
        let Some((target, method)) = matched else {
            return Err(format!(
                "CG window {target_cg_id} not found among {count} AX windows of pid {pid}",
                count = window_refs.len()
            ));
        };

        if close {
            let button = copy_attribute(target, "AXCloseButton")
                .map_err(|err| format!("window has no close button (AXError {err})"))?;
            if CFGetTypeID(button.as_CFTypeRef()) != ax_type_id {
                return Err("AXCloseButton is not an AXUIElement".to_string());
            }
            let button_ref = button.as_CFTypeRef() as AXUIElementRef;
            let _ = AXUIElementSetMessagingTimeout(button_ref, 0.5);
            let press = CFString::new("AXPress");
            let press_err = AXUIElementPerformAction(button_ref, press.as_concrete_TypeRef());
            if press_err != AX_SUCCESS {
                return Err(format!("AXPress on close button failed (AXError {press_err})"));
            }
            return Ok(method);
        }

        // Unminimize before raising so minimized windows listed from off-screen CG windows restore cleanly.
        if let Ok(min_val) = copy_attribute(target, "AXMinimized") {
            if min_val.downcast::<CFBoolean>().is_some_and(bool::from) {
                let minimized_attr = CFString::new("AXMinimized");
                let _ = AXUIElementSetAttributeValue(
                    target,
                    minimized_attr.as_concrete_TypeRef(),
                    CFBoolean::false_value().as_CFTypeRef(),
                );
            }
        }

        // Make it main/focused first so the follow-up app activation lands on
        // this window, then raise it above its siblings. Main/focused writes are
        // best-effort — AXRaise is the one that must succeed.
        let main_attr = CFString::new("AXMain");
        let _ = AXUIElementSetAttributeValue(
            target,
            main_attr.as_concrete_TypeRef(),
            CFBoolean::true_value().as_CFTypeRef(),
        );
        let focused_attr = CFString::new("AXFocusedWindow");
        let _ = AXUIElementSetAttributeValue(
            app,
            focused_attr.as_concrete_TypeRef(),
            target as CFTypeRef,
        );
        let raise_action = CFString::new("AXRaise");
        let raise_err = AXUIElementPerformAction(target, raise_action.as_concrete_TypeRef());
        if raise_err != AX_SUCCESS {
            return Err(format!("AXRaise failed (AXError {raise_err})"));
        }
        Ok(method)
    }
}

/// Raise one window of a process, not just its app: multi-window apps must land
/// on the exact CG window the launcher listed. Raise errors are returned to the
/// frontend (permission vs. match failure must stay observable), but the app is
/// still activated as graceful degradation.
#[cfg(target_os = "macos")]
fn focus_macos_desktop_window(
    app: &tauri::AppHandle,
    window: &DesktopWindow,
) -> Result<(), String> {
    let raised = window
        .id
        .parse::<u32>()
        .map_err(|_| format!("invalid CG window id: {}", window.id))
        .and_then(|cg_id| {
            if !crate::ax_is_trusted(false) {
                return Err(
                    "Accessibility permission is not granted (System Settings → Privacy & Security → Accessibility)"
                        .to_string(),
                );
            }
            let bounds = match (window.x, window.y, window.width, window.height) {
                (Some(x), Some(y), Some(w), Some(h)) if w >= 2.0 && h >= 2.0 => {
                    Some((x, y, w, h))
                }
                _ => None,
            };
            ax_raise_window(window.pid, cg_id, bounds)
        });

    // AX raise happens before activation so the app comes forward with the
    // target already main; activate even on failure — "right app, maybe wrong
    // window" beats doing nothing. Dispatch NSRunningApplication to main thread.
    let pid = window.pid;
    let _ = run_on_main_thread_sync(app, move || crate::macos_panel::activate_process(pid));
    // Launcher hide path must not bounce focus back to the pre-launcher app.
    clear_previous_foreground_app();

    match raised {
        Ok(method) => {
            eprintln!(
                "[hiven] focus_desktop_window: raised window {} of {} via {}",
                window.id, window.app_name, method
            );
            Ok(())
        }
        Err(reason) => Err(format!(
            "Could not raise \"{}\" window {}: {reason}",
            window.app_name, window.id
        )),
    }
}

#[tauri::command]
pub async fn focus_desktop_window(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<(), String> {
    require_host_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        let app = window.app_handle().clone();
        run_blocking(move || {
            let desktop_window = find_desktop_window(&id)?;
            focus_macos_desktop_window(&app, &desktop_window)
        })
        .await
    }
}

#[tauri::command]
pub async fn close_desktop_window(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<(), String> {
    require_host_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        run_blocking(move || {
            let desktop_window = find_desktop_window(&id)?;
            let cg_id = desktop_window
                .id
                .parse::<u32>()
                .map_err(|_| format!("invalid CG window id: {}", desktop_window.id))?;
            if !crate::ax_is_trusted(false) {
                return Err(
                    "Accessibility permission is not granted (System Settings → Privacy & Security → Accessibility)"
                        .to_string(),
                );
            }
            let bounds = match (
                desktop_window.x,
                desktop_window.y,
                desktop_window.width,
                desktop_window.height,
            ) {
                (Some(x), Some(y), Some(w), Some(h)) if w >= 2.0 && h >= 2.0 => Some((x, y, w, h)),
                _ => None,
            };
            // Same AX lookup as focus: the window is identified by CGWindowNumber, so two windows
            // with the same title can no longer be confused.
            ax_close_window(desktop_window.pid, cg_id, bounds)
                .map(|_| ())
                .map_err(|reason| {
                    format!(
                        "Failed to close \"{}\" window {}: {reason}",
                        desktop_window.app_name, desktop_window.id
                    )
                })
        })
        .await
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    fn sample_window(id: &str, pid: u32, app: &str, title: &str) -> DesktopWindow {
        DesktopWindow {
            id: id.to_string(),
            app_name: app.to_string(),
            title: title.to_string(),
            pid,
            app_id: None,
            x: None,
            y: None,
            width: None,
            height: None,
        }
    }

    #[test]
    fn apply_ax_titles_prefers_exact_cg_window_id_before_pid_order() {
        let mut windows = vec![
            sample_window("101", 42, "Code", ""),
            sample_window("102", 42, "Code", ""),
            sample_window("103", 42, "Code", "Already Named"),
        ];
        let mut by_cg_id = HashMap::new();
        by_cg_id.insert(102, "Second Window".to_string());
        let mut by_pid = HashMap::new();
        by_pid.insert(42, vec!["Fallback First".to_string()]);
        apply_ax_titles_to_windows(&mut windows, &AxTitleLookup { by_cg_id, by_pid });
        assert_eq!(windows[0].title, "Fallback First");
        assert_eq!(windows[1].title, "Second Window");
        assert_eq!(windows[2].title, "Already Named");
    }

    #[test]
    fn dedupe_desktop_windows_drops_empty_shells_and_duplicate_titles() {
        let windows = vec![
            sample_window("1", 10, "Safari", "Docs"),
            sample_window("2", 10, "Safari", ""),
            sample_window("3", 10, "Safari", "docs"),
            sample_window("4", 20, "Notes", ""),
            sample_window("5", 20, "Notes", ""),
        ];
        let deduped = dedupe_desktop_windows_fast(windows);
        let titles: Vec<&str> = deduped.iter().map(|w| w.title.as_str()).collect();
        assert_eq!(titles, vec!["Docs", "Notes", "Notes (2)"]);
    }

    #[test]
    fn find_desktop_window_in_preserves_windows_that_un_enriched_dedupe_would_drop() {
        // Multi-window app where CG titles are empty or duplicate before AX enrichment.
        let raw = vec![
            sample_window("101", 77, "Passwords", "Searching"),
            sample_window("102", 77, "Passwords", ""),
            sample_window("103", 77, "Passwords", "Searching"),
        ];
        assert_eq!(find_desktop_window_in(raw.clone(), "102").unwrap().id, "102");
        assert_eq!(find_desktop_window_in(raw, "103").unwrap().id, "103");
    }
}
