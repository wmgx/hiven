//! Launcher usage journal and AI usage record persistence.

use super::db::{
    current_millis_i64, validate_plugin_kv_namespace, with_plugin_kv_db, with_plugin_kv_read_db,
};
use crate::ipc_guard::{require_host_window, require_plugin_namespace_access};
use crate::telemetry::run_blocking;
use rusqlite::{params, Connection};

pub(crate) fn usage_journal_append_blocking(
    command_id: String,
    surface_id: String,
    executed_at: i64,
    prev_command_id: Option<String>,
    object_kind: Option<String>,
) -> Result<(), String> {
    if command_id.trim().is_empty() {
        return Err("command_id must be non-empty".to_string());
    }
    if surface_id.trim().is_empty() {
        return Err("surface_id must be non-empty".to_string());
    }
    with_plugin_kv_db(|db| {
        db.connection
            .execute(
                r#"
                    INSERT INTO usage_journal (
                      command_id, surface_id, executed_at, prev_command_id, object_kind
                    ) VALUES (?1, ?2, ?3, ?4, ?5)
                "#,
                params![
                    command_id,
                    surface_id,
                    executed_at,
                    prev_command_id,
                    object_kind
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Append a single launcher usage journal row (metadata only; no content body).
#[tauri::command]
pub async fn usage_journal_append(
    window: tauri::WebviewWindow,
    command_id: String,
    surface_id: String,
    executed_at: i64,
    prev_command_id: Option<String>,
    object_kind: Option<String>,
) -> Result<(), String> {
    require_host_window(&window)?;
    run_blocking(move || {
        usage_journal_append_blocking(
            command_id,
            surface_id,
            executed_at,
            prev_command_id,
            object_kind,
        )
    })
    .await
}

pub(crate) fn usage_journal_prune_blocking(
    max_age_days: Option<i64>,
    max_rows: Option<i64>,
) -> Result<(), String> {
    if max_age_days.is_some_and(|value| value < 0) || max_rows.is_some_and(|value| value < 0) {
        return Err("usage_journal prune limits must be non-negative".to_string());
    }

    with_plugin_kv_db(|db| {
        let tx = db.connection.transaction().map_err(|e| e.to_string())?;
        if let Some(days) = max_age_days {
            let cutoff = current_millis_i64()?.saturating_sub(days.saturating_mul(86_400_000));
            tx.execute(
                "DELETE FROM usage_journal WHERE executed_at < ?1",
                params![cutoff],
            )
            .map_err(|e| e.to_string())?;
        }

        if let Some(max_rows) = max_rows {
            // Delete oldest rows beyond max_rows, keeping the newest by executed_at then id.
            tx.execute(
                r#"
                    DELETE FROM usage_journal
                    WHERE id IN (
                      SELECT id FROM usage_journal
                      ORDER BY executed_at DESC, id DESC
                      LIMIT -1 OFFSET ?1
                    )
                "#,
                params![max_rows],
            )
            .map_err(|e| e.to_string())?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        let _ = db
            .connection
            .execute_batch("PRAGMA incremental_vacuum(64);");
        Ok(())
    })
}

/// Prune usage journal rows older than `max_age_days` and/or beyond `max_rows` (keep newest).
#[tauri::command]
pub async fn usage_journal_prune(
    window: tauri::WebviewWindow,
    max_age_days: Option<i64>,
    max_rows: Option<i64>,
) -> Result<(), String> {
    require_host_window(&window)?;
    run_blocking(move || usage_journal_prune_blocking(max_age_days, max_rows)).await
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageRecord {
    run_id: String,
    plugin_id: String,
    plugin_source: String,
    provider_id: String,
    agent_id: String,
    effort: Option<String>,
    status: String,
    started_at: i64,
    finished_at: Option<i64>,
    metrics: Vec<serde_json::Value>,
}

const AI_USAGE_METRICS_MAX_BYTES: usize = 64 * 1024;
const AI_USAGE_RECORDS_MAX_ROWS: i64 = 5_000;
static AI_USAGE_UPSERT_COUNTER: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

fn validate_experience_identifier(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 512
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '.' | '_' | '-'))
    {
        return Err(format!("{} must be a stable no-content identifier", label));
    }
    Ok(())
}

fn ai_usage_record_upsert_in_connection(
    connection: &Connection,
    record: &AiUsageRecord,
    max_rows: i64,
) -> Result<(), String> {
    validate_plugin_kv_namespace(&record.plugin_source, &record.plugin_id)?;
    validate_experience_identifier(&record.run_id, "run_id")?;
    validate_experience_identifier(&record.provider_id, "provider_id")?;
    validate_experience_identifier(&record.agent_id, "agent_id")?;
    if !matches!(
        record.status.as_str(),
        "running" | "completed" | "failed" | "cancelled"
    ) {
        return Err("invalid AI usage status".to_string());
    }
    let metrics_json =
        serde_json::to_string(&record.metrics).map_err(|error| error.to_string())?;
    if metrics_json.len() > AI_USAGE_METRICS_MAX_BYTES {
        return Err(format!(
            "AI usage metrics exceed {} byte limit",
            AI_USAGE_METRICS_MAX_BYTES
        ));
    }
    connection
        .execute(
            r#"
              INSERT INTO ai_usage_records (
                run_id, plugin_id, plugin_source, provider_id, agent_id, effort,
                status, started_at, finished_at, metrics_json
              ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
              ON CONFLICT(run_id) DO UPDATE SET
                status = excluded.status,
                finished_at = excluded.finished_at,
                metrics_json = excluded.metrics_json
            "#,
            params![
                record.run_id,
                record.plugin_id,
                record.plugin_source,
                record.provider_id,
                record.agent_id,
                record.effort,
                record.status,
                record.started_at,
                record.finished_at,
                metrics_json,
            ],
        )
        .map_err(|error| error.to_string())?;
    let should_prune = max_rows >= 0
        && (max_rows < AI_USAGE_RECORDS_MAX_ROWS
            || AI_USAGE_UPSERT_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 32
                == 0);
    if should_prune {
        connection
            .execute(
                r#"
                  DELETE FROM ai_usage_records
                  WHERE run_id IN (
                    SELECT run_id FROM ai_usage_records
                    ORDER BY started_at DESC, rowid DESC
                    LIMIT -1 OFFSET ?1
                  )
                "#,
                params![max_rows],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_usage_record_upsert(
    window: tauri::WebviewWindow,
    record: AiUsageRecord,
) -> Result<(), String> {
    require_plugin_namespace_access(&window, &record.plugin_source, &record.plugin_id)?;
    run_blocking(move || {
        with_plugin_kv_db(|db| {
            ai_usage_record_upsert_in_connection(
                &db.connection,
                &record,
                AI_USAGE_RECORDS_MAX_ROWS,
            )
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_usage_record_list(
    window: tauri::WebviewWindow,
    plugin_id: String,
    plugin_source: String,
    provider_id: Option<String>,
    since: Option<i64>,
    limit: Option<i64>,
) -> Result<Vec<AiUsageRecord>, String> {
    require_plugin_namespace_access(&window, &plugin_source, &plugin_id)?;
    run_blocking(move || {
        validate_plugin_kv_namespace(&plugin_source, &plugin_id)?;
        let limit = limit.unwrap_or(100).clamp(1, 1000);
        with_plugin_kv_read_db(|db| {
            let mut statement = db
                .connection
                .prepare(
                    r#"
                  SELECT run_id, plugin_id, plugin_source, provider_id, agent_id, effort,
                         status, started_at, finished_at, metrics_json
                  FROM ai_usage_records
                  WHERE plugin_id = ?1 AND plugin_source = ?2
                    AND (?3 IS NULL OR provider_id = ?3)
                    AND (?4 IS NULL OR started_at >= ?4)
                  ORDER BY started_at DESC
                  LIMIT ?5
                "#,
                )
                .map_err(|error| error.to_string())?;
            let rows = statement
                .query_map(
                    params![plugin_id, plugin_source, provider_id, since, limit],
                    |row| {
                        let metrics_json: String = row.get(9)?;
                        Ok(AiUsageRecord {
                            run_id: row.get(0)?,
                            plugin_id: row.get(1)?,
                            plugin_source: row.get(2)?,
                            provider_id: row.get(3)?,
                            agent_id: row.get(4)?,
                            effort: row.get(5)?,
                            status: row.get(6)?,
                            started_at: row.get(7)?,
                            finished_at: row.get(8)?,
                            metrics: serde_json::from_str(&metrics_json).unwrap_or_default(),
                        })
                    },
                )
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_usage_records_enforces_metrics_size_cap_and_prunes_oldest_rows() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE ai_usage_records (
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
                CREATE INDEX idx_ai_usage_started_at
                  ON ai_usage_records (started_at DESC);
                "#,
            )
            .unwrap();

        let make_record =
            |run_id: &str, started_at: i64, metrics: Vec<serde_json::Value>| AiUsageRecord {
                run_id: run_id.to_string(),
                plugin_id: "ai-chat".to_string(),
                plugin_source: "builtin".to_string(),
                provider_id: "xai".to_string(),
                agent_id: "default".to_string(),
                effort: None,
                status: "completed".to_string(),
                started_at,
                finished_at: Some(started_at + 100),
                metrics,
            };

        // Oversized metrics_json (> 64 KiB) must be rejected before writing.
        let oversized = make_record(
            "run-too-big",
            10,
            vec![serde_json::json!({ "blob": "x".repeat(AI_USAGE_METRICS_MAX_BYTES) })],
        );
        assert!(ai_usage_record_upsert_in_connection(&connection, &oversized, 4).is_err());

        // Exact boundary (<= 64 KiB) is accepted.
        let ok_len = AI_USAGE_METRICS_MAX_BYTES - 4; // `["..."]` overhead is 4 bytes
        let boundary = make_record(
            "run-boundary",
            1,
            vec![serde_json::Value::String("a".repeat(ok_len))],
        );
        assert_eq!(
            serde_json::to_string(&boundary.metrics).unwrap().len(),
            AI_USAGE_METRICS_MAX_BYTES
        );
        ai_usage_record_upsert_in_connection(&connection, &boundary, 4).unwrap();

        // Insert 6 more records with max_rows = 4 -> only the 4 newest by started_at survive.
        for i in 2..=7 {
            let rec = make_record(&format!("run-{i}"), i * 100, vec![serde_json::json!({"t": i})]);
            ai_usage_record_upsert_in_connection(&connection, &rec, 4).unwrap();
        }

        // Upserting an existing run_id updates it in place.
        let mut updated = make_record("run-7", 700, vec![serde_json::json!({"updated": true})]);
        updated.status = "failed".to_string();
        ai_usage_record_upsert_in_connection(&connection, &updated, 4).unwrap();

        let mut stmt = connection
            .prepare("SELECT run_id, status FROM ai_usage_records ORDER BY started_at DESC")
            .unwrap();
        let rows: Vec<(String, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            rows,
            vec![
                ("run-7".to_string(), "failed".to_string()),
                ("run-6".to_string(), "completed".to_string()),
                ("run-5".to_string(), "completed".to_string()),
                ("run-4".to_string(), "completed".to_string()),
            ]
        );
        assert_eq!(AI_USAGE_RECORDS_MAX_ROWS, 5_000);
    }
}
