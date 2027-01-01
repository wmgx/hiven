//! Settings in a window of their own (⌘D), and the launcher work they ask for.
//!
//! The settings window ranks with the detached quick editor. Installing plugins,
//! updating the app and owning global shortcuts stay with the launcher: settings
//! hand it one of the tasks below and wait for the result.

use crate::ipc_guard::{require_launcher_window, require_settings_window, SETTINGS_WINDOW_LABEL};
use crate::macos_panel::{
    order_window_front_macos, set_window_alpha_macos, set_window_floating_level_macos,
    show_and_focus_plugin_surface_window,
};
use crate::paste_handoff::attach_paste_window_events;
use crate::plugin_page_windows::{
    logical_frame, on_main_thread, set_frame, wait_for_first_frame, wait_for_report, SWAP_OVERLAP,
};
use crate::telemetry::{catch_objc_exception, log_launcher_perf};
use crate::{paste_recovery, toast_hud};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

const MIN_WIDTH: f64 = 640.0;
const MIN_HEIGHT: f64 = 420.0;
const LOAD_TIMEOUT: Duration = Duration::from_secs(4);

fn require_tab(tab: &str) -> Result<(), String> {
    matches!(tab, "settings" | "ai" | "plugins")
        .then_some(())
        .ok_or_else(|| "Unknown settings tab".to_string())
}

async fn close_launcher(app: &tauri::AppHandle) -> Result<(), String> {
    let task_app = app.clone();
    on_main_thread(app, "settings-launcher-step-aside", move || {
        if let Some(launcher) = task_app.get_webview_window("launcher") {
            let _ = launcher.hide();
            let _ = launcher.emit("hiven://launcher-toggle-hide", ());
        }
        toast_hud::notify_state_changed();
        Ok(())
    })
    .await
}

/// Bring an open settings window to the front instead of showing settings twice.
#[tauri::command]
pub(crate) async fn focus_settings_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    tab: String,
) -> Result<bool, String> {
    require_launcher_window(&caller)?;
    require_tab(&tab)?;
    let Some(window) = app.get_webview_window(SETTINGS_WINDOW_LABEL) else {
        return Ok(false);
    };
    if !window.is_visible().unwrap_or(false) {
        return Ok(false);
    }
    let _ = window.emit_to(SETTINGS_WINDOW_LABEL, "hiven://settings-tab", tab);
    show_and_focus_plugin_surface_window(&app, &window, None, false).await?;
    close_launcher(&app).await?;
    Ok(true)
}

/// Move settings out of the launcher, to a window exactly where the launcher is.
#[tauri::command]
pub(crate) async fn show_settings_window(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    tab: String,
) -> Result<(), String> {
    require_launcher_window(&caller)?;
    require_tab(&tab)?;
    if app.get_webview_window(SETTINGS_WINDOW_LABEL).is_some() {
        return Err("Settings are already open in their own window".into());
    }
    let started_at = Instant::now();
    paste_recovery::invalidate_all();
    let (x, y, width, height) = logical_frame(&caller)?;

    let mut built = None;
    let loaded = wait_for_report(SETTINGS_WINDOW_LABEL, LOAD_TIMEOUT, || {
        built = Some(build(&app, &tab, width, height));
        matches!(built, Some(Ok(_)))
    })
    .await;
    let window = built.ok_or("Settings window was not created")??;
    if !loaded {
        let _ = window.destroy();
        return Err("Settings window did not load".into());
    }

    let placed = window.clone();
    on_main_thread(&app, "place-settings-window", move || {
        set_frame(&placed, x, y, width, height)?;
        // See-through until it has drawn, so nobody sees an empty panel.
        set_window_alpha_macos(&placed, 0.0);
        Ok(())
    })
    .await?;
    let shown = show_and_focus_plugin_surface_window(&app, &window, None, false).await;
    if shown.is_ok() {
        wait_for_first_frame(&window).await;
    }
    let opaque = window.clone();
    on_main_thread(&app, "reveal-settings-window", move || {
        set_window_alpha_macos(&opaque, 1.0);
        Ok(())
    })
    .await?;
    if let Err(error) = shown {
        let _ = window.destroy();
        return Err(error);
    }
    log_launcher_perf("native:settings-window.show", started_at, "");
    tokio::time::sleep(SWAP_OVERLAP).await;
    close_launcher(&app).await
}

fn build(
    app: &tauri::AppHandle,
    tab: &str,
    width: f64,
    height: f64,
) -> Result<tauri::WebviewWindow, String> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        SETTINGS_WINDOW_LABEL,
        tauri::WebviewUrl::App(format!("index.html?window=settings&tab={tab}").into()),
    )
    .title("Hiven")
    .inner_size(width, height)
    .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(true)
    .visible(false)
    .focused(false)
    .skip_taskbar(false)
    .disable_drag_drop_handler()
    .build()
    .map_err(|error| error.to_string())?;
    attach_paste_window_events(&window);
    let level_window = window.clone();
    window.on_window_event(move |event| {
        let _ = catch_objc_exception("settings-window-event", || match event {
            tauri::WindowEvent::Focused(false) => set_window_floating_level_macos(&level_window, false),
            tauri::WindowEvent::Focused(true) => order_window_front_macos(&level_window),
            _ => {}
        });
    });
    Ok(window)
}

// ─── Tasks for the launcher ──────────────────────────────────────────────────

/// Everything the settings window may ask for. Each has a handler in `settingsLauncherTasks.ts`.
const TASKS: &[&str] = &[
    "plugin.enable",
    "plugin.disable",
    "plugin.reload",
    "plugin.uninstall",
    "plugin.check-update",
    "plugin.update",
    "plugin.import-folder",
    "plugin.import-zip",
    "plugin.import-zip-url",
    "plugin.import-github",
    "plugin.open-folder",
    "plugin.dev-watch",
    "plugin.dev-unwatch",
    "plugin.dev-reload",
    "plugin.dev-remove",
    "app.check-update",
    "app.install-update",
    "app.relaunch",
    "app.set-locale",
    "app.permissions",
    "hotkeys.pause",
    "hotkeys.resume",
];
/// Downloads may be slow; this only frees requests nobody will ever answer.
const TASK_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, serde::Serialize)]
pub(crate) struct SettingsTask {
    id: u64,
    name: String,
    args: Vec<Value>,
}

#[derive(Default)]
struct Tasks {
    last_id: u64,
    queued: Vec<SettingsTask>,
    replies: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
}

impl Tasks {
    fn add(&mut self, name: String, args: Vec<Value>) -> Result<(u64, oneshot::Receiver<Result<Value, String>>), String> {
        if !TASKS.contains(&name.as_str()) {
            return Err("Settings cannot request this task".into());
        }
        self.last_id += 1;
        let (tx, rx) = oneshot::channel();
        self.replies.insert(self.last_id, tx);
        self.queued.push(SettingsTask { id: self.last_id, name, args });
        Ok((self.last_id, rx))
    }
    fn drop_task(&mut self, id: u64) {
        self.queued.retain(|task| task.id != id);
        self.replies.remove(&id);
    }
}

fn tasks() -> MutexGuard<'static, Tasks> {
    static ALL: OnceLock<Mutex<Tasks>> = OnceLock::new();
    ALL.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[tauri::command]
pub(crate) async fn settings_task_run(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    name: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    require_settings_window(&caller)?;
    let (id, reply) = tasks().add(name, args)?;
    // The event only wakes the launcher; it reads the task itself from here.
    if let Err(error) = app.emit_to("launcher", "hiven://settings-task", ()) {
        tasks().drop_task(id);
        return Err(error.to_string());
    }
    match tokio::time::timeout(TASK_TIMEOUT, reply).await {
        Ok(Ok(result)) => result,
        _ => {
            tasks().drop_task(id);
            Err("The launcher did not finish this task".into())
        }
    }
}

#[tauri::command]
pub(crate) fn settings_tasks_take(caller: tauri::WebviewWindow) -> Result<Vec<SettingsTask>, String> {
    require_launcher_window(&caller)?;
    Ok(std::mem::take(&mut tasks().queued))
}

#[tauri::command]
pub(crate) fn settings_task_finish(
    caller: tauri::WebviewWindow,
    id: u64,
    value: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    require_launcher_window(&caller)?;
    if let Some(reply) = tasks().replies.remove(&id) {
        let _ = reply.send(match error {
            Some(error) => Err(error),
            None => Ok(value.unwrap_or(Value::Null)),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_tasks_reach_the_launcher_and_a_dropped_one_is_forgotten() {
        let mut tasks = Tasks::default();
        assert!(tasks.add("shell.run".into(), vec![]).is_err());
        assert!(tasks.queued.is_empty() && tasks.replies.is_empty());
        let (id, _reply) = tasks.add("plugin.enable".into(), vec!["demo".into()]).unwrap();
        assert_eq!(tasks.queued.len(), 1);
        tasks.drop_task(id);
        assert!(tasks.queued.is_empty() && tasks.replies.is_empty());
    }
}
