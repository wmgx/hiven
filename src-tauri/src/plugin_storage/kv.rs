//! Per-plugin namespaced KV commands (get/set/delete/list/page/batch/usage/prune/clear).

use super::db::{
    current_millis_i64, validate_plugin_kv_key, validate_plugin_kv_namespace, with_plugin_kv_db,
    with_plugin_kv_read_db, PLUGIN_KV_MAX_NAMESPACE_BYTES, PLUGIN_KV_MAX_VALUE_BYTES,
};
use crate::ipc_guard::require_plugin_namespace_access;
use crate::telemetry::run_blocking;
use rusqlite::{params, OptionalExtension};

#[derive(serde::Serialize)]
pub struct PluginKvListEntry {
    pub key: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
}

#[derive(serde::Serialize)]
pub struct PluginKvUsage {
    pub bytes: i64,
    #[serde(rename = "itemCount")]
    pub item_count: i64,
}

#[derive(serde::Serialize)]
pub struct PluginKvPruneResult {
    #[serde(rename = "removedBytes")]
    pub removed_bytes: i64,
    #[serde(rename = "removedItems")]
    pub removed_items: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginKvGetManyEntry {
    pub key: String,
    pub value_json: String,
}

fn validate_plugin_kv_prune_policy(
    max_items: Option<i64>,
    max_bytes: Option<i64>,
    max_age_days: Option<i64>,
) -> Result<(), String> {
    if max_items.is_some_and(|value| value < 0)
        || max_bytes.is_some_and(|value| value < 0)
        || max_age_days.is_some_and(|value| value < 0)
    {
        return Err("Plugin KV prune limits must be non-negative".to_string());
    }
    Ok(())
}

pub(crate) fn plugin_kv_get_blocking(
    source: String,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    validate_plugin_kv_key(&key)?;
    with_plugin_kv_read_db(|db| {
        db.connection
            .query_row(
                "SELECT value_json FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND key = ?3",
                params![source, plugin_id, key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub async fn plugin_kv_get(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_get_blocking(source, plugin_id, key)).await
}

pub(crate) fn plugin_kv_get_many_blocking(
    source: String,
    plugin_id: String,
    keys: Vec<String>,
) -> Result<Vec<PluginKvGetManyEntry>, String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    if keys.len() > 128 {
        return Err("Plugin KV batch read is limited to 128 keys".to_string());
    }
    for key in &keys {
        validate_plugin_kv_key(key)?;
    }
    with_plugin_kv_read_db(|db| {
        let mut statement = db
            .connection
            .prepare(
                "SELECT value_json FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND key = ?3",
            )
            .map_err(|e| e.to_string())?;
        let mut entries = Vec::with_capacity(keys.len());
        let mut bytes = 0usize;
        for key in keys {
            let value_json = statement
                .query_row(params![source, plugin_id, key], |row| row.get::<_, String>(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(value_json) = value_json {
                bytes = bytes
                    .checked_add(key.len() + value_json.len())
                    .ok_or("Plugin KV batch read is too large")?;
                if bytes > 16 * 1024 * 1024 {
                    return Err("Plugin KV batch read exceeds 16 MiB".to_string());
                }
                entries.push(PluginKvGetManyEntry { key, value_json });
            }
        }
        Ok(entries)
    })
}

#[tauri::command]
pub async fn plugin_kv_get_many(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    keys: Vec<String>,
) -> Result<Vec<PluginKvGetManyEntry>, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_get_many_blocking(source, plugin_id, keys)).await
}

pub(crate) fn plugin_kv_set_blocking(
    source: String,
    plugin_id: String,
    key: String,
    value_json: String,
) -> Result<(), String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    validate_plugin_kv_key(&key)?;
    if value_json.len() > PLUGIN_KV_MAX_VALUE_BYTES {
        return Err("Plugin KV value exceeds 16 MiB".to_string());
    }
    let byte_size =
        i64::try_from(value_json.len()).map_err(|_| "Plugin KV value is too large".to_string())?;
    let updated_at = current_millis_i64()?;
    with_plugin_kv_db(|db| {
        let existing_size: i64 = db
            .connection
            .query_row(
                "SELECT byte_size FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND key = ?3",
                params![source, plugin_id, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(0);
        if byte_size > existing_size {
            let ns_total: i64 = db
                .connection
                .query_row(
                    "SELECT COALESCE(SUM(byte_size), 0) FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2",
                    params![source, plugin_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if ns_total.saturating_sub(existing_size).saturating_add(byte_size)
                > PLUGIN_KV_MAX_NAMESPACE_BYTES
            {
                return Err("Plugin KV namespace quota exceeded (128 MiB)".to_string());
            }
        }
        db.connection
            .execute(
                r#"
                INSERT INTO plugin_kv (source, plugin_id, key, value_json, byte_size, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT(source, plugin_id, key) DO UPDATE SET
                  value_json = excluded.value_json,
                  byte_size = excluded.byte_size,
                  updated_at = excluded.updated_at
                "#,
                params![source, plugin_id, key, value_json, byte_size, updated_at],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub async fn plugin_kv_set(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    key: String,
    value_json: String,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_set_blocking(source, plugin_id, key, value_json)).await
}

pub(crate) fn plugin_kv_delete_blocking(
    source: String,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    validate_plugin_kv_key(&key)?;
    with_plugin_kv_db(|db| {
        db.connection
            .execute(
                "DELETE FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND key = ?3",
                params![source, plugin_id, key],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub async fn plugin_kv_delete(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_delete_blocking(source, plugin_id, key)).await
}

pub(crate) fn plugin_kv_list_blocking(
    source: String,
    plugin_id: String,
    prefix: Option<String>,
) -> Result<Vec<PluginKvListEntry>, String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    if let Some(prefix) = prefix.as_deref() {
        if prefix.contains('\0') {
            return Err("Plugin KV prefix must be plain text".to_string());
        }
    }
    with_plugin_kv_db(|connection| {
        // Prefix filtering is a key range, so SQLite uses the primary key instead of reading every row.
        let prefix = prefix.filter(|prefix| !prefix.is_empty());
        let upper = prefix.as_deref().and_then(crate::plugin_kv_paging::prefix_upper);
        let range_clause = match (&prefix, &upper) {
            (Some(_), Some(_)) => " AND key >= ?3 AND key < ?4",
            (Some(_), None) => " AND key >= ?3",
            _ => "",
        };
        let sql = format!(
            "SELECT key, updated_at FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2{range_clause} ORDER BY updated_at DESC, key ASC"
        );
        let mut statement = connection.connection.prepare(&sql).map_err(|e| e.to_string())?;
        let map_row = |row: &rusqlite::Row| {
            Ok(PluginKvListEntry {
                key: row.get(0)?,
                updated_at: row.get(1)?,
            })
        };
        let rows = match (&prefix, &upper) {
            (Some(prefix), Some(upper)) => {
                statement.query_map(params![source, plugin_id, prefix, upper], map_row)
            }
            (Some(prefix), None) => statement.query_map(params![source, plugin_id, prefix], map_row),
            _ => statement.query_map(params![source, plugin_id], map_row),
        }
        .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub async fn plugin_kv_list(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    prefix: Option<String>,
) -> Result<Vec<PluginKvListEntry>, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_list_blocking(source, plugin_id, prefix)).await
}

#[tauri::command]
pub async fn plugin_kv_page(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    options: crate::plugin_kv_paging::PageOptions,
) -> Result<crate::plugin_kv_paging::Page, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    run_blocking(move || {
        with_plugin_kv_read_db(|db| {
            crate::plugin_kv_paging::page(&db.connection, &source, &plugin_id, options)
        })
    })
    .await
}

#[tauri::command]
pub async fn plugin_kv_array_page(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    options: crate::plugin_kv_paging::ArrayPageOptions,
) -> Result<crate::plugin_kv_paging::ArrayPage, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    run_blocking(move || {
        with_plugin_kv_read_db(|db| {
            crate::plugin_kv_paging::array_page(&db.connection, &source, &plugin_id, options)
        })
    })
    .await
}

#[tauri::command]
pub async fn plugin_kv_related_search(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    options: crate::plugin_kv_paging::RelatedSearchOptions,
) -> Result<crate::plugin_kv_paging::RelatedSearchPage, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    run_blocking(move || {
        // Validate options & compile query terms outside the DB mutex.
        let prepared = crate::plugin_kv_paging::prepare_related_search(options)?;
        // Hold PLUGIN_KV_READ_DB only for the raw SQL SELECT into memory.
        let raw_rows = with_plugin_kv_read_db(|db| {
            crate::plugin_kv_paging::fetch_related_search_rows(
                &db.connection,
                &source,
                &plugin_id,
                &prepared,
            )
        })?;
        // Perform JSON parsing, case folding, and match filtering outside the lock.
        crate::plugin_kv_paging::filter_related_search_rows(&prepared, raw_rows)
    })
    .await
}

#[tauri::command]
pub async fn plugin_kv_batch(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    input: crate::plugin_kv_paging::Batch,
) -> Result<crate::plugin_kv_paging::BatchResult, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    run_blocking(move || {
        let now = current_millis_i64()?;
        with_plugin_kv_db(|db| {
            crate::plugin_kv_paging::batch(&mut db.connection, &source, &plugin_id, input, now)
        })
    })
    .await
}

pub(crate) fn plugin_kv_usage_blocking(
    source: String,
    plugin_id: String,
) -> Result<PluginKvUsage, String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    with_plugin_kv_read_db(|db| {
        let (bytes, item_count): (i64, i64) = db
            .connection
            .query_row(
                "SELECT COALESCE(SUM(byte_size), 0), COUNT(*) FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2",
                params![source, plugin_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        Ok(PluginKvUsage { bytes, item_count })
    })
}

#[tauri::command]
pub async fn plugin_kv_usage(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
) -> Result<PluginKvUsage, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_usage_blocking(source, plugin_id)).await
}

pub(crate) fn plugin_kv_prune_blocking(
    source: String,
    plugin_id: String,
    max_items: Option<i64>,
    max_bytes: Option<i64>,
    max_age_days: Option<i64>,
) -> Result<PluginKvPruneResult, String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    validate_plugin_kv_prune_policy(max_items, max_bytes, max_age_days)?;

    with_plugin_kv_db(|connection| {
        let transaction = connection
            .connection
            .transaction()
            .map_err(|e| e.to_string())?;
        let mut removed_bytes = 0;
        let mut removed_items = 0;

        if let Some(days) = max_age_days {
            let cutoff = current_millis_i64()?.saturating_sub(days.saturating_mul(86_400_000));
            let (count, bytes): (i64, i64) = transaction
                .query_row(
                    "SELECT COUNT(*), COALESCE(SUM(byte_size), 0) FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND updated_at < ?3",
                    params![source.as_str(), plugin_id.as_str(), cutoff],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|e| e.to_string())?;
            if count > 0 {
                transaction
                    .execute(
                        "DELETE FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND updated_at < ?3",
                        params![source.as_str(), plugin_id.as_str(), cutoff],
                    )
                    .map_err(|e| e.to_string())?;
                removed_bytes += bytes;
                removed_items += count;
            }
        }

        if max_items.is_some() || max_bytes.is_some() {
            let mut items = {
                let mut statement = transaction
                    .prepare(
                        "SELECT key, byte_size FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 ORDER BY updated_at DESC, key ASC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = statement
                    .query_map(params![source.as_str(), plugin_id.as_str()], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                let mut items = Vec::new();
                for row in rows {
                    items.push(row.map_err(|e| e.to_string())?);
                }
                items
            };

            let mut total_items = i64::try_from(items.len())
                .map_err(|_| "Plugin KV item count is too large".to_string())?;
            let mut total_bytes = items.iter().map(|(_, byte_size)| *byte_size).sum::<i64>();
            let mut delete_stmt = transaction
                .prepare("DELETE FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2 AND key = ?3")
                .map_err(|e| e.to_string())?;

            while let Some((key, byte_size)) = items.pop() {
                let over_items = max_items.is_some_and(|limit| total_items > limit);
                let over_bytes = max_bytes.is_some_and(|limit| total_bytes > limit);
                if !over_items && !over_bytes {
                    break;
                }
                delete_stmt
                    .execute(params![source.as_str(), plugin_id.as_str(), key])
                    .map_err(|e| e.to_string())?;
                removed_bytes += byte_size;
                removed_items += 1;
                total_bytes -= byte_size;
                total_items -= 1;
            }
        }

        transaction.commit().map_err(|e| e.to_string())?;
        // Reclaim freed pages and checkpoint WAL in bounded, non-blocking steps.
        let _ = connection
            .connection
            .execute_batch("PRAGMA incremental_vacuum(64); PRAGMA wal_checkpoint(PASSIVE);");
        Ok(PluginKvPruneResult {
            removed_bytes,
            removed_items,
        })
    })
}

#[tauri::command]
pub async fn plugin_kv_prune(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
    max_items: Option<i64>,
    max_bytes: Option<i64>,
    max_age_days: Option<i64>,
) -> Result<PluginKvPruneResult, String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || {
        plugin_kv_prune_blocking(source, plugin_id, max_items, max_bytes, max_age_days)
    })
    .await
}

pub(crate) fn plugin_kv_clear_blocking(source: String, plugin_id: String) -> Result<(), String> {
    validate_plugin_kv_namespace(&source, &plugin_id)?;
    with_plugin_kv_db(|db| {
        db.connection
            .execute(
                "DELETE FROM plugin_kv WHERE source = ?1 AND plugin_id = ?2",
                params![source, plugin_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub async fn plugin_kv_clear(
    window: tauri::WebviewWindow,
    source: String,
    plugin_id: String,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &source, &plugin_id)?;
    run_blocking(move || plugin_kv_clear_blocking(source, plugin_id)).await
}
