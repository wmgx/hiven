use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};

#[path = "ai_openai_stream.rs"]
mod stream;
use crate::ai_run_registry::RunRegistry;
use crate::plugin_storage::with_plugin_kv_db;
use stream::{forward_chat_stream, read_error_body, redact_secrets};

const OPENAI_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const OPENAI_STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const OPENAI_STREAM_HEADERS_TIMEOUT: Duration = Duration::from_secs(30);
const OPENAI_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const OPENAI_MAX_MODELS_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PROFILES: usize = 32;
const MAX_PROFILE_NAME_CHARS: usize = 80;
const MAX_PROFILE_ID_CHARS: usize = 64;
const MAX_CUSTOM_MODELS: usize = 64;
const PROFILES_CHANGED_EVENT: &str = "hiven://ai-profiles-changed";

static ACTIVE_RUNS: OnceLock<RunRegistry> = OnceLock::new();
static NEXT_PROFILE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Enforce AI command window access: never allow `toast-hud`, and for hosted
/// `plugin-surface:*` windows verify that the plugin manifest declares `ai.use`.
pub(crate) fn require_ai_window_access(window: &tauri::WebviewWindow) -> Result<(), String> {
    let label = window.label();
    crate::ipc_guard::reject_toast_hud_label(label)?;
    if label.starts_with("plugin-surface:") {
        let Some((source, plugin_id, _)) = crate::ipc_guard::parse_plugin_surface_label(label)
        else {
            return Err("Invalid plugin-surface window identity".to_string());
        };
        let declared = crate::plugin_packages::plugin_manifest_declares_permission(
            source, plugin_id, "ai.use",
        )?;
        if !declared {
            return Err("Plugin does not declare ai.use permission".to_string());
        }
        return Ok(());
    }
    crate::ipc_guard::require_host_window_label(label)
}

/// Profile mutation and test commands are restricted to host windows (never plugins or HUD).
fn require_ai_settings_window_access(window: &tauri::WebviewWindow) -> Result<(), String> {
    crate::ipc_guard::require_host_window(window)
        .map_err(|_| "AI profile settings cannot be modified from this window".to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiOpenAiProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<String>,
}

/// Public view returned to the UI. Never carries the API key or any key characters.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiOpenAiProfileSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestProfileInput {
    pub id: Option<String>,
    pub base_url: String,
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiTestResult {
    pub ok: bool,
    pub reason: Option<&'static str>,
    pub message: Option<String>,
    pub latency_ms: u64,
    pub models: Vec<OpenAiDescribeModel>,
    pub resolved_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiDescribeModel {
    pub id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiDescribeResult {
    pub status: &'static str,
    pub status_reason: Option<&'static str>,
    pub status_message: Option<String>,
    pub model_catalog: &'static str,
    pub models: Vec<OpenAiDescribeModel>,
    pub has_api_key: bool,
}

fn build_openai_http_client(
    connect_timeout: Duration,
    request_timeout: Option<Duration>,
) -> Result<reqwest::Client, String> {
    crate::plugin_http_shell::ensure_rustls_crypto_provider();
    // Disable automatic redirects so custom OpenAI-compatible endpoints cannot
    // forward `Authorization: Bearer <api_key>` headers across cross-host 301/302 hops.
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(connect_timeout)
        .pool_idle_timeout(Duration::from_secs(60));
    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|error| error.to_string())
}

fn http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_openai_http_client(OPENAI_REQUEST_TIMEOUT, Some(OPENAI_REQUEST_TIMEOUT)))
        .as_ref()
        .map_err(Clone::clone)
}

fn stream_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_openai_http_client(OPENAI_STREAM_CONNECT_TIMEOUT, None))
        .as_ref()
        .map_err(Clone::clone)
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn base_url_has_path(base_url: &str) -> bool {
    let rest = base_url
        .strip_prefix("https://")
        .or_else(|| base_url.strip_prefix("http://"))
        .unwrap_or("");
    rest.contains('/')
}

pub(crate) fn base_url_candidates(base_url: &str) -> Vec<String> {
    if base_url_has_path(base_url) {
        vec![base_url.to_string()]
    } else {
        vec![format!("{}/v1", base_url), base_url.to_string()]
    }
}

fn validate_profile_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_PROFILE_ID_CHARS
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("Invalid profile ID".to_string());
    }
    Ok(trimmed.to_string())
}

fn generate_profile_id(conn: &Connection) -> Result<String, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    loop {
        let seq = NEXT_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = format!("openai-{}-{}", ts, seq);
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ai_openai_profiles WHERE id = ?1)",
                params![&candidate],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if !exists {
            return Ok(candidate);
        }
    }
}

pub(crate) fn normalize_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("Base URL must be a valid http(s) URL".to_string());
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else {
        return Err("Base URL must start with https:// or http://".to_string());
    };
    if rest.is_empty() {
        return Err("Base URL must include a host".to_string());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("Base URL authority is invalid".to_string());
    }
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed
            .split(']')
            .next()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| "Base URL host is invalid".to_string())?
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("Base URL host is invalid".to_string());
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        return Err("Base URL must not contain query parameters or fragments".to_string());
    }
    Ok(trimmed.to_string())
}

pub(crate) fn is_loopback_base_url(base_url: &str) -> bool {
    let rest = base_url
        .strip_prefix("https://")
        .or_else(|| base_url.strip_prefix("http://"))
        .unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1"
    )
}

fn normalize_models(models: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in models {
        let trimmed = item.trim();
        if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
            if out.len() >= MAX_CUSTOM_MODELS {
                break;
            }
        }
    }
    out
}

fn parse_stored_models(models_json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(models_json).unwrap_or_default()
}

fn list_profiles_in_connection(conn: &Connection) -> Result<Vec<AiOpenAiProfileSummary>, String> {
    let mut stmt = conn
        .prepare(
            r#"
            SELECT id, name, base_url, api_key, models_json
            FROM ai_openai_profiles
            ORDER BY created_at ASC, rowid ASC
            "#,
        )
        .map_err(|error| error.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let api_key: Option<String> = row.get(3)?;
            let models_json: String = row.get(4)?;
            Ok(AiOpenAiProfileSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                base_url: row.get(2)?,
                models: parse_stored_models(&models_json),
                has_api_key: api_key
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|v| !v.is_empty()),
            })
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())
}

fn get_profile_and_key_in_connection(
    conn: &Connection,
    profile_id: &str,
) -> Result<Option<(AiOpenAiProfile, Option<String>)>, String> {
    let id = validate_profile_id(profile_id)?;
    let row = conn
        .query_row(
            r#"
            SELECT id, name, base_url, api_key, models_json
            FROM ai_openai_profiles
            WHERE id = ?1
            "#,
            params![&id],
            |row| {
                let api_key: Option<String> = row.get(3)?;
                let models_json: String = row.get(4)?;
                Ok((
                    AiOpenAiProfile {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        base_url: row.get(2)?,
                        models: parse_stored_models(&models_json),
                    },
                    api_key.filter(|v| !v.trim().is_empty()),
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(row)
}

fn upsert_profile_in_connection(
    conn: &Connection,
    input: UpsertProfileInput,
) -> Result<AiOpenAiProfileSummary, String> {
    let name = input.name.trim().to_string();
    if name.is_empty()
        || name.chars().any(char::is_control)
        || name.chars().count() > MAX_PROFILE_NAME_CHARS
    {
        return Err("Profile name is invalid".to_string());
    }
    let base_url = normalize_base_url(&input.base_url)?;
    let models = normalize_models(input.models);
    let models_json = serde_json::to_string(&models).map_err(|error| error.to_string())?;

    let profile_id = match input.id {
        Some(ref raw_id) if !raw_id.trim().is_empty() => validate_profile_id(raw_id)?,
        _ => generate_profile_id(conn)?,
    };

    let existing: Option<(Option<String>, i64)> = conn
        .query_row(
            "SELECT api_key, created_at FROM ai_openai_profiles WHERE id = ?1",
            params![&profile_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;

    if existing.is_none() {
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ai_openai_profiles", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())?;
        if count as usize >= MAX_PROFILES {
            return Err("Maximum number of AI profiles reached".to_string());
        }
    }

    let next_api_key: Option<String> = if input.clear_api_key {
        None
    } else if let Some(ref key) = input.api_key {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            if trimmed.chars().any(char::is_control) {
                return Err("API key contains invalid control characters".to_string());
            }
            Some(trimmed.to_string())
        } else {
            existing.as_ref().and_then(|(k, _)| k.clone())
        }
    } else {
        existing.as_ref().and_then(|(k, _)| k.clone())
    };

    let now = now_millis();
    let created_at = existing.map(|(_, created)| created).unwrap_or(now);

    conn.execute(
        r#"
        INSERT INTO ai_openai_profiles (id, name, base_url, api_key, models_json, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          base_url = excluded.base_url,
          api_key = excluded.api_key,
          models_json = excluded.models_json,
          updated_at = excluded.updated_at
        "#,
        params![
            &profile_id,
            &name,
            &base_url,
            &next_api_key,
            &models_json,
            created_at,
            now
        ],
    )
    .map_err(|error| error.to_string())?;

    Ok(AiOpenAiProfileSummary {
        id: profile_id,
        name,
        base_url,
        models,
        has_api_key: next_api_key
            .as_deref()
            .map(str::trim)
            .is_some_and(|v| !v.is_empty()),
    })
}

fn delete_profile_in_connection(conn: &Connection, profile_id: &str) -> Result<(), String> {
    let id = validate_profile_id(profile_id)?;
    conn.execute("DELETE FROM ai_openai_profiles WHERE id = ?1", params![&id])
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn image_data_url_with_config(path: &str, config_dir: Option<&Path>) -> Result<String, String> {
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err("Invalid image path".to_string());
    }
    let file_path = Path::new(path);
    if !file_path.is_absolute() {
        return Err("Image path must be absolute".to_string());
    }
    if crate::text_material::is_blocked_hiven_path(file_path, config_dir) {
        return Err("Image path is inside a protected Hiven directory".to_string());
    }
    if !fs::metadata(file_path)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("Image path must be a regular file".to_string());
    }
    if let Ok(canonical) = fs::canonicalize(file_path) {
        if crate::text_material::is_blocked_hiven_path(&canonical, config_dir) {
            return Err("Image path is inside a protected Hiven directory".to_string());
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(file_path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("Image path must be a regular file".to_string());
    }
    if metadata.len() > OPENAI_MAX_IMAGE_BYTES {
        return Err("Image exceeds 10 MiB limit".to_string());
    }
    let mut bytes = Vec::new();
    file.take(OPENAI_MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > OPENAI_MAX_IMAGE_BYTES {
        return Err("Image exceeds 10 MiB limit".to_string());
    }
    let mime = sniff_image_mime(&bytes).ok_or_else(|| {
        "Unsupported or invalid image format (expected PNG, JPEG, WebP, or GIF)".to_string()
    })?;
    Ok(format!("data:{};base64,{}", mime, BASE64.encode(bytes)))
}

fn encode_chat_messages(input: Value, config_dir: Option<&Path>) -> Result<Value, String> {
    let items = input.as_array().ok_or("AI input must be an array")?;
    if items.is_empty() {
        return Err("AI input must not be empty".to_string());
    }
    let has_image = items
        .iter()
        .any(|item| item.get("type").and_then(Value::as_str) == Some("localImage"));
    if !has_image {
        let mut combined = String::new();
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or_default();
                    if !combined.is_empty() && !text.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(text);
                }
                _ => {
                    return Err(
                        "OpenAI-compatible providers support text and image inputs".to_string(),
                    )
                }
            }
        }
        return Ok(json!([{ "role": "user", "content": combined }]));
    }

    let mut content = Vec::new();
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            Some("text") => content.push(json!({
                "type": "text",
                "text": item.get("text").and_then(Value::as_str).unwrap_or_default(),
            })),
            Some("localImage") => content.push(json!({
                "type": "image_url",
                "image_url": {
                    "url": image_data_url_with_config(
                        item.get("path").and_then(Value::as_str).ok_or("Image path is missing")?,
                        config_dir,
                    )?,
                },
            })),
            _ => {
                return Err("OpenAI-compatible providers support text and image inputs".to_string())
            }
        }
    }
    Ok(json!([{ "role": "user", "content": content }]))
}

fn parse_models_response(body: &[u8]) -> Result<Vec<String>, String> {
    let parsed: Value =
        serde_json::from_slice(body).map_err(|error| format!("Invalid /models JSON: {}", error))?;
    let list = parsed
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| parsed.as_array())
        .ok_or_else(|| "Unexpected /models response format".to_string())?;
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for entry in list {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entry.as_str());
        if let Some(raw) = id {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                ids.push(trimmed.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

fn merge_models(custom: &[String], discovered: Vec<String>) -> Vec<OpenAiDescribeModel> {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for id in custom {
        if seen.insert(id.clone()) {
            merged.push(OpenAiDescribeModel { id: id.clone() });
        }
    }
    for id in discovered {
        if seen.insert(id.clone()) {
            merged.push(OpenAiDescribeModel { id });
        }
    }
    merged
}

async fn fetch_remote_models_at(
    base_url: &str,
    api_key: Option<&str>,
) -> Result<Vec<String>, (Option<u16>, String)> {
    let client = http_client().map_err(|err| (None, redact_secrets(&err, api_key)))?;
    let mut request = client.get(format!("{}/models", base_url));
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }
    let mut response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            (None, "TIMEOUT".to_string())
        } else {
            (None, redact_secrets(&error.to_string(), api_key))
        }
    })?;
    let status = response.status();
    if !status.is_success() {
        let (code, body) = read_error_body(response).await;
        return Err((Some(code), redact_secrets(&body, api_key)));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| (None, redact_secrets(&error.to_string(), api_key)))?
    {
        if buf.len() + chunk.len() > OPENAI_MAX_MODELS_RESPONSE_BYTES {
            return Err((None, "Model list response is too large".to_string()));
        }
        buf.extend_from_slice(&chunk);
    }
    parse_models_response(&buf).map_err(|err| (None, redact_secrets(&err, api_key)))
}

async fn fetch_remote_models(
    base_url: &str,
    api_key: Option<&str>,
) -> Result<(Vec<String>, String), (Option<u16>, String)> {
    let candidates = base_url_candidates(base_url);
    let mut last_err = None;
    for candidate in candidates {
        match fetch_remote_models_at(&candidate, api_key).await {
            Ok(models) => return Ok((models, candidate)),
            Err((Some(404), _)) => {
                last_err = Some((Some(404), "Endpoint returned 404".to_string()));
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| (None, "Unable to reach endpoint".to_string())))
}

async fn probe_chat_completion(
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
) -> Result<String, (Option<u16>, String)> {
    let client = http_client().map_err(|err| (None, redact_secrets(&err, api_key)))?;
    let payload = json!({
        "model": model,
        "messages": [{ "role": "user", "content": "hi" }],
        "max_tokens": 1,
        "stream": false,
    });
    let serialized = serde_json::to_string(&payload).map_err(|e| (None, e.to_string()))?;
    for candidate in base_url_candidates(base_url) {
        let mut request = client
            .post(format!("{}/chat/completions", candidate))
            .header("content-type", "application/json")
            .body(serialized.clone());
        if let Some(key) = api_key {
            request = request.bearer_auth(key);
        }
        let response = request.send().await.map_err(|error| {
            if error.is_timeout() {
                (None, "TIMEOUT".to_string())
            } else {
                (None, redact_secrets(&error.to_string(), api_key))
            }
        })?;
        let status = response.status();
        if status.is_success() {
            return Ok(candidate);
        }
        let (code, body) = read_error_body(response).await;
        if code == 404 {
            continue;
        }
        return Err((Some(code), redact_secrets(&body, api_key)));
    }
    Err((Some(404), "Endpoint returned 404".to_string()))
}

async fn send_chat_request(
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
    messages: &Value,
    effort: Option<&str>,
    include_usage: bool,
) -> Result<reqwest::Response, String> {
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": true,
    });
    if include_usage {
        body["stream_options"] = json!({ "include_usage": true });
    }
    if let Some(effort) = effort.filter(|v| !v.is_empty()) {
        body["reasoning_effort"] = json!(effort);
    }
    let serialized = serde_json::to_string(&body).map_err(|error| error.to_string())?;
    let mut request = stream_http_client()?
        .post(format!("{}/chat/completions", base_url))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(serialized);
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }
    tokio::time::timeout(OPENAI_STREAM_HEADERS_TIMEOUT, request.send())
        .await
        .map_err(|_| "OpenAI-compatible request timed out waiting for response headers".to_string())?
        .map_err(|error| redact_secrets(&error.to_string(), api_key))
}

async fn run_chat_stream(
    app: &AppHandle,
    profile_id: &str,
    model: &str,
    input: Value,
    effort: Option<String>,
    on_event: &Channel<Value>,
) -> Result<(), String> {
    let profile_id_owned = profile_id.to_string();
    let (profile, api_key) = tauri::async_runtime::spawn_blocking(move || {
        with_plugin_kv_db(|db| get_profile_and_key_in_connection(&db.connection, &profile_id_owned))
    })
    .await
    .map_err(|error| error.to_string())??
    .ok_or_else(|| "Selected AI profile no longer exists".to_string())?;

    if api_key.is_none() && !is_loopback_base_url(&profile.base_url) {
        return Err("Configure an API key for this AI profile first".to_string());
    }
    let config_dir = app.path().app_config_dir().ok();
    let messages = tauri::async_runtime::spawn_blocking(move || {
        encode_chat_messages(input, config_dir.as_deref())
    })
    .await
    .map_err(|error| error.to_string())??;

    let candidates = base_url_candidates(&profile.base_url);
    let mut selected_response = None;
    for (index, candidate) in candidates.iter().enumerate() {
        let mut include_usage = true;
        let mut active_effort = effort.clone();
        loop {
            let response = send_chat_request(
                candidate,
                api_key.as_deref(),
                model,
                &messages,
                active_effort.as_deref(),
                include_usage,
            )
            .await?;
            let status = response.status().as_u16();
            if status == 404 && index + 1 < candidates.len() {
                break;
            }
            // Gracefully downgrade unsupported optional parameters (`stream_options`,
            // `reasoning_effort`) on HTTP 400/422 when the upstream gateway rejects them.
            if matches!(status, 400 | 422) {
                let (code, error_text) = read_error_body(response).await;
                let error_text = redact_secrets(&error_text, api_key.as_deref());
                let lower = error_text.to_ascii_lowercase();
                let mut retried = false;
                let generic_param_reject = lower.contains("unrecognized")
                    || lower.contains("unknown")
                    || lower.contains("extra_forbidden")
                    || lower.contains("unsupported")
                    || lower.contains("invalid_request_error");
                if include_usage && (lower.contains("stream_options") || generic_param_reject) {
                    include_usage = false;
                    retried = true;
                }
                if active_effort.is_some()
                    && (lower.contains("reasoning_effort")
                        || lower.contains("reasoning")
                        || (generic_param_reject && !include_usage))
                {
                    active_effort = None;
                    retried = true;
                }
                if retried {
                    continue;
                }
                return Err(if error_text.is_empty() {
                    format!("OpenAI-compatible request failed ({})", code)
                } else {
                    format!("OpenAI-compatible request failed ({}): {}", code, error_text)
                });
            }
            selected_response = Some(response);
            break;
        }
        if selected_response.is_some() {
            break;
        }
    }

    let response =
        selected_response.ok_or_else(|| "OpenAI-compatible request failed (404)".to_string())?;
    forward_chat_stream(response, |event| {
        on_event.send(event).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| redact_secrets(&error, api_key.as_deref()))
}

pub fn cancel_all_runs() {
    if let Some(registry) = ACTIVE_RUNS.get() {
        registry.cancel_all();
    }
}

#[tauri::command]
pub async fn ai_openai_profiles_list(
    window: tauri::WebviewWindow,
) -> Result<Vec<AiOpenAiProfileSummary>, String> {
    require_ai_window_access(&window)?;
    tauri::async_runtime::spawn_blocking(|| {
        with_plugin_kv_db(|db| list_profiles_in_connection(&db.connection))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn ai_openai_profile_upsert(
    window: tauri::WebviewWindow,
    app: AppHandle,
    input: UpsertProfileInput,
) -> Result<AiOpenAiProfileSummary, String> {
    require_ai_settings_window_access(&window)?;
    let summary = tauri::async_runtime::spawn_blocking(move || {
        with_plugin_kv_db(|db| upsert_profile_in_connection(&db.connection, input))
    })
    .await
    .map_err(|error| error.to_string())??;
    let _ = app.emit(PROFILES_CHANGED_EVENT, json!({ "profileId": summary.id }));
    Ok(summary)
}

#[tauri::command]
pub async fn ai_openai_profile_delete(
    window: tauri::WebviewWindow,
    app: AppHandle,
    profile_id: String,
) -> Result<(), String> {
    require_ai_settings_window_access(&window)?;
    let id_for_db = profile_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_plugin_kv_db(|db| delete_profile_in_connection(&db.connection, &id_for_db))
    })
    .await
    .map_err(|error| error.to_string())??;
    let _ = app.emit(PROFILES_CHANGED_EVENT, json!({ "profileId": profile_id }));
    Ok(())
}

fn classify_probe_error(
    status_code: Option<u16>,
    msg: &str,
    api_key: Option<&str>,
) -> (&'static str, Option<String>) {
    let reason = if matches!(status_code, Some(401 | 403)) {
        "auth_failed"
    } else if msg == "TIMEOUT" {
        "metadata_timeout"
    } else if status_code.is_none() {
        "service_unreachable"
    } else {
        "metadata_unavailable"
    };
    let clean_msg = if msg.is_empty() || msg == "TIMEOUT" {
        None
    } else {
        Some(redact_secrets(msg, api_key))
    };
    (reason, clean_msg)
}

#[tauri::command]
pub async fn ai_openai_profile_test(
    window: tauri::WebviewWindow,
    input: TestProfileInput,
) -> Result<OpenAiTestResult, String> {
    require_ai_settings_window_access(&window)?;
    let base_url = normalize_base_url(&input.base_url)?;
    let custom_models = normalize_models(input.models);

    let typed_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if let Some(ref key) = typed_key {
        if key.chars().any(char::is_control) {
            return Err("API key contains invalid control characters".to_string());
        }
    }

    let resolved_key = if typed_key.is_some() {
        typed_key
    } else if input.clear_api_key {
        None
    } else if let Some(ref raw_id) = input.id {
        if !raw_id.trim().is_empty() {
            let id = validate_profile_id(raw_id)?;
            tauri::async_runtime::spawn_blocking(move || {
                with_plugin_kv_db(|db| {
                    Ok(get_profile_and_key_in_connection(&db.connection, &id)?
                        .and_then(|(_, key)| key))
                })
            })
            .await
            .map_err(|error| error.to_string())??
        } else {
            None
        }
    } else {
        None
    };

    if resolved_key.is_none() && !is_loopback_base_url(&base_url) {
        return Ok(OpenAiTestResult {
            ok: false,
            reason: Some("api_key_missing"),
            message: None,
            latency_ms: 0,
            models: merge_models(&custom_models, Vec::new()),
            resolved_base_url: None,
        });
    }

    let started = Instant::now();
    match fetch_remote_models(&base_url, resolved_key.as_deref()).await {
        Ok((discovered, resolved_url)) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let merged = merge_models(&custom_models, discovered);
            if merged.is_empty() {
                Ok(OpenAiTestResult {
                    ok: false,
                    reason: Some("models_empty"),
                    message: None,
                    latency_ms,
                    models: Vec::new(),
                    resolved_base_url: Some(resolved_url),
                })
            } else {
                Ok(OpenAiTestResult {
                    ok: true,
                    reason: None,
                    message: None,
                    latency_ms,
                    models: merged,
                    resolved_base_url: Some(resolved_url),
                })
            }
        }
        Err((status_code, msg)) => {
            // Even when GET /models is disabled or blocked (401/403/404/405), if the user
            // provided custom models, probe POST /chat/completions directly to verify real access.
            if let Some(first_custom) = custom_models.first() {
                match probe_chat_completion(&base_url, resolved_key.as_deref(), first_custom).await {
                    Ok(resolved_url) => {
                        return Ok(OpenAiTestResult {
                            ok: true,
                            reason: None,
                            message: None,
                            latency_ms: started.elapsed().as_millis() as u64,
                            models: merge_models(&custom_models, Vec::new()),
                            resolved_base_url: Some(resolved_url),
                        });
                    }
                    Err((chat_status, chat_msg)) => {
                        let (reason, message) =
                            classify_probe_error(chat_status, &chat_msg, resolved_key.as_deref());
                        return Ok(OpenAiTestResult {
                            ok: false,
                            reason: Some(reason),
                            message,
                            latency_ms: started.elapsed().as_millis() as u64,
                            models: Vec::new(),
                            resolved_base_url: None,
                        });
                    }
                }
            }
            let (reason, message) =
                classify_probe_error(status_code, &msg, resolved_key.as_deref());
            Ok(OpenAiTestResult {
                ok: false,
                reason: Some(reason),
                message,
                latency_ms: started.elapsed().as_millis() as u64,
                models: Vec::new(),
                resolved_base_url: None,
            })
        }
    }
}

#[tauri::command]
pub async fn ai_openai_describe(
    window: tauri::WebviewWindow,
    profile_id: String,
) -> Result<OpenAiDescribeResult, String> {
    require_ai_window_access(&window)?;
    let Some((profile, api_key)) = tauri::async_runtime::spawn_blocking(move || {
        with_plugin_kv_db(|db| get_profile_and_key_in_connection(&db.connection, &profile_id))
    })
    .await
    .map_err(|error| error.to_string())??
    else {
        return Ok(OpenAiDescribeResult {
            status: "unavailable",
            status_reason: Some("metadata_unavailable"),
            status_message: Some("AI profile not found".to_string()),
            model_catalog: "unknown",
            models: Vec::new(),
            has_api_key: false,
        });
    };

    let has_api_key = api_key.is_some();
    if !has_api_key && !is_loopback_base_url(&profile.base_url) {
        return Ok(OpenAiDescribeResult {
            status: "configuration_required",
            status_reason: Some("api_key_missing"),
            status_message: None,
            model_catalog: if profile.models.is_empty() {
                "unknown"
            } else {
                "complete"
            },
            models: merge_models(&profile.models, Vec::new()),
            has_api_key: false,
        });
    }

    match fetch_remote_models(&profile.base_url, api_key.as_deref()).await {
        Ok((discovered, _resolved)) => {
            let merged = merge_models(&profile.models, discovered);
            if merged.is_empty() {
                Ok(OpenAiDescribeResult {
                    status: "unavailable",
                    status_reason: Some("models_empty"),
                    status_message: None,
                    model_catalog: "complete",
                    models: Vec::new(),
                    has_api_key,
                })
            } else {
                Ok(OpenAiDescribeResult {
                    status: "ready",
                    status_reason: None,
                    status_message: None,
                    model_catalog: "complete",
                    models: merged,
                    has_api_key,
                })
            }
        }
        Err((Some(401 | 403), msg)) => {
            if !profile.models.is_empty() {
                // Keep custom models usable when /models itself is restricted on a relay.
                return Ok(OpenAiDescribeResult {
                    status: "ready",
                    status_reason: None,
                    status_message: None,
                    model_catalog: "complete",
                    models: merge_models(&profile.models, Vec::new()),
                    has_api_key,
                });
            }
            Ok(OpenAiDescribeResult {
                status: "configuration_required",
                status_reason: Some("auth_failed"),
                status_message: if msg.is_empty() {
                    None
                } else {
                    Some(redact_secrets(&msg, api_key.as_deref()))
                },
                model_catalog: "unknown",
                models: Vec::new(),
                has_api_key,
            })
        }
        Err((status_code, msg)) => {
            if !profile.models.is_empty() {
                return Ok(OpenAiDescribeResult {
                    status: "ready",
                    status_reason: None,
                    status_message: None,
                    model_catalog: "complete",
                    models: merge_models(&profile.models, Vec::new()),
                    has_api_key,
                });
            }
            let (reason, status_message) =
                classify_probe_error(status_code, &msg, api_key.as_deref());
            Ok(OpenAiDescribeResult {
                status: "unavailable",
                status_reason: Some(reason),
                status_message,
                model_catalog: "unknown",
                models: Vec::new(),
                has_api_key,
            })
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_openai_chat_stream(
    window: tauri::WebviewWindow,
    app: AppHandle,
    run_id: String,
    profile_id: String,
    model: String,
    input: Value,
    effort: Option<String>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    require_ai_window_access(&window)?;
    let run = ACTIVE_RUNS.get_or_init(RunRegistry::default).register(&run_id)?;
    match run
        .until_cancelled(run_chat_stream(
            &app,
            &profile_id,
            &model,
            input,
            effort,
            &on_event,
        ))
        .await
    {
        Some(result) => result,
        None => on_event
            .send(json!({ "type": "completed", "status": "cancelled" }))
            .map_err(|error| error.to_string()),
    }
}

#[tauri::command]
pub fn ai_openai_cancel(window: tauri::WebviewWindow, run_id: String) {
    if require_ai_window_access(&window).is_err() {
        return;
    }
    ACTIVE_RUNS.get_or_init(RunRegistry::default).cancel(&run_id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_storage::open_plugin_kv_db;
    use tempfile::tempdir;

    #[test]
    fn normalizes_and_validates_base_urls() {
        assert_eq!(
            normalize_base_url(" https://api.openai.com/v1/ ").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("http://127.0.0.1:11434/v1///").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert!(is_loopback_base_url("http://localhost:8000/v1"));
        assert!(is_loopback_base_url("http://127.0.0.1:11434/v1"));
        assert!(is_loopback_base_url("http://[::1]:8080/v1"));
        assert!(!is_loopback_base_url("https://api.openai.com/v1"));

        assert!(normalize_base_url("ftp://example.com/v1").is_err());
        assert!(normalize_base_url("https://user:pass@api.openai.com/v1").is_err());
        assert!(normalize_base_url("https://api.openai.com/v1?foo=bar").is_err());
        assert!(normalize_base_url("https://").is_err());
    }

    #[test]
    fn redacts_secrets_and_computes_base_url_candidates() {
        assert_eq!(
            redact_secrets(
                "Incorrect API key provided: sk-secret-1234567890abcdef",
                Some("sk-secret-1234567890abcdef")
            ),
            "Incorrect API key provided: [REDACTED]"
        );
        assert_eq!(
            redact_secrets(
                "Invalid token sk-other-1234567890 and Bearer my-custom-token",
                None
            ),
            "Invalid token [REDACTED] and Bearer [REDACTED]"
        );
        assert_eq!(
            redact_secrets(
                "Custom secret leaked: secret-token-xyz",
                Some("secret-token-xyz")
            ),
            "Custom secret leaked: [REDACTED]"
        );
        assert_eq!(
            base_url_candidates("https://example.com"),
            vec![
                "https://example.com/v1".to_string(),
                "https://example.com".to_string()
            ]
        );
        assert_eq!(
            base_url_candidates("https://example.com/v1"),
            vec!["https://example.com/v1".to_string()]
        );
    }

    #[test]
    fn upserts_updates_and_deletes_profiles_in_sqlite_with_key_preservation() {
        let dir = tempdir().unwrap();
        let db = open_plugin_kv_db(dir.path().join("storage.sqlite")).unwrap();

        let created = upsert_profile_in_connection(
            &db.connection,
            UpsertProfileInput {
                id: Some("deepseek".to_string()),
                name: "DeepSeek".to_string(),
                base_url: "https://api.deepseek.com/v1/".to_string(),
                api_key: Some("sk-secret-9988".to_string()),
                clear_api_key: false,
                models: vec!["deepseek-chat".to_string(), "deepseek-chat".to_string()],
            },
        )
        .unwrap();
        assert_eq!(created.id, "deepseek");
        assert_eq!(created.base_url, "https://api.deepseek.com/v1");
        assert!(created.has_api_key);
        assert_eq!(created.models, vec!["deepseek-chat"]);

        // Updating name with empty api_key keeps existing key intact.
        let updated = upsert_profile_in_connection(
            &db.connection,
            UpsertProfileInput {
                id: Some("deepseek".to_string()),
                name: "DeepSeek Prod".to_string(),
                base_url: "https://api.deepseek.com/v1".to_string(),
                api_key: Some("".to_string()),
                clear_api_key: false,
                models: vec![
                    "deepseek-chat".to_string(),
                    "deepseek-reasoner".to_string(),
                ],
            },
        )
        .unwrap();
        assert_eq!(updated.name, "DeepSeek Prod");
        assert!(updated.has_api_key);
        let (_, stored_key) = get_profile_and_key_in_connection(&db.connection, "deepseek")
            .unwrap()
            .unwrap();
        assert_eq!(stored_key.as_deref(), Some("sk-secret-9988"));

        // Second profile stays ordered after the first even after updating the first.
        upsert_profile_in_connection(
            &db.connection,
            UpsertProfileInput {
                id: Some("openai".to_string()),
                name: "OpenAI".to_string(),
                base_url: "https://api.openai.com/v1".to_string(),
                api_key: Some("sk-openai-1234".to_string()),
                clear_api_key: false,
                models: vec![],
            },
        )
        .unwrap();
        let listed = list_profiles_in_connection(&db.connection).unwrap();
        assert_eq!(
            listed.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["deepseek", "openai"]
        );

        // Explicit clear removes the stored key.
        let cleared = upsert_profile_in_connection(
            &db.connection,
            UpsertProfileInput {
                id: Some("deepseek".to_string()),
                name: "DeepSeek Prod".to_string(),
                base_url: "https://api.deepseek.com/v1".to_string(),
                api_key: None,
                clear_api_key: true,
                models: vec![],
            },
        )
        .unwrap();
        assert!(!cleared.has_api_key);
        let (_, cleared_key) = get_profile_and_key_in_connection(&db.connection, "deepseek")
            .unwrap()
            .unwrap();
        assert!(cleared_key.is_none());

        delete_profile_in_connection(&db.connection, "deepseek").unwrap();
        let remaining = list_profiles_in_connection(&db.connection).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "openai");
    }

    #[test]
    fn merges_custom_and_discovered_models_without_duplicates() {
        let merged = merge_models(
            &["gpt-4o-mini".to_string(), "custom-1".to_string()],
            vec!["gpt-4o".to_string(), "gpt-4o-mini".to_string()],
        );
        let ids: Vec<&str> = merged.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gpt-4o-mini", "custom-1", "gpt-4o"]);
    }

    #[test]
    fn parses_models_payload_and_encodes_text_messages() {
        let parsed =
            parse_models_response(br#"{"data":[{"id":"gpt-4o"},{"id":"gpt-4o-mini"}]}"#).unwrap();
        assert_eq!(parsed, vec!["gpt-4o", "gpt-4o-mini"]);

        let messages = encode_chat_messages(
            json!([{ "type": "text", "text": "hello" }, { "type": "text", "text": "world" }]),
            None,
        )
        .unwrap();
        assert_eq!(
            messages,
            json!([{ "role": "user", "content": "hello\nworld" }])
        );
    }

    #[test]
    fn openai_http_clients_build_with_redirect_disabled() {
        assert!(http_client().is_ok());
        assert!(stream_http_client().is_ok());
    }
}
