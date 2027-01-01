//! SQLite connection lifecycle (writer + WAL reader), schema setup, and storage namespace validation.

use crate::plugin_http_shell::config_dir;
use rusqlite::{Connection, OpenFlags};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static PLUGIN_KV_DB: OnceLock<Mutex<Option<PluginKvDb>>> = OnceLock::new();
static PLUGIN_KV_READ_DB: OnceLock<Mutex<Option<PluginKvDb>>> = OnceLock::new();

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct PluginKvDb {
    pub(crate) path: PathBuf,
    pub(crate) connection: Connection,
}

pub(crate) const PLUGIN_KV_MAX_VALUE_BYTES: usize = 16 * 1024 * 1024;
pub(super) const PLUGIN_KV_MAX_NAMESPACE_BYTES: i64 = 128 * 1024 * 1024;
const PLUGIN_KV_SCHEMA_VERSION: i64 = 1;

pub(super) fn validate_plugin_storage_source(source: &str) -> Result<(), String> {
    match source {
        "builtin" | "installed" | "dev" => Ok(()),
        _ => Err("Plugin storage source must be builtin, installed, or dev".to_string()),
    }
}

pub(super) fn validate_storage_segment(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains('/')
        || value.contains('\\')
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'))
    {
        return Err(format!("{} must be a plain storage id", label));
    }
    Ok(())
}

pub(super) fn validate_plugin_kv_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() || key.contains('\0') || key.len() > 2048 {
        return Err("Plugin KV key must be non-empty plain text".to_string());
    }
    Ok(())
}

pub(crate) fn validate_plugin_kv_namespace(source: &str, plugin_id: &str) -> Result<(), String> {
    validate_plugin_storage_source(source)?;
    validate_storage_segment(plugin_id, "Plugin id")
}

pub(super) fn current_millis_i64() -> Result<i64, String> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    i64::try_from(millis).map_err(|_| "Current timestamp is too large".to_string())
}

pub(crate) fn plugin_kv_db_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("plugin-data").join("plugin-storage.sqlite"))
}

pub(crate) fn open_plugin_kv_db(path: PathBuf) -> Result<PluginKvDb, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let connection = Connection::open(&path).map_err(|e| e.to_string())?;
    // One shared connection serves kv, usage journal and ai usage: WAL + NORMAL avoids an fsync
    // per write, auto_vacuum = INCREMENTAL allows bounded page reclamation after prune, and
    // busy_timeout rides out a second process (or a checkpoint) holding the file.
    connection
        .execute_batch(
            "PRAGMA busy_timeout = 5000; PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        )
        .map_err(|e| e.to_string())?;
    // For pre-existing databases created before auto_vacuum=INCREMENTAL was enabled, SQLite ignores
    // the PRAGMA until a one-time VACUUM rewrites the header. Track via PRAGMA user_version.
    let user_version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    if user_version < PLUGIN_KV_SCHEMA_VERSION {
        let auto_vacuum: i64 = connection
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
            .unwrap_or(0);
        if auto_vacuum != 2 {
            let _ = connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
        }
        let _ = connection.execute_batch(&format!(
            "PRAGMA user_version = {PLUGIN_KV_SCHEMA_VERSION};"
        ));
    }
    connection
        .execute_batch(
            r#"
                CREATE TABLE IF NOT EXISTS plugin_kv (
                  source TEXT NOT NULL,
                  plugin_id TEXT NOT NULL,
                  key TEXT NOT NULL,
                  value_json TEXT NOT NULL,
                  byte_size INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL,
                  PRIMARY KEY (source, plugin_id, key)
                );
                CREATE INDEX IF NOT EXISTS idx_plugin_kv_namespace_updated
                  ON plugin_kv (source, plugin_id, updated_at);
                CREATE TABLE IF NOT EXISTS usage_journal (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  command_id TEXT NOT NULL,
                  surface_id TEXT NOT NULL,
                  executed_at INTEGER NOT NULL,
                  prev_command_id TEXT,
                  object_kind TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_usage_journal_executed_at
                  ON usage_journal (executed_at);
                CREATE TABLE IF NOT EXISTS ai_usage_records (
                  run_id TEXT PRIMARY KEY,
                  plugin_id TEXT NOT NULL,
                  plugin_source TEXT NOT NULL,
                  provider_id TEXT NOT NULL,
                  agent_id TEXT NOT NULL,
                  effort TEXT,
                  status TEXT NOT NULL,
                  started_at INTEGER NOT NULL,
                  finished_at INTEGER,
                  metrics_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_ai_usage_plugin_started
                  ON ai_usage_records (plugin_source, plugin_id, started_at DESC);
                CREATE INDEX IF NOT EXISTS idx_ai_usage_started_at
                  ON ai_usage_records (started_at DESC);
                CREATE TABLE IF NOT EXISTS ai_openai_profiles (
                  id TEXT PRIMARY KEY,
                  name TEXT NOT NULL,
                  base_url TEXT NOT NULL,
                  api_key TEXT,
                  models_json TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                "#,
        )
        .map_err(|e| e.to_string())?;
    // Retired learning tables, if present, are left untouched.
    Ok(PluginKvDb { path, connection })
}

fn plugin_kv_db_slot() -> &'static Mutex<Option<PluginKvDb>> {
    PLUGIN_KV_DB.get_or_init(|| Mutex::new(None))
}

fn plugin_kv_read_db_slot() -> &'static Mutex<Option<PluginKvDb>> {
    PLUGIN_KV_READ_DB.get_or_init(|| Mutex::new(None))
}

fn open_plugin_kv_read_db(path: PathBuf) -> Result<PluginKvDb, String> {
    let connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;
    connection
        .execute_batch(
            "PRAGMA query_only = ON;
             PRAGMA busy_timeout = 5000;",
        )
        .map_err(|e| e.to_string())?;
    Ok(PluginKvDb { path, connection })
}

pub(crate) fn shutdown_plugin_kv_db() {
    if let Some(slot) = PLUGIN_KV_READ_DB.get() {
        let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = guard.take();
    }
    if let Some(slot) = PLUGIN_KV_DB.get() {
        let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(db) = guard.take() {
            let _ = db.connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }
}

pub(crate) fn with_plugin_kv_db<T>(
    op: impl FnOnce(&mut PluginKvDb) -> Result<T, String>,
) -> Result<T, String> {
    let mut slot = plugin_kv_db_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let current_path = plugin_kv_db_path()?;
    if slot.as_ref().is_none_or(|db| db.path != current_path) {
        *slot = Some(open_plugin_kv_db(current_path)?);
    }
    let db = slot
        .as_mut()
        .ok_or_else(|| "Plugin KV DB unavailable".to_string())?;
    op(db)
}

/// Execute a read-only query on a dedicated WAL reader connection so concurrent reads
/// never contend with long writes or prunes on the write mutex.
pub(crate) fn with_plugin_kv_read_db<T>(
    op: impl FnOnce(&PluginKvDb) -> Result<T, String>,
) -> Result<T, String> {
    let current_path = plugin_kv_db_path()?;
    let mut slot = plugin_kv_read_db_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if slot.as_ref().is_none_or(|db| db.path != current_path) {
        if !current_path.exists() {
            // Release reader lock before initializing schema via the writer handle.
            drop(slot);
            with_plugin_kv_db(|_| Ok(()))?;
            slot = plugin_kv_read_db_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        if slot.as_ref().is_none_or(|db| db.path != current_path) {
            *slot = Some(open_plugin_kv_read_db(current_path)?);
        }
    }
    let db = slot
        .as_ref()
        .ok_or_else(|| "Plugin KV read DB unavailable".to_string())?;
    op(db)
}
