//! A single non-activating status window with two slots: one transient flash
//! and one persistent status. Text is host-localized status copy only (never
//! clipboard or selection content). All window mutations are serialized on the
//! UI thread; webview readiness never revives an old receipt.
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use tokio::sync::Notify;

const LABEL: &str = "toast-hud";
const EVENT: &str = "hiven://hud-toast";
const MAX_LIFETIME: u64 = 15_000;
// A persistent status lives until its session ends; this only bounds leaks.
const STATUS_MAX_LIFETIME: u64 = 600_000;
const MAX_MESSAGE_CHARS: usize = 80;
static CREATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Level { Success, Error, Warning, Info }
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Locale { Zh, En }
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Theme { Light, Dark }
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Progress { completed: u32, total: u32 }
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Slot { Flash, Status }
impl Slot {
    fn index(self) -> usize { match self { Slot::Flash => 0, Slot::Status => 1 } }
    fn max_lifetime(self) -> u64 { match self { Slot::Flash => MAX_LIFETIME, Slot::Status => STATUS_MAX_LIFETIME } }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Receipt {
    operation: String, revision: u64,
    #[serde(default, skip_serializing)]
    target: Option<String>,
}
impl Receipt {
    fn valid(&self) -> bool {
        let bytes = self.operation.as_bytes();
        let uuid = bytes.len() == 36 && bytes.iter().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) { *c == b'-' } else { c.is_ascii_hexdigit() }
        });
        uuid && self.target.as_ref().is_none_or(|token| token.len() == 16 && token.bytes().all(|c| c.is_ascii_hexdigit())) && self.revision <= 9_007_199_254_740_991
    }
}
/// Short single-line status copy; callers pass localized host text, never user content.
fn valid_text(text: Option<&String>) -> bool {
    text.is_none_or(|text| !text.trim().is_empty() && text.chars().count() <= MAX_MESSAGE_CHARS && !text.chars().any(char::is_control))
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    id: String,
    slot: Slot,
    level: Level,
    message: Option<String>,
    detail: Option<String>,
    interactive: bool,
    expires_at: u64,
    locale: Locale,
    theme: Theme,
    progress: Option<Progress>,
    receipt: Option<Receipt>,
}
#[derive(Clone, Debug, Serialize)]
pub(crate) struct HudUpdate { revision: u64, toasts: Vec<Snapshot> }
#[derive(Clone)]
struct Pending { owner: String, sequence: u64, snapshot: Snapshot }
#[derive(Default)]
struct State {
    /// Indexed by `Slot::index`: at most one flash and one persistent status.
    slots: [Option<Pending>; 2],
    sequences: HashMap<String, u64>,
    dismissed: HashMap<String, HashSet<String>>,
    ready: bool,
    latest_sequence: u64,
    revision: u64,
    receipts: HashMap<(String, String), (u64, u64)>,
}
impl State {
    fn accept(&mut self, owner: &str, sequence: u64, id: &str, expires_at: u64, now: u64, slot: Slot) -> bool {
        if expires_at <= now || expires_at > now.saturating_add(slot.max_lifetime())
            || sequence < self.latest_sequence
            || sequence <= *self.sequences.get(owner).unwrap_or(&0)
            || self.dismissed.get(owner).is_some_and(|ids| ids.contains(id)) {
            return false;
        }
        self.latest_sequence = sequence;
        self.sequences.insert(owner.into(), sequence);
        true
    }
    fn accept_receipt(&mut self, owner: &str, receipt: Option<&Receipt>, now: u64) -> bool {
        self.receipts.retain(|_, (_, until)| *until > now);
        let Some(receipt) = receipt else { return true; };
        let key = (owner.to_owned(), receipt.operation.clone());
        if self.receipts.get(&key).is_some_and(|(revision, _)| receipt.revision <= *revision) { return false; }
        // Bound metadata without discarding live anti-replay entries.
        if !self.receipts.contains_key(&key) && self.receipts.len() >= 256 { return false; }
        self.receipts.insert(key, (receipt.revision, now.saturating_add(STATUS_MAX_LIFETIME)));
        true
    }
    /// A visible failure flash survives an unrelated success flash.
    fn protects_failure(&self, owner: &str, receipt: Option<&Receipt>, level: &Level, now: u64) -> bool {
        self.slots[Slot::Flash.index()].as_ref().is_some_and(|pending| {
            let same_operation = pending.owner == owner && pending.snapshot.receipt.as_ref().zip(receipt)
                .is_some_and(|(old, new)| old.operation == new.operation);
            pending.snapshot.expires_at > now && matches!(pending.snapshot.level, Level::Error)
                && !matches!(level, Level::Error) && !same_operation
        })
    }
    fn cancel(&mut self, owner: &str, id: &str) -> bool {
        // Bounded per-owner tombstones cover dismiss-before-route races.
        let ids = self.dismissed.entry(owner.into()).or_default();
        if ids.len() >= 256 {
            ids.clear();
            self.sequences.insert(owner.into(), now().saturating_mul(1000).saturating_add(999));
        }
        ids.insert(id.into());
        let mut matches = false;
        for slot in self.slots.iter_mut() {
            if slot.as_ref().is_some_and(|p| p.owner == owner && p.snapshot.id == id) { *slot = None; matches = true; }
        }
        matches
    }
    fn is_empty(&self) -> bool { self.slots.iter().all(Option::is_none) }
    /// Render order: the flash stacks above the persistent status.
    fn visible(&self) -> Vec<Snapshot> { self.slots.iter().flatten().map(|p| p.snapshot.clone()).collect() }
    /// Earliest expiration timestamp across active slots (transient flash and persistent status).
    fn next_deadline_ms(&self) -> Option<u64> {
        self.slots
            .iter()
            .flatten()
            .map(|pending| pending.snapshot.expires_at)
            .min()
    }
    /// Exact sleep duration until the earliest active slot expires, or `None` when idle.
    fn next_monitor_wait(&self, now_ms: u64) -> Option<Duration> {
        self.next_deadline_ms()
            .map(|deadline| Duration::from_millis(deadline.saturating_sub(now_ms)))
    }
}
fn registry() -> &'static Mutex<State> { static STATE: OnceLock<Mutex<State>> = OnceLock::new(); STATE.get_or_init(|| Mutex::new(State::default())) }
static MONITOR_NOTIFY: OnceLock<Notify> = OnceLock::new();
static MONITOR_RUNNING: AtomicBool = AtomicBool::new(false);
fn monitor_notify() -> &'static Notify { MONITOR_NOTIFY.get_or_init(Notify::new) }
pub(crate) fn notify_state_changed() { monitor_notify().notify_one(); }
pub(crate) async fn debug_snapshot(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    ui(app, |app| {
        let window = app.get_webview_window(LABEL);
        let visible = window.as_ref().and_then(|window| window.is_visible().ok());
        #[cfg(target_os = "macos")]
        let ignores_mouse_events = window.as_ref().and_then(|window| window.ns_window().ok()).and_then(|window| unsafe {
            let window = window as *mut objc2::runtime::AnyObject;
            if window.is_null() {
                return None;
            }
            let ignores: bool = objc2::msg_send![window, ignoresMouseEvents];
            Some(ignores)
        });
        let state = registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let slots: Vec<_> = state.slots.iter().flatten().map(|pending| serde_json::json!({
            "id": pending.snapshot.id, "slot": pending.snapshot.slot,
            "interactive": pending.snapshot.interactive,
            "visible": visible, "ignoresMouseEvents": ignores_mouse_events,
        })).collect();
        Ok(serde_json::json!({ "exists": window.is_some(), "visible": visible, "ignoresMouseEvents": ignores_mouse_events, "slots": slots }))
    }).await
}
// Fixed lifecycle stages only: no owner labels, ids, bodies, paths, or credentials.
fn trace(stage: &'static str) { crate::telemetry::log_launcher_perf("native:hud.lifecycle", Instant::now(), stage); }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
fn surface(label: &str) -> bool { crate::ipc_guard::is_app_surface_label(label) }
// Own key windows take precedence over OS frontmost app (macOS non-activating panels).
// Err is unknown, never evidence that an external app owns the keyboard.
fn foreground_target(app: &tauri::AppHandle, owner: &str) -> Result<Option<String>, ()> {
    let windows = app.webview_windows();
    let mut focused = Vec::new();
    let mut unknown = false;
    for (label, window) in &windows {
        if !surface(label) { continue; }
        match window.is_visible() {
            Ok(false) => continue,
            Err(_) => { unknown = true; continue; },
            Ok(true) => {},
        }
        match window.is_focused() {
            Ok(true) => focused.push(label.clone()),
            Ok(false) => {},
            Err(_) => unknown = true,
        }
    }
    focused.sort_by_key(|label| (label != owner, label.clone()));
    if let Some(label) = focused.first() { return Ok(Some(label.clone())); }
    if unknown { return Err(()); }
    if external_foreground() == Some(true) { Ok(None) } else { Err(()) }
}
#[cfg(target_os = "macos")]
fn external_foreground() -> Option<bool> {
    crate::macos_panel::current_foreground_process_id().filter(|pid| *pid != 0).map(|pid| pid != std::process::id())
}

fn hide(app: &tauri::AppHandle) {
    trace("hide-enter");
    let update = {
        let Ok(mut state) = registry().lock() else { return };
        state.revision = state.revision.saturating_add(1);
        HudUpdate { revision: state.revision, toasts: Vec::new() }
    };
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
        let _ = window.emit(EVENT, update);
    }
    trace("hide-returned");
}
fn same_pending(current: Option<&Pending>, expected: &Pending) -> bool {
    current.is_some_and(|p| p.sequence == expected.sequence && p.owner == expected.owner && p.snapshot.id == expected.snapshot.id)
}
fn current_update() -> Result<HudUpdate, String> {
    let state = registry().lock().map_err(|_| "hud-unavailable")?;
    Ok(HudUpdate { revision: state.revision, toasts: state.visible() })
}
/// Logical card height; a detail, progress or generic "review" line adds a second row.
fn card_height(snapshot: &Snapshot) -> f64 {
    if snapshot.message.is_none() || snapshot.detail.is_some() || snapshot.progress.is_some() { 56.0 } else { 40.0 }
}
/// Render whatever slots remain valid; hides the window when none do.
fn show_current(app: &tauri::AppHandle) -> Result<HudUpdate, String> {
    trace("show-enter");
    // Never hold our state mutex across a Tauri window call. Synchronous window
    // queries may reenter the event loop and owner/window lifecycle callbacks.
    let slots = { registry().lock().map_err(|_| "hud-unavailable")?.slots.clone() };
    if slots.iter().all(Option::is_none) { hide(app); return current_update(); }
    trace("show-visible-query-enter");
    let valid: Vec<bool> = slots.iter().map(|slot| slot.as_ref().is_none_or(|pending| {
        pending.snapshot.expires_at > now() && matches!(foreground_target(app, &pending.owner), Ok(None))
    })).collect();
    trace("show-visible-query-returned");
    let (update, ready) = {
        let mut state = registry().lock().map_err(|_| "hud-unavailable")?;
        for (index, expected) in slots.iter().enumerate() {
            if let Some(expected) = expected {
                if !valid[index] && same_pending(state.slots[index].as_ref(), expected) {
                    state.slots[index] = None;
                    state.revision = state.revision.saturating_add(1);
                }
            }
        }
        if state.is_empty() { drop(state); hide(app); return current_update(); }
        (HudUpdate { revision: state.revision, toasts: state.visible() }, state.ready)
    };
    if !ready { return Ok(update); }
    let window = app.get_webview_window(LABEL).ok_or("hud-unavailable")?;
    trace("show-position-enter");
    if let Some(monitor) = crate::macos_panel::monitor_under_cursor(&window).or_else(|| window.primary_monitor().ok().flatten()) {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let width = (360.0 * scale).min(area.size.width as f64).max(1.0);
        // Stacked cards plus an 8px gap and the transparent antialiasing edge.
        let cards: f64 = update.toasts.iter().map(card_height).sum();
        let logical_height = cards + 8.0 * (update.toasts.len().saturating_sub(1)) as f64 + 4.0;
        let height = (logical_height * scale).min(area.size.height as f64).max(1.0);
        let x = area.position.x as f64 + (area.size.width as f64 - width) / 2.0;
        let y = area.position.y as f64 + (area.size.height as f64 - height - 32.0 * scale).max(0.0);
        window.set_size(tauri::PhysicalSize::new(width as u32, height as u32)).map_err(|_| "hud-unavailable")?;
        window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32)).map_err(|_| "hud-unavailable")?;
    }
    trace("show-position-returned");
    if registry().lock().map_err(|_| "hud-unavailable")?.is_empty() { return current_update(); }
    trace("show-map-enter");
    window.emit(EVENT, &update).map_err(|_| "hud-unavailable")?;
    window.show().map_err(|_| "hud-unavailable")?;
    window.set_ignore_cursor_events(!update.toasts.iter().any(|t| t.interactive)).map_err(|_| "hud-unavailable")?;
    trace("show-returned");
    Ok(update)
}
fn ensure_window(app: &tauri::AppHandle) -> Result<(), String> {
    if app.get_webview_window(LABEL).is_some() { return Ok(()); }
    registry().lock().map_err(|_| "hud-unavailable")?.ready = false;
    let window = tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("index.html?window=toast-hud".into()))
        .title("Hiven").inner_size(360.0, 84.0).decorations(false).transparent(true)
        .shadow(false).resizable(false).visible(false).focused(false).focusable(false)
        // The queue status dot and × must act on the first click: this window never
        // becomes key, so without first-mouse the click is spent activating the app.
        .accept_first_mouse(true)
        .always_on_top(true).skip_taskbar(true).build().map_err(|_| "hud-unavailable")?;
    crate::macos_panel::configure_passive_hud_panel_macos(&window);
    // The global Edit menu belongs to editable windows, not this passive HUD.
    // Remove only this hidden window's inherited menu before its first map.
    // macOS menus are app-wide: never remove or replace the application's menu.
    // Deliberately no paste recovery registration, foreground capture, or
    // launcher focus/blur handlers: this window is never a user input target.
    window.on_window_event(|event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Ok(mut state) = registry().lock() { state.ready = false; state.slots = [None, None]; }
            notify_state_changed();
        }
    });
    Ok(())
}
async fn ui<T: Send + 'static>(app: tauri::AppHandle, work: impl FnOnce(&tauri::AppHandle) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let res = crate::telemetry::catch_objc_exception("toast-hud", || work(&handle))
            .and_then(|inner| inner);
        let _ = tx.send(res);
    }).map_err(|_| "hud-unavailable")?;
    rx.await.map_err(|_| "hud-unavailable")?
}
struct MonitorRunningGuard;
impl Drop for MonitorRunningGuard {
    fn drop(&mut self) {
        MONITOR_RUNNING.store(false, Ordering::Release);
    }
}
async fn wait_for_deadline_or_notify(
    mut notified: std::pin::Pin<&mut tokio::sync::futures::Notified<'_>>,
    deadline: tokio::time::Instant,
) -> bool {
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    let mut sleep = std::pin::pin!(tokio::time::sleep_until(deadline));
    poll_fn(|cx| {
        if notified.as_mut().poll(cx).is_ready() {
            return Poll::Ready(true);
        }
        if sleep.as_mut().poll(cx).is_ready() {
            return Poll::Ready(false);
        }
        Poll::Pending
    })
    .await
}
fn expire_or_hide_pending(app: &tauri::AppHandle) -> Result<(), String> {
    let slots = { registry().lock().map_err(|_| "hud-unavailable")?.slots.clone() };
    if slots.iter().all(Option::is_none) {
        return Ok(());
    }
    let current_ms = now();
    let mut should_evict = [false; 2];
    for (index, slot) in slots.iter().enumerate() {
        if let Some(pending) = slot {
            should_evict[index] = pending.snapshot.expires_at <= current_ms
                || !matches!(foreground_target(app, &pending.owner), Ok(None));
        }
    }
    if !should_evict.iter().any(|&evict| evict) {
        return Ok(());
    }
    let mut changed = false;
    {
        let mut state = registry().lock().map_err(|_| "hud-unavailable")?;
        for (index, expected) in slots.iter().enumerate() {
            if should_evict[index] {
                if let Some(expected) = expected {
                    if same_pending(state.slots[index].as_ref(), expected) {
                        state.slots[index] = None;
                        state.revision = state.revision.saturating_add(1);
                        changed = true;
                    }
                }
            }
        }
    }
    if changed {
        // The other slot, if any, stays on screen at its own size.
        show_current(app)?;
    }
    Ok(())
}
fn ensure_pending_monitor(app: tauri::AppHandle) {
    if MONITOR_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        notify_state_changed();
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = MonitorRunningGuard;
        let notify = monitor_notify();
        loop {
            let mut notified = std::pin::pin!(notify.notified());
            if notified.as_mut().enable() {
                // Consume any permit stored before reading the latest state, then re-arm
                // so changes occurring during or after the read still wake immediately.
                notified.set(notify.notified());
                let _ = notified.as_mut().enable();
            }

            let next_wait = {
                let Ok(state) = registry().lock() else { break };
                state.next_monitor_wait(now())
            };

            let Some(wait) = next_wait else {
                // Zero active slots: park completely until a state change notification arrives.
                notified.await;
                continue;
            };

            if !wait.is_zero() {
                let deadline = tokio::time::Instant::now() + wait;
                let _ = wait_for_deadline_or_notify(notified, deadline).await;
            }

            let has_slots = registry()
                .lock()
                .map(|state| !state.is_empty())
                .unwrap_or(false);
            if !has_slots {
                continue;
            }

            if ui(app.clone(), expire_or_hide_pending).await.is_err() {
                break;
            }
        }
    });
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn route_toast(app: tauri::AppHandle, window: tauri::WebviewWindow, id: String, sequence: u64, level: Level, expires_at: u64, locale: Locale, theme: Theme, progress: Option<Progress>, receipt: Option<Receipt>, slot: Option<Slot>, message: Option<String>, detail: Option<String>, interactive: Option<bool>) -> Result<Option<String>, String> {
    trace("route-enter");
    let owner = window.label().to_owned();
    let slot = slot.unwrap_or(Slot::Flash);
    if receipt.as_ref().is_some_and(|r| !r.valid()) || !surface(&owner) || id.is_empty() || id.len() > 160
        || !valid_text(message.as_ref()) || !valid_text(detail.as_ref()) || (detail.is_some() && message.is_none())
        || progress.as_ref().is_some_and(|p| !(1..=20).contains(&p.total) || p.completed > p.total) { return Err("hud-unavailable".into()); }
    let timer_owner = owner.clone();
    let timer_id = id.clone();
    let (target, needs_hud) = ui(app.clone(), move |app| {
        trace("route-ui-enter");
        let mut state = registry().lock().map_err(|_| "hud-unavailable")?;
        if !state.accept(&owner, sequence, &id, expires_at, now(), slot) { return Ok((None, false)); }
        if !state.accept_receipt(&owner, receipt.as_ref(), now()) { return Ok((None, false)); }
        if slot == Slot::Flash && state.protects_failure(&owner, receipt.as_ref(), &level, now()) { return Ok((None, false)); }
        let interactive = interactive == Some(true) && slot == Slot::Status && owner == "launcher";
        let snapshot = Snapshot { id, slot, level, message, detail, interactive, expires_at, locale, theme, progress, receipt };
        let replacing = state.slots[slot.index()].is_some();
        state.slots[slot.index()] = None;
        let empty = state.is_empty();
        drop(state);
        trace("route-ui-accepted");
        trace("route-visible-query-enter");
        match foreground_target(app, &owner) {
            Ok(Some(target)) => { if empty { hide(app); } trace("route-visible-target"); return Ok((Some(target), false)); },
            Err(()) => { if empty { hide(app); } return Ok((None, false)); },
            Ok(None) => {},
        }
        // Updating a visible card must not unmap/remap the window between receipts.
        if !replacing && empty { hide(app); }
        trace("route-visible-query-returned");
        {
            let mut state = registry().lock().map_err(|_| "hud-unavailable")?;
            state.revision = state.revision.saturating_add(1);
            state.slots[slot.index()] = Some(Pending { owner, sequence, snapshot });
        }
        Ok((None, true))
    }).await?;
    if !needs_hud {
        notify_state_changed();
        return Ok(target);
    }

    // Serialize lazy HUD window creation on this async command's worker.
    {
        trace("ensure-enter");
        let _creation = CREATION.lock().await;
        ensure_window(&app)?;
        trace("ensure-returned");
    }
    let show_owner = timer_owner.clone();
    let show_id = timer_id.clone();
    let current = ui(app.clone(), move |app| {
        let current = {
            let state = registry().lock().map_err(|_| "hud-unavailable")?;
            state.slots[slot.index()].as_ref().is_some_and(|p| p.sequence == sequence && p.owner == show_owner && p.snapshot.id == show_id)
        };
        if current { show_current(app)?; }
        Ok(current)
    }).await?;
    if !current {
        notify_state_changed();
        return Ok(None);
    }
    trace("route-returned");
    ensure_pending_monitor(app);
    Ok(None)
}
#[tauri::command]
pub(crate) async fn hud_status_action(app: tauri::AppHandle, window: tauri::WebviewWindow, id: String, action: String) -> Result<(), String> {
    if window.label() != LABEL || action != "cancel" { return Err("hud-unavailable".into()); }
    let owner = {
        let state = registry().lock().map_err(|_| "hud-unavailable")?;
        state.slots.iter().flatten().find(|p| p.snapshot.id == id && p.snapshot.interactive && p.snapshot.expires_at > now()).map(|p| p.owner.clone())
    }.ok_or("hud-unavailable")?;
    app.emit_to(&owner, "hiven://toast-control", serde_json::json!({ "id": id, "action": action })).map_err(|_| "hud-unavailable".into())
}
#[tauri::command]
pub(crate) async fn hud_ready(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<HudUpdate, String> {
    if window.label() != LABEL { return Err("hud-unavailable".into()); }
    trace("ready-enter");
    let update = ui(app, |app| { registry().lock().map_err(|_| "hud-unavailable")?.ready = true; show_current(app) }).await?;
    notify_state_changed();
    Ok(update)
}
#[tauri::command]
pub(crate) async fn dismiss_toast(app: tauri::AppHandle, window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    let owner = window.label().to_owned();
    if !surface(&owner) || id.len() > 160 { return Err("hud-unavailable".into()); }
    ui(app, move |app| {
        let cancelled = { registry().lock().map_err(|_| "hud-unavailable")?.cancel(&owner, &id) };
        if cancelled { show_current(app)?; }
        Ok(())
    }).await?;
    notify_state_changed();
    Ok(())
}
pub(crate) fn invalidate_owner(app: &tauri::AppHandle, owner: &str) {
    let cleared = {
        let Ok(mut state) = registry().lock() else { return };
        state.sequences.insert(owner.into(), now().saturating_mul(1000).saturating_add(999));
        let mut cleared = false;
        for slot in state.slots.iter_mut() {
            if slot.as_ref().is_some_and(|p| p.owner == owner) { *slot = None; cleared = true; }
        }
        cleared
    };
    if cleared {
        let _ = show_current(app);
        notify_state_changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn snapshot(id: &str, slot: Slot, level: Level, receipt: Option<Receipt>) -> Snapshot {
        Snapshot { id: id.into(), slot, level, message: None, detail: None, interactive: false, expires_at: 1000, locale: Locale::En, theme: Theme::Dark, progress: None, receipt }
    }
    fn pending(owner: &str, sequence: u64, snapshot: Snapshot) -> Option<Pending> {
        Some(Pending { owner: owner.into(), sequence, snapshot })
    }
    #[test]
    fn rejects_expired_out_of_order_and_dismissed_receipts() {
        let mut s = State::default();
        assert!(s.accept("launcher", 10, "a", 200, 100, Slot::Flash));
        assert!(!s.accept("launcher", 9, "old", 200, 100, Slot::Flash));
        assert!(!s.accept("launcher", 11, "expired", 100, 100, Slot::Flash));
        assert!(!s.accept("launcher", 11, "unbounded", 20_000, 100, Slot::Flash));
        s.cancel("launcher", "cancelled");
        assert!(!s.accept("launcher", 11, "cancelled", 200, 100, Slot::Flash));
        assert!(!s.accept("editor:1", 1, "late-owner", 200, 100, Slot::Flash));
        assert!(s.accept("editor:1", 12, "cancelled", 200, 100, Slot::Flash));
    }
    #[test]
    fn status_outlives_flash_bound_but_stays_bounded() {
        let mut s = State::default();
        assert!(s.accept("main", 1, "queue", 100 + 300_000, 100, Slot::Status));
        assert!(!s.accept("main", 2, "flash", 100 + 300_000, 100, Slot::Flash));
        assert!(!s.accept("main", 3, "queue", 100 + STATUS_MAX_LIFETIME + 1, 100, Slot::Status));
        assert!(s.accept("main", 4, "queue", 200, 100, Slot::Status), "same id updates the status");
    }
    #[test]
    fn dismissal_is_owner_and_id_scoped_per_slot() {
        let mut s = State::default();
        s.slots[Slot::Flash.index()] = pending("launcher", 12, snapshot("new", Slot::Flash, Level::Success, None));
        s.slots[Slot::Status.index()] = pending("main", 13, snapshot("queue", Slot::Status, Level::Info, None));
        assert_eq!(s.visible().iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["new", "queue"], "flash stacks above status");
        assert!(!s.cancel("launcher", "old"));
        assert!(!s.cancel("editor:1", "new"));
        assert!(s.cancel("launcher", "new"));
        assert!(s.slots[Slot::Flash.index()].is_none());
        assert!(s.slots[Slot::Status.index()].is_some(), "ending a flash keeps the status");
        assert!(s.cancel("main", "queue"));
        assert!(s.is_empty());
    }
    fn receipt(revision: u64) -> Receipt {
        Receipt { operation: "00000000-0000-4000-8000-000000000000".into(), revision, target: None }
    }
    #[test]
    fn receipts_are_bounded_fixed_and_monotonic() {
        let mut state = State::default();
        let first = receipt(1);
        assert!(first.valid());
        assert!(serde_json::from_str::<Receipt>(r#"{"operation":"path","revision":1,"result":"private-text"}"#).is_err());
        assert!(!Receipt { operation: "/private/path".into(), ..first.clone() }.valid());
        assert!(state.accept_receipt("launcher", Some(&first), 100));
        assert!(!state.accept_receipt("launcher", Some(&first), 101));
        assert!(state.accept_receipt("launcher", Some(&receipt(2)), 102));
        assert!(!state.accept_receipt("launcher", Some(&first), 103));
    }
    #[test]
    fn status_text_is_short_single_line() {
        assert!(valid_text(None));
        assert!(valid_text(Some(&"已复制".into())));
        assert!(!valid_text(Some(&"  ".into())));
        assert!(!valid_text(Some(&"line\nbreak".to_string())));
        assert!(!valid_text(Some(&"x".repeat(MAX_MESSAGE_CHARS + 1))));
    }
    #[test]
    fn failure_survives_unrelated_success_but_retry_can_resolve_it() {
        let mut state = State::default();
        state.slots[Slot::Flash.index()] = pending("launcher", 1, snapshot("notice", Slot::Flash, Level::Error, Some(receipt(1))));
        assert!(state.protects_failure("launcher", None, &Level::Success, 100));
        assert!(state.protects_failure("editor:1", Some(&receipt(2)), &Level::Success, 100));
        assert!(!state.protects_failure("launcher", Some(&receipt(2)), &Level::Success, 100));
        assert!(!state.protects_failure("launcher", None, &Level::Success, 1000));
    }
    #[test]
    fn receipt_target_token_validates_hex_length_and_skips_serialization() {
        let target = Receipt { target: Some("0000000000000001".into()), ..receipt(1) };
        assert!(target.valid());
        assert!(!serde_json::to_string(&target).unwrap().contains("target"));
        assert!(!Receipt { target: Some("arbitrary-window".into()), ..target }.valid());
    }
    #[test]
    fn hud_is_not_an_eligible_surface() { assert!(!surface(LABEL)); assert!(surface("launcher")); assert!(surface("plugin-surface:builtin:x:y")); }

    #[test]
    fn monitor_wait_computes_exact_deadline_without_polling() {
        let mut s = State::default();
        assert_eq!(s.next_monitor_wait(1_000), None);

        // Persistent status only: sleeps directly until its exact deadline (no 100ms polling).
        let mut status_snap = snapshot("queue", Slot::Status, Level::Info, None);
        status_snap.expires_at = 1_000 + 300_000;
        s.slots[Slot::Status.index()] = pending("launcher", 1, status_snap);
        assert_eq!(s.next_monitor_wait(1_000), Some(Duration::from_millis(300_000)));

        // Adding a shorter transient flash shrinks the next wakeup to the flash's exact expiry.
        let mut flash_snap = snapshot("copied", Slot::Flash, Level::Success, None);
        flash_snap.expires_at = 1_000 + 2_500;
        s.slots[Slot::Flash.index()] = pending("launcher", 2, flash_snap);
        assert_eq!(s.next_monitor_wait(1_000), Some(Duration::from_millis(2_500)));

        // Once the flash expires, wait becomes zero immediately.
        assert_eq!(s.next_monitor_wait(3_500), Some(Duration::ZERO));

        // Dismissing the flash restores waiting directly until the persistent status expiry.
        assert!(s.cancel("launcher", "copied"));
        assert_eq!(s.next_monitor_wait(3_500), Some(Duration::from_millis(297_500)));

        // Dismissing the status returns None so the monitor parks with zero timers.
        assert!(s.cancel("launcher", "queue"));
        assert_eq!(s.next_monitor_wait(3_500), None);
    }

    #[test]
    fn monitor_wakeup_responds_to_notify_before_long_deadline_and_wakes_on_short_deadline() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            let notify = std::sync::Arc::new(Notify::new());

            // 1. Pre-armed Notify wakes immediately even with a 10-minute deadline.
            let mut notified = std::pin::pin!(notify.notified());
            let _ = notified.as_mut().enable();
            notify.notify_one();
            let started = Instant::now();
            let woken_by_notify = wait_for_deadline_or_notify(
                notified,
                tokio::time::Instant::now() + Duration::from_secs(600),
            )
            .await;
            assert!(woken_by_notify);
            assert!(started.elapsed() < Duration::from_millis(200));

            // 2. Concurrent notify wakes an active wait early.
            let mut notified = std::pin::pin!(notify.notified());
            let _ = notified.as_mut().enable();
            let notifier = std::sync::Arc::clone(&notify);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(15)).await;
                notifier.notify_one();
            });
            let started = Instant::now();
            let woken_by_notify = wait_for_deadline_or_notify(
                notified,
                tokio::time::Instant::now() + Duration::from_secs(600),
            )
            .await;
            assert!(woken_by_notify);
            assert!(started.elapsed() < Duration::from_millis(500));

            // 3. Without notify, sleep_until wakes right at the exact short deadline.
            let mut notified = std::pin::pin!(notify.notified());
            let _ = notified.as_mut().enable();
            let woken_by_notify = wait_for_deadline_or_notify(
                notified,
                tokio::time::Instant::now() + Duration::from_millis(20),
            )
            .await;
            assert!(!woken_by_notify);
        });
    }
}
