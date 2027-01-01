//! Localhost bridge for D3 browser tabs.
//!
//! Chromium extensions push tab snapshots, history, and page events, then poll
//! commands (focus / open / config). Launcher and the learning layer read via
//! Tauri commands — no extension process required for list when the bridge has
//! a fresh snapshot.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, LazyLock, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

mod auth;
mod commands;
mod http;
mod server_lifecycle;
#[cfg(test)]
mod tests;
mod validation_relay;
pub(crate) use auth::write_extension_token;
pub use commands::*;
use http::{query_param, read_http_request, write_http_response, HttpRequest};
use validation_relay::{route_validation_request, validation_origin_allowed};
static SERVER_LIFECYCLE: LazyLock<server_lifecycle::ServerLifecycle> =
    LazyLock::new(server_lifecycle::ServerLifecycle::default);

const BROWSER_BRIDGE_SNAPSHOT_EVENT: &str = "hiven://browser-bridge-snapshot";
const BROWSER_BRIDGE_EVENTS_EVENT: &str = "hiven://browser-bridge-events";
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Cap retained history items per source (extension already trims before POST).
const HISTORY_CAP: usize = 300;
const HISTORY_IMPORT_CAP: usize = 5_000;
const HISTORY_IMPORT_BATCH_SIZE: usize = 500;
/// Cap retained page events per source (ring buffer, newest last).
const EVENT_CAP: usize = 256;

/// Fixed loopback port so first-party extensions can hardcode discovery.
pub const DESKTOP_BRIDGE_PORT: u16 = 19246;
/// Freshness window: health fails (silent empty list) after this.
const SNAPSHOT_FRESH_MS: u128 = 5_000;
/// Long-poll cap for `/commands?wait=`; stays under the 30 s an MV3 worker lets a fetch hang.
const COMMAND_WAIT_MAX_MS: u64 = 20_000;
/// Distinct source ids kept in memory; real extensions use one or two.
const MAX_SOURCES: usize = 16;
const MAX_SOURCE_ID_LEN: usize = 64;
/// Queued focus/open commands per source; oldest are dropped first.
const PENDING_COMMAND_CAP: usize = 8;
/// Concurrent history imports per source (each holds up to HISTORY_IMPORT_CAP items).
const HISTORY_IMPORTS_PER_SOURCE_CAP: usize = 4;
/// Concurrent connections, including parked `/commands?wait=` long-polls.
const MAX_CONNECTIONS: usize = 32;
static ACTIVE_CONNECTIONS: AtomicUsize = AtomicUsize::new(0);
/// First extension build that sends the bridge token; older copies are rejected with 401.
const MIN_EXTENSION_VERSION: &str = "0.4.0";
/// How long a rejected extension request keeps the settings page showing the upgrade hint.
const UNAUTHORIZED_HINT_WINDOW_MS: u64 = 120_000;
/// Wall-clock ms of the last tokenless / wrong-token extension request (0 = never).
static LAST_UNAUTHORIZED_EXTENSION_MS: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTarget {
    pub id: String,
    pub window_id: Option<String>,
    pub title: String,
    pub url: Option<String>,
    pub path: Option<String>,
    pub active: Option<bool>,
    pub app_name: Option<String>,
    pub kind: Option<String>,
    /// Favicon URL from the browser extension (`chrome.tabs.favIconUrl`).
    pub favicon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeFocusCommand {
    pub id: String,
    pub window_id: Option<String>,
    /// Lets the extension reopen the page when the tab closed after listing.
    pub url: Option<String>,
    pub enqueued_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeOpenCommand {
    pub url: String,
    pub enqueued_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSourceConfig {
    pub history_enabled: bool,
    pub auto_close_idle_tabs: bool,
    pub idle_timeout_minutes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeHistoryItem {
    pub id: String,
    pub title: String,
    pub url: String,
    pub last_visit_time: Option<f64>,
    pub visit_count: Option<u32>,
    pub typed_count: Option<u32>,
    pub favicon_url: Option<String>,
    pub app_name: Option<String>,
    /// Individual visit timestamps (chrome.history.getVisits), newest last.
    ///
    /// `visit_count` + `last_visit_time` cannot distinguish "25 visits over three
    /// frantic days" from "25 visits spread over four months" — the span signal
    /// that separates a habit from a burst. This carries the real distribution
    /// when the extension can supply it.
    ///
    /// `serde(default)`: extensions predating this field omit it entirely, and
    /// their POSTs must keep deserializing rather than failing wholesale.
    #[serde(default)]
    pub visits: Option<Vec<f64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub ts: u64,
    pub tab_id: Option<String>,
    pub window_id: Option<String>,
    pub title: Option<String>,
    pub url: Option<String>,
    pub favicon_url: Option<String>,
    pub app_name: Option<String>,
}

#[derive(Debug, Default)]
struct HistoryImportState {
    batches: VecDeque<Vec<BridgeHistoryItem>>,
    received: usize,
    done: bool,
}

#[derive(Debug, Default)]
struct SourceState {
    targets: Vec<BridgeTarget>,
    history: Vec<BridgeHistoryItem>,
    events: VecDeque<BridgeEvent>,
    last_seen: Option<Instant>,
    pending_focus: VecDeque<BridgeFocusCommand>,
    pending_open: VecDeque<BridgeOpenCommand>,
    pending_history_import: Option<String>,
    history_imports: HashMap<String, HistoryImportState>,
    config: Option<BridgeSourceConfig>,
    app_name: Option<String>,
    extension_version: Option<String>,
}

#[derive(Debug, Default)]
struct BridgeState {
    sources: HashMap<String, SourceState>,
}

fn push_capped<T>(queue: &mut VecDeque<T>, item: T) {
    queue.push_back(item);
    while queue.len() > PENDING_COMMAND_CAP {
        queue.pop_front();
    }
}

fn valid_source_id(source_id: &str) -> bool {
    !source_id.is_empty()
        && source_id.len() <= MAX_SOURCE_ID_LEN
        && source_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

impl BridgeState {
    /// Entry for `source_id`, created on first use. Refuses malformed ids and a flood of new ids.
    fn source_entry(&mut self, source_id: &str) -> Result<&mut SourceState, String> {
        if !valid_source_id(source_id) {
            return Err("invalid source id".to_string());
        }
        if !self.sources.contains_key(source_id) && self.sources.len() >= MAX_SOURCES {
            return Err("too many sources".to_string());
        }
        Ok(self.sources.entry(source_id.to_string()).or_default())
    }
}

fn bridge_state() -> &'static Mutex<BridgeState> {
    static STATE: OnceLock<Mutex<BridgeState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(BridgeState::default()))
}

/// Signalled whenever focus / open / history-import is enqueued, waking long-polls.
fn command_ready() -> &'static Condvar {
    static READY: OnceLock<Condvar> = OnceLock::new();
    READY.get_or_init(Condvar::new)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_fresh(last: Option<Instant>) -> bool {
    match last {
        Some(t) => t.elapsed().as_millis() <= SNAPSHOT_FRESH_MS,
        None => false,
    }
}

/// Loopback-only bind address; the bridge must never listen on other interfaces.
fn bridge_bind_addr() -> String {
    format!("127.0.0.1:{}", DESKTOP_BRIDGE_PORT)
}

/// Start the loopback HTTP bridge once (idempotent).
pub fn start_desktop_bridge_server(app_handle: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app_handle);
    let Some(lease) = SERVER_LIFECYCLE.try_start() else {
        return;
    };

    let result = thread::Builder::new()
        .name("hiven-desktop-bridge".into())
        .spawn(move || {
            // Dropped on bind failure, server exit, panic, or failed thread creation.
            let lease = lease;
            let addr = bridge_bind_addr();
            let listener = match TcpListener::bind(&addr) {
                Ok(l) => l,
                Err(error) => {
                    eprintln!("[hiven] desktop bridge bind failed on {}: {}", addr, error);
                    return;
                }
            };
            if let Err(error) = listener.set_nonblocking(false) {
                eprintln!("[hiven] desktop bridge listener setup failed: {}", error);
                return;
            }
            lease.listening();
            eprintln!("[hiven] desktop bridge listening on {}", addr);
            // Keep an already prepared unpacked extension in step with the machine token.
            if let Ok(config) = crate::plugin_http_shell::config_dir() {
                let extension = config.join("plugins").join("builtin").join("web-open").join("extension");
                if extension.is_dir() {
                    let _ = auth::write_extension_token(&extension);
                }
            }
            for stream in listener.incoming() {
                match stream {
                    Ok(stream) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        let Some(slot) = ConnectionSlot::acquire() else {
                            continue; // over the cap: drop the socket
                        };
                        // One thread per connection: a parked `/commands?wait=` long-poll
                        // must not stall snapshot pushes from the same extension.
                        let spawned = thread::Builder::new()
                            .name("hiven-desktop-bridge-conn".into())
                            .spawn(move || {
                                let _slot = slot;
                                serve_connection(stream)
                            });
                        if let Err(error) = spawned {
                            eprintln!("[hiven] desktop bridge connection thread failed: {}", error);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        eprintln!("[hiven] desktop bridge accept error: {}", error);
                        break;
                    }
                }
            }
        });
    if let Err(error) = result {
        eprintln!("[hiven] desktop bridge thread start failed: {}", error);
    }
}

/// Holds one of `MAX_CONNECTIONS` slots; released on drop, including when the thread never starts.
struct ConnectionSlot;

impl ConnectionSlot {
    fn acquire() -> Option<Self> {
        let previous = ACTIVE_CONNECTIONS.fetch_add(1, Ordering::AcqRel);
        if previous >= MAX_CONNECTIONS {
            ACTIVE_CONNECTIONS.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        Some(Self)
    }
}

impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        ACTIVE_CONNECTIONS.fetch_sub(1, Ordering::AcqRel);
    }
}

fn serve_connection(stream: TcpStream) {
    // Soft-fail incomplete/empty clients without spamming EOF parse noise.
    if let Err(error) = handle_http(stream) {
        let lower = error.to_lowercase();
        if lower.contains("empty") || lower.contains("incomplete") || lower.contains("eof") {
            // common during extension unload / half-closed sockets
        } else {
            eprintln!("[hiven] desktop bridge request error: {}", error);
        }
    }
}

fn handle_http(mut stream: TcpStream) -> Result<(), String> {
    let request = read_http_request(&mut stream)?;
    let cors_origin = cors_origin_for(request.origin.as_deref());
    let (status, body_out) = guard_and_route(request, auth::bridge_token())?;
    write_http_response(&mut stream, status, &body_out, cors_origin.as_deref())
}

/// Origins that may read responses cross-origin: the extension, and (debug builds only)
/// the validation page. Everything else gets no CORS headers at all.
fn cors_origin_for(origin: Option<&str>) -> Option<String> {
    let origin = origin?;
    (auth::is_extension_origin(origin) || (cfg!(debug_assertions) && validation_origin_allowed(origin)))
        .then(|| origin.to_string())
}

fn forbidden(reason: &str) -> (u16, String) {
    (403, serde_json::json!({ "error": reason }).to_string())
}

/// Host / Origin / token checks, then routing. Tokenless access is limited to `/health`
/// and CORS `OPTIONS` preflight (after Host + Origin checks).
fn guard_and_route(request: HttpRequest, token: Option<&str>) -> Result<(u16, String), String> {
    if !auth::host_allowed(request.host.as_deref()) {
        return Ok(forbidden("host not allowed"));
    }
    let is_validation = cfg!(debug_assertions) && request.path.starts_with("/v1/validation/");
    if is_validation {
        if !request
            .origin
            .as_deref()
            .is_some_and(validation_origin_allowed)
        {
            return Ok(forbidden("origin not allowed"));
        }
    } else if !auth::origin_allowed(request.origin.as_deref()) {
        return Ok(forbidden("origin not allowed"));
    }
    // Browsers omit Authorization on CORS preflight requests; answer after Host + Origin checks.
    if request.method == "OPTIONS" {
        return Ok((204, String::new()));
    }
    if !is_validation
        && request.path.starts_with("/v1/sources/")
        && !auth::bearer_matches(request.authorization.as_deref(), token)
    {
        // Browsers send the extension origin; an extension copy that predates
        // the token sends none. Web origins were already rejected above.
        if request
            .origin
            .as_deref()
            .is_none_or(auth::is_extension_origin)
        {
            LAST_UNAUTHORIZED_EXTENSION_MS.store(now_ms(), Ordering::Relaxed);
        }
        return Ok((
            401,
            serde_json::json!({ "error": "missing or invalid bridge token" }).to_string(),
        ));
    }
    route_request(
        &request.method,
        &request.path,
        request.body,
        request.origin.as_deref(),
    )
}

fn route_request(
    method: &str,
    path: &str,
    body: String,
    origin: Option<&str>,
) -> Result<(u16, String), String> {
    if method == "OPTIONS" {
        return Ok((204, String::new()));
    }
    if method == "GET" && path == "/health" {
        return Ok((
            200,
            serde_json::json!({
                "ok": true,
                "port": DESKTOP_BRIDGE_PORT,
                "service": "hiven-desktop-bridge",
            })
            .to_string(),
        ));
    }

    if cfg!(debug_assertions) {
        if let Some(response) = route_validation_request(method, path, &body, origin)? {
            return Ok(response);
        }
    }

    // POST /v1/sources/{id}/snapshot
    if method == "POST" {
        if let Some(source_id) = path
            .strip_prefix("/v1/sources/")
            .and_then(|rest| rest.strip_suffix("/snapshot"))
        {
            return apply_snapshot(source_id, &body);
        }
        if let Some(source_id) = path
            .strip_prefix("/v1/sources/")
            .and_then(|rest| rest.strip_suffix("/history"))
        {
            return apply_history(source_id, &body);
        }
        if let Some(source_id) = path
            .strip_prefix("/v1/sources/")
            .and_then(|rest| rest.strip_suffix("/events"))
        {
            return apply_events(source_id, &body);
        }
    }

    // GET /v1/sources/{id}/commands[?wait=ms]
    if method == "GET" {
        let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
        if let Some(source_id) = pathname
            .strip_prefix("/v1/sources/")
            .and_then(|rest| rest.strip_suffix("/commands"))
        {
            let wait_ms = query_param(query, "wait").parse::<u64>().unwrap_or(0);
            return take_commands_waiting(source_id, wait_ms);
        }
    }

    // GET /v1/sources/{id}/targets  (debug / extension self-check)
    if method == "GET" {
        if let Some(source_id) = path
            .strip_prefix("/v1/sources/")
            .and_then(|rest| rest.strip_suffix("/targets"))
        {
            return list_source_json(source_id);
        }
    }

    Ok((404, r#"{"error":"not found"}"#.to_string()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotBody {
    targets: Option<Vec<BridgeTarget>>,
    tabs: Option<Vec<BridgeTarget>>,
    app_name: Option<String>,
    extension_version: Option<String>,
}

fn source_rejected(reason: &str) -> (u16, String) {
    (
        400,
        serde_json::json!({ "ok": false, "error": reason }).to_string(),
    )
}

fn apply_snapshot(source_id: &str, body: &str) -> Result<(u16, String), String> {
    let trimmed = body.trim();
    // Incomplete TCP frames or empty POSTs must not spam the log as hard errors.
    if trimmed.is_empty() {
        return Ok((400, r#"{"ok":false,"error":"empty body"}"#.to_string()));
    }
    let parsed: SnapshotBody = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(error) => {
            return Ok((
                400,
                serde_json::json!({ "ok": false, "error": format!("invalid snapshot json: {}", error) })
                    .to_string(),
            ));
        }
    };
    let mut targets = parsed.targets.or(parsed.tabs).unwrap_or_default();
    // Normalize kinds
    for t in &mut targets {
        if t.kind.as_deref().unwrap_or("").is_empty() {
            t.kind = Some(if source_id.starts_with("editor.") {
                "document".into()
            } else {
                "tab".into()
            });
        }
        if t.app_name.is_none() {
            t.app_name = parsed.app_name.clone();
        }
    }
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = match guard.source_entry(source_id) {
        Ok(entry) => entry,
        Err(error) => return Ok(source_rejected(&error)),
    };
    let changed = entry.targets != targets || !is_fresh(entry.last_seen);
    entry.targets = targets;
    entry.last_seen = Some(Instant::now());
    if parsed.app_name.is_some() {
        entry.app_name = parsed.app_name;
    }
    entry.extension_version = parsed.extension_version;
    let count = entry.targets.len();
    drop(guard);
    // Invalidation only: snapshots include reconnects and removals without page events.
    // Never copy tab content into this notification or emit while holding the state lock.
    if changed {
        if let Some(app_handle) = APP_HANDLE.get() {
            let _ = app_handle.emit(
                BROWSER_BRIDGE_SNAPSHOT_EVENT,
                serde_json::json!({ "sourceId": source_id }),
            );
        }
    }
    // Lets an unpacked extension badge itself when Hiven ships a newer copy.
    Ok((
        200,
        serde_json::json!({
            "ok": true,
            "count": count,
            "bundledExtensionVersion": bundled_extension_version(),
        })
        .to_string(),
    ))
}

fn has_pending_command(entry: &SourceState) -> bool {
    !entry.pending_focus.is_empty()
        || !entry.pending_open.is_empty()
        || entry.pending_history_import.is_some()
}

#[cfg(test)]
fn take_commands(source_id: &str) -> Result<(u16, String), String> {
    take_commands_waiting(source_id, 0)
}

/// Returns at once when a command is queued; otherwise parks up to `wait_ms`
/// so a tab focus reaches the extension immediately instead of on its next alarm.
/// Sticky config alone never ends the wait.
fn take_commands_waiting(source_id: &str, wait_ms: u64) -> Result<(u16, String), String> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms.min(COMMAND_WAIT_MAX_MS));
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    loop {
        let pending = guard
            .sources
            .get(source_id)
            .is_some_and(has_pending_command);
        let now = Instant::now();
        if pending || now >= deadline {
            break;
        }
        guard = command_ready()
            .wait_timeout(guard, deadline - now)
            .map_err(|_| "bridge lock poisoned".to_string())?
            .0;
    }
    let entry = match guard.source_entry(source_id) {
        Ok(entry) => entry,
        Err(error) => return Ok(source_rejected(&error)),
    };
    let mut commands = Vec::new();
    for cmd in entry.pending_focus.drain(..) {
        commands.push(serde_json::json!({
            "type": "focus",
            "id": cmd.id,
            "windowId": cmd.window_id,
            "url": cmd.url,
            "enqueuedAtMs": cmd.enqueued_at_ms,
        }));
    }
    for cmd in entry.pending_open.drain(..) {
        commands.push(serde_json::json!({
            "type": "open",
            "url": cmd.url,
            "enqueuedAtMs": cmd.enqueued_at_ms,
        }));
    }
    if let Some(request_id) = entry.pending_history_import.take() {
        commands.push(serde_json::json!({
            "type": "history.import",
            "requestId": request_id,
            "maxResults": HISTORY_IMPORT_CAP,
            "batchSize": HISTORY_IMPORT_BATCH_SIZE,
        }));
    }
    // Config is sticky: re-sent every poll so a sleeping worker still converges.
    if let Some(cfg) = &entry.config {
        commands.push(serde_json::json!({
            "type": "config",
            "historyEnabled": cfg.history_enabled,
            "autoCloseIdleTabs": cfg.auto_close_idle_tabs,
            "idleTimeoutMinutes": cfg.idle_timeout_minutes,
        }));
    }
    Ok((200, serde_json::json!({ "commands": commands }).to_string()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryBody {
    items: Option<Vec<BridgeHistoryItem>>,
    history: Option<Vec<BridgeHistoryItem>>,
    app_name: Option<String>,
    request_id: Option<String>,
    done: Option<bool>,
}

fn apply_history(source_id: &str, body: &str) -> Result<(u16, String), String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Ok((400, r#"{"ok":false,"error":"empty body"}"#.to_string()));
    }
    let parsed: HistoryBody = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(error) => {
            return Ok((
                400,
                serde_json::json!({ "ok": false, "error": format!("invalid history json: {}", error) })
                    .to_string(),
            ));
        }
    };
    let mut items = parsed.items.or(parsed.history).unwrap_or_default();
    let cap = if parsed.request_id.is_some() {
        HISTORY_IMPORT_CAP
    } else {
        HISTORY_CAP
    };
    if items.len() > cap {
        items.truncate(cap);
    }
    for item in &mut items {
        if item.app_name.is_none() {
            item.app_name = parsed.app_name.clone();
        }
    }
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = match guard.source_entry(source_id) {
        Ok(entry) => entry,
        Err(error) => return Ok(source_rejected(&error)),
    };
    if let Some(request_id) = parsed.request_id {
        if !entry.history_imports.contains_key(&request_id)
            && entry.history_imports.len() >= HISTORY_IMPORTS_PER_SOURCE_CAP
        {
            return Ok(source_rejected("too many history imports"));
        }
        let import = entry.history_imports.entry(request_id).or_default();
        if import.received >= HISTORY_IMPORT_CAP {
            items.clear();
        }
        let count = items.len();
        import.received += count;
        if count > 0 {
            import.batches.push_back(items);
        }
        import.done = parsed.done.unwrap_or(true);
        return Ok((
            200,
            serde_json::json!({ "ok": true, "count": count, "received": import.received })
                .to_string(),
        ));
    }
    entry.history = items;
    if parsed.app_name.is_some() {
        entry.app_name = parsed.app_name;
    }
    Ok((
        200,
        serde_json::json!({ "ok": true, "count": entry.history.len() }).to_string(),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsBody {
    events: Option<Vec<BridgeEvent>>,
    app_name: Option<String>,
}

fn apply_events(source_id: &str, body: &str) -> Result<(u16, String), String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Ok((400, r#"{"ok":false,"error":"empty body"}"#.to_string()));
    }
    let parsed: EventsBody = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(error) => {
            return Ok((
                400,
                serde_json::json!({ "ok": false, "error": format!("invalid events json: {}", error) })
                    .to_string(),
            ));
        }
    };
    let incoming = parsed.events.unwrap_or_default();
    let mut guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let entry = match guard.source_entry(source_id) {
        Ok(entry) => entry,
        Err(error) => return Ok(source_rejected(&error)),
    };
    let mut accepted = Vec::new();
    for mut event in incoming {
        if event.event_type.trim().is_empty() {
            continue;
        }
        if event.app_name.is_none() {
            event.app_name = parsed.app_name.clone();
        }
        if event.ts == 0 {
            event.ts = now_ms();
        }
        accepted.push(event.clone());
        entry.events.push_back(event);
        while entry.events.len() > EVENT_CAP {
            entry.events.pop_front();
        }
    }
    if parsed.app_name.is_some() {
        entry.app_name = parsed.app_name;
    }
    let count = entry.events.len();
    drop(guard);
    if !accepted.is_empty() {
        if let Some(app_handle) = APP_HANDLE.get() {
            let _ = app_handle.emit(
                BROWSER_BRIDGE_EVENTS_EVENT,
                serde_json::json!({ "sourceId": source_id, "events": accepted }),
            );
        }
    }
    Ok((
        200,
        serde_json::json!({ "ok": true, "count": count }).to_string(),
    ))
}

fn list_source_json(source_id: &str) -> Result<(u16, String), String> {
    let guard = bridge_state()
        .lock()
        .map_err(|_| "bridge lock poisoned".to_string())?;
    let Some(entry) = guard.sources.get(source_id) else {
        return Ok((
            200,
            serde_json::json!({ "targets": [], "fresh": false }).to_string(),
        ));
    };
    Ok((
        200,
        serde_json::json!({
            "targets": entry.targets,
            "fresh": is_fresh(entry.last_seen),
            "appName": entry.app_name,
        })
        .to_string(),
    ))
}
