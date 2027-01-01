//! Debug-only Web Validation Relay state and route handlers for the desktop bridge.
//!
//! Allows browser validation tabs on localhost dev origins to relay permitted
//! Tauri invokes and receive scoped events through the desktop app without
//! exposing native-only export dialog commands.

use super::http::query_param;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationRequest {
    id: String,
    /// Browser tab that queued the request; its events and native listeners are scoped to it.
    #[serde(default)]
    client_id: String,
    command: String,
    #[serde(default)]
    args: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationResult {
    id: String,
    ok: bool,
    #[serde(default)]
    value: serde_json::Value,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationEvent {
    #[serde(default)]
    client_id: String,
    callback_id: u32,
    payload: serde_json::Value,
}

/// A tab that stopped polling for this long is treated as closed. Chrome throttles hidden
/// tabs to about one timer wake-up per minute, so this must outlast that.
const VALIDATION_CLIENT_TTL: Duration = Duration::from_secs(90);
/// Browser invokes give up after 30s; results nobody collected by then are dropped.
const VALIDATION_RESULT_TTL: Duration = Duration::from_secs(60);
/// Per-tab event backlog, so a stalled tab cannot pin unbounded payloads.
const VALIDATION_EVENT_CAP: usize = 512;

#[derive(Debug)]
struct ValidationClient {
    last_seen: Instant,
    events: VecDeque<ValidationEvent>,
}

#[derive(Debug)]
struct ValidationState {
    token: String,
    requests: VecDeque<ValidationRequest>,
    results: HashMap<String, (Instant, ValidationResult)>,
    clients: HashMap<String, ValidationClient>,
}

impl ValidationState {
    fn new(token: String) -> Self {
        Self {
            token,
            requests: VecDeque::new(),
            results: HashMap::new(),
            clients: HashMap::new(),
        }
    }

    fn touch_client(&mut self, client_id: &str, now: Instant) {
        if client_id.is_empty() {
            return;
        }
        self.clients
            .entry(client_id.to_string())
            .or_insert_with(|| ValidationClient {
                last_seen: now,
                events: VecDeque::new(),
            })
            .last_seen = now;
    }

    /// Events for a tab that is not attached are dropped: nothing would ever drain them.
    fn push_event(&mut self, event: ValidationEvent) {
        let Some(client) = self.clients.get_mut(&event.client_id) else {
            return;
        };
        client.events.push_back(event);
        while client.events.len() > VALIDATION_EVENT_CAP {
            client.events.pop_front();
        }
    }

    fn drain_events(&mut self, client_id: &str, now: Instant) -> Vec<ValidationEvent> {
        self.touch_client(client_id, now);
        self.clients
            .get_mut(client_id)
            .map(|client| client.events.drain(..).collect())
            .unwrap_or_default()
    }

    fn prune(&mut self, now: Instant) {
        self.clients.retain(|_, client| {
            now.saturating_duration_since(client.last_seen) <= VALIDATION_CLIENT_TTL
        });
        self.results.retain(|_, (stored_at, _)| {
            now.saturating_duration_since(*stored_at) <= VALIDATION_RESULT_TTL
        });
        let clients = &self.clients;
        self.requests
            .retain(|request| clients.contains_key(&request.client_id));
    }

    fn client_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.clients.keys().cloned().collect();
        ids.sort();
        ids
    }
}

fn validation_state() -> &'static Mutex<ValidationState> {
    static STATE: OnceLock<Mutex<ValidationState>> = OnceLock::new();
    STATE.get_or_init(|| {
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        Mutex::new(ValidationState::new(format!(
            "{:x}-{:x}",
            seed,
            std::process::id()
        )))
    })
}

pub(super) fn current_validation_token() -> Option<String> {
    validation_state()
        .lock()
        .ok()
        .map(|guard| guard.token.clone())
}

pub(super) fn validation_origin_allowed(origin: &str) -> bool {
    matches!(
        origin,
        "http://127.0.0.1:1420"
            | "http://localhost:1420"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "tauri://localhost"
    )
}

pub(super) fn route_validation_request(
    method: &str,
    path: &str,
    body: &str,
    origin: Option<&str>,
) -> Result<Option<(u16, String)>, String> {
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    if !pathname.starts_with("/v1/validation/") {
        return Ok(None);
    }

    if !origin.is_some_and(validation_origin_allowed) {
        return Ok(Some((400, r#"{"error":"origin not allowed"}"#.to_string())));
    }

    let now = Instant::now();
    let mut guard = validation_state()
        .lock()
        .map_err(|_| "validation bridge lock poisoned".to_string())?;
    guard.prune(now);

    if method == "GET" && pathname == "/v1/validation/session" {
        return Ok(Some((
            200,
            serde_json::json!({ "ok": true, "token": guard.token, "clients": guard.clients.len() })
                .to_string(),
        )));
    }

    if query_param(query, "token") != guard.token {
        return Ok(Some((
            400,
            r#"{"error":"invalid validation token"}"#.to_string(),
        )));
    }

    let response = match (method, pathname) {
        ("POST", "/v1/validation/invoke") => {
            let request: ValidationRequest = serde_json::from_str(body)
                .map_err(|error| format!("invalid validation request: {}", error))?;
            if request.id.is_empty() || request.command.is_empty() {
                (
                    400,
                    r#"{"error":"id and command are required"}"#.to_string(),
                )
            } else if matches!(
                request.command.as_str(),
                "plugin_blob_prepare_png_export"
                    | "plugin_blob_commit_png_export"
                    | "plugin_blob_discard_png_export"
                    | "prepare_host_text_export"
                    | "commit_host_text_export"
                    | "discard_host_text_export"
                    | "register_host_surface_text_export_owner"
                    | "revoke_host_surface_text_export_owner"
                    | "prepare_host_surface_text_export"
                    | "commit_host_surface_text_export"
                    | "discard_host_surface_text_export"
            ) {
                // Browser tabs share the relay's native webview, so they cannot
                // own its dialog leases. Native exports are desktop-only.
                (
                    403,
                    r#"{"error":"command requires a native webview"}"#.to_string(),
                )
            } else {
                guard.touch_client(&request.client_id, now);
                guard.requests.push_back(request);
                (200, r#"{"ok":true}"#.to_string())
            }
        }
        ("GET", "/v1/validation/requests") => {
            let requests: Vec<_> = guard.requests.drain(..).collect();
            // The desktop relay drops native listeners of tabs missing from `clients`.
            (
                200,
                serde_json::json!({ "requests": requests, "clients": guard.client_ids() })
                    .to_string(),
            )
        }
        ("POST", "/v1/validation/result") => {
            let result: ValidationResult = serde_json::from_str(body)
                .map_err(|error| format!("invalid validation result: {}", error))?;
            guard.results.insert(result.id.clone(), (now, result));
            (200, r#"{"ok":true}"#.to_string())
        }
        ("GET", "/v1/validation/result") => match guard.results.remove(query_param(query, "id")) {
            Some((_, result)) => (200, serde_json::to_string(&result).unwrap_or_default()),
            None => (204, String::new()),
        },
        ("POST", "/v1/validation/event") => {
            let event: ValidationEvent = serde_json::from_str(body)
                .map_err(|error| format!("invalid validation event: {}", error))?;
            guard.push_event(event);
            (200, r#"{"ok":true}"#.to_string())
        }
        ("GET", "/v1/validation/events") => {
            let events = guard.drain_events(query_param(query, "client"), now);
            (200, serde_json::json!({ "events": events }).to_string())
        }
        _ => (404, r#"{"error":"not found"}"#.to_string()),
    };
    Ok(Some(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validation_request(id: &str, client_id: &str) -> ValidationRequest {
        ValidationRequest {
            id: id.into(),
            client_id: client_id.into(),
            command: "noop".into(),
            args: serde_json::Value::Null,
        }
    }

    fn validation_event(client_id: &str, callback_id: u32) -> ValidationEvent {
        ValidationEvent {
            client_id: client_id.into(),
            callback_id,
            payload: serde_json::Value::Null,
        }
    }

    fn validation_result(id: &str) -> ValidationResult {
        ValidationResult {
            id: id.into(),
            ok: true,
            value: serde_json::Value::Null,
            error: None,
        }
    }

    #[test]
    fn native_export_commands_cannot_be_relayed_from_browser_tabs() {
        let token = validation_state().lock().unwrap().token.clone();
        for command in [
            "plugin_blob_prepare_png_export",
            "plugin_blob_commit_png_export",
            "plugin_blob_discard_png_export",
            "prepare_host_text_export",
            "commit_host_text_export",
            "discard_host_text_export",
            "register_host_surface_text_export_owner",
            "revoke_host_surface_text_export_owner",
            "prepare_host_surface_text_export",
            "commit_host_surface_text_export",
            "discard_host_surface_text_export",
        ] {
            let body = serde_json::json!({
                "id": "png-export-denied",
                "clientId": "browser-tab",
                "command": command,
                "args": {},
            })
            .to_string();
            let response = route_validation_request(
                "POST",
                &format!("/v1/validation/invoke?token={token}"),
                &body,
                Some("http://localhost:1420"),
            )
            .unwrap()
            .unwrap();
            assert_eq!(response.0, 403);
        }
    }

    #[test]
    fn validation_rejects_foreign_origin_and_bad_token() {
        let token = validation_state().lock().unwrap().token.clone();
        let session = "/v1/validation/session";
        let ok = route_validation_request("GET", session, "", Some("http://localhost:1420"))
            .unwrap()
            .unwrap();
        assert_eq!(ok.0, 200);
        for origin in [Some("https://evil.example"), None] {
            let r = route_validation_request("GET", session, "", origin)
                .unwrap()
                .unwrap();
            assert_eq!(r.0, 400);
            assert!(r.1.contains("origin not allowed"));
        }
        let bad = route_validation_request(
            "GET",
            "/v1/validation/requests?token=wrong",
            "",
            Some("http://localhost:1420"),
        )
        .unwrap()
        .unwrap();
        assert_eq!(bad.0, 400);
        let good = route_validation_request(
            "GET",
            &format!("/v1/validation/requests?token={token}"),
            "",
            Some("http://localhost:1420"),
        )
        .unwrap()
        .unwrap();
        assert_eq!(good.0, 200);
    }

    #[test]
    fn validation_events_are_scoped_to_attached_tabs() {
        let now = Instant::now();
        let mut state = ValidationState::new("token".into());
        state.touch_client("tab-a", now);
        state.touch_client("tab-b", now);
        state.push_event(validation_event("tab-a", 1));
        state.push_event(validation_event("tab-b", 2));
        state.push_event(validation_event("closed-tab", 3));

        let tab_a = state.drain_events("tab-a", now);
        assert_eq!(
            tab_a
                .iter()
                .map(|event| event.callback_id)
                .collect::<Vec<_>>(),
            vec![1]
        );
        assert!(
            state.drain_events("tab-a", now).is_empty(),
            "draining must not replay events"
        );
        assert_eq!(
            state.drain_events("tab-b", now).len(),
            1,
            "a sibling tab keeps its own events"
        );
        assert!(
            !state.clients.contains_key("closed-tab"),
            "events for a detached tab must not create a backlog"
        );
    }

    #[test]
    fn validation_event_backlog_is_capped() {
        let now = Instant::now();
        let mut state = ValidationState::new("token".into());
        state.touch_client("stalled-tab", now);
        for callback_id in 0..(VALIDATION_EVENT_CAP as u32 + 10) {
            state.push_event(validation_event("stalled-tab", callback_id));
        }
        let events = state.drain_events("stalled-tab", now);
        assert_eq!(events.len(), VALIDATION_EVENT_CAP);
        assert_eq!(
            events[0].callback_id, 10,
            "the oldest events are dropped first"
        );
    }

    #[test]
    fn validation_prune_releases_detached_tabs_and_uncollected_results() {
        let start = Instant::now();
        let later = start + VALIDATION_CLIENT_TTL + Duration::from_secs(1);
        let mut state = ValidationState::new("token".into());
        state.touch_client("closed-tab", start);
        state.push_event(validation_event("closed-tab", 1));
        state
            .requests
            .push_back(validation_request("r-closed", "closed-tab"));
        state
            .results
            .insert("r-old".into(), (start, validation_result("r-old")));
        state.touch_client("open-tab", later);
        state
            .requests
            .push_back(validation_request("r-open", "open-tab"));
        state
            .results
            .insert("r-new".into(), (later, validation_result("r-new")));

        state.prune(later);

        assert_eq!(state.client_ids(), vec!["open-tab".to_string()]);
        assert_eq!(
            state
                .requests
                .iter()
                .map(|request| request.id.as_str())
                .collect::<Vec<_>>(),
            vec!["r-open"]
        );
        assert!(
            !state.results.contains_key("r-old"),
            "results nobody collected expire"
        );
        assert!(state.results.contains_key("r-new"));
    }
}
