//! Foreground focus memory, paste-recovery lease handoff, synthetic Cmd/Ctrl+V
//! injection, and macOS Accessibility permission checks.

use crate::ipc_guard::reject_toast_hud;
use crate::macos_panel::{
    activate_process, current_foreground_process_id, show_launcher_window_without_app_activation,
};
use crate::surface_registry::{
    emit_surface_registry_mark_state, now_millis, surface_registry_mark_record_state,
};
use crate::surface_windows::{schedule_plugin_surface_window_destroy, touch_plugin_surface_window};
use crate::system_actions::restore_launcher_previous_input_source;
#[cfg(target_os = "macos")]
use crate::telemetry::run_on_main_thread_sync;
use crate::telemetry::{catch_objc_exception, log_launcher_perf};
use crate::{host_text_export, launcher_resize_state, paste_recovery, toast_hud};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

static PREVIOUS_FOREGROUND_PROCESS_ID: OnceLock<Mutex<Option<u32>>> = OnceLock::new();
// Label of whichever hiven webview window held macOS keyboard focus (key
// window) at the moment a plugin surface window (e.g. clipboard history) was
// opened. A non-activating panel — the launcher, or quick editor rendered
// inside it — can be the key window while NSWorkspace's frontmost app is
// still an external app; in that case the paste target is this hiven window,
// not the "foreground app" tracked by PREVIOUS_FOREGROUND_PROCESS_ID.
static PREVIOUS_KEY_WINDOW_LABEL: OnceLock<Mutex<Option<String>>> = OnceLock::new();

/// How `hide_launcher_window` should handle the remembered previous app.
/// - `auto` (default): restore only if focus has not already moved to a third app
/// - `never`: blur-dismiss / user already chose a new frontmost — do not steal focus
/// - `force`: always restore (rare; paste uses `hide_launcher_and_paste` instead)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RestoreForegroundMode {
    Auto,
    Never,
    Force,
}

pub(crate) fn parse_restore_foreground_mode(value: Option<&str>) -> RestoreForegroundMode {
    match value.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("never") => RestoreForegroundMode::Never,
        Some("force") => RestoreForegroundMode::Force,
        _ => RestoreForegroundMode::Auto,
    }
}

fn previous_foreground_process_id() -> &'static Mutex<Option<u32>> {
    PREVIOUS_FOREGROUND_PROCESS_ID.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "macos")]
pub(crate) fn last_previous_foreground_process_id() -> Option<u32> {
    previous_foreground_process_id()
        .lock()
        .ok()
        .and_then(|guard| *guard)
}

pub(crate) fn remember_previous_foreground_app() {
    let previous = current_foreground_process_id().filter(|pid| *pid != std::process::id());
    if let Ok(mut stored) = previous_foreground_process_id().lock() {
        *stored = previous;
    }
}

/// Returning to a window that stayed open: follow the user to the app now in
/// front. Keep the captured target when it has not changed.
pub(crate) fn refresh_previous_foreground_app() {
    let Some(current) = current_foreground_process_id().filter(|pid| *pid != std::process::id())
    else {
        return;
    };
    let changed = previous_foreground_process_id()
        .lock()
        .map(|mut stored| stored.replace(current) != Some(current))
        .unwrap_or(false);
    if changed {
        remember_previous_key_window_label(None);
    }
}

fn previous_key_window_label() -> &'static Mutex<Option<String>> {
    PREVIOUS_KEY_WINDOW_LABEL.get_or_init(|| Mutex::new(None))
}

pub(crate) fn remember_previous_key_window_label(label: Option<String>) {
    // Always overwrite (including with None) — a stale label from a previous
    // open would otherwise leak into a later, unrelated paste and redirect it
    // to the wrong window.
    if let Ok(mut stored) = previous_key_window_label().lock() {
        *stored = label;
    }
}

fn take_previous_foreground_process_id() -> Option<u32> {
    previous_foreground_process_id()
        .lock()
        .ok()
        .and_then(|mut stored| stored.take())
}

pub(crate) fn apply_restore_foreground_mode(app: &tauri::AppHandle, mode: RestoreForegroundMode) {
    match mode {
        RestoreForegroundMode::Never => {
            // Drop memory so a later hide does not surprise-restore.
            let _ = take_previous_foreground_process_id();
        }
        RestoreForegroundMode::Force => {
            if let Some(pid) = take_previous_foreground_process_id() {
                activate_process(pid);
            }
        }
        RestoreForegroundMode::Auto => {
            let Some(pid) = take_previous_foreground_process_id() else {
                return;
            };
            let our_pid = std::process::id();
            if let Some(current) = current_foreground_process_id() {
                // Non-activating panel dismiss leaves the previous app already frontmost;
                // re-activating it disturbs its focused input / key window.
                if current == pid {
                    return;
                }
                // User switched to a third-party app: never steal focus back.
                if current != our_pid {
                    return;
                }
                // User activated another Hiven window (e.g. Quick Editor or a plugin surface):
                // do not yank focus away back to the older external app.
                let other_hiven_visible = app.webview_windows().iter().any(|(label, win)| {
                    label != "launcher"
                        && label != "toast-hud"
                        && win.is_visible().unwrap_or(false)
                });
                if other_hiven_visible {
                    return;
                }
            }
            activate_process(pid);
        }
    }
}

/// Drop remembered "previous app" so `hide_launcher` does not undo an intentional switch
/// (focus window / launch app). Call after successfully activating a new frontmost target.
pub(crate) fn clear_previous_foreground_app() {
    paste_recovery::invalidate_all();
    if let Ok(mut stored) = previous_foreground_process_id().lock() {
        *stored = None;
    }
}

pub(crate) fn attach_paste_window_events(window: &tauri::WebviewWindow) {
    let label = window.label().to_string();
    let instance = paste_recovery::register_window(&label, None);
    let export_window = window.clone();
    window.on_window_event(move |event| {
        let _ = catch_objc_exception("paste-window-event", || match event {
            tauri::WindowEvent::Focused(false) => {
                let expected_blur_consumed = paste_recovery::consume_blur(&label, instance);
                log_launcher_perf(
                    "native:paste-recovery.blur",
                    Instant::now(),
                    format!("pluginSurface=false expectedBlurConsumed={expected_blur_consumed}"),
                );
                if !expected_blur_consumed {
                    log_launcher_perf(
                        "native:paste-recovery.cancel-request",
                        Instant::now(),
                        "reason=unexpected-blur pluginSurface=false",
                    );
                    paste_recovery::invalidate_window(&label, Some(instance));
                }
            }
            tauri::WindowEvent::Focused(true) => {
                toast_hud::notify_state_changed();
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if label == "launcher" {
                    // Keep the resident launcher webview alive so global hotkeys never die on accidental close.
                    api.prevent_close();
                    let _ = export_window.hide();
                    toast_hud::notify_state_changed();
                    return;
                }
                toast_hud::invalidate_owner(export_window.app_handle(), &label);
                host_text_export::invalidate_window(&export_window);
                paste_recovery::invalidate_window(&label, Some(instance));
            }
            tauri::WindowEvent::Destroyed => {
                toast_hud::invalidate_owner(export_window.app_handle(), &label);
                host_text_export::invalidate_window(&export_window);
                paste_recovery::destroyed(&label, instance);
                if label == "launcher" {
                    if let Ok(mut state) = launcher_resize_state().lock() {
                        state.reset(false);
                    }
                }
            }
            _ => {}
        });
    });
}

// Restore input source and hide whichever window actually invoked the paste command,
// then resolve the foreground paste target. Both the launcher's non-activating panel and an activating
// plugin surface window (e.g. the clipboard history panel opened via
// Cmd+Shift+V) call this same path. Independent surfaces may stay visible,
// but must still hand keyboard focus back to the paste target.
async fn hide_window_and_resolve_foreground_target(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    keep_open: bool,
    attempt: Option<std::sync::Arc<paste_recovery::Attempt>>,
) -> Result<(Option<u32>, bool), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_for_main_thread = app.clone();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("paste-hide-handoff", || {
            let app = app_for_main_thread;
            if let Some(attempt) = attempt.as_ref() {
                paste_recovery::arm(attempt, window.is_focused().unwrap_or(false))?;
                attempt.ensure_active()?;
                attempt.mark_handoff();
            }
            if window.label() == "launcher" {
                // Input source restoration is launcher-specific; plugin surface
                // windows never touch the keyboard input source.
                if let Err(error) = restore_launcher_previous_input_source() {
                    eprintln!("[hiven] Failed to restore launcher input source: {}", error);
                }
            }
            if !keep_open {
                host_text_export::invalidate_window(&window);
                window.hide().map_err(|error| error.to_string())?;
                if let Some(attempt) = attempt.as_ref() {
                    attempt.mark_hidden();
                }
            }
            if let Some(attempt) = attempt.as_ref() {
                attempt.ensure_active()?;
            }
            // Keep the captured target available for a retry after failed delivery.
            let retain_target = keep_open || attempt.is_some();
            let target_pid = previous_foreground_process_id()
                .lock()
                .ok()
                .and_then(|mut stored| if retain_target { *stored } else { stored.take() });
            let key_label = previous_key_window_label()
                .lock()
                .ok()
                .and_then(|mut stored| if retain_target { stored.clone() } else { stored.take() });
            // If hiven itself held keyboard focus (a non-activating panel like
            // the launcher/quick editor, or a detached window such as a
            // standalone quick editor) when the surface window was opened, the
            // real target is that hiven window — not the "remembered pid" above.
            let target_is_self = key_label
                .as_ref()
                .and_then(|label| app.get_webview_window(label))
                .map(|target_window| {
                    if current_foreground_process_id() == Some(std::process::id()) {
                        if let Err(error) = target_window.set_focus() {
                            eprintln!(
                                "[hiven] Failed to focus previous key window: {}",
                                error
                            );
                        }
                    } else if let Err(error) =
                        show_launcher_window_without_app_activation(&target_window)
                    {
                        eprintln!(
                            "[hiven] Failed to restore previous key window without activation: {}",
                            error
                        );
                    }
                })
                .is_some();
            if !target_is_self {
                if let Some(pid) = target_pid {
                    if current_foreground_process_id() != Some(pid) {
                        activate_process(pid);
                    }
                }
            }
            Ok((target_pid, target_is_self))
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn begin_paste_attempt(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<String, String> {
    reject_toast_hud(&window)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("begin-paste-attempt", || {
            if !window.is_visible().map_err(|error| error.to_string())? {
                return Err(paste_recovery::cancelled_error());
            }
            paste_recovery::begin(window.label())
                .map(|attempt| attempt.id.clone())
                .ok_or_else(paste_recovery::cancelled_error)
        })
        .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_paste_attempt(window: tauri::WebviewWindow, attempt_id: String) {
    if reject_toast_hud(&window).is_err() {
        return;
    }
    log_launcher_perf(
        "native:paste-recovery.cancel-request",
        Instant::now(),
        format!(
            "reason=frontend current={}",
            paste_recovery::current(window.label(), &attempt_id).is_ok(),
        ),
    );
    paste_recovery::cancel(window.label(), &attempt_id);
}

// Diagnosis uses only fixed stages and booleans. Never log the owner ID,
// window label, paste target, clipboard content, or raw platform error.
fn log_paste_recovery_window_state(
    stage: &'static str,
    window: &tauri::WebviewWindow,
    attempt: &paste_recovery::Attempt,
    delivery_succeeded: bool,
) {
    let focused = window.is_focused();
    log_launcher_perf(
        stage,
        Instant::now(),
        format!(
            "deliverySucceeded={} current={} hidden={} expectedBlurPending={} focusKnown={} focused={}",
            delivery_succeeded,
            paste_recovery::current(window.label(), &attempt.id).is_ok(),
            attempt.was_hidden(),
            attempt.expected_blur_pending(),
            focused.is_ok(),
            focused.unwrap_or(false),
        ),
    );
}

/// Recover only the original native window. In particular, never invoke a show
/// command here: that would start a new session and capture a new paste target.
async fn finish_paste_attempt(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    attempt: std::sync::Arc<paste_recovery::Attempt>,
    succeeded: bool,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_for_main_thread = app.clone();
    app.run_on_main_thread(move || {
        let result = catch_objc_exception("finish-paste-attempt", || {
            log_paste_recovery_window_state(
                "native:paste-recovery.finish-enter",
                &window,
                &attempt,
                succeeded,
            );
            let inner = (|| {
                if paste_recovery::current(window.label(), &attempt.id).is_err() {
                    return Err(paste_recovery::cancelled_error());
                }
                attempt.disarm_blur();
                if succeeded {
                    if attempt.was_hidden() {
                        if let Some(timeout) = attempt.destroy_timeout_ms {
                            let label = window.label();
                            let token = touch_plugin_surface_window(label);
                            let last_active_at = now_millis();
                            let _ = surface_registry_mark_record_state(label, "hidden", last_active_at);
                            emit_surface_registry_mark_state(
                                &app_for_main_thread,
                                label,
                                "hidden",
                                last_active_at,
                            );
                            schedule_plugin_surface_window_destroy(
                                app_for_main_thread.clone(),
                                label.to_string(),
                                token,
                                timeout,
                            );
                        }
                    }
                    return Ok(());
                }
                if attempt.needs_recovery() {
                    attempt.ensure_active()?;
                    if window.label() == "launcher" {
                        show_launcher_window_without_app_activation(&window)?;
                    } else {
                        if attempt.was_hidden() {
                            window.show().map_err(|error| error.to_string())?;
                        }
                        attempt.ensure_active()?;
                        window.set_focus().map_err(|error| error.to_string())?;
                    }
                }
                Ok(())
            })();
            log_paste_recovery_window_state(
                "native:paste-recovery.finish-exit",
                &window,
                &attempt,
                succeeded,
            );
            inner
        })
        .and_then(|inner| inner);
        log_launcher_perf(
            "native:paste-recovery.finish-result",
            Instant::now(),
            format!(
                "succeeded={} cancelled={}",
                result.is_ok(),
                result
                    .as_ref()
                    .is_err_and(|error| error.starts_with(paste_recovery::CANCELLED)),
            ),
        );
        paste_recovery::cancel(window.label(), &attempt.id);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

// Combines hide_launcher_window + simulate_paste into a single native command.
// Once the launcher WebView is hidden, macOS throttles its JS timers, so running
// the foreground focus handoff and synthetic Cmd/Ctrl+V natively in Rust avoids JS throttling.
#[tauri::command]
pub(crate) async fn hide_launcher_and_paste(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    keep_open: Option<bool>,
    attempt_id: Option<String>,
) -> Result<(), String> {
    reject_toast_hud(&window)?;
    let started_at = Instant::now();
    let outcome = async {
        let attempt = match attempt_id {
            Some(id) => paste_recovery::current(window.label(), &id)?,
            None => {
                let id = begin_paste_attempt(window.clone(), app.clone()).await?;
                paste_recovery::current(window.label(), &id)?
            }
        };
        // Claim once before any async work. A duplicate invocation must not finish
        // or recover the original invocation's still-running lease.
        attempt.claim()?;
        let keep_open = keep_open.unwrap_or(false);
        let result = perform_owned_paste(window.clone(), app.clone(), keep_open, attempt.clone()).await;
        let recovery = finish_paste_attempt(window, app, attempt, result.is_ok()).await;
        match (result, recovery) {
            (_, Err(error)) if error.starts_with(paste_recovery::CANCELLED) => Err(error),
            (Err(error), Err(recovery)) => {
                Err(format!("{error}; paste window recovery failed: {recovery}"))
            }
            (result, _) => result,
        }
    }
    .await;
    log_launcher_perf(
        "native:paste-recovery.result",
        started_at,
        format!(
            "succeeded={} cancelled={}",
            outcome.is_ok(),
            outcome
                .as_ref()
                .is_err_and(|error| error.starts_with(paste_recovery::CANCELLED)),
        ),
    );
    outcome
}

async fn perform_owned_paste(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    keep_open: bool,
    attempt: std::sync::Arc<paste_recovery::Attempt>,
) -> Result<(), String> {
    attempt.ensure_active()?;
    let (target_pid, target_is_self) =
        hide_window_and_resolve_foreground_target(window, app.clone(), keep_open, Some(attempt.clone())).await?;

    // Phase 2 (blocking thread): the launcher WebView is throttled once hidden, so
    // the focus-handoff wait and the synthetic Cmd/Ctrl+V must run natively.
    tokio::task::spawn_blocking(move || {
        wait_for_foreground_handoff_then_paste(&app, target_pid, target_is_self, &attempt)
    })
    .await
    .map_err(|e| format!("spawn_blocking failed: {}", e))?
}

#[cfg(target_os = "macos")]
fn wait_for_foreground_handoff_then_paste(
    app: &tauri::AppHandle,
    target_pid: Option<u32>,
    target_is_self: bool,
    attempt: &paste_recovery::Attempt,
) -> Result<(), String> {
    const POLL_INTERVAL_MS: u64 = 20;
    const MAX_WAIT_MS: u64 = 1000;
    // Browser address bars and other focused text fields may restore after the
    // app activation notification, so give the first responder a short settle window.
    const SETTLE_DELAY_MS: u64 = 120;

    if target_is_self {
        std::thread::sleep(Duration::from_millis(SETTLE_DELAY_MS));
        attempt.ensure_active()?;
        return simulate_paste_impl();
    }

    let target_pid = target_pid.ok_or("No foreground paste target was captured")?;
    let started_at = Instant::now();
    let deadline = started_at + Duration::from_millis(MAX_WAIT_MS);
    loop {
        attempt.ensure_active()?;
        let current_pid = run_on_main_thread_sync(app, current_foreground_process_id)
            .ok()
            .flatten();
        if current_pid == Some(target_pid) {
            break;
        }
        if Instant::now() >= deadline {
            return Err("The paste target did not regain foreground focus".into());
        }
        std::thread::sleep(Duration::from_millis(POLL_INTERVAL_MS));
    }
    std::thread::sleep(Duration::from_millis(SETTLE_DELAY_MS));
    attempt.ensure_active()?;
    let current_pid = run_on_main_thread_sync(app, current_foreground_process_id)
        .ok()
        .flatten();
    if current_pid != Some(target_pid) {
        return Err("The foreground paste target changed before delivery".into());
    }
    simulate_paste_impl()
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PasteAvailability {
    Unsupported,
    AccessibilityRequired,
    CanAttempt,
}

pub(crate) fn paste_availability_for(platform: &str, accessibility_trusted: bool) -> PasteAvailability {
    match platform {
        "macos" if !accessibility_trusted => PasteAvailability::AccessibilityRequired,
        "macos" | "windows" => PasteAvailability::CanAttempt,
        _ => PasteAvailability::Unsupported,
    }
}

// This check must never prompt, write the clipboard, or change window focus.
// Permission/focus can change after preflight; the actual paste still may fail.
#[tauri::command]
pub(crate) fn get_paste_availability(window: tauri::WebviewWindow) -> PasteAvailability {
    if reject_toast_hud(&window).is_err() {
        return PasteAvailability::Unsupported;
    }
    #[cfg(target_os = "macos")]
    let accessibility_trusted = ax_is_trusted(false);
    paste_availability_for(std::env::consts::OS, accessibility_trusted)
}

#[cfg(target_os = "macos")]
fn simulate_paste_impl() -> Result<(), String> {
    post_command_v(core_graphics::event_source::CGEventSourceStateID::CombinedSessionState)
}

/// The paste queue fires while the user may still hold its shortcut's modifiers
/// (hold ⌃⇧, tap V repeatedly). A private source does not inherit that physical
/// modifier state, so the target app receives exactly ⌘V.
#[cfg(target_os = "macos")]
pub(crate) fn simulate_paste_ignoring_held_modifiers() -> Result<(), String> {
    post_command_v(core_graphics::event_source::CGEventSourceStateID::Private)
}

#[cfg(target_os = "macos")]
fn post_command_v(state: core_graphics::event_source::CGEventSourceStateID) -> Result<(), String> {
    use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation};
    use core_graphics::event_source::CGEventSource;

    if !ax_is_trusted(false) {
        return Err("Accessibility permission not granted".into());
    }

    const KEY_V: u16 = 9;
    let src = CGEventSource::new(state).map_err(|_| "Failed to create event source")?;
    let dn = CGEvent::new_keyboard_event(src.clone(), KEY_V, true)
        .map_err(|_| "Failed to create key-down event")?;
    let up = CGEvent::new_keyboard_event(src, KEY_V, false)
        .map_err(|_| "Failed to create key-up event")?;
    dn.set_flags(CGEventFlags::CGEventFlagCommand);
    up.set_flags(CGEventFlags::CGEventFlagCommand);
    dn.post(CGEventTapLocation::Session);
    up.post(CGEventTapLocation::Session);
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn ax_is_trusted(prompt: bool) -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;

    let key = CFString::new("AXTrustedCheckOptionPrompt");
    let val = if prompt {
        CFBoolean::true_value()
    } else {
        CFBoolean::false_value()
    };
    let opts = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), val.as_CFType())]);
    unsafe { crate::macos_ffi::AXIsProcessTrustedWithOptions(opts.as_concrete_TypeRef()) }
}

#[cfg(test)]
mod paste_availability_tests {
    use super::*;

    #[test]
    fn classifies_supported_platforms_and_accessibility() {
        assert_eq!(paste_availability_for("freebsd", true), PasteAvailability::Unsupported);
        assert_eq!(paste_availability_for("other", true), PasteAvailability::Unsupported);
        assert_eq!(paste_availability_for("macos", false), PasteAvailability::AccessibilityRequired);
        assert_eq!(paste_availability_for("macos", true), PasteAvailability::CanAttempt);
        assert_eq!(paste_availability_for("windows", false), PasteAvailability::CanAttempt);
    }

    #[test]
    fn serializes_the_frontend_contract() {
        for (availability, expected) in [
            (PasteAvailability::Unsupported, "unsupported"),
            (PasteAvailability::AccessibilityRequired, "accessibility-required"),
            (PasteAvailability::CanAttempt, "can-attempt"),
        ] {
            assert_eq!(serde_json::to_value(availability).unwrap(), expected);
        }
    }
}
