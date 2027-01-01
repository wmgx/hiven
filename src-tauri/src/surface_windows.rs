//! Native window lifecycle for Detached Quick Editor and standalone Plugin Surface windows.

use crate::ipc_guard::{
    require_app_surface_window, require_host_window, require_own_plugin_surface_or_host,
};
use crate::macos_panel::{
    app_modal_dialog_open_macos, monitor_under_cursor, order_window_front_macos, set_window_floating_level_macos,
    show_and_focus_plugin_surface_window, show_and_focus_quick_editor_window,
};
use crate::paste_handoff::{
    attach_paste_window_events, refresh_previous_foreground_app, remember_previous_foreground_app,
    remember_previous_key_window_label,
};
use crate::surface_registry::{
    emit_surface_registry_mark_state, emit_surface_registry_upsert, now_millis,
    plugin_surface_registry_record, surface_registry_mark_record_state,
    surface_registry_upsert_record, SurfaceInstanceRecord,
};
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_async;
use crate::telemetry::{catch_objc_exception, log_launcher_perf};
use crate::{
    host_text_export, paste_recovery, plugin_page_windows, plugin_png_export, plugin_surface_handoff,
    toast_hud,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{LogicalSize, Manager};

const PLUGIN_SURFACE_WINDOW_DEFAULT_WIDTH: f64 = 900.0;
const PLUGIN_SURFACE_WINDOW_DEFAULT_HEIGHT: f64 = 640.0;
const PLUGIN_SURFACE_WINDOW_DEFAULT_MIN_WIDTH: f64 = 320.0;
const PLUGIN_SURFACE_WINDOW_DEFAULT_MIN_HEIGHT: f64 = 240.0;
const PLUGIN_SURFACE_WINDOW_DEFAULT_DESTROY_TIMEOUT_MS: u64 = 120_000;
const QUICK_EDITOR_WINDOW_LABEL: &str = "quick-editor";
const QUICK_EDITOR_WINDOW_WIDTH: f64 = 900.0;
const QUICK_EDITOR_WINDOW_HEIGHT: f64 = 680.0;
const QUICK_EDITOR_WINDOW_MIN_WIDTH: f64 = 480.0;
const QUICK_EDITOR_WINDOW_MIN_HEIGHT: f64 = 320.0;

// Whether each live plugin window closes on blur. The user can keep a window
// open after it was created, so this cannot be captured by its event handler.
static PLUGIN_SURFACE_CLOSE_ON_BLUR: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
static PLUGIN_SURFACE_WINDOW_TOKENS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
static PLUGIN_SURFACE_DESTROY_TIMERS: OnceLock<
    Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
> = OnceLock::new();

/// Quick Editor's default size, clamped to fit whichever monitor it opens on.
fn quick_editor_default_window_size(window: &tauri::WebviewWindow) -> (f64, f64) {
    monitor_under_cursor(window)
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let logical_w = monitor.size().width as f64 / scale;
            let logical_h = monitor.size().height as f64 / scale;
            (
                QUICK_EDITOR_WINDOW_WIDTH.min(logical_w * 0.92),
                QUICK_EDITOR_WINDOW_HEIGHT.min(logical_h * 0.88),
            )
        })
        .unwrap_or((QUICK_EDITOR_WINDOW_WIDTH, QUICK_EDITOR_WINDOW_HEIGHT))
}

#[tauri::command]
pub(crate) async fn show_quick_editor_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    require_app_surface_window(&caller)?;
    paste_recovery::invalidate_all();
    if let Some(window) = app.get_webview_window(QUICK_EDITOR_WINDOW_LABEL) {
        let on_cursor_monitor = match (
            monitor_under_cursor(&window),
            window.current_monitor().ok().flatten(),
        ) {
            (Some(cursor_mon), Some(win_mon)) => {
                cursor_mon.position() == win_mon.position() && cursor_mon.size() == win_mon.size()
            }
            _ => true,
        };
        let center_size = if !on_cursor_monitor {
            window
                .scale_factor()
                .ok()
                .and_then(|scale| {
                    window
                        .outer_size()
                        .ok()
                        .map(|outer| outer.to_logical::<f64>(scale))
                })
                .map(|size| (size.width, size.height))
        } else {
            None
        };
        show_and_focus_quick_editor_window(&app, &window, center_size).await?;
        toast_hud::notify_state_changed();
        return Ok(());
    }

    let window = tauri::WebviewWindowBuilder::new(
        &app,
        QUICK_EDITOR_WINDOW_LABEL,
        tauri::WebviewUrl::App("index.html?window=quick-editor".into()),
    )
    .title("Quick Editor")
    .inner_size(QUICK_EDITOR_WINDOW_WIDTH, QUICK_EDITOR_WINDOW_HEIGHT)
    .min_inner_size(
        QUICK_EDITOR_WINDOW_MIN_WIDTH,
        QUICK_EDITOR_WINDOW_MIN_HEIGHT,
    )
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(true)
    .visible(false)
    .focused(false)
    .skip_taskbar(false)
    .disable_drag_drop_handler()
    .center()
    .build()
    .map_err(|e| e.to_string())?;

    attach_paste_window_events(&window);
    let level_window = window.clone();
    window.on_window_event(move |event| {
        let _ = catch_objc_exception("quick-editor-window-event", || match event {
            tauri::WindowEvent::Focused(false) => {
                set_window_floating_level_macos(&level_window, false);
            }
            tauri::WindowEvent::Focused(true) => {
                order_window_front_macos(&level_window);
            }
            _ => {}
        });
    });

    let (quick_width, quick_height) = quick_editor_default_window_size(&window);
    window
        .set_size(LogicalSize::new(quick_width, quick_height))
        .map_err(|e| e.to_string())?;
    show_and_focus_quick_editor_window(&app, &window, Some((quick_width, quick_height))).await?;
    toast_hud::notify_state_changed();
    Ok(())
}

#[tauri::command]
pub(crate) async fn close_quick_editor_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    require_host_window(&caller)?;
    paste_recovery::invalidate_window(QUICK_EDITOR_WINDOW_LABEL, None);
    if let Some(window) = app.get_webview_window(QUICK_EDITOR_WINDOW_LABEL) {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PluginSurfacePasteTarget {
    Launcher,
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn show_plugin_surface_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
    title: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    min_width: Option<f64>,
    min_height: Option<f64>,
    resizable: Option<bool>,
    destroy_timeout_ms: Option<u64>,
    paste_target: Option<PluginSurfacePasteTarget>,
) -> Result<(), String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let started_at = Instant::now();
    paste_recovery::invalidate_all();
    let title = title.unwrap_or_else(|| surface_id.clone());
    let width = width.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_WIDTH);
    let height = height.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_HEIGHT);
    let min_width = min_width.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_MIN_WIDTH);
    let min_height = min_height.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_MIN_HEIGHT);
    let resizable = resizable.unwrap_or(true);
    let destroy_timeout_ms =
        destroy_timeout_ms.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_DESTROY_TIMEOUT_MS);

    touch_plugin_surface_window(&label);
    let existing_window = app.get_webview_window(&label);
    let was_visible = existing_window
        .as_ref()
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false);
    if !was_visible {
        #[cfg(target_os = "macos")]
        {
            let _ = run_on_main_thread_async(&app, remember_previous_foreground_app).await;
        }
        let previous_key_window_label = app
            .webview_windows()
            .into_iter()
            .find(|(window_label, window)| {
                window_label != &label
                    && window_label != "toast-hud"
                    && window.is_focused().unwrap_or(false)
            })
            .map(|(window_label, _)| window_label)
            .filter(|window_label| {
                !(window_label == "launcher"
                    && matches!(paste_target, Some(PluginSurfacePasteTarget::Launcher)))
            });
        remember_previous_key_window_label(previous_key_window_label);
    }
    // Reopening a window the user kept open must not make it dismissable again.
    let close_on_blur = !was_visible || plugin_surface_closes_on_blur(&label);
    set_plugin_surface_close_on_blur(&label, close_on_blur);
    let created = existing_window.is_none();
    let window = if let Some(window) = existing_window {
        host_text_export::invalidate_window(&window);
        window
            .set_min_size(Some(LogicalSize::new(min_width, min_height)))
            .map_err(|error| error.to_string())?;
        window
            .set_resizable(resizable)
            .map_err(|error| error.to_string())?;
        window
            .set_size(LogicalSize::new(width, height))
            .map_err(|error| error.to_string())?;
        window
    } else {
        ensure_plugin_surface_window(
            &app,
            &label,
            PluginSurfaceWindowSpec {
                source: source.clone(),
                plugin_id: plugin_id.clone(),
                surface_id: surface_id.clone(),
                title: title.clone(),
                width,
                height,
                min_width,
                min_height,
                resizable,
                destroy_timeout_ms,
                page: false,
            },
        )?
    };

    let center_on_cursor = if !was_visible {
        Some((width, height))
    } else {
        let on_cursor_monitor = match (
            monitor_under_cursor(&window),
            window.current_monitor().ok().flatten(),
        ) {
            (Some(cursor_mon), Some(win_mon)) => {
                cursor_mon.position() == win_mon.position() && cursor_mon.size() == win_mon.size()
            }
            _ => true,
        };
        if !on_cursor_monitor {
            Some((width, height))
        } else {
            None
        }
    };
    let shown =
        show_and_focus_plugin_surface_window(&app, &window, center_on_cursor, close_on_blur).await;
    log_launcher_perf(
        "native:plugin-surface.show",
        started_at,
        format!(
            "existing={} wasVisible={was_visible} ok={}",
            !created,
            shown.is_ok()
        ),
    );
    shown?;
    toast_hud::notify_state_changed();
    let surface =
        plugin_surface_registry_record(label, source, plugin_id, surface_id, title, "visible");
    surface_registry_upsert_record(surface.clone())?;
    emit_surface_registry_upsert(&app, &surface);
    Ok(())
}

pub(crate) struct PluginSurfaceWindowSpec {
    pub(crate) source: String,
    pub(crate) plugin_id: String,
    pub(crate) surface_id: String,
    pub(crate) title: String,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) min_width: f64,
    pub(crate) min_height: f64,
    pub(crate) resizable: bool,
    pub(crate) destroy_timeout_ms: u64,
    /// Takes the launcher's place instead of being a separate tool window.
    pub(crate) page: bool,
}

/// The window for this surface, created hidden when it does not exist yet.
pub(crate) fn ensure_plugin_surface_window(
    app: &tauri::AppHandle,
    label: &str,
    spec: PluginSurfaceWindowSpec,
) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let mut url = plugin_surface_window_url(&spec.source, &spec.plugin_id, &spec.surface_id);
    if spec.page {
        url.push_str("&page=1");
    }
    let window = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App(url.into()))
        .title(spec.title.clone())
        .inner_size(spec.width, spec.height)
        .min_inner_size(spec.min_width, spec.min_height)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(spec.resizable)
        .visible(false)
        .focused(false)
        .skip_taskbar(false)
        .disable_drag_drop_handler()
        .center()
        .build()
        .map_err(|error| error.to_string())?;
    attach_plugin_surface_window_events(
        &window,
        app.clone(),
        PluginSurfaceWindowEventConfig {
            label: label.to_string(),
            source: spec.source,
            plugin_id: spec.plugin_id,
            surface_id: spec.surface_id,
            title: spec.title,
            destroy_timeout_ms: spec.destroy_timeout_ms,
        },
    );
    Ok(window)
}

/// Record and announce that an existing plugin window is on screen.
pub(crate) fn mark_plugin_surface_visible(app: &tauri::AppHandle, label: &str) {
    let last_active_at = now_millis();
    let _ = surface_registry_mark_record_state(label, "visible", last_active_at);
    emit_surface_registry_mark_state(app, label, "visible", last_active_at);
}

/// Hide a plugin window, revoke its pending work and schedule its cleanup.
pub(crate) fn hide_plugin_surface(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    label: &str,
    destroy_timeout_ms: u64,
) {
    paste_recovery::invalidate_window(label, None);
    plugin_surface_handoff::invalidate_window(app, label);
    host_text_export::invalidate_window(window);
    let token = touch_plugin_surface_window(label);
    let _ = window.hide();
    let last_active_at = now_millis();
    let _ = surface_registry_mark_record_state(label, "hidden", last_active_at);
    emit_surface_registry_mark_state(app, label, "hidden", last_active_at);
    schedule_plugin_surface_window_destroy(app.clone(), label.to_string(), token, destroy_timeout_ms);
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn hide_plugin_surface_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
    destroy_timeout_ms: Option<u64>,
) -> Result<(), String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let destroy_timeout_ms =
        destroy_timeout_ms.unwrap_or(PLUGIN_SURFACE_WINDOW_DEFAULT_DESTROY_TIMEOUT_MS);
    plugin_page_windows::forget(&label);
    paste_recovery::invalidate_window(&label, None);
    plugin_surface_handoff::invalidate_window(&app, &label);
    let token = touch_plugin_surface_window(&label);
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(());
    };
    host_text_export::invalidate_window(&window);
    window.hide().map_err(|error| error.to_string())?;
    let last_active_at = now_millis();
    surface_registry_mark_record_state(&label, "hidden", last_active_at)?;
    emit_surface_registry_mark_state(&app, &label, "hidden", last_active_at);
    schedule_plugin_surface_window_destroy(app, label, token, destroy_timeout_ms);
    Ok(())
}

/// The user keeps the calling plugin window open until it is closed explicitly.
#[tauri::command]
pub(crate) fn keep_plugin_surface_window_open(caller: tauri::WebviewWindow) -> Result<(), String> {
    require_own_plugin_surface_or_host(&caller, caller.label())?;
    if !caller.label().starts_with("plugin-surface:") {
        return Err("Only plugin windows can be kept open".into());
    }
    set_plugin_surface_close_on_blur(caller.label(), false);
    if plugin_page_windows::forget(caller.label()) {
        plugin_page_windows::end_launcher_session(caller.app_handle());
    }
    Ok(())
}

/// Bring back a window the user kept open. False when there is none to return to.
#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn focus_kept_plugin_surface_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
) -> Result<bool, String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(false);
    };
    if plugin_surface_closes_on_blur(&label) || !window.is_visible().unwrap_or(false) {
        return Ok(false);
    }
    show_and_focus_plugin_surface_window(&app, &window, None, false).await?;
    Ok(true)
}

fn plugin_surface_close_on_blur() -> &'static Mutex<HashMap<String, bool>> {
    PLUGIN_SURFACE_CLOSE_ON_BLUR.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn plugin_surface_closes_on_blur(label: &str) -> bool {
    plugin_surface_close_on_blur()
        .lock()
        .ok()
        .and_then(|windows| windows.get(label).copied())
        .unwrap_or(true)
}

pub(crate) fn set_plugin_surface_close_on_blur(label: &str, close_on_blur: bool) {
    if let Ok(mut windows) = plugin_surface_close_on_blur().lock() {
        windows.insert(label.to_string(), close_on_blur);
    }
}

pub(crate) fn plugin_surface_window_label(source: &str, plugin_id: &str, surface_id: &str) -> String {
    format!("plugin-surface:{source}:{plugin_id}:{surface_id}")
}

fn plugin_surface_window_url(source: &str, plugin_id: &str, surface_id: &str) -> String {
    format!(
        "index.html?window=plugin-surface&source={}&pluginId={}&surfaceId={}",
        url_query_encode(source),
        url_query_encode(plugin_id),
        url_query_encode(surface_id)
    )
}

fn url_query_encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn plugin_surface_window_tokens() -> &'static Mutex<HashMap<String, u64>> {
    PLUGIN_SURFACE_WINDOW_TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn plugin_surface_destroy_timers(
) -> &'static Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>> {
    PLUGIN_SURFACE_DESTROY_TIMERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_plugin_surface_window_destroy(label: &str) {
    if let Ok(mut timers) = plugin_surface_destroy_timers().lock() {
        if let Some(handle) = timers.remove(label) {
            handle.abort();
        }
    }
}

pub(crate) fn touch_plugin_surface_window(label: &str) -> u64 {
    cancel_plugin_surface_window_destroy(label);
    let Ok(mut tokens) = plugin_surface_window_tokens().lock() else {
        return 0;
    };
    let token = tokens.get(label).copied().unwrap_or(0).wrapping_add(1);
    tokens.insert(label.to_string(), token);
    token
}

pub(crate) fn current_plugin_surface_window_token(label: &str) -> Option<u64> {
    plugin_surface_window_tokens()
        .lock()
        .ok()
        .and_then(|tokens| tokens.get(label).copied())
}

fn clear_plugin_surface_window_token(label: &str) {
    cancel_plugin_surface_window_destroy(label);
    if let Ok(mut tokens) = plugin_surface_window_tokens().lock() {
        tokens.remove(label);
    }
}

struct PluginSurfaceWindowEventConfig {
    label: String,
    source: String,
    plugin_id: String,
    surface_id: String,
    title: String,
    destroy_timeout_ms: u64,
}

fn attach_plugin_surface_window_events(
    window: &tauri::WebviewWindow,
    app: tauri::AppHandle,
    config: PluginSurfaceWindowEventConfig,
) {
    let PluginSurfaceWindowEventConfig {
        label,
        source,
        plugin_id,
        surface_id,
        title,
        destroy_timeout_ms,
    } = config;
    let instance = paste_recovery::register_window(&label, Some(destroy_timeout_ms));
    plugin_surface_handoff::register_draft_window(&label, instance);
    let export_window = window.clone();
    let left_while_open = AtomicBool::new(false);
    window.on_window_event(move |event| {
        let _ = catch_objc_exception("plugin-surface-window-event", || match event {
            tauri::WindowEvent::Focused(false) => {
                let instance_current = paste_recovery::is_window_current(&label, instance);
                let expected_blur_consumed =
                    instance_current && paste_recovery::consume_blur(&label, instance);
                log_launcher_perf(
                    "native:paste-recovery.blur",
                    Instant::now(),
                    format!(
                        "pluginSurface=true currentInstance={instance_current} expectedBlurConsumed={expected_blur_consumed}",
                    ),
                );
                let close_on_blur = plugin_surface_closes_on_blur(&label);
                left_while_open.store(!close_on_blur, Ordering::SeqCst);
                if !instance_current || expected_blur_consumed {
                    return;
                }
                log_launcher_perf(
                    "native:paste-recovery.cancel-request",
                    Instant::now(),
                    "reason=unexpected-blur pluginSurface=true",
                );
                paste_recovery::invalidate_window(&label, Some(instance));
                if plugin_page_windows::is_leaving(&label) {
                    return;
                }
                if !close_on_blur {
                    set_window_floating_level_macos(&export_window, false);
                    return;
                }
                if host_text_export::has_open_surface_dialog(&export_window)
                    || plugin_png_export::has_open_png_export_dialog(&export_window)
                    // The page's own file picker, not the user moving away.
                    || app_modal_dialog_open_macos()
                {
                    return;
                }
                plugin_surface_handoff::invalidate_window(&app, &label);
                host_text_export::invalidate_window(&export_window);
                let token = touch_plugin_surface_window(&label);
                if let Some(window) = app.get_webview_window(&label) {
                    let _ = window.hide();
                }
                plugin_page_windows::left_by_blur(&app, &label);
                let last_active_at = now_millis();
                let _ = surface_registry_mark_record_state(&label, "hidden", last_active_at);
                emit_surface_registry_mark_state(&app, &label, "hidden", last_active_at);
                schedule_plugin_surface_window_destroy(
                    app.clone(),
                    label.clone(),
                    token,
                    destroy_timeout_ms,
                );
            }
            tauri::WindowEvent::Focused(true) => {
                if !plugin_surface_closes_on_blur(&label) {
                    order_window_front_macos(&export_window);
                }
                // The user may have switched apps meanwhile: paste into the current one.
                if left_while_open.swap(false, Ordering::SeqCst) {
                    refresh_previous_foreground_app();
                }
                toast_hud::notify_state_changed();
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if !paste_recovery::is_window_current(&label, instance) {
                    return;
                }
                toast_hud::invalidate_owner(export_window.app_handle(), &label);
                plugin_page_windows::forget(&label);
                plugin_surface_handoff::invalidate_window(&app, &label);
                host_text_export::invalidate_window(&export_window);
                paste_recovery::invalidate_window(&label, Some(instance));
                let token = touch_plugin_surface_window(&label);
                let _ = export_window.hide();
                let last_active_at = now_millis();
                let _ = surface_registry_mark_record_state(&label, "hidden", last_active_at);
                emit_surface_registry_mark_state(&app, &label, "hidden", last_active_at);
                schedule_plugin_surface_window_destroy(
                    app.clone(),
                    label.clone(),
                    token,
                    destroy_timeout_ms,
                );
            }
            tauri::WindowEvent::Destroyed => {
                toast_hud::invalidate_owner(export_window.app_handle(), &label);
                plugin_surface_handoff::invalidate_window(&app, &label);
                host_text_export::invalidate_window(&export_window);
                if !paste_recovery::destroyed(&label, instance) {
                    return;
                }
                plugin_surface_handoff::remove_draft_window(&label, instance);
                plugin_page_windows::forget(&label);
                clear_plugin_surface_window_token(&label);
                if let Ok(mut windows) = plugin_surface_close_on_blur().lock() {
                    windows.remove(&label);
                }
                let last_active_at = now_millis();
                let destroyed_surface = plugin_surface_registry_record(
                    label.clone(),
                    source.clone(),
                    plugin_id.clone(),
                    surface_id.clone(),
                    title.clone(),
                    "destroyed",
                );
                let destroyed_surface = SurfaceInstanceRecord {
                    last_active_at,
                    ..destroyed_surface
                };
                let _ = surface_registry_upsert_record(destroyed_surface.clone());
                emit_surface_registry_upsert(&app, &destroyed_surface);
            }
            _ => {}
        });
    });
}

pub(crate) fn schedule_plugin_surface_window_destroy(
    app: tauri::AppHandle,
    label: String,
    token: u64,
    destroy_timeout_ms: u64,
) {
    let Some(instance) = paste_recovery::window_instance(&label) else {
        return;
    };
    cancel_plugin_surface_window_destroy(&label);
    let timer_label = label.clone();
    let handle = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(destroy_timeout_ms)).await;
        let app_for_main_thread = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = catch_objc_exception("plugin-surface-destroy", || {
                if current_plugin_surface_window_token(&label) != Some(token)
                    || !paste_recovery::is_window_current(&label, instance)
                    || plugin_surface_handoff::retain_draft_window(&label, instance)
                {
                    return;
                }
                if let Some(window) = app_for_main_thread.get_webview_window(&label) {
                    paste_recovery::invalidate_window(&label, Some(instance));
                    let _ = window.destroy();
                }
                clear_plugin_surface_window_token(&label);
            });
        });
    });
    if let Ok(mut timers) = plugin_surface_destroy_timers().lock() {
        if let Some(previous) = timers.insert(timer_label, handle) {
            previous.abort();
        }
    }
}
