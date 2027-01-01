//! Tauri IPC commands and DTOs for the localhost desktop bridge.

use super::{
    bridge_state, command_ready, is_fresh, now_ms, push_capped, BridgeFocusCommand,
    BridgeOpenCommand, BridgeSourceConfig, HistoryImportState, DESKTOP_BRIDGE_PORT,
    HISTORY_IMPORTS_PER_SOURCE_CAP, LAST_UNAUTHORIZED_EXTENSION_MS, MIN_EXTENSION_VERSION,
    SERVER_LIFECYCLE, UNAUTHORIZED_HINT_WINDOW_MS,
};
use serde::Serialize;
use std::sync::atomic::Ordering;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeTargetDto {
    pub id: String,
    pub source_id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub url: Option<String>,
    pub path: Option<String>,
    pub window_id: Option<String>,
    pub app_name: Option<String>,
    pub active: Option<bool>,
    pub favicon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeStatus {
    pub running: bool,
    pub port: u16,
    pub sources: Vec<DesktopBridgeSourceStatus>,
    /// Version of the Chromium extension shipped with this build; a lower
    /// `extensionVersion` on a source means the browser still runs an old copy.
    pub bundled_extension_version: Option<String>,
    /// An extension request was rejected (no / wrong token) moments ago: the
    /// browser is running a copy that predates the bridge token.
    pub unauthorized_extension: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeSourceStatus {
    pub source_id: String,
    pub fresh: bool,
    pub target_count: usize,
    pub history_count: usize,
    pub event_count: usize,
    pub app_name: Option<String>,
    /// Reported by the extension in each snapshot; `None` = pre-0.3.7 extension.
    pub extension_version: Option<String>,
    /// The reported version is older than the first token-aware build.
    pub extension_outdated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeHistoryDto {
    pub id: String,
    pub source_id: String,
    pub title: String,
    pub url: String,
    pub last_visit_time: Option<f64>,
    pub visit_count: Option<u32>,
    pub typed_count: Option<u32>,
    pub favicon_url: Option<String>,
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visits: Option<Vec<f64>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeEventDto {
    #[serde(rename = "type")]
    pub event_type: String,
    pub ts: u64,
    pub source_id: String,
    pub tab_id: Option<String>,
    pub window_id: Option<String>,
    pub title: Option<String>,
    pub url: Option<String>,
    pub favicon_url: Option<String>,
    pub app_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeHistoryImportStatus {
    pub items: Vec<DesktopBridgeHistoryDto>,
    pub received: usize,
    pub done: bool,
}

/// True when `version` is a dotted number string strictly below `minimum`.
pub(super) fn version_below(version: &str, minimum: &str) -> bool {
    let parse = |value: &str| -> Vec<u64> {
        value
            .split('.')
            .map(|part| part.trim().parse().unwrap_or(0))
            .collect()
    };
    let (mut left, mut right) = (parse(version), parse(minimum));
    let len = left.len().max(right.len());
    left.resize(len, 0);
    right.resize(len, 0);
    left < right
}

pub(super) fn unauthorized_extension_recently() -> bool {
    let last = LAST_UNAUTHORIZED_EXTENSION_MS.load(Ordering::Relaxed);
    last != 0 && now_ms().saturating_sub(last) <= UNAUTHORIZED_HINT_WINDOW_MS
}

pub(super) fn bundled_extension_version() -> Option<String> {
    let manifest: serde_json::Value =
        serde_json::from_str(crate::plugin_packages::BROWSER_TABS_EXTENSION_MANIFEST).ok()?;
    manifest.get("version")?.as_str().map(str::to_string)
}

pub(super) fn desktop_bridge_status_impl() -> Result<DesktopBridgeStatus, String> {
    let guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let sources = guard
        .sources
        .iter()
        .map(|(id, s)| DesktopBridgeSourceStatus {
            source_id: id.clone(),
            fresh: is_fresh(s.last_seen),
            target_count: s.targets.len(),
            history_count: s.history.len(),
            event_count: s.events.len(),
            app_name: s.app_name.clone(),
            extension_version: s.extension_version.clone(),
            extension_outdated: s
                .extension_version
                .as_deref()
                .is_some_and(|version| version_below(version, MIN_EXTENSION_VERSION)),
        })
        .collect();
    Ok(DesktopBridgeStatus {
        running: SERVER_LIFECYCLE.running(),
        port: DESKTOP_BRIDGE_PORT,
        sources,
        bundled_extension_version: bundled_extension_version(),
        unauthorized_extension: unauthorized_extension_recently(),
    })
}

#[tauri::command]
pub fn desktop_bridge_status(window: tauri::WebviewWindow) -> Result<DesktopBridgeStatus, String> {
    crate::ipc_guard::require_host_window(&window)?;
    desktop_bridge_status_impl()
}

pub(super) fn list_desktop_bridge_targets_impl(
    source_id: Option<String>,
) -> Result<Vec<DesktopBridgeTargetDto>, String> {
    let guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let mut out = Vec::new();
    for (sid, state) in &guard.sources {
        if let Some(filter) = source_id.as_deref() {
            if sid != filter {
                continue;
            }
        }
        if !is_fresh(state.last_seen) {
            continue;
        }
        for t in &state.targets {
            let kind = t.kind.clone().unwrap_or_else(|| "tab".to_string());
            let subtitle = t
                .url
                .clone()
                .or_else(|| t.path.clone())
                .or_else(|| t.app_name.clone())
                .or_else(|| state.app_name.clone());
            out.push(DesktopBridgeTargetDto {
                id: t.id.clone(),
                source_id: sid.clone(),
                kind,
                title: if t.title.trim().is_empty() {
                    t.url
                        .clone()
                        .or_else(|| t.path.clone())
                        .unwrap_or_else(|| "(untitled)".into())
                } else {
                    t.title.clone()
                },
                subtitle,
                favicon_url: t.favicon_url.clone(),
                url: t.url.clone(),
                path: t.path.clone(),
                window_id: t.window_id.clone(),
                app_name: t.app_name.clone().or_else(|| state.app_name.clone()),
                active: t.active,
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn list_desktop_bridge_targets(
    window: tauri::WebviewWindow,
    source_id: Option<String>,
) -> Result<Vec<DesktopBridgeTargetDto>, String> {
    crate::ipc_guard::require_host_window(&window)?;
    list_desktop_bridge_targets_impl(source_id)
}

pub(super) fn focus_desktop_bridge_target_impl(
    source_id: String,
    id: String,
    window_id: Option<String>,
    url: Option<String>,
) -> Result<(), String> {
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = guard
        .sources
        .get_mut(&source_id)
        .ok_or_else(|| format!("source not connected: {}", source_id))?;
    if !is_fresh(entry.last_seen) {
        return Err(format!("source snapshot stale: {}", source_id));
    }
    push_capped(
        &mut entry.pending_focus,
        BridgeFocusCommand {
            id,
            window_id,
            url,
            enqueued_at_ms: now_ms(),
        },
    );
    drop(guard);
    command_ready().notify_all();
    Ok(())
}

#[tauri::command]
pub fn focus_desktop_bridge_target(
    window: tauri::WebviewWindow,
    source_id: String,
    id: String,
    window_id: Option<String>,
    url: Option<String>,
) -> Result<(), String> {
    crate::ipc_guard::require_host_window(&window)?;
    focus_desktop_bridge_target_impl(source_id, id, window_id, url)
}

pub(super) fn list_desktop_bridge_history_impl(
    source_id: Option<String>,
) -> Result<Vec<DesktopBridgeHistoryDto>, String> {
    let guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let mut out = Vec::new();
    for (sid, state) in &guard.sources {
        if let Some(filter) = source_id.as_deref() {
            if sid != filter {
                continue;
            }
        }
        for item in &state.history {
            out.push(DesktopBridgeHistoryDto {
                id: item.id.clone(),
                source_id: sid.clone(),
                title: if item.title.trim().is_empty() {
                    item.url.clone()
                } else {
                    item.title.clone()
                },
                url: item.url.clone(),
                last_visit_time: item.last_visit_time,
                visit_count: item.visit_count,
                typed_count: item.typed_count,
                favicon_url: item.favicon_url.clone(),
                app_name: item.app_name.clone().or_else(|| state.app_name.clone()),
                visits: item.visits.clone(),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn list_desktop_bridge_history(
    window: tauri::WebviewWindow,
    source_id: Option<String>,
) -> Result<Vec<DesktopBridgeHistoryDto>, String> {
    crate::ipc_guard::require_host_window(&window)?;
    list_desktop_bridge_history_impl(source_id)
}

pub(super) fn begin_desktop_bridge_history_import_impl(source_id: String) -> Result<String, String> {
    let request_id = format!("history-import-{}", now_ms());
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = guard
        .sources
        .get_mut(&source_id)
        .ok_or_else(|| format!("source not connected: {}", source_id))?;
    if entry.history_imports.len() >= HISTORY_IMPORTS_PER_SOURCE_CAP {
        entry.history_imports.clear();
    }
    entry.pending_history_import = Some(request_id.clone());
    entry
        .history_imports
        .insert(request_id.clone(), HistoryImportState::default());
    drop(guard);
    command_ready().notify_all();
    Ok(request_id)
}

#[tauri::command]
pub fn begin_desktop_bridge_history_import(
    window: tauri::WebviewWindow,
    source_id: String,
) -> Result<String, String> {
    crate::ipc_guard::require_host_window(&window)?;
    begin_desktop_bridge_history_import_impl(source_id)
}

pub(super) fn desktop_bridge_history_import_status_impl(
    source_id: String,
    request_id: String,
) -> Result<DesktopBridgeHistoryImportStatus, String> {
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = guard
        .sources
        .get_mut(&source_id)
        .ok_or_else(|| format!("source not connected: {}", source_id))?;
    let import = entry
        .history_imports
        .get_mut(&request_id)
        .ok_or_else(|| "browser history import not found".to_string())?;
    let batch = import.batches.pop_front().unwrap_or_default();
    let done = import.done && import.batches.is_empty();
    let received = import.received;
    let items = batch
        .into_iter()
        .map(|item| DesktopBridgeHistoryDto {
            id: item.id,
            source_id: source_id.clone(),
            title: if item.title.trim().is_empty() {
                item.url.clone()
            } else {
                item.title
            },
            url: item.url,
            last_visit_time: item.last_visit_time,
            visit_count: item.visit_count,
            typed_count: item.typed_count,
            favicon_url: item.favicon_url,
            app_name: item.app_name,
            visits: item.visits,
        })
        .collect();
    if done {
        entry.history_imports.remove(&request_id);
    }
    Ok(DesktopBridgeHistoryImportStatus {
        items,
        received,
        done,
    })
}

#[tauri::command]
pub fn desktop_bridge_history_import_status(
    window: tauri::WebviewWindow,
    source_id: String,
    request_id: String,
) -> Result<DesktopBridgeHistoryImportStatus, String> {
    crate::ipc_guard::require_host_window(&window)?;
    desktop_bridge_history_import_status_impl(source_id, request_id)
}

pub(super) fn list_desktop_bridge_events_impl(
    source_id: Option<String>,
    since_ts: Option<u64>,
) -> Result<Vec<DesktopBridgeEventDto>, String> {
    let guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let mut out = Vec::new();
    for (sid, state) in &guard.sources {
        if let Some(filter) = source_id.as_deref() {
            if sid != filter {
                continue;
            }
        }
        for event in &state.events {
            if let Some(min_ts) = since_ts {
                if event.ts <= min_ts {
                    continue;
                }
            }
            out.push(DesktopBridgeEventDto {
                event_type: event.event_type.clone(),
                ts: event.ts,
                source_id: sid.clone(),
                tab_id: event.tab_id.clone(),
                window_id: event.window_id.clone(),
                title: event.title.clone(),
                url: event.url.clone(),
                favicon_url: event.favicon_url.clone(),
                app_name: event.app_name.clone().or_else(|| state.app_name.clone()),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn list_desktop_bridge_events(
    window: tauri::WebviewWindow,
    source_id: Option<String>,
    since_ts: Option<u64>,
) -> Result<Vec<DesktopBridgeEventDto>, String> {
    crate::ipc_guard::require_host_window(&window)?;
    list_desktop_bridge_events_impl(source_id, since_ts)
}

fn validate_desktop_bridge_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("url required".into());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("url contains invalid characters".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "invalid url".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("desktop bridge url must use http or https".into());
    }
    Ok(trimmed.to_string())
}

pub(super) fn open_desktop_bridge_url_impl(source_id: String, url: String) -> Result<(), String> {
    let validated = validate_desktop_bridge_url(&url)?;
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = guard.source_entry(&source_id)?;
    // Same contract as focus: refuse when no extension is listening, so the
    // caller can fall back instead of queueing a command nobody will take.
    if !is_fresh(entry.last_seen) {
        return Err(format!("source snapshot stale: {}", source_id));
    }
    push_capped(
        &mut entry.pending_open,
        BridgeOpenCommand {
            url: validated,
            enqueued_at_ms: now_ms(),
        },
    );
    drop(guard);
    command_ready().notify_all();
    Ok(())
}

#[tauri::command]
pub fn open_desktop_bridge_url(
    window: tauri::WebviewWindow,
    source_id: String,
    url: String,
) -> Result<(), String> {
    crate::ipc_guard::require_host_window(&window)?;
    open_desktop_bridge_url_impl(source_id, url)
}

pub(super) fn set_desktop_bridge_source_config_impl(
    source_id: String,
    history_enabled: bool,
    auto_close_idle_tabs: bool,
    idle_timeout_minutes: u32,
) -> Result<(), String> {
    let minutes = idle_timeout_minutes.max(5);
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = guard.source_entry(&source_id)?;
    entry.config = Some(BridgeSourceConfig {
        history_enabled,
        auto_close_idle_tabs,
        idle_timeout_minutes: minutes,
    });
    if !history_enabled {
        entry.history.clear();
    }
    Ok(())
}

#[tauri::command]
pub fn set_desktop_bridge_source_config(
    window: tauri::WebviewWindow,
    source_id: String,
    history_enabled: bool,
    auto_close_idle_tabs: bool,
    idle_timeout_minutes: u32,
) -> Result<(), String> {
    crate::ipc_guard::require_host_window(&window)?;
    set_desktop_bridge_source_config_impl(
        source_id,
        history_enabled,
        auto_close_idle_tabs,
        idle_timeout_minutes,
    )
}
