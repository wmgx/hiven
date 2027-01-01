//! macOS foreground application menu bar discovery & execution via Accessibility (AX).
//!
//! Safety & latency invariants:
//! - Never runs on empty launcher open; only queried asynchronously when the user types.
//! - Pre-checks `AXIsProcessTrusted()` without prompting; returns `None` when untrusted.
//! - Enforces a short `AXUIElementSetMessagingTimeout(0.35s)` so a hung app never stalls workers.
//! - Verifies `CFGetTypeID` before treating any AX attribute value as an `AXUIElementRef`.
//! - Caches text-only snapshots briefly per `(pid, bundleId)`; never caches `AXUIElementRef` handles.
//! - Pressing re-resolves the live element by menu path and performs `AXPress` without activating hiven.

use crate::ipc_guard::{require_host_window, require_launcher_window};
use crate::telemetry::run_blocking;
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_async;
#[cfg(target_os = "macos")]
use tauri::Manager;
#[cfg(target_os = "macos")]
use std::collections::HashSet;
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};

const MAX_MENU_DEPTH: usize = 4;
const MAX_MENU_ITEMS: usize = 400;
#[cfg(target_os = "macos")]
const AX_MENU_TIMEOUT_SECS: f32 = 0.35;
#[cfg(target_os = "macos")]
const MENU_WALK_DEADLINE: Duration = Duration::from_millis(650);
#[cfg(target_os = "macos")]
const MENU_CACHE_TTL: Duration = Duration::from_secs(4);

// Carbon HIToolbox `AXMenuItemCmdModifiers` bitmask.
// Note: `0x08` means *no* Command key (inverted vs the other modifiers).
const MENU_MOD_SHIFT: i64 = 0x01;
const MENU_MOD_OPTION: i64 = 0x02;
const MENU_MOD_CONTROL: i64 = 0x04;
const MENU_MOD_NO_COMMAND: i64 = 0x08;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundMenuItem {
    pub title: String,
    pub path: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundMenuSnapshot {
    pub pid: u32,
    pub app_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    pub items: Vec<ForegroundMenuItem>,
}

fn should_skip_top_level_menu(title: &str, index: usize) -> bool {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return true;
    }
    if index == 0 && (trimmed == "Apple" || trimmed == "\u{F8FF}") {
        return true;
    }
    matches!(
        trimmed,
        "Apple" | "\u{F8FF}" | "Window" | "窗口" | "視窗" | "Help" | "帮助" | "輔助說明"
    )
}

fn key_symbol_from_virtual_key(virtual_key: i64) -> Option<(&'static str, bool)> {
    // Returns `(display_glyph, allowed_without_modifiers)`.
    match virtual_key {
        36 | 76 => Some(("↵", false)),
        48 => Some(("⇥", false)),
        49 => Some(("Space", false)),
        51 => Some(("⌫", false)),
        53 => Some(("⎋", false)),
        117 => Some(("⌦", false)),
        115 => Some(("↖", false)),
        119 => Some(("↘", false)),
        116 => Some(("⇞", false)),
        121 => Some(("⇟", false)),
        123 => Some(("←", false)),
        124 => Some(("→", false)),
        125 => Some(("↓", false)),
        126 => Some(("↑", false)),
        122 => Some(("F1", true)),
        120 => Some(("F2", true)),
        99 => Some(("F3", true)),
        118 => Some(("F4", true)),
        96 => Some(("F5", true)),
        97 => Some(("F6", true)),
        98 => Some(("F7", true)),
        100 => Some(("F8", true)),
        101 => Some(("F9", true)),
        109 => Some(("F10", true)),
        103 => Some(("F11", true)),
        111 => Some(("F12", true)),
        105 => Some(("F13", true)),
        107 => Some(("F14", true)),
        113 => Some(("F15", true)),
        _ => None,
    }
}

fn key_symbol_from_glyph(glyph: i64) -> Option<(&'static str, bool)> {
    // Carbon Menu Manager glyph constants (Menus.h).
    match glyph {
        2 => Some(("⇥", false)),
        4 | 11 | 12 => Some(("↵", false)),
        10 => Some(("⌦", false)),
        23 => Some(("⌫", false)),
        27 => Some(("⎋", false)),
        98 => Some(("⇞", false)),
        100 => Some(("←", false)),
        101 => Some(("→", false)),
        102 => Some(("↖", false)),
        104 => Some(("↑", false)),
        105 => Some(("↘", false)),
        106 => Some(("↓", false)),
        107 => Some(("⇟", false)),
        111 => Some(("F1", true)),
        112 => Some(("F2", true)),
        113 => Some(("F3", true)),
        114 => Some(("F4", true)),
        115 => Some(("F5", true)),
        116 => Some(("F6", true)),
        117 => Some(("F7", true)),
        118 => Some(("F8", true)),
        119 => Some(("F9", true)),
        120 => Some(("F10", true)),
        121 => Some(("F11", true)),
        122 => Some(("F12", true)),
        _ => None,
    }
}

fn format_menu_shortcut(
    cmd_char: Option<&str>,
    virtual_key: Option<i64>,
    glyph: Option<i64>,
    modifiers: Option<i64>,
) -> Option<String> {
    let mods = modifiers.unwrap_or(0);
    let has_control = (mods & MENU_MOD_CONTROL) != 0;
    let has_option = (mods & MENU_MOD_OPTION) != 0;
    let has_shift = (mods & MENU_MOD_SHIFT) != 0;
    let has_command = (mods & MENU_MOD_NO_COMMAND) == 0;
    let has_any_modifier = has_control || has_option || has_shift || has_command;

    let (key_display, allow_bare) = if let Some(raw) = cmd_char.filter(|s| !s.is_empty()) {
        match raw {
            " " => ("Space".to_string(), false),
            "\r" | "\n" => ("↵".to_string(), false),
            "\t" => ("⇥".to_string(), false),
            "\u{0008}" | "\u{007f}" => ("⌫".to_string(), false),
            "\u{001b}" => ("⎋".to_string(), false),
            other => {
                let mut chars = other.chars();
                let first = chars.next()?;
                if first.is_control() {
                    // Control code without printable glyph; fall back to virtual key / glyph below.
                    if let Some((sym, bare)) = virtual_key
                        .and_then(key_symbol_from_virtual_key)
                        .or_else(|| glyph.and_then(key_symbol_from_glyph))
                    {
                        (sym.to_string(), bare)
                    } else {
                        return None;
                    }
                } else {
                    (other.to_uppercase(), false)
                }
            }
        }
    } else if let Some((sym, bare)) = virtual_key
        .and_then(key_symbol_from_virtual_key)
        .or_else(|| glyph.and_then(key_symbol_from_glyph))
    {
        (sym.to_string(), bare)
    } else {
        return None;
    };

    if !has_any_modifier && !allow_bare {
        return None;
    }

    let mut out = String::with_capacity(8);
    if has_control {
        out.push('⌃');
    }
    if has_option {
        out.push('⌥');
    }
    if has_shift {
        out.push('⇧');
    }
    if has_command {
        out.push('⌘');
    }
    out.push_str(&key_display);
    Some(out)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use crate::macos_ffi::{
        AXUIElementCopyAttributeValue, AXUIElementCreateApplication, AXUIElementGetTypeID,
        AXUIElementPerformAction, AXUIElementRef, AXUIElementSetMessagingTimeout, AX_SUCCESS,
    };
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFGetTypeID, CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;

    struct CachedMenuSnapshot {
        snapshot: ForegroundMenuSnapshot,
        fetched_at: Instant,
    }

    static MENU_CACHE: OnceLock<Mutex<Option<CachedMenuSnapshot>>> = OnceLock::new();

    fn cache_slot() -> &'static Mutex<Option<CachedMenuSnapshot>> {
        MENU_CACHE.get_or_init(|| Mutex::new(None))
    }

    pub(super) fn clear_cache() {
        let mut slot = cache_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = None;
    }

    #[derive(Clone, Debug)]
    pub(super) struct TargetForegroundApp {
        pub pid: u32,
        pub app_name: String,
        pub bundle_id: Option<String>,
    }

    unsafe fn nsstring_to_rust(ptr: *mut objc2::runtime::AnyObject) -> Option<String> {
        let text = crate::macos_panel::nsstring_to_rust(ptr)?;
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    unsafe fn running_app_metadata(
        app: *mut objc2::runtime::AnyObject,
    ) -> Option<TargetForegroundApp> {
        if app.is_null() {
            return None;
        }
        let pid: i32 = objc2::msg_send![app, processIdentifier];
        if pid <= 0 || pid as u32 == std::process::id() {
            return None;
        }
        let name_obj: *mut objc2::runtime::AnyObject = objc2::msg_send![app, localizedName];
        let bundle_obj: *mut objc2::runtime::AnyObject = objc2::msg_send![app, bundleIdentifier];
        let app_name = nsstring_to_rust(name_obj)?;
        let bundle_id = nsstring_to_rust(bundle_obj);
        Some(TargetForegroundApp {
            pid: pid as u32,
            app_name,
            bundle_id,
        })
    }

    pub(super) fn resolve_target_foreground_app() -> Option<TargetForegroundApp> {
        objc2::rc::autoreleasepool(|_| unsafe {
            let workspace_cls = objc2::runtime::AnyClass::get(c"NSWorkspace")?;
            let workspace: *mut objc2::runtime::AnyObject =
                objc2::msg_send![workspace_cls, sharedWorkspace];
            if !workspace.is_null() {
                let frontmost: *mut objc2::runtime::AnyObject =
                    objc2::msg_send![workspace, frontmostApplication];
                if let Some(meta) = running_app_metadata(frontmost) {
                    return Some(meta);
                }
            }
            let fallback_pid = crate::last_previous_foreground_process_id()?;
            if fallback_pid == 0 || fallback_pid == std::process::id() {
                return None;
            }
            let app_cls = objc2::runtime::AnyClass::get(c"NSRunningApplication")?;
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![app_cls, runningApplicationWithProcessIdentifier: fallback_pid as i32];
            running_app_metadata(app)
        })
    }

    unsafe fn copy_attr(element: AXUIElementRef, name: &str) -> Option<CFType> {
        let attr = CFString::new(name);
        let mut value: CFTypeRef = std::ptr::null();
        let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
        if err != AX_SUCCESS || value.is_null() {
            return None;
        }
        Some(CFType::wrap_under_create_rule(value))
    }

    unsafe fn attr_string(element: AXUIElementRef, name: &str) -> Option<String> {
        copy_attr(element, name)?
            .downcast::<CFString>()
            .map(|s| s.to_string())
    }

    unsafe fn attr_bool(element: AXUIElementRef, name: &str) -> Option<bool> {
        copy_attr(element, name)?
            .downcast::<CFBoolean>()
            .map(bool::from)
    }

    unsafe fn attr_i64(element: AXUIElementRef, name: &str) -> Option<i64> {
        copy_attr(element, name)?
            .downcast::<CFNumber>()
            .and_then(|n| n.to_i64())
    }

    unsafe fn set_ax_timeout(element: AXUIElementRef) {
        if !element.is_null() {
            let _ = AXUIElementSetMessagingTimeout(element, AX_MENU_TIMEOUT_SECS);
        }
    }

    unsafe fn attr_ax_element(element: AXUIElementRef, name: &str) -> Option<CFType> {
        let value = copy_attr(element, name)?;
        if CFGetTypeID(value.as_CFTypeRef()) == AXUIElementGetTypeID() {
            set_ax_timeout(value.as_CFTypeRef() as AXUIElementRef);
            Some(value)
        } else {
            None
        }
    }

    unsafe fn attr_ax_children(element: AXUIElementRef) -> Vec<CFType> {
        let Some(raw) = copy_attr(element, "AXChildren") else {
            return Vec::new();
        };
        let Some(array) = raw.downcast::<CFArray>() else {
            return Vec::new();
        };
        let ax_type_id = AXUIElementGetTypeID();
        let mut out = Vec::with_capacity(array.len() as usize);
        for index in 0..array.len() {
            let Some(item_ref) = array.get(index) else {
                continue;
            };
            let ptr = *item_ref as CFTypeRef;
            if ptr.is_null() || CFGetTypeID(ptr) != ax_type_id {
                continue;
            }
            set_ax_timeout(ptr as AXUIElementRef);
            out.push(CFType::wrap_under_get_rule(ptr));
        }
        out
    }

    unsafe fn walk_menu_element(
        element: AXUIElementRef,
        path: &mut Vec<String>,
        depth: usize,
        deadline: Instant,
        items: &mut Vec<ForegroundMenuItem>,
        seen: &mut HashSet<(Vec<String>, String)>,
    ) {
        if items.len() >= MAX_MENU_ITEMS || depth > MAX_MENU_DEPTH || Instant::now() >= deadline {
            return;
        }
        let Some(role) = attr_string(element, "AXRole") else {
            return;
        };
        match role.as_str() {
            "AXMenu" | "AXMenuBarItem" => {
                for child in attr_ax_children(element) {
                    if items.len() >= MAX_MENU_ITEMS || Instant::now() >= deadline {
                        break;
                    }
                    walk_menu_element(
                        child.as_CFTypeRef() as AXUIElementRef,
                        path,
                        depth,
                        deadline,
                        items,
                        seen,
                    );
                }
            }
            "AXMenuItem" => {
                if attr_bool(element, "AXEnabled") == Some(false) {
                    return;
                }
                let title = attr_string(element, "AXTitle")
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if title.is_empty() {
                    return;
                }
                let children = attr_ax_children(element);
                if !children.is_empty() {
                    if depth < MAX_MENU_DEPTH {
                        path.push(title);
                        for child in children {
                            if items.len() >= MAX_MENU_ITEMS || Instant::now() >= deadline {
                                break;
                            }
                            walk_menu_element(
                                child.as_CFTypeRef() as AXUIElementRef,
                                path,
                                depth + 1,
                                deadline,
                                items,
                                seen,
                            );
                        }
                        path.pop();
                    }
                    return;
                }
                if attr_bool(element, "AXEnabled") != Some(true) {
                    return;
                }
                let cmd_char = attr_string(element, "AXMenuItemCmdChar");
                let virtual_key = attr_i64(element, "AXMenuItemCmdVirtualKey");
                let glyph = attr_i64(element, "AXMenuItemCmdGlyph");
                let modifiers = attr_i64(element, "AXMenuItemCmdModifiers");
                let shortcut = format_menu_shortcut(
                    cmd_char.as_deref(),
                    virtual_key,
                    glyph,
                    modifiers,
                );
                let key = (path.clone(), title.clone());
                if seen.insert(key) {
                    items.push(ForegroundMenuItem {
                        title,
                        path: path.clone(),
                        shortcut,
                    });
                }
            }
            _ => {}
        }
    }

    fn walk_mutex() -> &'static Mutex<()> {
        static WALK_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        WALK_LOCK.get_or_init(|| Mutex::new(()))
    }

    pub(super) fn list_menus_for_target(
        target: TargetForegroundApp,
    ) -> Option<ForegroundMenuSnapshot> {
        if !crate::ax_is_trusted(false) {
            return None;
        }
        let check_cache = || -> Option<ForegroundMenuSnapshot> {
            let slot = cache_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = slot.as_ref() {
                if cached.snapshot.pid == target.pid
                    && cached.snapshot.bundle_id == target.bundle_id
                    && cached.fetched_at.elapsed() < MENU_CACHE_TTL
                {
                    return Some(cached.snapshot.clone());
                }
            }
            None
        };
        if let Some(cached) = check_cache() {
            return Some(cached);
        }

        // Deduplicate concurrent AX menu walks while typing rapidly.
        let _walk_guard = walk_mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = check_cache() {
            return Some(cached);
        }

        let deadline = Instant::now() + MENU_WALK_DEADLINE;
        let items = unsafe {
            let ax_app = AXUIElementCreateApplication(target.pid as i32);
            if ax_app.is_null() {
                return None;
            }
            let _app_guard = CFType::wrap_under_create_rule(ax_app as CFTypeRef);
            set_ax_timeout(ax_app);

            let menu_bar = attr_ax_element(ax_app, "AXMenuBar")?;
            let top_items = attr_ax_children(menu_bar.as_CFTypeRef() as AXUIElementRef);
            let mut collected = Vec::new();
            let mut seen = HashSet::new();
            let mut path = Vec::with_capacity(MAX_MENU_DEPTH + 1);

            for (index, top_item) in top_items.into_iter().enumerate() {
                if collected.len() >= MAX_MENU_ITEMS || Instant::now() >= deadline {
                    break;
                }
                let el = top_item.as_CFTypeRef() as AXUIElementRef;
                let title = attr_string(el, "AXTitle")
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if should_skip_top_level_menu(&title, index) {
                    continue;
                }
                path.clear();
                path.push(title);
                walk_menu_element(el, &mut path, 0, deadline, &mut collected, &mut seen);
            }
            collected
        };

        let snapshot = ForegroundMenuSnapshot {
            pid: target.pid,
            app_name: target.app_name,
            bundle_id: target.bundle_id,
            items,
        };
        let mut slot = cache_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(CachedMenuSnapshot {
            snapshot: snapshot.clone(),
            fetched_at: Instant::now(),
        });
        Some(snapshot)
    }

    unsafe fn find_leaf_in_menu(
        container: AXUIElementRef,
        remaining_path: &[String],
        target_title: &str,
        depth: usize,
    ) -> Option<CFType> {
        if depth > MAX_MENU_DEPTH + 2 {
            return None;
        }
        let children = attr_ax_children(container);
        for child in children {
            let el = child.as_CFTypeRef() as AXUIElementRef;
            let Some(role) = attr_string(el, "AXRole") else {
                continue;
            };
            if role == "AXMenu" {
                if let Some(found) = find_leaf_in_menu(el, remaining_path, target_title, depth) {
                    return Some(found);
                }
                continue;
            }
            if role != "AXMenuItem" {
                continue;
            }
            let title = attr_string(el, "AXTitle")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            if let Some((next_segment, rest)) = remaining_path.split_first() {
                if title == next_segment.trim() {
                    if let Some(found) = find_leaf_in_menu(el, rest, target_title, depth + 1) {
                        return Some(found);
                    }
                }
            } else if title == target_title.trim()
                && attr_ax_children(el).is_empty()
                && attr_bool(el, "AXEnabled") == Some(true)
            {
                return Some(child);
            }
        }
        None
    }

    pub(super) fn press_menu_item(pid: u32, path: &[String], title: &str) -> Result<(), String> {
        if !crate::ax_is_trusted(false) {
            return Err("accessibility-required".to_string());
        }
        if pid == 0 || pid == std::process::id() {
            return Err("invalid-target-pid".to_string());
        }
        let Some((top_title, sub_path)) = path.split_first() else {
            return Err("invalid-menu-path".to_string());
        };
        if title.trim().is_empty() || path.len() > MAX_MENU_DEPTH + 2 {
            return Err("invalid-menu-path".to_string());
        }

        clear_cache();

        unsafe {
            let ax_app = AXUIElementCreateApplication(pid as i32);
            if ax_app.is_null() {
                return Err("menu-target-unavailable".to_string());
            }
            let _app_guard = CFType::wrap_under_create_rule(ax_app as CFTypeRef);
            let _ = AXUIElementSetMessagingTimeout(ax_app, AX_MENU_TIMEOUT_SECS);

            let Some(menu_bar) = attr_ax_element(ax_app, "AXMenuBar") else {
                return Err("menu-bar-unavailable".to_string());
            };
            let top_items = attr_ax_children(menu_bar.as_CFTypeRef() as AXUIElementRef);
            let mut matched_leaf: Option<CFType> = None;
            for top_item in top_items {
                let el = top_item.as_CFTypeRef() as AXUIElementRef;
                let item_title = attr_string(el, "AXTitle")
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if item_title == top_title.trim() {
                    matched_leaf = find_leaf_in_menu(el, sub_path, title, 0);
                    if matched_leaf.is_some() {
                        break;
                    }
                }
            }

            let Some(leaf) = matched_leaf else {
                return Err("menu-item-unavailable".to_string());
            };
            let press_action = CFString::new("AXPress");
            let err = AXUIElementPerformAction(
                leaf.as_CFTypeRef() as AXUIElementRef,
                press_action.as_concrete_TypeRef(),
            );
            if err == AX_SUCCESS {
                Ok(())
            } else {
                Err(format!("menu-press-failed:{err}"))
            }
        }
    }
}

#[tauri::command]
pub async fn list_foreground_menu_items(
    window: tauri::WebviewWindow,
) -> Result<Option<ForegroundMenuSnapshot>, String> {
    require_host_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        if !crate::ax_is_trusted(false) {
            return Ok(None);
        }
        let target = run_on_main_thread_async(window.app_handle(), macos::resolve_target_foreground_app)
            .await
            .ok()
            .flatten();
        let Some(target) = target else {
            return Ok(None);
        };
        run_blocking(move || Ok(macos::list_menus_for_target(target))).await
    }
}

#[tauri::command]
pub async fn press_foreground_menu_item(
    window: tauri::WebviewWindow,
    pid: u32,
    path: Vec<String>,
    title: String,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        run_blocking(move || macos::press_menu_item(pid, &path, &title)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn carbon_modifier_mask_decodes_command_and_no_command_correctly() {
        // 0x00 means Command alone (0x08 is the inverted NO_COMMAND flag).
        assert_eq!(
            format_menu_shortcut(Some("n"), None, None, Some(0)),
            Some("⌘N".to_string())
        );
        assert_eq!(
            format_menu_shortcut(Some("N"), None, None, Some(MENU_MOD_SHIFT)),
            Some("⇧⌘N".to_string())
        );
        assert_eq!(
            format_menu_shortcut(Some("i"), None, None, Some(MENU_MOD_OPTION)),
            Some("⌥⌘I".to_string())
        );
        assert_eq!(
            format_menu_shortcut(
                Some("f"),
                None,
                None,
                Some(MENU_MOD_CONTROL | MENU_MOD_SHIFT)
            ),
            Some("⌃⇧⌘F".to_string())
        );
        assert_eq!(
            format_menu_shortcut(
                Some("k"),
                None,
                None,
                Some(MENU_MOD_CONTROL | MENU_MOD_OPTION | MENU_MOD_SHIFT)
            ),
            Some("⌃⌥⇧⌘K".to_string())
        );
        // With NO_COMMAND + Control, Command must be omitted.
        assert_eq!(
            format_menu_shortcut(
                Some("a"),
                None,
                None,
                Some(MENU_MOD_CONTROL | MENU_MOD_NO_COMMAND)
            ),
            Some("⌃A".to_string())
        );
        // Bare printable char with NO_COMMAND and no other modifier is ignored.
        assert_eq!(
            format_menu_shortcut(Some("x"), None, None, Some(MENU_MOD_NO_COMMAND)),
            None
        );
    }

    #[test]
    fn virtual_keys_and_glyphs_format_cleanly() {
        // Function keys are valid even without modifiers (NO_COMMAND).
        assert_eq!(
            format_menu_shortcut(None, Some(96), None, Some(MENU_MOD_NO_COMMAND)),
            Some("F5".to_string())
        );
        assert_eq!(
            format_menu_shortcut(None, None, Some(122), Some(MENU_MOD_NO_COMMAND)),
            Some("F12".to_string())
        );
        // Special keys with modifiers.
        assert_eq!(
            format_menu_shortcut(None, Some(36), None, Some(0)),
            Some("⌘↵".to_string())
        );
        assert_eq!(
            format_menu_shortcut(Some("\u{0008}"), Some(51), None, Some(MENU_MOD_OPTION)),
            Some("⌥⌘⌫".to_string())
        );
        assert_eq!(
            format_menu_shortcut(None, Some(48), None, Some(MENU_MOD_CONTROL | MENU_MOD_NO_COMMAND)),
            Some("⌃⇥".to_string())
        );
        // Empty input produces None.
        assert_eq!(format_menu_shortcut(None, None, None, Some(0)), None);
    }

    #[test]
    fn skips_apple_window_and_help_top_level_menus_only() {
        assert!(should_skip_top_level_menu("", 0));
        assert!(should_skip_top_level_menu("Apple", 0));
        assert!(should_skip_top_level_menu("\u{F8FF}", 0));
        assert!(should_skip_top_level_menu("Window", 5));
        assert!(should_skip_top_level_menu("窗口", 5));
        assert!(should_skip_top_level_menu("Help", 6));
        assert!(should_skip_top_level_menu("帮助", 6));

        assert!(!should_skip_top_level_menu("File", 2));
        assert!(!should_skip_top_level_menu("Edit", 3));
        assert!(!should_skip_top_level_menu("View", 4));
        assert!(!should_skip_top_level_menu("文件", 2));
        assert!(!should_skip_top_level_menu("编辑", 3));
    }
}
