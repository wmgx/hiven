//! Native Launcher window show / hide / resize-session lifecycle.

use crate::ipc_guard::{
    require_app_surface_window, require_host_window, require_launcher_window,
};
#[cfg(target_os = "macos")]
use crate::macos_panel::restore_launcher_first_responder;
use crate::macos_panel::{
    center_launcher_window, monitor_under_cursor, show_launcher_window_without_app_activation,
};
use crate::paste_handoff::{
    apply_restore_foreground_mode, attach_paste_window_events, parse_restore_foreground_mode,
    remember_previous_foreground_app, remember_previous_key_window_label, RestoreForegroundMode,
};
use crate::system_actions::{
    restore_launcher_previous_input_source, switch_to_default_english_input_source,
};
use crate::telemetry::{catch_objc_exception, log_launcher_perf};
use crate::{host_text_export, macos_panel, paste_recovery, plugin_page_windows, toast_hud};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{Emitter, LogicalSize, Manager};

// One width for every launcher view, so switching views never moves the side
// edges. Matches STANDALONE_LAUNCHER_WIDTH in GlobalLauncherGeometry.ts.
const LAUNCHER_WIDTH: f64 = 728.0;
const LAUNCHER_COMPACT_HEIGHT: f64 = 318.0;
const LAUNCHER_MAX_HEIGHT: f64 = 560.0;

static LAUNCHER_RESIZE_STATE: OnceLock<Mutex<crate::launcher_resize_state::LauncherResizeState>> =
    OnceLock::new();

#[tauri::command]
pub(crate) async fn show_launcher_window(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    resume: Option<bool>,
    toggle: Option<bool>,
) -> Result<(), String> {
    require_app_surface_window(&window)?;
    if resume == Some(true) {
        let app_clone = app.clone();
        return app
            .run_on_main_thread(move || {
                let _ = catch_objc_exception("launcher-resume", || {
                    paste_recovery::invalidate_all();
                    if let Some(window) = app_clone.get_webview_window("launcher") {
                        remember_previous_foreground_app();
                        remember_previous_key_window_label(None);
                        if let Err(error) = show_launcher_window_without_app_activation(&window) {
                            eprintln!("[hiven] Failed to resume launcher window: {}", error);
                        } else {
                            toast_hud::notify_state_changed();
                            let _ = window.emit("hiven://launcher-refocus", serde_json::json!({}));
                        }
                    }
                });
            })
            .map_err(|error| error.to_string());
    }
    show_launcher_window_with_options(app, "hiven://launcher-open", toggle == Some(true))
}

pub(crate) fn launcher_resize_state() -> &'static Mutex<crate::launcher_resize_state::LauncherResizeState> {
    LAUNCHER_RESIZE_STATE.get_or_init(|| Mutex::new(Default::default()))
}

fn reset_launcher_window_resize(window: &tauri::WebviewWindow, active: bool) -> Result<(), String> {
    launcher_resize_state()
        .lock()
        .map_err(|error| error.to_string())?
        .reset(active);
    window
        .set_min_size(None::<LogicalSize<f64>>)
        .map_err(|error| error.to_string())?;
    window.set_resizable(false).map_err(|error| error.to_string())
}

#[derive(serde::Serialize)]
pub(crate) struct LauncherWindowResizeSession {
    session: u64,
    revision: u64,
}

#[tauri::command]
pub(crate) fn get_launcher_window_resize_session(
    window: tauri::WebviewWindow,
) -> Result<LauncherWindowResizeSession, String> {
    require_launcher_window(&window)?;
    let state = launcher_resize_state()
        .lock()
        .map_err(|error| error.to_string())?;
    Ok(LauncherWindowResizeSession {
        session: state.session,
        revision: state.revision,
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LauncherWindowResizeRequest {
    session: u64,
    revision: u64,
    resizable: bool,
    #[serde(default)]
    compact_width: bool,
    min_width: Option<f64>,
    min_height: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
}

/// Private launcher-only operation: constraints and an optional initial size
/// belong to the same surface revision. No arbitrary window label is accepted.
#[tauri::command]
pub(crate) async fn configure_launcher_window(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    request: LauncherWindowResizeRequest,
) -> Result<bool, String> {
    require_launcher_window(&window)?;
    for value in [
        request.width,
        request.height,
        request.min_width,
        request.min_height,
    ]
    .into_iter()
    .flatten()
    {
        if !value.is_finite() || value <= 0.0 {
            return Err("Launcher window dimensions must be finite and positive".into());
        }
    }
    if request.compact_width && (request.resizable || request.height.is_none()) {
        return Err("Compact launcher sizing requires a fixed window and explicit height".into());
    }
    if request.compact_width && request.width.is_some() {
        return Err("Compact launcher sizing cannot also specify a width".into());
    }
    if !request.compact_width && request.width.is_some() != request.height.is_some() {
        return Err("Launcher window width and height must be supplied together".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("configure-launcher-window", || {
            let mut state = launcher_resize_state()
                .lock()
                .map_err(|error| error.to_string())?;
            if !state.accept(request.session, request.revision) {
                return Ok(false);
            }
            let scale = window.scale_factor().map_err(|error| error.to_string())?;
            let old_position = window
                .outer_position()
                .map_err(|error| error.to_string())?
                .to_logical::<f64>(scale);
            let old_size = window
                .outer_size()
                .map_err(|error| error.to_string())?
                .to_logical::<f64>(scale);
            let work_area = window
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| window.primary_monitor().ok().flatten())
                .map(|monitor| {
                    let scale = monitor.scale_factor();
                    let area = monitor.work_area();
                    (
                        area.position.to_logical::<f64>(scale),
                        area.size.to_logical::<f64>(scale),
                    )
                });
            let available_width = work_area.as_ref().map_or_else(
                || crate::launcher_resize_state::fallback_dimension(old_size.width, LAUNCHER_WIDTH),
                |(_, size)| size.width,
            );
            let available_height = work_area.as_ref().map_or_else(
                || {
                    crate::launcher_resize_state::fallback_dimension(
                        old_size.height,
                        LAUNCHER_COMPACT_HEIGHT,
                    )
                },
                |(_, size)| size.height,
            );
            let min_width = if request.resizable {
                request.min_width.unwrap_or(1.0).min(available_width)
            } else {
                1.0
            };
            let min_height = if request.resizable {
                request.min_height.unwrap_or(1.0).min(available_height)
            } else {
                1.0
            };
            let min_size = request
                .resizable
                .then(|| LogicalSize::new(min_width, min_height));
            window
                .set_min_size(min_size)
                .map_err(|error| error.to_string())?;
            if window.is_resizable().map_err(|error| error.to_string())? != request.resizable {
                window
                    .set_resizable(request.resizable)
                    .map_err(|error| error.to_string())?;
                #[cfg(target_os = "macos")]
                restore_launcher_first_responder(&window);
            }
            let requested_width = if request.compact_width {
                launcher_default_window_size_for_window(&window).0
            } else {
                request.width.unwrap_or(old_size.width)
            };
            let width =
                crate::launcher_resize_state::fit_dimension(requested_width, min_width, available_width);
            let height = crate::launcher_resize_state::fit_dimension(
                request.height.unwrap_or(old_size.height),
                min_height,
                available_height,
            );
            let same_width = (old_size.width - width).abs() < 0.5;
            let same_height = (old_size.height - height).abs() < 0.5;
            if !same_width || !same_height {
                let mut x = old_position.x + (old_size.width - width) / 2.0;
                let mut y = old_position.y;
                if let Some((origin, area)) = work_area {
                    x = x.clamp(origin.x, origin.x + (area.width - width).max(0.0));
                    y = y.clamp(origin.y, origin.y + (area.height - height).max(0.0));
                }
                #[cfg(target_os = "macos")]
                let applied_atomically =
                    macos_panel::set_window_frame_top_left_macos(&window, x, y, width, height);
                if !applied_atomically {
                    window
                        .set_size(LogicalSize::new(width, height))
                        .map_err(|error| error.to_string())?;
                    window
                        .set_position(tauri::LogicalPosition::new(x, y))
                        .map_err(|error| error.to_string())?;
                }
            }
            Ok(true)
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

pub(crate) fn show_launcher_window_for_hotkey(app: tauri::AppHandle) -> Result<(), String> {
    show_launcher_window_with_options(app, "hiven://launcher-open", true)
}

pub(crate) fn show_launcher_window_with_options(
    app: tauri::AppHandle,
    open_event: &'static str,
    allow_toggle_hide: bool,
) -> Result<(), String> {
    let total_started_at = Instant::now();
    let app_clone = app.clone();
    app.run_on_main_thread(move || {
        let _ = catch_objc_exception("show-launcher-window", || {
            paste_recovery::invalidate_all();
            let main_thread_started_at = Instant::now();
            let existing_launcher = app_clone.get_webview_window("launcher");
            let was_visible = existing_launcher
                .as_ref()
                .and_then(|window| window.is_visible().ok())
                .unwrap_or(false);
            if !was_visible {
                if allow_toggle_hide {
                    if plugin_page_windows::handle_launcher_hotkey(&app_clone) {
                        toast_hud::notify_state_changed();
                        return;
                    }
                } else {
                    plugin_page_windows::hide_visible_page(&app_clone);
                }
                plugin_page_windows::release_launcher();
                let started_at = Instant::now();
                remember_previous_foreground_app();
                remember_previous_key_window_label(None);
                log_launcher_perf("native:remember-foreground-app", started_at, "");
            }

            let started_at = Instant::now();
            let window = if let Some(window) = existing_launcher {
                window
            } else {
                let Some(config) = app_clone
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|window| window.label == "launcher")
                    .cloned()
                else {
                    eprintln!("[hiven] Launcher window config not found");
                    return;
                };
                match tauri::WebviewWindowBuilder::from_config(&app_clone, &config)
                    .and_then(|builder| builder.build())
                {
                    Ok(window) => {
                        attach_paste_window_events(&window);
                        window
                    }
                    Err(error) => {
                        eprintln!("[hiven] Failed to create launcher window: {}", error);
                        return;
                    }
                }
            };
            if !was_visible {
                host_text_export::invalidate_window(&window);
            }
            log_launcher_perf(
                "native:get-or-create-window",
                started_at,
                format!("wasVisible={}", was_visible),
            );

            if was_visible {
                let on_cursor_monitor = match (
                    macos_panel::monitor_under_cursor(&window),
                    window.current_monitor().ok().flatten(),
                ) {
                    (Some(cursor_mon), Some(win_mon)) => {
                        cursor_mon.position() == win_mon.position()
                            && cursor_mon.size() == win_mon.size()
                    }
                    _ => true,
                };
                let is_focused = window.is_focused().unwrap_or(false);
                if allow_toggle_hide && on_cursor_monitor && is_focused {
                    let _ = window.hide();
                    apply_restore_foreground_mode(&app_clone, RestoreForegroundMode::Auto);
                    toast_hud::notify_state_changed();
                    let _ = window.emit("hiven://launcher-toggle-hide", ());
                    return;
                }
                if !on_cursor_monitor {
                    if let Ok(scale) = window.scale_factor() {
                        if let Ok(outer) = window.outer_size() {
                            let size = outer.to_logical::<f64>(scale);
                            center_launcher_window(&window, size.width, size.height);
                        }
                    }
                }
            }

            let mut requested_launcher_width = None;
            if !was_visible {
                let started_at = Instant::now();
                if let Err(error) = reset_launcher_window_resize(&window, true) {
                    eprintln!(
                        "[hiven] Failed to reset launcher resize mode before show: {}",
                        error
                    );
                }
                let (compact_width, compact_height) =
                    launcher_default_window_size_for_window(&window);
                match window.set_size(LogicalSize::new(compact_width, compact_height)) {
                    Ok(()) => requested_launcher_width = Some((compact_width, compact_height)),
                    Err(error) => eprintln!(
                        "[hiven] Failed to compact launcher window before show: {}",
                        error
                    ),
                }
                log_launcher_perf(
                    "native:resize-before-show",
                    started_at,
                    format!("width={} height={}", compact_width, compact_height),
                );
            }
            if !was_visible {
                let started_at = Instant::now();
                if let Err(error) = switch_to_default_english_input_source() {
                    eprintln!(
                        "[hiven] Failed to switch launcher input source to default English: {}",
                        error
                    );
                }
                log_launcher_perf("native:switch-input-source", started_at, "");
            }
            let started_at = Instant::now();
            if let Err(error) = show_launcher_window_without_app_activation(&window) {
                eprintln!("[hiven] Failed to show launcher window: {}", error);
                return;
            }
            toast_hud::notify_state_changed();
            log_launcher_perf("native:show-window", started_at, "");
            if !was_visible {
                if let Some((width, height)) = requested_launcher_width {
                    let started_at = Instant::now();
                    center_launcher_window(&window, width, height);
                    log_launcher_perf("native:center-window", started_at, "");
                }
                let started_at = Instant::now();
                let _ = window.emit(open_event, serde_json::json!({}));
                log_launcher_perf("native:emit-launcher-open", started_at, "");
            } else if open_event != "hiven://launcher-open" {
                let _ = window.emit(open_event, serde_json::json!({}));
            } else {
                let started_at = Instant::now();
                let _ = window.emit("hiven://launcher-refocus", serde_json::json!({}));
                log_launcher_perf("native:emit-launcher-refocus", started_at, "");
            }
            log_launcher_perf(
                "native:main-thread-open",
                main_thread_started_at,
                format!("wasVisible={}", was_visible),
            );
        });
    })
    .map_err(|error| error.to_string())?;
    log_launcher_perf(
        "native:show-launcher-window-for-hotkey",
        total_started_at,
        "",
    );
    Ok(())
}

fn launcher_default_window_size_for_window(window: &tauri::WebviewWindow) -> (f64, f64) {
    monitor_under_cursor(window)
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())
        .map(|_| (LAUNCHER_WIDTH, LAUNCHER_MAX_HEIGHT))
        .unwrap_or((LAUNCHER_WIDTH, LAUNCHER_COMPACT_HEIGHT))
}

#[tauri::command]
pub(crate) async fn hide_launcher_window(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    restore_foreground: Option<String>,
) -> Result<(), String> {
    require_host_window(&window)?;
    let mode = parse_restore_foreground_mode(restore_foreground.as_deref());
    let app_clone = app.clone();
    app.run_on_main_thread(move || {
        let _ = catch_objc_exception("hide-launcher-window", || {
            paste_recovery::invalidate_window("launcher", None);
            plugin_page_windows::release_launcher();
            let mut was_visible = false;
            if let Some(window) = app_clone.get_webview_window("launcher") {
                was_visible = window.is_visible().unwrap_or(false);
                host_text_export::invalidate_window(&window);
                if let Err(error) = restore_launcher_previous_input_source() {
                    eprintln!("[hiven] Failed to restore launcher input source: {}", error);
                }
                if let Err(error) = window.hide() {
                    eprintln!("[hiven] Failed to hide launcher window: {}", error);
                }
                if let Err(error) = reset_launcher_window_resize(&window, false) {
                    eprintln!(
                        "[hiven] Failed to reset launcher resize mode after hide: {}",
                        error
                    );
                }
                let (width, height) = launcher_default_window_size_for_window(&window);
                if let Err(error) = window.set_size(LogicalSize::new(width, height)) {
                    eprintln!(
                        "[hiven] Failed to compact launcher window after hide: {}",
                        error
                    );
                }
            }
            // A page in front still needs the app it will paste into.
            if was_visible || !plugin_page_windows::has_visible_page(&app_clone) {
                apply_restore_foreground_mode(&app_clone, mode);
            }
        });
    })
    .map_err(|error| error.to_string())
}
