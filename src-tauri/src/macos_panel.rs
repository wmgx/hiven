//! macOS non-activating `HivenKeyablePanel` subclassing, multi-monitor
//! launcher centering, first-responder re-keying, App Nap prevention, and
//! press-and-hold deactivation.

use crate::ipc_guard::{
    require_app_surface_window, require_host_window, require_launcher_window,
};
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_async;
use crate::telemetry::catch_objc_exception;
#[cfg(target_os = "macos")]
use std::ffi::CStr;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use std::time::Duration;
#[cfg(target_os = "macos")]
use tauri::Manager;

#[cfg(target_os = "macos")]
static APP_NAP_ACTIVITY: OnceLock<usize> = OnceLock::new();

fn launcher_centered_x(origin: i32, monitor_width: u32, scale: f64, logical_width: f64) -> Option<i32> {
    if !scale.is_finite() || scale <= 0.0 || !logical_width.is_finite() || logical_width <= 0.0 {
        return None;
    }
    let physical_width = (logical_width * scale).round();
    if !physical_width.is_finite() || physical_width < 1.0 || physical_width > u32::MAX as f64 {
        return None;
    }
    let offset = (i64::from(monitor_width) - physical_width as i64).max(0) / 2;
    i32::try_from(i64::from(origin) + offset).ok()
}

/// CGRect for a synchronous `-[NSWindow setFrame:display:]`.
#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct LauncherFrame {
    pub(crate) origin: [f64; 2],
    pub(crate) size: [f64; 2],
}

#[cfg(target_os = "macos")]
unsafe impl objc2::encode::Encode for LauncherFrame {
    const ENCODING: objc2::encode::Encoding = objc2::encode::Encoding::Struct("CGRect", &[
        objc2::encode::Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]),
        objc2::encode::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]),
    ]);
}

/// Compute macOS Cocoa `NSWindow` frame `[origin, size]` in logical points from
/// Tauri physical monitor coordinates. Converts primary height using the PRIMARY
/// monitor's own scale factor so mixed-DPI multi-monitor setups land on screen.
fn macos_launcher_frame_coords(
    x: i32,
    y: i32,
    scale: f64,
    primary_phys_height: u32,
    primary_scale: f64,
    requested_logical_width: f64,
    requested_logical_height: f64,
) -> Option<([f64; 2], [f64; 2])> {
    if !scale.is_finite()
        || scale <= 0.0
        || !primary_scale.is_finite()
        || primary_scale <= 0.0
        || !requested_logical_width.is_finite()
        || requested_logical_width <= 0.0
        || !requested_logical_height.is_finite()
        || requested_logical_height <= 0.0
    {
        return None;
    }
    let primary_logical_height = f64::from(primary_phys_height) / primary_scale;
    let ns_x = f64::from(x) / scale;
    let ns_top_y = primary_logical_height - (f64::from(y) / scale);
    Some((
        [ns_x, ns_top_y - requested_logical_height],
        [requested_logical_width, requested_logical_height],
    ))
}

/// Synchronously apply a window's logical top-left position and size in one
/// AppKit `setFrame:display:true` transaction so height/edge changes never
/// jitter or drift the top edge.
#[cfg(target_os = "macos")]
pub(crate) fn set_window_frame_top_left_macos(
    window: &tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> bool {
    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width < 1.0
        || height < 1.0
    {
        return false;
    }
    let Ok(ns_window) = window.ns_window() else {
        return false;
    };
    if ns_window.is_null() {
        return false;
    }
    let Some(primary) = window.primary_monitor().ok().flatten() else {
        return false;
    };
    let primary_scale = primary.scale_factor();
    if !primary_scale.is_finite() || primary_scale <= 0.0 {
        return false;
    }
    let primary_logical_height = f64::from(primary.size().height) / primary_scale;
    let ns_y = primary_logical_height - y - height;
    unsafe {
        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
        let frame = LauncherFrame {
            origin: [x, ns_y],
            size: [width, height],
        };
        let _: () = objc2::msg_send![ns_window, setFrame: frame, display: true];
    }
    true
}

#[tauri::command]
pub(crate) async fn set_window_frame_top_left(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    require_app_surface_window(&window)?;
    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width < 1.0
        || height < 1.0
    {
        return Err("Invalid window frame geometry".to_string());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("set-window-frame", || {
            #[cfg(target_os = "macos")]
            let inner = if set_window_frame_top_left_macos(&window, x, y, width, height) {
                Ok(())
            } else {
                window
                    .set_size(tauri::LogicalSize::new(width, height))
                    .and_then(|()| window.set_position(tauri::LogicalPosition::new(x, y)))
                    .map_err(|e| e.to_string())
            };
            inner
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

/// Configure a passive non-focusable HUD window so it floats cleanly above
/// full-screen Spaces on macOS without activating the application.
#[cfg(target_os = "macos")]
pub fn configure_passive_hud_panel_nswindow_macos(ns_window: *mut std::ffi::c_void) {
    const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: usize = 1usize << 7;
    const NS_FLOATING_WINDOW_LEVEL: isize = 3;
    const NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES: usize = 1 << 0;
    const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY: usize = 1 << 8;

    if ns_window.is_null() {
        return;
    }
    let _ = catch_objc_exception("configure-passive-hud-panel", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            if let Some(panel_class) = objc2::runtime::AnyClass::get(c"NSPanel") {
                let is_panel: bool = objc2::msg_send![ns_window, isKindOfClass: panel_class];
                if is_panel {
                    let style_mask: usize = objc2::msg_send![ns_window, styleMask];
                    if (style_mask & NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL) == 0 {
                        let _: () = objc2::msg_send![
                            ns_window,
                            setStyleMask: style_mask | NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL
                        ];
                    }
                    let _: () = objc2::msg_send![ns_window, setFloatingPanel: true];
                    let _: () = objc2::msg_send![ns_window, setBecomesKeyOnlyIfNeeded: true];
                } else {
                    let current_class: *const objc2::runtime::AnyClass =
                        objc2::msg_send![ns_window, class];
                    let class_name = if current_class.is_null() {
                        "<null>".to_string()
                    } else {
                        (*current_class).name().to_string_lossy().into_owned()
                    };
                    eprintln!(
                        "[hiven] Passive HUD window is {class_name}, not NSPanel; skipping unsafe object_setClass"
                    );
                }
            }
            let _: () = objc2::msg_send![ns_window, setHidesOnDeactivate: false];
            let _: () = objc2::msg_send![ns_window, setLevel: NS_FLOATING_WINDOW_LEVEL];
            let behavior: usize = objc2::msg_send![ns_window, collectionBehavior];
            let desired = (behavior & !(1usize << 1))
                | NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES
                | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY;
            if behavior != desired {
                let _: () = objc2::msg_send![ns_window, setCollectionBehavior: desired];
            }
        });
    });
}

/// Configure a passive non-focusable HUD window so it floats cleanly above
/// full-screen Spaces on macOS without activating the application.
#[cfg(target_os = "macos")]
pub(crate) fn configure_passive_hud_panel_macos(window: &tauri::WebviewWindow) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    configure_passive_hud_panel_nswindow_macos(ns_window);
}

pub(crate) fn center_launcher_window(window: &tauri::WebviewWindow, requested_logical_width: f64, requested_logical_height: f64) {
    let monitor = monitor_under_cursor(window)
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };

    let scale = monitor.scale_factor();
    let mon_pos = monitor.position();
    let mon_size = monitor.size();
    // Hidden windows may still report an old size right after set_size;
    // center using the size requested by this same open action.
    let Some(x) = launcher_centered_x(mon_pos.x, mon_size.width, scale, requested_logical_width) else {
        return;
    };
    // Position in the upper portion of the screen (1/5 from top, Spotlight-style)
    let y = mon_pos.y + (mon_size.height as i32 / 5).max(0);

    // Use NSWindow setFrame:display: directly for reliable cross-screen
    // positioning across monitors on macOS.
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_window) = window.ns_window() {
            if !ns_window.is_null() {
                let (primary_phys_height, primary_scale) = window
                    .primary_monitor()
                    .ok()
                    .flatten()
                    .map(|m| (m.size().height, m.scale_factor()))
                    .unwrap_or((mon_size.height, scale));
                if let Some((origin, size)) = macos_launcher_frame_coords(
                    x,
                    y,
                    scale,
                    primary_phys_height,
                    primary_scale,
                    requested_logical_width,
                    requested_logical_height,
                ) {
                    unsafe {
                        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
                        // Size and top-left in one synchronous frame: the pre-show
                        // set_size is queued asynchronously and keeps the bottom-left
                        // corner, so applying it after a top-left-only move pushed
                        // the launcher up by the height difference.
                        let frame = LauncherFrame { origin, size };
                        let _: () = objc2::msg_send![ns_window, setFrame: frame, display: true];
                    }
                    return;
                }
            }
        }
    }

    if let Err(error) = window.set_position(tauri::PhysicalPosition::new(x, y)) {
        eprintln!("[hiven] Failed to center launcher window: {}", error);
    }
}

/// Find the monitor that currently contains the mouse cursor.
/// Uses CGEvent on macOS for reliable global cursor position even when
/// the launcher window is hidden.
pub(crate) fn monitor_under_cursor(window: &tauri::WebviewWindow) -> Option<tauri::Monitor> {
    // First try CGEvent-based approach (works even when window is hidden)
    if let Some(cursor_points) = global_cursor_position() {
        if let Ok(monitors) = window.available_monitors() {
            // On macOS, CGEvent.location() returns points (logical coords).
            // Tauri's monitor.position() is PhysicalPosition (pixels).
            // Compare in logical space by dividing monitor physical coords by scale.
            let found = monitors.into_iter().find(|monitor| {
                let scale = monitor.scale_factor();
                let pos = monitor.position();
                let size = monitor.size();
                let lx = pos.x as f64 / scale;
                let ly = pos.y as f64 / scale;
                let lw = size.width as f64 / scale;
                let lh = size.height as f64 / scale;
                cursor_points.x >= lx
                    && cursor_points.x < lx + lw
                    && cursor_points.y >= ly
                    && cursor_points.y < ly + lh
            });
            if found.is_some() {
                return found;
            }
        }
    }
    // Fallback: Tauri's cursor_position (requires visible window)
    let cursor = window.cursor_position().ok()?;
    let monitors = window.available_monitors().ok()?;
    monitors.into_iter().find(|monitor| {
        let pos = monitor.position();
        let size = monitor.size();
        cursor.x >= pos.x as f64
            && cursor.x < pos.x as f64 + size.width as f64
            && cursor.y >= pos.y as f64
            && cursor.y < pos.y as f64 + size.height as f64
    })
}

#[cfg(target_os = "macos")]
fn global_cursor_position() -> Option<tauri::LogicalPosition<f64>> {
    // Use CoreGraphics to get the mouse location in global display coordinates.
    // CGEventGetLocation returns logical points relative to the top-left corner
    // of the main display.
    use core_graphics::event::CGEvent;
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState).ok()?;
    let event = CGEvent::new(source).ok()?;
    let point = event.location();
    Some(tauri::LogicalPosition::new(point.x, point.y))
}

#[cfg(target_os = "macos")]
pub(crate) const PANEL_REFOCUS_SCRIPT: &str = r#"(() => {
  const active = document.activeElement;
  const stale = active instanceof HTMLElement && active !== document.body && !active.closest('[role="dialog"]') ? active : null;
  stale?.blur();
  window.dispatchEvent(new Event('focus'));
  if (stale && (document.activeElement === document.body || !document.activeElement)) stale.focus();
})()"#;

pub(crate) fn show_launcher_window_without_app_activation(
    window: &tauri::WebviewWindow,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        show_launcher_window_without_app_activation_macos(window)
    }
}

#[cfg(target_os = "macos")]
fn show_launcher_window_without_app_activation_macos(
    window: &tauri::WebviewWindow,
) -> Result<(), String> {
    let ns_window = window.ns_window().map_err(|error| error.to_string())?;
    let ns_view = window.ns_view().map_err(|error| error.to_string())?;
    if ns_window.is_null() {
        return Err("launcher NSWindow is null".to_string());
    }
    if ns_view.is_null() {
        return Err("launcher NSView is null".to_string());
    }
    promote_window_to_nonactivating_panel(ns_window);
    unsafe {
        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
        let _: () = objc2::msg_send![ns_window, orderFrontRegardless];
    }
    // First-responder is set here for early key routing, and again from the
    // frontend after the search <input> mounts (see focus_launcher_webview).
    rekey_launcher_window(window)
}

/// Re-establish key window + webview first responder without activating the app.
///
/// Non-activating HivenKeyablePanel can show with a "ghost" HTML focus: the
/// <input> is document.activeElement but WKWebView does not accept keyboard /
/// show a caret until first responder is re-applied *after* the DOM focus.
/// Called on show and again from the frontend after focusing the search field.
#[tauri::command]
pub async fn focus_launcher_webview(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    use tauri::Manager;

    require_launcher_window(&window)?;
    let app_clone = app.clone();
    app.run_on_main_thread(move || {
        let _ = catch_objc_exception("focus-launcher-webview", || {
            if let Some(window) = app_clone.get_webview_window("launcher") {
                if let Err(error) = rekey_launcher_window(&window) {
                    eprintln!("[hiven] Failed to rekey launcher webview: {}", error);
                }
            }
        });
    })
    .map_err(|error| error.to_string())
}

/// Find the view keyboard focus belongs on: the WKWebView instance inside
/// wry's container. On macOS WebKit only paints the caret / routes key events
/// to the page while the WKWebView itself is the window's first responder —
/// a responder stuck on the WryWebViewParent container leaves the page
/// keyboard-inactive. Matched via isKindOfClass, not class-name strings: the
/// container's own class name ("…WryWebViewParent0.55.1") contains "WryWebView".
#[cfg(target_os = "macos")]
unsafe fn launcher_first_responder_target(
    ns_view: *mut objc2::runtime::AnyObject,
) -> *mut objc2::runtime::AnyObject {
    let Some(wk_webview_class) = objc2::runtime::AnyClass::get(c"WKWebView") else {
        return ns_view;
    };
    let mut queue: Vec<*mut objc2::runtime::AnyObject> = vec![ns_view];
    while let Some(view) = queue.pop() {
        if view.is_null() {
            continue;
        }
        let is_webview: bool = objc2::msg_send![view, isKindOfClass: wk_webview_class];
        if is_webview {
            return view;
        }
        let subviews: *mut objc2::runtime::AnyObject = objc2::msg_send![view, subviews];
        if subviews.is_null() {
            continue;
        }
        let count: usize = objc2::msg_send![subviews, count];
        for index in 0..count {
            let subview: *mut objc2::runtime::AnyObject =
                objc2::msg_send![subviews, objectAtIndex: index];
            queue.push(subview);
        }
    }
    ns_view
}

pub(crate) fn rekey_launcher_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        rekey_launcher_window_macos(window)
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn rekey_launcher_window_macos(window: &tauri::WebviewWindow) -> Result<(), String> {
    let ns_window = window.ns_window().map_err(|error| error.to_string())?;
    let ns_view = window.ns_view().map_err(|error| error.to_string())?;
    if ns_window.is_null() {
        return Err("launcher NSWindow is null".to_string());
    }
    if ns_view.is_null() {
        return Err("launcher NSView is null".to_string());
    }
    catch_objc_exception("rekey-launcher-window", || unsafe {
        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
        let ns_view = ns_view as *mut objc2::runtime::AnyObject;
        // makeKeyWindow (not makeKeyAndOrderFront) keeps non-activating behavior
        // while allowing the panel to receive keyboard events.
        let _: () = objc2::msg_send![ns_window, makeKeyWindow];
        // First responder must land on WebKit's content view (WKContentView),
        // not wry's container: a responder stuck on WryWebViewParent leaves the
        // page inactive — caret-less focus, keyboard never reaches the DOM.
        let responder_target = launcher_first_responder_target(ns_view);
        let _: bool = objc2::msg_send![ns_window, makeFirstResponder: responder_target];
    })
}

/// Return first responder to WebKit's content view without re-keying the
/// panel, and only while the launcher is already the key window.
pub(crate) fn restore_launcher_first_responder(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let (Ok(ns_window), Ok(ns_view)) = (window.ns_window(), window.ns_view()) else { return };
        if ns_window.is_null() || ns_view.is_null() {
            return;
        }
        let _ = catch_objc_exception("restore-first-responder", || unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            let is_key: bool = objc2::msg_send![ns_window, isKeyWindow];
            if !is_key {
                return;
            }
            let responder_target = launcher_first_responder_target(ns_view as *mut objc2::runtime::AnyObject);
            let _: bool = objc2::msg_send![ns_window, makeFirstResponder: responder_target];
        });
    }
}

/// Configure an already-allocated `HivenKeyablePanel` (`NSPanel` subclass) for
/// non-activating floating behavior on macOS.
///
/// Historically this function used `object_setClass` to mutate a live
/// `TaoWindow` (`NSWindow` subclass) into `HivenKeyablePanel` after creation.
/// On modern macOS that corrupts active KVO class/property tables for both
/// AppKit's `_windowLayerContext` (registered in `-[NSWindow initWithContentRect:]`)
/// and WebKit's `WKWindowVisibilityObserver` (`"contentLayoutRect"`, registered
/// when `WKWebView` mounts), causing fatal uncaught `NSRangeException` aborts
/// during `WKWebView::removeFromSuperview` and `-[NSWindow dealloc]`.
///
/// Instead, `install_macos_panel_alloc_hook()` allocates every `TaoWindow` as a
/// genuine `HivenKeyablePanel` from birth, so `object_setClass` is never needed
/// or invoked.
#[cfg(target_os = "macos")]
pub fn promote_window_to_nonactivating_panel(ns_window: *mut std::ffi::c_void) {
    const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: usize = 1usize << 7;
    const NS_FLOATING_WINDOW_LEVEL: isize = 3;
    const NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES: usize = 1 << 0;
    const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY: usize = 1 << 8;

    if ns_window.is_null() {
        return;
    }

    objc2::rc::autoreleasepool(|_| unsafe {
        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
        let is_panel = objc2::runtime::AnyClass::get(c"NSPanel")
            .map(|panel_cls| {
                let ok: bool = objc2::msg_send![ns_window, isKindOfClass: panel_cls];
                ok
            })
            .unwrap_or(false);

        if is_panel {
            // Apply nonactivating panel style mask only when missing so repeated opens
            // do not reset styleMask and steal WKWebView's firstResponder.
            let style_mask: usize = objc2::msg_send![ns_window, styleMask];
            if (style_mask & NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL) == 0 {
                let _: () = objc2::msg_send![
                    ns_window,
                    setStyleMask: style_mask | NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL
                ];
            }

            // NSPanel-specific configuration for non-activating behavior
            let _: () = objc2::msg_send![ns_window, setFloatingPanel: false];
            let _: () = objc2::msg_send![ns_window, setBecomesKeyOnlyIfNeeded: false];
        } else {
            let current_class: *const objc2::runtime::AnyClass = objc2::msg_send![ns_window, class];
            let class_name = if current_class.is_null() {
                "<null>".to_string()
            } else {
                (*current_class).name().to_string_lossy().into_owned()
            };
            eprintln!(
                "[hiven] Expected NSPanel instance for non-activating panel promotion (got {class_name}); skipping unsafe object_setClass"
            );
        }

        let _: () = objc2::msg_send![ns_window, setHidesOnDeactivate: false];
        // Explicitly set NSFloatingWindowLevel (= 3) after setFloatingPanel:false so
        // the panel stays above floating overlays from other apps.
        let _: () = objc2::msg_send![ns_window, setLevel: NS_FLOATING_WINDOW_LEVEL];

        // Mark accessibilitySubrole as AXUnknown so tiling WMs (e.g. yabai) do not
        // misclassify and tile this non-activating popup panel.
        let responds_subrole: bool =
            objc2::msg_send![ns_window, respondsToSelector: objc2::sel!(setAccessibilitySubrole:)];
        if responds_subrole {
            if let Some(ax_unknown) = nsstring_utf8("AXUnknown") {
                let _: () = objc2::msg_send![ns_window, setAccessibilitySubrole: ax_unknown];
            }
        }

        // Allow the panel to appear on all Spaces (follows user across desktops)
        // Clear mutually-exclusive NSWindowCollectionBehaviorMoveToActiveSpace (1 << 1).
        let behavior: usize = objc2::msg_send![ns_window, collectionBehavior];
        let desired_behavior = (behavior & !(1usize << 1))
            | NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES
            | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY;
        if behavior != desired_behavior {
            let _: () = objc2::msg_send![ns_window, setCollectionBehavior: desired_behavior];
        }
    });
}

#[cfg(target_os = "macos")]
static PANEL_ALLOC_HOOK_INSTALLED: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static PANEL_ALLOC_TARGET_CLASS: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static ORIG_NSWINDOW_ALLOC: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static CACHED_TAO_WINDOW_CLASS: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn hooked_nswindow_alloc(
    cls: *const objc2::runtime::AnyClass,
    cmd: objc2::runtime::Sel,
) -> *mut objc2::runtime::AnyObject {
    let orig_addr = ORIG_NSWINDOW_ALLOC.load(Ordering::Acquire);
    if orig_addr == 0 {
        return std::ptr::null_mut();
    }
    let orig_fn: unsafe extern "C-unwind" fn(
        *const objc2::runtime::AnyClass,
        objc2::runtime::Sel,
    ) -> *mut objc2::runtime::AnyObject = std::mem::transmute(orig_addr);

    let mut target_cls = cls;
    if !cls.is_null() {
        let cached = CACHED_TAO_WINDOW_CLASS.load(Ordering::Relaxed);
        let is_tao_window = if cached != 0 && cls as usize == cached {
            true
        } else {
            let name_ptr = objc2::ffi::class_getName(cls.cast());
            let matched = !name_ptr.is_null() && CStr::from_ptr(name_ptr) == c"TaoWindow";
            if matched {
                CACHED_TAO_WINDOW_CLASS.store(cls as usize, Ordering::Relaxed);
            }
            matched
        };
        if is_tao_window {
            let panel_addr = PANEL_ALLOC_TARGET_CLASS.load(Ordering::Acquire);
            if panel_addr != 0 {
                target_cls = panel_addr as *const objc2::runtime::AnyClass;
            }
        }
    }

    orig_fn(target_cls, cmd)
}

/// Install a one-time `+[NSWindow alloc]` hook before Tauri constructs any
/// native window so every `TaoWindow` instance is allocated directly as a
/// `HivenKeyablePanel` (`NSPanel` subclass with `TaoWindow`'s `focusable` ivar
/// and `sendEvent:` drag behavior).
///
/// We hook `+alloc` rather than `+allocWithZone:` because AppKit dynamically
/// replaces `+[NSWindow allocWithZone:]` during `+[NSApplication sharedApplication]`,
/// which would overwrite an early `allocWithZone:` hook. Hooking `+alloc` survives
/// AppKit initialization untouched and still lets `+[NSObject alloc]` delegate to
/// AppKit's own `+allocWithZone:`.
///
/// Only `TaoWindow` allocations are redirected; plain `NSWindow`, `NSPanel`,
/// file panels, menus, popovers, and WebKit inspector windows remain untouched.
#[cfg(target_os = "macos")]
pub fn install_macos_panel_alloc_hook() {
    let panel_cls = match get_or_register_keyable_panel_class() {
        Ok(cls) => cls,
        Err(error) => {
            eprintln!("[hiven] Failed to register HivenKeyablePanel class: {}", error);
            return;
        }
    };
    PANEL_ALLOC_TARGET_CLASS.store(panel_cls as usize, Ordering::Release);

    if PANEL_ALLOC_HOOK_INSTALLED
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let Some(ns_window_cls) = objc2::runtime::AnyClass::get(c"NSWindow") else {
        PANEL_ALLOC_HOOK_INSTALLED.store(false, Ordering::Release);
        eprintln!("[hiven] NSWindow class unavailable; panel alloc hook not installed");
        return;
    };

    unsafe {
        let sel = objc2::sel!(alloc);
        let ns_window_ptr = (ns_window_cls as *const objc2::runtime::AnyClass).cast();
        let method = objc2::ffi::class_getClassMethod(ns_window_ptr, sel);
        if method.is_null() {
            PANEL_ALLOC_HOOK_INSTALLED.store(false, Ordering::Release);
            eprintln!("[hiven] +[NSWindow alloc] unavailable; panel alloc hook not installed");
            return;
        }
        let Some(orig_imp) = objc2::ffi::method_getImplementation(method) else {
            PANEL_ALLOC_HOOK_INSTALLED.store(false, Ordering::Release);
            return;
        };
        let orig_addr = orig_imp as usize;
        let hooked_imp: objc2::runtime::Imp = std::mem::transmute(
            hooked_nswindow_alloc
                as unsafe extern "C-unwind" fn(
                    *const objc2::runtime::AnyClass,
                    objc2::runtime::Sel,
                ) -> *mut objc2::runtime::AnyObject,
        );
        if orig_addr == hooked_imp as usize {
            return;
        }
        // Publish original IMP before swapping so concurrent callers always see a valid target.
        ORIG_NSWINDOW_ALLOC.store(orig_addr, Ordering::Release);

        let ns_window_meta = objc2::ffi::object_getClass(ns_window_ptr as *const _);
        let types = objc2::ffi::method_getTypeEncoding(method);
        let added = objc2::ffi::class_addMethod(
            ns_window_meta as *mut _,
            sel,
            hooked_imp,
            types,
        );
        if !added.as_bool() {
            if let Some(prev) = objc2::ffi::method_setImplementation(method, hooked_imp) {
                let prev_addr = prev as usize;
                if prev_addr != hooked_imp as usize {
                    ORIG_NSWINDOW_ALLOC.store(prev_addr, Ordering::Release);
                }
            }
        }
    }
}

/// Register a one-off `HivenKeyablePanel` subclass of `NSPanel` that carries
/// `TaoWindow`'s `focusable` ivar, overrides `canBecomeKeyWindow` to read it
/// (YES for launcher/surfaces, NO for passive HUDs), preserves `TaoWindow`'s
/// `sendEvent:` background-drag forwarding, and defaults `hidesOnDeactivate`
/// to NO to match `NSWindow`.
#[cfg(target_os = "macos")]
fn get_or_register_keyable_panel_class() -> Result<*const objc2::runtime::AnyClass, String> {
    static CLASS_PTR: OnceLock<usize> = OnceLock::new();
    static REGISTER_LOCK: Mutex<()> = Mutex::new(());

    if let Some(&ptr) = CLASS_PTR.get() {
        return Ok(ptr as *const objc2::runtime::AnyClass);
    }

    let _guard = REGISTER_LOCK
        .lock()
        .map_err(|_| "HivenKeyablePanel registration lock poisoned".to_string())?;
    if let Some(&ptr) = CLASS_PTR.get() {
        return Ok(ptr as *const objc2::runtime::AnyClass);
    }

    // If the class already exists (e.g. hot-reload), just reuse it.
    if let Some(existing) = objc2::runtime::AnyClass::get(c"HivenKeyablePanel") {
        let ptr = existing as *const objc2::runtime::AnyClass as usize;
        let _ = CLASS_PTR.set(ptr);
        return Ok(existing as *const objc2::runtime::AnyClass);
    }

    let panel_cls = objc2::runtime::AnyClass::get(c"NSPanel")
        .ok_or_else(|| "NSPanel class is unavailable on macOS".to_string())?;

    unsafe {
        let mut builder = objc2::runtime::ClassBuilder::new(c"HivenKeyablePanel", panel_cls)
            .ok_or_else(|| "Failed to allocate HivenKeyablePanel class".to_string())?;

        // Match TaoWindow's exact `focusable` ivar so tao's init and set_focusable
        // work transparently on HivenKeyablePanel instances.
        builder.add_ivar::<objc2::runtime::Bool>(c"focusable");

        unsafe extern "C-unwind" fn can_become_key_window(
            this: *mut objc2::runtime::AnyObject,
            _sel: objc2::runtime::Sel,
        ) -> objc2::runtime::Bool {
            if this.is_null() {
                return objc2::runtime::Bool::NO;
            }
            if let Some(ivar) = (*this).class().instance_variable(c"focusable") {
                *ivar.load::<objc2::runtime::Bool>(&*this)
            } else {
                objc2::runtime::Bool::YES
            }
        }

        unsafe extern "C-unwind" fn send_event(
            this: *mut objc2::runtime::AnyObject,
            _sel: objc2::runtime::Sel,
            event: *mut objc2::runtime::AnyObject,
        ) {
            const NS_EVENT_TYPE_LEFT_MOUSE_DOWN: usize = 1;
            if this.is_null() {
                return;
            }
            if !event.is_null() {
                let event_type: usize = objc2::msg_send![event, type];
                if event_type == NS_EVENT_TYPE_LEFT_MOUSE_DOWN {
                    let is_movable: bool = objc2::msg_send![this, isMovableByWindowBackground];
                    if is_movable {
                        let _: () = objc2::msg_send![this, performWindowDragWithEvent: event];
                    }
                }
            }
            if let Some(superclass) = objc2::runtime::AnyClass::get(c"NSPanel") {
                let _: () = objc2::msg_send![super(&*this, superclass), sendEvent: event];
            }
        }

        unsafe extern "C-unwind" fn init_with_content_rect(
            this: *mut objc2::runtime::AnyObject,
            _sel: objc2::runtime::Sel,
            content_rect: LauncherFrame,
            style_mask: usize,
            backing: usize,
            defer: objc2::runtime::Bool,
        ) -> *mut objc2::runtime::AnyObject {
            let Some(superclass) = objc2::runtime::AnyClass::get(c"NSPanel") else {
                return std::ptr::null_mut();
            };
            let mut sup = objc2::ffi::objc_super {
                receiver: this.cast(),
                super_class: (superclass as *const objc2::runtime::AnyClass).cast(),
            };
            let super_init: unsafe extern "C-unwind" fn(
                *mut objc2::ffi::objc_super,
                objc2::runtime::Sel,
                LauncherFrame,
                usize,
                usize,
                objc2::runtime::Bool,
            ) -> *mut objc2::runtime::AnyObject =
                std::mem::transmute(objc2::ffi::objc_msgSendSuper as *const ());
            let initialized = super_init(
                &mut sup,
                objc2::sel!(initWithContentRect:styleMask:backing:defer:),
                content_rect,
                style_mask,
                backing,
                defer,
            );
            if !initialized.is_null() {
                // Match NSWindow default (NSPanel defaults to hidesOnDeactivate = YES).
                let _: () = objc2::msg_send![initialized, setHidesOnDeactivate: false];
            }
            initialized
        }

        builder.add_method(
            objc2::sel!(canBecomeKeyWindow),
            can_become_key_window
                as unsafe extern "C-unwind" fn(
                    *mut objc2::runtime::AnyObject,
                    objc2::runtime::Sel,
                ) -> objc2::runtime::Bool,
        );
        builder.add_method(
            objc2::sel!(sendEvent:),
            send_event
                as unsafe extern "C-unwind" fn(
                    *mut objc2::runtime::AnyObject,
                    objc2::runtime::Sel,
                    *mut objc2::runtime::AnyObject,
                ),
        );

        builder.add_method(
            objc2::sel!(initWithContentRect:styleMask:backing:defer:),
            init_with_content_rect
                as unsafe extern "C-unwind" fn(
                    *mut objc2::runtime::AnyObject,
                    objc2::runtime::Sel,
                    LauncherFrame,
                    usize,
                    usize,
                    objc2::runtime::Bool,
                ) -> *mut objc2::runtime::AnyObject,
        );

        let registered = builder.register();
        let class_ptr = registered as *const objc2::runtime::AnyClass;
        let _ = CLASS_PTR.set(class_ptr as usize);
        Ok(class_ptr)
    }
}

/// Disable App Nap for this process via NSProcessInfo. When App Nap is active
/// macOS will throttle timers and delay event delivery for background apps,
/// which prevents the global hotkey from showing the launcher window promptly.
#[cfg(target_os = "macos")]
pub(crate) fn disable_app_nap() {
    let _ = APP_NAP_ACTIVITY.get_or_init(|| {
        objc2::rc::autoreleasepool(|_| unsafe {
            let Some(process_info_cls) = objc2::runtime::AnyClass::get(c"NSProcessInfo") else {
                return 0;
            };
            let process_info: *mut objc2::runtime::AnyObject =
                objc2::msg_send![process_info_cls, processInfo];
            if process_info.is_null() {
                return 0;
            }
            // NSActivityUserInitiatedAllowingIdleSystemSleep = 0x00FFFFFFULL & ~(1ULL << 20)
            // This effectively disables App Nap while allowing idle system sleep.
            let Some(reason_cls) = objc2::runtime::AnyClass::get(c"NSString") else {
                return 0;
            };
            let reason: *mut objc2::runtime::AnyObject = objc2::msg_send![
                reason_cls,
                stringWithUTF8String: c"Global hotkey must respond immediately".as_ptr()
            ];
            if reason.is_null() {
                return 0;
            }
            const NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP: u64 =
                (0x00FFFFFF_u64) & !(1u64 << 20);
            let activity: *mut objc2::runtime::AnyObject = objc2::msg_send![
                process_info,
                beginActivityWithOptions: NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP,
                reason: reason
            ];
            if activity.is_null() {
                return 0;
            }
            // Retain the autoreleased activity token and store it for the process lifetime
            // so App Nap stays disabled after this autorelease pool drains.
            let retained: *mut objc2::runtime::AnyObject = objc2::msg_send![activity, retain];
            retained as usize
        })
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn disable_press_and_hold() {
    objc2::rc::autoreleasepool(|_| unsafe {
        let Some(defaults_cls) = objc2::runtime::AnyClass::get(c"NSUserDefaults") else {
            return;
        };
        let defaults: *mut objc2::runtime::AnyObject =
            objc2::msg_send![defaults_cls, standardUserDefaults];
        if defaults.is_null() {
            return;
        }
        if let Some(key) = nsstring_utf8("ApplePressAndHoldEnabled") {
            let _: () = objc2::msg_send![defaults, setBool: false, forKey: key];
        }
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn nsstring_utf8(s: &str) -> Option<*mut objc2::runtime::AnyObject> {
    unsafe {
        let cls = objc2::runtime::AnyClass::get(c"NSString")?;
        let cstr = std::ffi::CString::new(s).ok()?;
        let obj: *mut objc2::runtime::AnyObject =
            objc2::msg_send![cls, stringWithUTF8String: cstr.as_ptr()];
        if obj.is_null() {
            None
        } else {
            Some(obj)
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn nsstring_to_rust(obj: *mut objc2::runtime::AnyObject) -> Option<String> {
    if obj.is_null() {
        return None;
    }
    unsafe {
        let utf8: *const std::ffi::c_char = objc2::msg_send![obj, UTF8String];
        if utf8.is_null() {
            return None;
        }
        Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn set_window_floating_level_macos(window: &tauri::WebviewWindow, floating: bool) {
    const NS_NORMAL_WINDOW_LEVEL: isize = 0;
    const NS_FLOATING_WINDOW_LEVEL: isize = 3;
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    if ns_window.is_null() {
        return;
    }
    let _ = catch_objc_exception("set-window-floating-level", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            let level = if floating {
                NS_FLOATING_WINDOW_LEVEL
            } else {
                NS_NORMAL_WINDOW_LEVEL
            };
            let _: () = objc2::msg_send![ns_window, setLevel: level];
        });
    });
}

/// Whether this app is running a modal dialog, such as a web page's file picker.
#[cfg(target_os = "macos")]
pub(crate) fn app_modal_dialog_open_macos() -> bool {
    objc2::rc::autoreleasepool(|_| unsafe {
        let app: *mut objc2::runtime::AnyObject =
            objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
        let modal: *mut objc2::runtime::AnyObject = objc2::msg_send![app, modalWindow];
        !modal.is_null()
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn order_window_front_macos(window: &tauri::WebviewWindow) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    if ns_window.is_null() {
        return;
    }
    let _ = catch_objc_exception("order-window-front", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            let _: () = objc2::msg_send![ns_window, orderFrontRegardless];
        });
    });
}

/// Must run on the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn set_window_alpha_macos(window: &tauri::WebviewWindow, alpha: f64) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    if ns_window.is_null() {
        return;
    }
    let _ = catch_objc_exception("set-window-alpha", || unsafe {
        let ns_window = ns_window as *mut objc2::runtime::AnyObject;
        let _: () = objc2::msg_send![ns_window, setAlphaValue: alpha];
    });
}

pub(crate) async fn show_and_focus_plugin_surface_window(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    center_on_cursor: Option<(f64, f64)>,
    close_on_blur: bool,
) -> Result<(), String> {
    let window_clone = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("show-plugin-surface-window", || -> Result<bool, String> {
            let _ = window_clone.unminimize();
            #[cfg(target_os = "macos")]
            {
                if let Ok(ns_window) = window_clone.ns_window() {
                    if !ns_window.is_null() {
                        // Promote standalone utility/plugin surfaces (e.g. Clipboard History)
                        // to HivenKeyablePanel while still hidden so they appear directly above
                        // full-screen Spaces, other desktops, and Launcher without flashing or
                        // triggering a premature blur from styleMask updates.
                        promote_window_to_nonactivating_panel(ns_window);
                        if let Some((width, height)) = center_on_cursor {
                            center_launcher_window(&window_clone, width, height);
                        }
                        unsafe {
                            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
                            let _: () = objc2::msg_send![ns_window, orderFrontRegardless];
                        }
                        rekey_launcher_window_macos(&window_clone)?;
                        return Ok(true);
                    }
                }
            }
            if let Some((width, height)) = center_on_cursor {
                center_launcher_window(&window_clone, width, height);
            }
            window_clone.show().map_err(|error| error.to_string())?;
            window_clone.set_focus().map_err(|error| error.to_string())?;
            Ok(false)
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    let used_panel = rx.await.map_err(|error| error.to_string())??;
    // A retained surface window is reshown without reload, and WebKit does not
    // reliably emit DOM `focus`/`visibilitychange` for it (with or without the
    // panel path), so pages keep a stale caret-less focus. Always run the
    // refocus pass on macOS, but guard persistent windows with is_focused() so
    // we never steal focus if the user already clicked another app within 120ms.
    #[cfg(target_os = "macos")]
    {
        let allow_unfocused_rekey = used_panel && close_on_blur;
        let app = app.clone();
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let first = window.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = catch_objc_exception("plugin-surface-refocus-1", || {
                    if first.is_visible().unwrap_or(false)
                        && (allow_unfocused_rekey || first.is_focused().unwrap_or(false))
                    {
                        let rekeyed = rekey_launcher_window_macos(&first).is_ok();
                        if rekeyed {
                            let _ = first.eval(PANEL_REFOCUS_SCRIPT);
                        }
                    }
                });
            });
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = app.run_on_main_thread(move || {
                let _ = catch_objc_exception("plugin-surface-refocus-2", || {
                    if window.is_visible().unwrap_or(false)
                        && (allow_unfocused_rekey || window.is_focused().unwrap_or(false))
                    {
                        let _ = rekey_launcher_window_macos(&window);
                    }
                });
            });
        });
    }
    Ok(())
}

pub(crate) async fn show_and_focus_quick_editor_window(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    center_on_cursor: Option<(f64, f64)>,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};

    let app_for_main = app.clone();
    let window_clone = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("show-quick-editor-window", || -> Result<bool, String> {
            // Hide Launcher if currently visible so it doesn't float over or compete with Quick Editor.
            if let Some(launcher) = app_for_main.get_webview_window("launcher") {
                if launcher.is_visible().unwrap_or(false) {
                    let _ = launcher.hide();
                    let _ = launcher.emit("hiven://launcher-toggle-hide", ());
                }
            }
            let _ = window_clone.unminimize();
            #[cfg(target_os = "macos")]
            {
                if let Ok(ns_window) = window_clone.ns_window() {
                    if !ns_window.is_null() {
                        promote_window_to_nonactivating_panel(ns_window);
                        if let Some((width, height)) = center_on_cursor {
                            center_launcher_window(&window_clone, width, height);
                        }
                        unsafe {
                            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
                            let _: () = objc2::msg_send![ns_window, orderFrontRegardless];
                        }
                        rekey_launcher_window_macos(&window_clone)?;
                        return Ok(true);
                    }
                }
            }
            if let Some((width, height)) = center_on_cursor {
                center_launcher_window(&window_clone, width, height);
            }
            window_clone.show().map_err(|error| error.to_string())?;
            window_clone.set_focus().map_err(|error| error.to_string())?;
            Ok(false)
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    let _used_panel = rx.await.map_err(|error| error.to_string())??;
    #[cfg(target_os = "macos")]
    {
        let app = app.clone();
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let first = window.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = catch_objc_exception("quick-editor-refocus-1", || {
                    if first.is_visible().unwrap_or(false) && first.is_focused().unwrap_or(false) {
                        let rekeyed = rekey_launcher_window_macos(&first).is_ok();
                        if rekeyed {
                            let _ = first.eval(PANEL_REFOCUS_SCRIPT);
                        }
                    }
                });
            });
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = app.run_on_main_thread(move || {
                let _ = catch_objc_exception("quick-editor-refocus-2", || {
                    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
                        let _ = rekey_launcher_window_macos(&window);
                    }
                });
            });
        });
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn current_foreground_process_id() -> Option<u32> {
    catch_objc_exception("foreground-pid", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let workspace_cls = objc2::runtime::AnyClass::get(c"NSWorkspace")?;
            let workspace: *mut objc2::runtime::AnyObject =
                objc2::msg_send![workspace_cls, sharedWorkspace];
            if workspace.is_null() {
                return None;
            }
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![workspace, frontmostApplication];
            if app.is_null() {
                return None;
            }
            let pid: i32 = objc2::msg_send![app, processIdentifier];
            u32::try_from(pid).ok()
        })
    })
    .ok()
    .flatten()
}

#[cfg(target_os = "macos")]
fn current_foreground_application_name() -> Option<String> {
    catch_objc_exception("foreground-app-name", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let workspace_cls = objc2::runtime::AnyClass::get(c"NSWorkspace")?;
            let workspace: *mut objc2::runtime::AnyObject =
                objc2::msg_send![workspace_cls, sharedWorkspace];
            if workspace.is_null() {
                return None;
            }
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![workspace, frontmostApplication];
            if app.is_null() {
                return None;
            }
            let name: *mut objc2::runtime::AnyObject = objc2::msg_send![app, localizedName];
            if name.is_null() {
                return None;
            }
            let utf8: *const std::ffi::c_char = objc2::msg_send![name, UTF8String];
            if utf8.is_null() {
                return None;
            }
            Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
        })
    })
    .ok()
    .flatten()
}

#[tauri::command]
pub async fn current_foreground_app_name(window: tauri::WebviewWindow) -> Option<String> {
    if require_app_surface_window(&window).is_err() {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        run_on_main_thread_async(window.app_handle(), current_foreground_application_name)
            .await
            .ok()
            .flatten()
    }
}

#[derive(serde::Serialize)]
pub struct ForegroundAppContext {
    #[serde(rename = "appName", skip_serializing_if = "Option::is_none")]
    app_name: Option<String>,
    #[serde(rename = "processId", skip_serializing_if = "Option::is_none")]
    process_id: Option<u32>,
    #[serde(rename = "windowTitle", skip_serializing_if = "Option::is_none")]
    window_title: Option<String>,
}

#[tauri::command]
pub async fn current_foreground_app_context(window: tauri::WebviewWindow) -> ForegroundAppContext {
    if require_host_window(&window).is_err() {
        return ForegroundAppContext {
            app_name: None,
            process_id: None,
            window_title: None,
        };
    }
    #[cfg(target_os = "macos")]
    {
        run_on_main_thread_async(window.app_handle(), || ForegroundAppContext {
            app_name: current_foreground_application_name(),
            process_id: current_foreground_process_id(),
            window_title: None,
        })
        .await
        .unwrap_or(ForegroundAppContext {
            app_name: None,
            process_id: None,
            window_title: None,
        })
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn activate_process(pid: u32) {
    let _ = catch_objc_exception("activate-process", || {
        objc2::rc::autoreleasepool(|_| unsafe {
            let app_cls = match objc2::runtime::AnyClass::get(c"NSRunningApplication") {
                Some(cls) => cls,
                None => return,
            };
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![app_cls, runningApplicationWithProcessIdentifier: pid as i32];
            if app.is_null() {
                return;
            }
            let _: bool = objc2::msg_send![app, activateWithOptions: 2usize];
        });
    });
}

#[cfg(test)]
mod launcher_center_tests {
    use super::{launcher_centered_x, macos_launcher_frame_coords};

    #[test]
    fn requested_width_is_centered_in_physical_monitor_coordinates() {
        assert_eq!(launcher_centered_x(0, 1364, 1.0, 660.0), Some(352));
        assert_eq!(launcher_centered_x(0, 2560, 2.0, 660.0), Some(620));
        assert_eq!(launcher_centered_x(-1920, 1920, 1.0, 660.0), Some(-1290));
        assert_eq!(launcher_centered_x(-1600, 1600, 1.25, 660.0), Some(-1213));
        assert_eq!(launcher_centered_x(-500, 500, 1.0, 660.0), Some(-500));
    }

    #[test]
    fn unknown_or_invalid_geometry_does_not_produce_a_position() {
        for width in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(launcher_centered_x(0, 1364, 1.0, width), None);
        }
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(launcher_centered_x(0, 1364, scale, 660.0), None);
        }
        assert_eq!(launcher_centered_x(i32::MAX, 1000, 1.0, 660.0), None);
    }

    #[test]
    fn mixed_dpi_macos_frame_converts_primary_height_with_primary_scale() {
        // Retina 2x primary (1512x982 pt = 3024x1964 px) + 1x secondary (1920x1080 pt)
        // placed to the right with tops aligned (mon_pos = (1512, 0), y = 216 px).
        let (origin, size) =
            macos_launcher_frame_coords(2142, 216, 1.0, 1964, 2.0, 660.0, 360.0).unwrap();
        // Primary logical height = 982; top of launcher = 982 - 216 = 766; bottom = 406.
        assert_eq!(origin, [2142.0, 406.0]);
        assert_eq!(size, [660.0, 360.0]);

        // 1x primary (1920x1080) + Retina 2x secondary (1512x982 pt = 3024x1964 px)
        // placed to the right (x = 1920*2 + 426*2 = 4692 px, y = 392 px).
        let (origin2, _) =
            macos_launcher_frame_coords(4692, 392, 2.0, 1080, 1.0, 660.0, 360.0).unwrap();
        // Primary logical height = 1080; logical y = 196; top = 884; bottom = 524.
        assert_eq!(origin2, [2346.0, 524.0]);

        assert!(macos_launcher_frame_coords(0, 0, 0.0, 1080, 1.0, 660.0, 360.0).is_none());
        assert!(macos_launcher_frame_coords(0, 0, 1.0, 1080, 0.0, 660.0, 360.0).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keyable_panel_class_registration_is_idempotent_and_non_panicking() {
        let first = super::get_or_register_keyable_panel_class().unwrap();
        let second = super::get_or_register_keyable_panel_class().unwrap();
        assert!(!first.is_null());
        assert_eq!(first, second);
    }
}
