//! Process-wide surface instance registry shared between native window
//! lifecycle hooks and frontend Tauri commands.

use crate::ipc_guard::{require_app_surface_window, require_own_plugin_surface_or_host};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Emitter;

static SURFACE_REGISTRY: OnceLock<SurfaceRegistryState> = OnceLock::new();
const SURFACE_REGISTRY_EVENT: &str = "hiven://surface-registry-sync";

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceInstanceRecord {
    pub id: String,
    pub kind: String,
    pub window_label: String,
    pub title: String,
    pub plugin_id: Option<String>,
    pub surface_id: Option<String>,
    pub folder_path: Option<String>,
    pub state: String,
    pub can_receive_text: Option<bool>,
    pub can_provide_text: Option<bool>,
    pub can_attach_to_editor: Option<bool>,
    pub last_active_at: u64,
}

#[derive(Default)]
struct SurfaceRegistryState {
    surfaces: Mutex<HashMap<String, SurfaceInstanceRecord>>,
}

fn surface_registry_state() -> &'static SurfaceRegistryState {
    SURFACE_REGISTRY.get_or_init(SurfaceRegistryState::default)
}

fn validate_surface_instance_kind(kind: &str) -> Result<(), String> {
    match kind {
        "launcher" | "editor" | "plugin-surface" | "settings" | "plugins" | "plugin-editor" => {
            Ok(())
        }
        _ => Err(format!("invalid surface kind: {}", kind)),
    }
}

fn validate_surface_instance_state(state: &str) -> Result<(), String> {
    match state {
        "visible" | "hidden" | "destroyed" => Ok(()),
        _ => Err(format!("invalid surface state: {}", state)),
    }
}

pub(crate) fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn surface_registry_upsert_record(surface: SurfaceInstanceRecord) -> Result<(), String> {
    validate_surface_instance_kind(&surface.kind)?;
    validate_surface_instance_state(&surface.state)?;
    let registry = surface_registry_state();
    registry
        .surfaces
        .lock()
        .map_err(|_| "surface registry lock poisoned".to_string())?
        .insert(surface.id.clone(), surface);
    Ok(())
}

pub(crate) fn surface_registry_mark_record_state(
    id: &str,
    state: &str,
    last_active_at: u64,
) -> Result<(), String> {
    validate_surface_instance_state(state)?;
    let registry = surface_registry_state();
    let mut surfaces = registry
        .surfaces
        .lock()
        .map_err(|_| "surface registry lock poisoned".to_string())?;
    if let Some(surface) = surfaces.get_mut(id) {
        surface.state = state.to_string();
        surface.last_active_at = last_active_at;
    }
    Ok(())
}

pub(crate) fn emit_surface_registry_mark_state(
    app: &tauri::AppHandle,
    id: &str,
    state: &str,
    last_active_at: u64,
) {
    let _ = app.emit(
        SURFACE_REGISTRY_EVENT,
        serde_json::json!({
            "sourceId": "rust-surface-registry",
            "type": "mark-state",
            "id": id,
            "state": state,
            "lastActiveAt": last_active_at,
        }),
    );
}

pub(crate) fn emit_surface_registry_upsert(
    app: &tauri::AppHandle,
    surface: &SurfaceInstanceRecord,
) {
    let _ = app.emit(
        SURFACE_REGISTRY_EVENT,
        serde_json::json!({
            "sourceId": "rust-surface-registry",
            "type": "upsert",
            "surface": surface,
        }),
    );
}

pub(crate) fn plugin_surface_registry_record(
    label: String,
    _source: String,
    plugin_id: String,
    surface_id: String,
    title: String,
    state: &str,
) -> SurfaceInstanceRecord {
    SurfaceInstanceRecord {
        id: label.clone(),
        kind: "plugin-surface".to_string(),
        window_label: label,
        title,
        plugin_id: Some(plugin_id),
        surface_id: Some(surface_id),
        folder_path: None,
        state: state.to_string(),
        can_receive_text: Some(true),
        can_provide_text: Some(true),
        can_attach_to_editor: Some(true),
        last_active_at: now_millis(),
    }
}

fn surface_registry_snapshot_records() -> Result<Vec<SurfaceInstanceRecord>, String> {
    let registry = surface_registry_state();
    let surfaces = registry
        .surfaces
        .lock()
        .map_err(|_| "surface registry lock poisoned".to_string())?;
    let mut snapshot: Vec<SurfaceInstanceRecord> = surfaces.values().cloned().collect();
    snapshot.sort_by_key(|item| std::cmp::Reverse(item.last_active_at));
    Ok(snapshot)
}

fn surface_registry_remove_record(id: &str) -> Result<(), String> {
    let registry = surface_registry_state();
    registry
        .surfaces
        .lock()
        .map_err(|_| "surface registry lock poisoned".to_string())?
        .remove(id);
    Ok(())
}

#[tauri::command]
pub fn surface_registry_snapshot(
    window: tauri::WebviewWindow,
) -> Result<Vec<SurfaceInstanceRecord>, String> {
    require_app_surface_window(&window)?;
    surface_registry_snapshot_records()
}

#[tauri::command]
pub fn surface_registry_upsert(
    window: tauri::WebviewWindow,
    surface: SurfaceInstanceRecord,
) -> Result<(), String> {
    require_own_plugin_surface_or_host(&window, &surface.window_label)?;
    if window.label().starts_with("plugin-surface:") && surface.id != window.label() {
        return Err("Cross-surface registry upsert denied".to_string());
    }
    surface_registry_upsert_record(surface)
}

#[tauri::command(rename_all = "camelCase")]
pub fn surface_registry_mark_state(
    window: tauri::WebviewWindow,
    id: String,
    state: String,
    last_active_at: u64,
) -> Result<(), String> {
    require_own_plugin_surface_or_host(&window, &id)?;
    surface_registry_mark_record_state(&id, &state, last_active_at)
}

#[tauri::command]
pub fn surface_registry_remove(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    require_own_plugin_surface_or_host(&window, &id)?;
    surface_registry_remove_record(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_surface_kind_and_state_and_tracks_lifecycle() {
        assert!(validate_surface_instance_kind("plugin-surface").is_ok());
        assert!(validate_surface_instance_kind("launcher").is_ok());
        assert!(validate_surface_instance_kind("unknown-kind").is_err());

        assert!(validate_surface_instance_state("visible").is_ok());
        assert!(validate_surface_instance_state("hidden").is_ok());
        assert!(validate_surface_instance_state("destroyed").is_ok());
        assert!(validate_surface_instance_state("minimized").is_err());

        let mut older = plugin_surface_registry_record(
            "test-surface-older".into(),
            "builtin".into(),
            "csv".into(),
            "main".into(),
            "CSV".into(),
            "visible",
        );
        older.last_active_at = 1_000;
        let mut newer = plugin_surface_registry_record(
            "test-surface-newer".into(),
            "builtin".into(),
            "memo".into(),
            "main".into(),
            "Memo".into(),
            "hidden",
        );
        newer.last_active_at = 2_000;

        surface_registry_upsert_record(older).unwrap();
        surface_registry_upsert_record(newer).unwrap();
        surface_registry_mark_record_state("test-surface-older", "hidden", 3_000).unwrap();

        let snapshot = surface_registry_snapshot_records().unwrap();
        let ids: Vec<&str> = snapshot
            .iter()
            .filter(|r| r.id.starts_with("test-surface-"))
            .map(|r| r.id.as_str())
            .collect();
        assert_eq!(ids, vec!["test-surface-older", "test-surface-newer"]);

        surface_registry_remove_record("test-surface-older").unwrap();
        surface_registry_remove_record("test-surface-newer").unwrap();
    }
}
