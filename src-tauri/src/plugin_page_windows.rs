//! Plugin pages that live in their own window but behave as one step of the launcher.
//!
//! A page appears exactly where the launcher is and the launcher steps aside, so
//! keeping a page open (⌘D) never has to move its contents anywhere.

use crate::ipc_guard::require_own_plugin_surface_or_host;
use crate::launcher_window::show_launcher_window_with_options;
use crate::macos_panel::{
    set_window_alpha_macos, set_window_frame_top_left_macos, show_and_focus_plugin_surface_window,
    show_launcher_window_without_app_activation, PANEL_REFOCUS_SCRIPT,
};
use crate::paste_handoff::{
    apply_restore_foreground_mode, remember_previous_foreground_app,
    remember_previous_key_window_label, RestoreForegroundMode,
};
use crate::surface_windows::{
    ensure_plugin_surface_window, hide_plugin_surface, mark_plugin_surface_visible,
    plugin_surface_closes_on_blur, plugin_surface_window_label, set_plugin_surface_close_on_blur,
    touch_plugin_surface_window, PluginSurfaceWindowSpec,
};
use crate::system_actions::{
    restore_launcher_previous_input_source, switch_to_default_english_input_source,
};
use crate::telemetry::{catch_objc_exception, log_launcher_perf};
use crate::{host_text_export, paste_recovery, toast_hud};
use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, LogicalSize, Manager};

/// Same outer frame as the launcher, transparent gutter included.
const PAGE_WIDTH: f64 = 728.0;
const PAGE_HEIGHT: f64 = 640.0;
const PAGE_MIN_HEIGHT: f64 = 318.0;
/// The outgoing window stays underneath until the incoming one has painted.
pub(crate) const SWAP_OVERLAP: Duration = Duration::from_millis(50);
/// Matches LAUNCHER_BLUR_RETAIN_MS: the launcher hotkey returns to a page left this recently.
const RETURN_WINDOW: Duration = Duration::from_secs(20);
/// WebKit draws nothing while a window is hidden; stop waiting for its first frame after this.
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_millis(400);
/// Answered by `useReportFirstFrame` with `plugin_page_painted`.
const REPORT_PAINTED_SCRIPT: &str = "window.dispatchEvent(new Event('hiven:report-first-frame'))";
/// A loaded page reopens in milliseconds; loading it again takes 200 to 700 ms.
const PAGE_DESTROY_TIMEOUT_MS: u64 = 600_000;

#[derive(Default)]
struct Pages {
    /// Windows currently acting as a launcher step (not kept open by the user).
    showing: HashSet<String>,
    /// Pages handing focus back to the launcher; their blur is not a dismissal.
    leaving: HashSet<String>,
    /// The page last dismissed by switching apps.
    left: Option<(String, Instant)>,
    /// The launcher is hidden behind a page with its search still in place.
    launcher_waiting: bool,
}

impl Pages {
    fn show(&mut self, label: &str, launcher_waiting: bool) {
        self.showing.insert(label.into());
        self.leaving.remove(label);
        self.left = None;
        self.launcher_waiting = launcher_waiting;
    }
    fn forget(&mut self, label: &str) -> bool {
        if self.left.as_ref().is_some_and(|(left, _)| left == label) {
            self.left = None;
        }
        self.showing.remove(label)
    }
    fn take_left(&mut self, now: Instant) -> Option<String> {
        let (label, at) = self.left.take()?;
        (now.saturating_duration_since(at) < RETURN_WINDOW).then_some(label)
    }
}

fn pages() -> MutexGuard<'static, Pages> {
    static PAGES: OnceLock<Mutex<Pages>> = OnceLock::new();
    PAGES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn visible_page(app: &tauri::AppHandle) -> Option<(String, tauri::WebviewWindow)> {
    let labels: Vec<String> = pages().showing.iter().cloned().collect();
    labels.into_iter().find_map(|label| {
        let window = app.get_webview_window(&label)?;
        window.is_visible().unwrap_or(false).then_some((label, window))
    })
}

pub(crate) fn has_visible_page(app: &tauri::AppHandle) -> bool {
    visible_page(app).is_some()
}

pub(crate) fn is_leaving(label: &str) -> bool {
    pages().leaving.contains(label)
}

/// The window closed, or the user kept it: it is no longer a step of the launcher.
pub(crate) fn forget(label: &str) -> bool {
    pages().forget(label)
}

/// The launcher starts over or closes, so no page may resume its old search.
pub(crate) fn release_launcher() {
    pages().launcher_waiting = false;
}

/// The page was dismissed by moving to another window.
pub(crate) fn left_by_blur(app: &tauri::AppHandle, label: &str) {
    if forget(label) && visible_page(app).is_none() {
        pages().left = Some((label.into(), Instant::now()));
    }
}

/// The launcher hotkey while no launcher is visible: dismiss the page in front,
/// or bring back the one just left. True when a page took the key press.
pub(crate) fn handle_launcher_hotkey(app: &tauri::AppHandle) -> bool {
    if let Some((label, window)) = visible_page(app) {
        forget(&label);
        hide_plugin_surface(app, &window, &label, PAGE_DESTROY_TIMEOUT_MS);
        apply_restore_foreground_mode(app, RestoreForegroundMode::Auto);
        end_launcher_session(app);
        return true;
    }
    let left = pages().take_left(Instant::now());
    let Some((label, window)) =
        left.and_then(|label| app.get_webview_window(&label).map(|window| (label, window)))
    else {
        return false;
    };
    remember_previous_foreground_app();
    remember_previous_key_window_label(None);
    touch_plugin_surface_window(&label);
    let launcher_waiting = pages().launcher_waiting;
    pages().show(&label, launcher_waiting);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if show_and_focus_plugin_surface_window(&app, &window, None, true).await.is_ok() {
            mark_plugin_surface_visible(&app, &label);
        }
    });
    true
}

/// Something else opens the launcher on purpose: the page steps aside first.
pub(crate) fn hide_visible_page(app: &tauri::AppHandle) {
    if let Some((label, window)) = visible_page(app) {
        forget(&label);
        hide_plugin_surface(app, &window, &label, PAGE_DESTROY_TIMEOUT_MS);
    }
}

/// Drop the search waiting behind a page.
pub(crate) fn end_launcher_session(app: &tauri::AppHandle) {
    release_launcher();
    if let Some(launcher) = app.get_webview_window("launcher") {
        let _ = launcher.emit("hiven://launcher-toggle-hide", ());
    }
}

pub(crate) async fn on_main_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    label: &'static str,
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(catch_objc_exception(label, task).and_then(|inner| inner));
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

fn first_frame() -> &'static tokio::sync::watch::Sender<String> {
    static PAINTED: OnceLock<tokio::sync::watch::Sender<String>> = OnceLock::new();
    PAINTED.get_or_init(|| tokio::sync::watch::channel(String::new()).0)
}

/// The calling page has drawn its contents on screen.
#[tauri::command]
pub(crate) fn plugin_page_painted(caller: tauri::WebviewWindow) -> Result<(), String> {
    require_own_plugin_surface_or_host(&caller, caller.label())?;
    first_frame().send_replace(caller.label().to_string());
    Ok(())
}

/// Returns once the page has drawn, or after a short limit.
pub(crate) async fn wait_for_first_frame(window: &tauri::WebviewWindow) {
    let started_at = Instant::now();
    let painted = wait_for_report(window.label(), FIRST_FRAME_TIMEOUT, || {
        window.eval(REPORT_PAINTED_SCRIPT).is_ok()
    })
    .await;
    log_launcher_perf("native:window.first-frame", started_at, format!("painted={painted}"));
}

/// Run `request`, then wait for that window to call `plugin_page_painted`.
pub(crate) async fn wait_for_report(label: &str, limit: Duration, request: impl FnOnce() -> bool) -> bool {
    let mut painted = first_frame().subscribe();
    first_frame().send_replace(String::new());
    request() && matches!(tokio::time::timeout(limit, painted.wait_for(|seen| seen == label)).await, Ok(Ok(_)))
}

pub(crate) fn logical_frame(window: &tauri::WebviewWindow) -> Result<(f64, f64, f64, f64), String> {
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let position = window.outer_position().map_err(|error| error.to_string())?.to_logical::<f64>(scale);
    let size = window.outer_size().map_err(|error| error.to_string())?.to_logical::<f64>(scale);
    Ok((position.x, position.y, size.width, size.height))
}

pub(crate) fn set_frame(window: &tauri::WebviewWindow, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if set_window_frame_top_left_macos(window, x, y, width, height) {
        return Ok(());
    }
    window.set_size(LogicalSize::new(width, height)).map_err(|error| error.to_string())?;
    window.set_position(tauri::LogicalPosition::new(x, y)).map_err(|error| error.to_string())
}

/// `none`: must be created. `ready`: loaded and hidden, contents intact. `kept`: the user kept it open.
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_page_window_state(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
) -> Result<&'static str, String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let Some(window) = app.get_webview_window(&label) else {
        return Ok("none");
    };
    if window.is_visible().unwrap_or(false) && !plugin_surface_closes_on_blur(&label) {
        return Ok("kept");
    }
    // Opening it again supersedes the pending cleanup.
    touch_plugin_surface_window(&label);
    Ok("ready")
}

/// Load the page while the launcher is still in front.
#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn prepare_plugin_page_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
    title: Option<String>,
    resizable: Option<bool>,
) -> Result<(), String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let started_at = Instant::now();
    ensure_plugin_surface_window(
        &app,
        &label,
        PluginSurfaceWindowSpec {
            title: title.unwrap_or_else(|| surface_id.clone()),
            source,
            plugin_id,
            surface_id,
            width: PAGE_WIDTH,
            height: PAGE_HEIGHT,
            min_width: PAGE_WIDTH,
            min_height: PAGE_MIN_HEIGHT,
            resizable: resizable.unwrap_or(false),
            destroy_timeout_ms: PAGE_DESTROY_TIMEOUT_MS,
            page: true,
        },
    )?;
    log_launcher_perf("native:plugin-page.prepare", started_at, "");
    Ok(())
}

/// Put the loaded page where the launcher is, then let the launcher step aside.
#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn show_plugin_page_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    source: String,
    plugin_id: String,
    surface_id: String,
    fit_content: Option<bool>,
) -> Result<(), String> {
    let label = plugin_surface_window_label(&source, &plugin_id, &surface_id);
    require_own_plugin_surface_or_host(&caller, &label)?;
    let started_at = Instant::now();
    let window = app
        .get_webview_window(&label)
        .ok_or("Plugin page window is not prepared")?;
    paste_recovery::invalidate_all();
    let (task_app, task_window, task_label) = (app.clone(), window.clone(), label.clone());
    let (launcher_visible, height) = on_main_thread(&app, "place-plugin-page", move || {
        host_text_export::invalidate_window(&task_window);
        let launcher = task_app
            .get_webview_window("launcher")
            .filter(|launcher| launcher.is_visible().unwrap_or(false));
        let height = if fit_content == Some(true) {
            logical_frame(&task_window)?.3
        } else {
            PAGE_HEIGHT
        };
        if let Some(launcher) = &launcher {
            let (x, y, width, _) = logical_frame(launcher)?;
            set_frame(&task_window, x + (width - PAGE_WIDTH) / 2.0, y, PAGE_WIDTH, height)?;
        } else {
            remember_previous_foreground_app();
            remember_previous_key_window_label(None);
        }
        touch_plugin_surface_window(&task_label);
        set_plugin_surface_close_on_blur(&task_label, true);
        pages().show(&task_label, launcher.is_some());
        // See-through until it has drawn, so nobody sees an empty panel.
        set_window_alpha_macos(&task_window, 0.0);
        Ok((launcher.is_some(), height))
    })
    .await?;
    let center = (!launcher_visible).then_some((PAGE_WIDTH, height));
    let shown = show_and_focus_plugin_surface_window(&app, &window, center, true).await;
    if shown.is_ok() {
        wait_for_first_frame(&window).await;
    }
    let opaque = window.clone();
    on_main_thread(&app, "reveal-plugin-page", move || {
        set_window_alpha_macos(&opaque, 1.0);
        Ok(())
    })
    .await?;
    if let Err(error) = shown {
        forget(&label);
        release_launcher();
        return Err(error);
    }
    mark_plugin_surface_visible(&app, &label);
    toast_hud::notify_state_changed();
    log_launcher_perf(
        "native:plugin-page.show",
        started_at,
        format!("fromLauncher={launcher_visible}"),
    );
    if launcher_visible {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SWAP_OVERLAP).await;
            let task_app = app.clone();
            let _ = on_main_thread(&app, "launcher-step-aside", move || {
                // Going back this quickly already returned the launcher to the front.
                let still_in_page = {
                    let pages = pages();
                    pages.launcher_waiting && !pages.leaving.contains(&label)
                };
                if !still_in_page {
                    return Ok(());
                }
                if let Some(launcher) = task_app.get_webview_window("launcher") {
                    host_text_export::invalidate_window(&launcher);
                    // A page is for writing: give back the input source the user had.
                    let _ = restore_launcher_previous_input_source();
                    launcher.hide().map_err(|error| error.to_string())?;
                }
                Ok(())
            })
            .await;
        });
    }
    Ok(())
}

/// Content-sized pages keep their top edge and follow the height of their content.
#[tauri::command]
pub(crate) async fn fit_plugin_page_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    height: f64,
) -> Result<(), String> {
    require_own_plugin_surface_or_host(&caller, caller.label())?;
    if !caller.label().starts_with("plugin-surface:") || !height.is_finite() {
        return Err("Invalid plugin page size".into());
    }
    let height = height.clamp(PAGE_MIN_HEIGHT, PAGE_HEIGHT);
    on_main_thread(&app, "fit-plugin-page", move || {
        let (x, y, width, current) = logical_frame(&caller)?;
        if (current - height).abs() < 0.5 {
            return Ok(());
        }
        set_frame(&caller, x, y, width, height)
    })
    .await
}

/// Back: return to the launcher where the page is, with its search still in place.
#[tauri::command]
pub(crate) async fn leave_plugin_page_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    require_own_plugin_surface_or_host(&caller, caller.label())?;
    let label = caller.label().to_string();
    if !label.starts_with("plugin-surface:") {
        return Err("Only plugin pages can return to the launcher".into());
    }
    let (task_app, page, task_label) = (app.clone(), caller.clone(), label.clone());
    let reopen = on_main_thread(&app, "leave-plugin-page", move || {
        paste_recovery::invalidate_all();
        let launcher_waiting = {
            let mut pages = pages();
            pages.forget(&task_label);
            pages.leaving.insert(task_label);
            std::mem::take(&mut pages.launcher_waiting)
        };
        let Some(launcher) = task_app.get_webview_window("launcher") else {
            return Ok(true);
        };
        if launcher.is_visible().unwrap_or(false) {
            return Ok(false);
        }
        if !launcher_waiting {
            return Ok(true);
        }
        let (x, y, width, _) = logical_frame(&page)?;
        let (_, _, launcher_width, launcher_height) = logical_frame(&launcher)?;
        set_frame(&launcher, x + (width - launcher_width) / 2.0, y, launcher_width, launcher_height)?;
        let _ = switch_to_default_english_input_source();
        show_launcher_window_without_app_activation(&launcher)?;
        let _ = launcher.emit("hiven://launcher-refocus", serde_json::json!({}));
        Ok(false)
    })
    .await;
    if !matches!(reopen, Ok(false)) {
        if let Err(error) = show_launcher_window_with_options(app.clone(), "hiven://launcher-open", false) {
            pages().leaving.remove(&label);
            return Err(error);
        }
    }
    tokio::time::sleep(SWAP_OVERLAP).await;
    let task_app = app.clone();
    on_main_thread(&app, "plugin-page-left", move || {
        // A reshown WebView keeps a stale, caret-less focus until it is focused again.
        if let Some(launcher) = task_app.get_webview_window("launcher") {
            if launcher.is_focused().unwrap_or(false) {
                let _ = launcher.eval(PANEL_REFOCUS_SCRIPT);
            }
        }
        // Reopened during the overlap: it belongs to the user again.
        if pages().showing.contains(&label) {
            return Ok(());
        }
        hide_plugin_surface(&task_app, &caller, &label, PAGE_DESTROY_TIMEOUT_MS);
        pages().leaving.remove(&label);
        toast_hud::notify_state_changed();
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_left_recently_returns_once_and_only_within_the_window() {
        let start = Instant::now();
        let mut pages = Pages { left: Some(("page".into(), start)), ..Default::default() };
        assert_eq!(pages.take_left(start + Duration::from_secs(19)).as_deref(), Some("page"));
        assert_eq!(pages.take_left(start + Duration::from_secs(19)), None);
        pages.left = Some(("page".into(), start));
        assert_eq!(pages.take_left(start + RETURN_WINDOW), None);
    }

    #[test]
    fn closing_or_keeping_a_page_never_brings_it_back() {
        let mut pages = Pages::default();
        pages.show("page", true);
        assert!(pages.launcher_waiting);
        pages.left = Some(("page".into(), Instant::now()));
        assert!(pages.forget("page"));
        assert!(pages.left.is_none());
        assert!(!pages.forget("page"));
    }
}
