//! Bounded, window-owned handoff receipts. No plugin semantics or durable text.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{Emitter, Manager};

const MAX_BYTES: usize = 10 * 1024 * 1024;
const TTL_MS: u64 = 120_000;
pub(crate) const HANDOFF_UPDATED_EVENT: &str = "plugin-surface:handoff-updated";

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffUpdatedPayload {
    window_label: String,
    id: String,
    status: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_text: Option<String>,
    status: String,
}
struct Entry {
    source: String,
    deadline: u64,
    receipt: Receipt,
}
struct Draft {
    instance: u64,
    generation: String,
    revision: u64,
    dirty: bool,
}
#[derive(Default)]
struct Handoffs {
    next: u64,
    entries: HashMap<String, Entry>,
    drafts: HashMap<String, Draft>,
}
fn valid_target(label: &str) -> bool {
    let parts: Vec<_> = label.split(':').collect();
    parts.len() == 4 && parts[0] == "plugin-surface"
        && matches!(parts[1], "builtin" | "installed" | "dev")
        && parts[2..].iter().all(|s| !s.is_empty() && s.len() <= 200
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')))
}
fn valid_source(label: &str) -> bool {
    matches!(label, "launcher" | "main" | "editor" | "quick-editor" | "settings")
        || label.strip_prefix("editor:").is_some_and(|id| !id.is_empty() && !id.contains(':'))
        || valid_target(label)
}
fn settle(entry: &mut Entry, status: &str) {
    if entry.receipt.status == "pending" {
        entry.receipt.status = status.into();
        entry.receipt.initial_text = None;
    }
}
fn expire(entry: &mut Entry, now: u64) {
    if now >= entry.deadline { settle(entry, "expired"); }
}
impl Handoffs {
    fn register_draft(&mut self, label: &str, instance: u64) {
        self.drafts.insert(label.into(), Draft { instance, generation: "initial".into(), revision: 0, dirty: false });
    }
    fn report_draft(&mut self, label: &str, instance: u64, generation: &str, revision: u64, dirty: bool) -> bool {
        let Some(draft) = self.drafts.get_mut(label) else { return false };
        if draft.instance != instance || draft.generation != generation || revision <= draft.revision { return false; }
        draft.revision = revision;
        draft.dirty = dirty;
        true
    }
    fn retain_draft(&self, label: &str, instance: u64) -> bool {
        self.drafts.get(label).is_some_and(|draft| draft.instance == instance && draft.dirty)
    }
    fn remove_draft(&mut self, label: &str, instance: u64) {
        if self.drafts.get(label).is_some_and(|draft| draft.instance == instance) { self.drafts.remove(label); }
    }
    fn begin(&mut self, source: &str, target: &str, text: String, now: u64) -> Result<Receipt, String> {
        if !valid_target(target) || !valid_source(source) || source == target {
            return Err("PluginSurfaceHandoffInvalidTarget".into());
        }
        if text.len() > MAX_BYTES { return Err("PluginSurfaceHandoffTooLarge".into()); }
        // Release expired text even when a different target is opened later.
        for entry in self.entries.values_mut() { expire(entry, now); }
        if self.entries.get(target).is_some_and(|e| e.receipt.status == "pending") {
            return Err("PluginSurfaceHandoffBusy".into());
        }
        self.next = self.next.checked_add(1).ok_or("PluginSurfaceHandoffExhausted")?;
        let receipt = Receipt { id: self.next.to_string(), initial_text: Some(text), status: "pending".into() };
        self.entries.insert(target.into(), Entry { source: source.into(), deadline: now.saturating_add(TTL_MS), receipt: receipt.clone() });
        Ok(receipt)
    }
    fn peek(&mut self, target: &str, now: u64) -> Option<Receipt> {
        let entry = self.entries.get_mut(target)?;
        expire(entry, now);
        (entry.receipt.status == "pending").then(|| entry.receipt.clone())
    }
    fn status(&mut self, caller: &str, target: &str, id: &str, now: u64) -> Result<String, String> {
        let Some(entry) = self.entries.get_mut(target) else { return Ok("expired".into()) };
        if caller != target && caller != entry.source { return Err("PluginSurfaceHandoffWrongOwner".into()); }
        expire(entry, now);
        Ok(if entry.receipt.id == id { entry.receipt.status.clone() } else { "expired".into() })
    }
    fn finish(&mut self, target: &str, id: &str, accepted: bool, source_alive: impl FnOnce(&str) -> bool, now: u64) -> String {
        let Some(entry) = self.entries.get_mut(target) else { return "expired".into() };
        expire(entry, now);
        if entry.receipt.id != id { return "expired".into(); }
        if entry.receipt.status == "pending" {
            let result = if accepted && source_alive(&entry.source) { "accepted" } else { "rejected" };
            if result == "accepted" {
                if let Some(draft) = self.drafts.get_mut(target) {
                    draft.generation = id.into();
                    draft.revision = 0;
                    draft.dirty = false;
                }
            }
            settle(entry, result);
        }
        entry.receipt.status.clone()
    }
    fn cancel(&mut self, caller: &str, target: &str, id: &str, now: u64) -> Result<String, String> {
        let Some(entry) = self.entries.get_mut(target) else { return Ok("expired".into()) };
        if caller != entry.source { return Err("PluginSurfaceHandoffWrongOwner".into()); }
        expire(entry, now);
        if entry.receipt.id != id { return Ok("expired".into()); }
        settle(entry, "rejected");
        Ok(entry.receipt.status.clone())
    }
    fn invalidate_settled(&mut self, label: &str) -> Vec<(String, String, HandoffUpdatedPayload)> {
        let mut notifications = Vec::new();
        for (target, entry) in &mut self.entries {
            if (target == label || entry.source == label) && entry.receipt.status == "pending" {
                settle(entry, "rejected");
                notifications.push((
                    target.clone(),
                    entry.source.clone(),
                    HandoffUpdatedPayload {
                        window_label: target.clone(),
                        id: entry.receipt.id.clone(),
                        status: entry.receipt.status.clone(),
                    },
                ));
            }
        }
        notifications
    }
    #[cfg(test)]
    fn invalidate(&mut self, label: &str) {
        let _ = self.invalidate_settled(label);
    }
}
fn state() -> &'static Mutex<Handoffs> {
    static STATE: OnceLock<Mutex<Handoffs>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(Handoffs::default()))
}
fn now() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis().min(u64::MAX as u128) as u64
}
fn emit_handoff_updated(app: &tauri::AppHandle, recipient: &str, payload: &HandoffUpdatedPayload) {
    let _ = app.emit_to(recipient, HANDOFF_UPDATED_EVENT, payload);
}
pub(crate) fn invalidate_window(app: &tauri::AppHandle, label: &str) {
    let notifications = match state().lock() {
        Ok(mut state) => state.invalidate_settled(label),
        Err(_) => return,
    };
    for (target, source, payload) in notifications {
        emit_handoff_updated(app, &target, &payload);
        if source != target {
            emit_handoff_updated(app, &source, &payload);
        }
    }
}
pub(crate) fn register_draft_window(label: &str, instance: u64) {
    if let Ok(mut state) = state().lock() { state.register_draft(label, instance); }
}
pub(crate) fn retain_draft_window(label: &str, instance: u64) -> bool {
    state().lock().map(|state| state.retain_draft(label, instance)).unwrap_or(true)
}
pub(crate) fn remove_draft_window(label: &str, instance: u64) {
    if let Ok(mut state) = state().lock() { state.remove_draft(label, instance); }
}
#[tauri::command]
pub(crate) fn plugin_surface_draft_instance(caller: tauri::WebviewWindow) -> Result<u64, String> {
    if !valid_target(caller.label()) { return Err("PluginSurfaceHandoffWrongOwner".into()); }
    crate::paste_recovery::window_instance(caller.label()).ok_or_else(|| "PluginSurfaceHandoffWrongOwner".into())
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_draft_report(caller: tauri::WebviewWindow, instance: u64, generation: String, revision: u64, dirty: bool) -> Result<bool, String> {
    if !valid_target(caller.label()) { return Err("PluginSurfaceHandoffWrongOwner".into()); }
    if !crate::paste_recovery::is_window_current(caller.label(), instance) { return Ok(false); }
    Ok(state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?.report_draft(caller.label(), instance, &generation, revision, dirty))
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_handoff_begin(app: tauri::AppHandle, caller: tauri::WebviewWindow, label: String, initial_text: String) -> Result<Receipt, String> {
    let receipt = {
        state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?.begin(caller.label(), &label, initial_text, now())?
    };
    let payload = HandoffUpdatedPayload {
        window_label: label.clone(),
        id: receipt.id.clone(),
        status: receipt.status.clone(),
    };
    emit_handoff_updated(&app, &label, &payload);
    Ok(receipt)
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_handoff_peek(caller: tauri::WebviewWindow) -> Result<Option<Receipt>, String> {
    if !valid_target(caller.label()) { return Err("PluginSurfaceHandoffWrongOwner".into()); }
    Ok(state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?.peek(caller.label(), now()))
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_handoff_status(caller: tauri::WebviewWindow, label: String, id: String) -> Result<String, String> {
    state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?.status(caller.label(), &label, &id, now())
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_handoff_finish(app: tauri::AppHandle, caller: tauri::WebviewWindow, id: String, accepted: bool) -> Result<String, String> {
    if !valid_target(caller.label()) { return Err("PluginSurfaceHandoffWrongOwner".into()); }
    let (status, source) = {
        let mut guard = state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?;
        let source = guard.entries.get(caller.label()).map(|entry| entry.source.clone());
        let status = guard.finish(caller.label(), &id, accepted,
            |source| caller.app_handle().get_webview_window(source).is_some(), now());
        (status, source)
    };
    let payload = HandoffUpdatedPayload {
        window_label: caller.label().to_string(),
        id,
        status: status.clone(),
    };
    emit_handoff_updated(&app, caller.label(), &payload);
    if let Some(source) = source.filter(|s| s != caller.label()) {
        emit_handoff_updated(&app, &source, &payload);
    }
    Ok(status)
}
#[tauri::command(rename_all = "camelCase")]
pub(crate) fn plugin_surface_handoff_cancel(app: tauri::AppHandle, caller: tauri::WebviewWindow, label: String, id: String) -> Result<String, String> {
    let status = {
        state().lock().map_err(|_| "PluginSurfaceHandoffUnavailable")?.cancel(caller.label(), &label, &id, now())?
    };
    let payload = HandoffUpdatedPayload {
        window_label: label.clone(),
        id,
        status: status.clone(),
    };
    emit_handoff_updated(&app, &label, &payload);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    const TARGET: &str = "plugin-surface:builtin:tool:main";
    #[test]
    fn drafts_survive_hide_and_stale_reports_but_empty_windows_are_collectable() {
        let mut s = Handoffs::default();
        s.register_draft(TARGET, 1);
        assert!(!s.retain_draft(TARGET, 1));
        assert!(s.report_draft(TARGET, 1, "initial", 2, true));
        assert!(!s.report_draft(TARGET, 1, "initial", 1, false));
        s.invalidate(TARGET); // hide/close cancels transfers, never the existing draft.
        assert!(s.retain_draft(TARGET, 1));
        let a = s.begin("launcher", TARGET, "new full material".into(), 0).unwrap();
        s.finish(TARGET, &a.id, false, |_| true, 1);
        assert!(s.retain_draft(TARGET, 1)); // Failed staging cannot clear the old draft.
        let b = s.begin("launcher", TARGET, "new full material".into(), 2).unwrap();
        s.finish(TARGET, &b.id, true, |_| true, 3);
        assert!(!s.report_draft(TARGET, 1, "initial", 99, false));
        assert!(s.report_draft(TARGET, 1, &b.id, 1, false));
        assert!(!s.retain_draft(TARGET, 1)); // Unedited material can be opened again from its source.
        assert!(s.report_draft(TARGET, 1, &b.id, 2, true));
        assert!(s.retain_draft(TARGET, 1));
        s.register_draft(TARGET, 2);
        assert!(s.report_draft(TARGET, 2, "initial", 1, true));
        s.remove_draft(TARGET, 1);
        assert!(s.retain_draft(TARGET, 2));
        assert!(!s.report_draft(TARGET, 1, "initial", 100, false));
        assert!(s.report_draft(TARGET, 2, "initial", 2, false));
        assert!(!s.retain_draft(TARGET, 2));
    }
    #[test]
    fn accepted_receipt_is_stable_and_drops_text() {
        let mut s = Handoffs::default();
        let r = s.begin("launcher", TARGET, "完整🙂".into(), 0).unwrap();
        assert_eq!(s.peek(TARGET, 1).unwrap().initial_text.as_deref(), Some("完整🙂"));
        assert_eq!(s.finish(TARGET, &r.id, true, |_| true, 2), "accepted");
        assert_eq!(s.cancel("launcher", TARGET, &r.id, 3).unwrap(), "accepted");
        assert_eq!(s.finish(TARGET, &r.id, false, |_| true, 4), "accepted");
        assert_eq!(s.status(TARGET, TARGET, &r.id, TTL_MS + 1).unwrap(), "accepted");
        assert!(s.entries[TARGET].receipt.initial_text.is_none());
        assert!(s.peek(TARGET, 5).is_none());
    }
    #[test]
    fn busy_cancel_retry_and_stale_callbacks() {
        let mut s = Handoffs::default();
        let a = s.begin("launcher", TARGET, "old".into(), 0).unwrap();
        assert!(s.begin("editor", TARGET, "other".into(), 1).is_err());
        assert!(s.cancel("editor", TARGET, &a.id, 1).is_err());
        assert!(s.status("editor", TARGET, &a.id, 1).is_err());
        assert_eq!(s.cancel("launcher", TARGET, &a.id, 2).unwrap(), "rejected");
        assert_eq!(s.finish(TARGET, &a.id, true, |_| true, 3), "rejected");
        let b = s.begin("launcher", TARGET, "new".into(), 4).unwrap();
        assert_ne!(a.id, b.id);
        assert_eq!(s.finish(TARGET, &a.id, true, |_| true, 5), "expired");
        assert_eq!(s.cancel("launcher", TARGET, &a.id, 5).unwrap(), "expired");
        assert_eq!(s.peek(TARGET, 5).unwrap().initial_text.as_deref(), Some("new"));
    }
    #[test]
    fn expiration_source_loss_and_window_close_reject() {
        let mut s = Handoffs::default();
        let a = s.begin("launcher", TARGET, "draft".into(), 0).unwrap();
        assert_eq!(s.finish(TARGET, &a.id, true, |_| true, TTL_MS), "expired");
        let b = s.begin("launcher", TARGET, "draft".into(), TTL_MS).unwrap();
        assert_eq!(s.finish(TARGET, &b.id, true, |_| false, TTL_MS + 1), "rejected");
        let c = s.begin("launcher", TARGET, "draft".into(), TTL_MS + 2).unwrap();
        s.invalidate(TARGET);
        assert_eq!(s.finish(TARGET, &c.id, true, |_| true, TTL_MS + 3), "rejected");
        let d = s.begin("launcher", TARGET, "draft".into(), TTL_MS + 4).unwrap();
        s.invalidate("launcher");
        assert_eq!(s.status("launcher", TARGET, &d.id, TTL_MS + 5).unwrap(), "rejected");
    }
    #[test]
    fn exact_byte_limit_empty_and_target_validation() {
        let mut s = Handoffs::default();
        assert!(s.begin(TARGET, TARGET, "".into(), 0).is_err());
        assert!(s.begin("toast-hud", TARGET, "".into(), 0).is_err());
        for invalid in ["launcher", "plugin-surface:", "plugin-surface:other:a:b", "plugin-surface:builtin:a:b:extra"] {
            assert!(s.begin("launcher", invalid, "".into(), 0).is_err());
        }
        let empty = s.begin("launcher", TARGET, "".into(), 0).unwrap();
        assert_eq!(empty.initial_text.as_deref(), Some(""));
        s.cancel("launcher", TARGET, &empty.id, 1).unwrap();
        assert!(s.begin("launcher", TARGET, "é".repeat(MAX_BYTES / 2 + 1), 2).is_err());
        assert!(s.begin("launcher", TARGET, "é".repeat(MAX_BYTES / 2), 2).is_ok());
    }
    #[test]
    fn handoff_update_payload_is_lightweight_and_invalidate_reports_only_pending() {
        assert_eq!(HANDOFF_UPDATED_EVENT, "plugin-surface:handoff-updated");
        let mut s = Handoffs::default();
        let r = s.begin("launcher", TARGET, "secret payload".into(), 0).unwrap();
        let notifications = s.invalidate_settled(TARGET);
        assert_eq!(notifications.len(), 1);
        let (target, source, payload) = &notifications[0];
        assert_eq!(target, TARGET);
        assert_eq!(source, "launcher");
        let serialized = serde_json::to_value(payload).unwrap();
        assert_eq!(
            serialized,
            serde_json::json!({
                "windowLabel": TARGET,
                "id": r.id,
                "status": "rejected",
            })
        );
        assert!(!serialized.to_string().contains("secret payload"));
        // Already settled entries must not emit duplicate invalidation notifications.
        assert!(s.invalidate_settled(TARGET).is_empty());
    }
}
