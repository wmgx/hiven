//! Isolated-home integration tests for plugin directories, KV/blob storage, and app discovery.

use crate::app_discovery::{
    dedupe_installed_apps, extract_app_icon,
    installed_app_from_entry,
    read_macos_app_icon_png, read_macos_bundle_metadata, stable_hash, InstalledAppEntry,
};
use crate::plugin_http_shell::{
    dirs_next_home, init_config_dir_blocking, replace_test_home_override,
};
use crate::plugin_packages::{
    extract_zip_bytes_to_dir, find_manifest_root, list_plugin_dirs_blocking, make_temp_dir,
    read_plugin_file_blocking, remove_plugin_dir_blocking, replace_plugin_dir_blocking,
    save_plugin_file_blocking, PLUGIN_FILE_MAX_WRITE_BYTES, PLUGIN_MANIFEST_MAX_DEPTH,
    ZIP_MAX_ENTRIES,
};
use crate::plugin_storage::{
    open_plugin_kv_db, plugin_blob_delete_blocking, plugin_blob_dir, plugin_blob_read_bytes,
    plugin_blob_save_bytes, plugin_kv_clear_blocking, plugin_kv_db_path,
    plugin_kv_delete_blocking, plugin_kv_get_blocking, plugin_kv_list_blocking,
    plugin_kv_prune_blocking, plugin_kv_set_blocking, plugin_kv_usage_blocking,
    usage_journal_append_blocking, usage_journal_prune_blocking, with_plugin_kv_db,
    PLUGIN_BLOB_MAX_BYTES, PLUGIN_KV_MAX_VALUE_BYTES,
};
use rusqlite::params;
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use std::env;

// The home override is thread-local, but PLUGIN_KV_DB is process-wide.
// Hold this lock until the fixture and its cleanup have both completed.
static ISOLATED_HOME_LOCK: Mutex<()> = Mutex::new(());

struct IsolatedHomeGuard {
    home: PathBuf,
    previous: Option<PathBuf>,
}

impl Drop for IsolatedHomeGuard {
    fn drop(&mut self) {
        let _ = replace_test_home_override(self.previous.take());
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn unique_home(label: &str) -> PathBuf {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("test clock should be after epoch")
        .as_millis();
    env::temp_dir().join(format!("hiven-{}-{}-{}", label, std::process::id(), millis))
}

fn with_isolated_home<T>(label: &str, test: impl FnOnce(PathBuf) -> T) -> T {
    let _fixture_lock = ISOLATED_HOME_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = unique_home(label);
    fs::create_dir_all(&home).expect("test home should be created");
    let previous = replace_test_home_override(Some(home.clone()));
    let _home_guard = IsolatedHomeGuard {
        home: home.clone(),
        previous,
    };
    test(home)
}

#[test]
fn isolated_home_is_thread_local_and_preserves_process_home() {
    let original_home = dirs_next_home();
    let process_home = env::var_os("HOME");

    with_isolated_home("thread-local-home", |home| {
        assert_eq!(dirs_next_home(), Some(home));
        assert_eq!(env::var_os("HOME"), process_home);
        assert_eq!(thread::spawn(dirs_next_home).join().unwrap(), original_home);
        assert!(matches!(
            ISOLATED_HOME_LOCK.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        ));
    });

    assert_eq!(dirs_next_home(), original_home);
    assert_eq!(env::var_os("HOME"), process_home);
}

#[test]
fn isolated_home_restores_and_cleans_up_after_panic() {
    let original_home = dirs_next_home();
    let process_home = env::var_os("HOME");
    let mut fixture_home = None;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_isolated_home("panic-home", |home| {
            fixture_home = Some(home);
            panic!("exercise fixture cleanup during unwinding");
        });
    }));

    assert!(result.is_err());
    assert_eq!(dirs_next_home(), original_home);
    assert_eq!(env::var_os("HOME"), process_home);
    assert!(!fixture_home.unwrap().exists());

    with_isolated_home("home-after-panic", |home| {
        assert_eq!(dirs_next_home(), Some(home));
    });
}

#[test]
fn stable_app_id_hash_generation_is_deterministic() {
    let left = stable_hash("/Applications/Example.app");
    let right = stable_hash("/Applications/Example.app");
    assert_eq!(left, right);
    assert_ne!(left, stable_hash("/Applications/Other.app"));
}

#[test]
fn dedupe_app_discovery_keeps_one_duplicate_app_id() {
    let apps = dedupe_installed_apps(vec![
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.App".to_string(),
            name: "Example".to_string(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Applications/Example.app".to_string()),
            installed_at: Some(1_000),
            launch_target: "/Applications/Example.app".to_string(),
        },
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.App".to_string(),
            name: "Example Copy".to_string(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Users/me/Applications/Example.app".to_string()),
            installed_at: Some(2_000),
            launch_target: "/Users/me/Applications/Example.app".to_string(),
        },
    ]);
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].app_id, "macos:bundle:com.example.App");
}

#[test]
fn dedupe_app_discovery_collapses_same_display_name_across_bundle_ids() {
    let apps = dedupe_installed_apps(vec![
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.trae.primary".to_string(),
            name: "TRAE".to_string(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Applications/Trae.app".to_string()),
            installed_at: Some(1_000),
            launch_target: "/Applications/Trae.app".to_string(),
        },
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.trae.copy".to_string(),
            name: "TRAE".to_string(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Users/me/Applications/Trae.app".to_string()),
            installed_at: Some(2_000),
            launch_target: "/Users/me/Applications/Trae.app".to_string(),
        },
    ]);
    assert_eq!(apps.len(), 1);
    assert_eq!(
        apps[0].display_path.as_deref(),
        Some("/Applications/Trae.app")
    );
}

#[test]
fn dedupe_app_discovery_collapses_localized_aliases() {
    let mut first_i18n = HashMap::new();
    first_i18n.insert("zh".to_string(), "聊天".to_string());
    let apps = dedupe_installed_apps(vec![
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.chatter".to_string(),
            name: "Chatter".to_string(),
            name_i18n: Some(first_i18n),
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Applications/Chatter.app".to_string()),
            installed_at: Some(1_000),
            launch_target: "/Applications/Chatter.app".to_string(),
        },
        InstalledAppEntry {
            app_id: "macos:bundle:com.example.liaotian".to_string(),
            name: "聊天".to_string(),
            name_i18n: None,
            aliases: Vec::new(),
            platform: "macos".to_string(),
            source: "applications".to_string(),
            display_path: Some("/Users/me/Applications/Liaotian.app".to_string()),
            installed_at: Some(2_000),
            launch_target: "/Users/me/Applications/Liaotian.app".to_string(),
        },
    ]);
    assert_eq!(apps.len(), 1);
    assert_eq!(
        apps[0].display_path.as_deref(),
        Some("/Applications/Chatter.app")
    );
}

#[test]
fn macos_bundle_metadata_prefers_plist_name_and_keeps_localized_zh() {
    let dir = unique_home("macos-localized-bundle");
    let app = dir.join("Chatter.app");
    let contents = app.join("Contents");
    let resources = contents.join("Resources").join("zh-Hans.lproj");
    fs::create_dir_all(&resources).expect("localized resources should be created");
    fs::write(
        contents.join("Info.plist"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.electron.chatter</string>
  <key>CFBundleDisplayName</key><string>Chatter</string>
  <key>CFBundleName</key><string>Liaotian</string>
</dict></plist>"#,
    )
    .expect("Info.plist fixture should be written");
    fs::write(
        resources.join("InfoPlist.strings"),
        r#"CFBundleDisplayName = "聊天";
CFBundleName = "聊天";"#,
    )
    .expect("localized InfoPlist.strings fixture should be written");

    let (bundle_id, name, name_i18n, aliases) = read_macos_bundle_metadata(&app);
    assert_eq!(bundle_id.as_deref(), Some("com.electron.chatter"));
    // Canonical name comes from plist (locale-stable), not the system UI language.
    assert_eq!(name.as_deref(), Some("Chatter"));
    assert_eq!(
        name_i18n
            .as_ref()
            .and_then(|names| names.get("zh"))
            .map(String::as_str),
        Some("聊天")
    );
    assert!(
        aliases.iter().any(|alias| alias == "Liaotian"),
        "CFBundleName should be searchable as an app alias"
    );
    assert!(
        !aliases.iter().any(|alias| alias == "com.electron.chatter"),
        "bundle ids must not be searchable aliases"
    );

    let _ = fs::remove_dir_all(dir);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_bundle_metadata_reads_zh_name_from_loctable() {
    let dir = unique_home("macos-loctable-bundle");
    let app = dir.join("Vault.app");
    let resources = app.join("Contents").join("Resources");
    fs::create_dir_all(&resources).expect("resources should be created");
    fs::write(
        app.join("Contents").join("Info.plist"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.vault</string>
  <key>CFBundleDisplayName</key><string>Vault</string>
</dict></plist>"#,
    )
    .expect("Info.plist fixture should be written");
    fs::write(
        resources.join("InfoPlist.loctable"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>en</key><dict><key>CFBundleDisplayName</key><string>Vault</string></dict>
  <key>zh_CN</key><dict><key>CFBundleName</key><string>密码</string></dict>
</dict></plist>"#,
    )
    .expect("loctable fixture should be written");

    let (_, name, name_i18n, _) = read_macos_bundle_metadata(&app);
    assert_eq!(name.as_deref(), Some("Vault"));
    assert_eq!(
        name_i18n
            .as_ref()
            .and_then(|names| names.get("zh"))
            .map(String::as_str),
        Some("密码")
    );

    let _ = fs::remove_dir_all(dir);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_binary_info_plist_resolves_bundle_id_via_plutil() {
    let dir = unique_home("macos-binary-plist");
    let app = dir.join("BinaryMeta.app");
    let contents = app.join("Contents");
    fs::create_dir_all(&contents).expect("contents should be created");
    let info = contents.join("Info.plist");
    fs::write(
        &info,
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.binarymeta</string>
  <key>CFBundleDisplayName</key><string>Binary Meta</string>
  <key>CFBundleName</key><string>BinaryMeta</string>
</dict></plist>"#,
    )
    .expect("xml Info.plist fixture should be written");
    // Convert fixture to binary form — same format Office apps ship.
    let status = std::process::Command::new("plutil")
        .args(["-convert", "binary1"])
        .arg(&info)
        .status()
        .expect("plutil should be available on macOS test hosts");
    assert!(status.success(), "plutil binary conversion should succeed");
    let raw = fs::read(&info).expect("binary Info.plist should be readable");
    assert!(raw.starts_with(b"bplist"), "fixture must be a binary plist");

    let (bundle_id, name, _name_i18n, aliases) = read_macos_bundle_metadata(&app);
    assert_eq!(bundle_id.as_deref(), Some("com.example.binarymeta"));
    assert_eq!(name.as_deref(), Some("Binary Meta"));
    assert!(
        aliases.iter().any(|alias| alias == "BinaryMeta"),
        "bundle name should remain a searchable alias"
    );

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn missing_icon_keeps_app_metadata_without_icon() {
    let entry = InstalledAppEntry {
        app_id: "macos:path:missing-icon".to_string(),
        name: "Missing Icon".to_string(),
        name_i18n: None,
        aliases: Vec::new(),
        platform: "macos".to_string(),
        source: "applications".to_string(),
        display_path: Some("/does/not/exist/Missing.app".to_string()),
        installed_at: Some(42),
        launch_target: "/does/not/exist/Missing.app".to_string(),
    };

    let app = installed_app_from_entry(&entry);
    assert_eq!(app.app_id, entry.app_id);
    assert_eq!(app.name, "Missing Icon");
    assert_eq!(app.installed_at, Some(42));
    assert!(extract_app_icon(&entry).is_none());
}

#[test]
fn usage_journal_append_and_prune_keep_newest_rows() {
    with_isolated_home("usage-journal-append-prune", |_home| {
        usage_journal_append_blocking(
            "cmd-a".to_string(),
            "global-launcher".to_string(),
            1_000,
            None,
            None,
        )
        .expect("append a");
        usage_journal_append_blocking(
            "cmd-b".to_string(),
            "global-launcher".to_string(),
            2_000,
            Some("cmd-a".to_string()),
            Some("clipboard".to_string()),
        )
        .expect("append b");
        usage_journal_append_blocking(
            "cmd-c".to_string(),
            "editor-command-bar".to_string(),
            3_000,
            Some("cmd-b".to_string()),
            None,
        )
        .expect("append c");

        usage_journal_prune_blocking(None, Some(2)).expect("prune to 2 rows");

        with_plugin_kv_db(|db| {
            let count: i64 = db
                .connection
                .query_row("SELECT COUNT(*) FROM usage_journal", [], |row| row.get(0))
                .expect("count");
            assert_eq!(count, 2);

            let oldest_cmd: String = db
                .connection
                .query_row(
                    "SELECT command_id FROM usage_journal ORDER BY executed_at ASC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .expect("oldest");
            assert_eq!(oldest_cmd, "cmd-b");
            Ok(())
        })
        .expect("db");
    });
}

#[test]
fn retired_learning_data_is_not_pruned_on_database_open() {
    with_isolated_home("retired-learning", |_home| {
        let path = plugin_kv_db_path().expect("path");
        let db = open_plugin_kv_db(path.clone()).expect("database");
        let auto_vacuum: i64 = db
            .connection
            .query_row("PRAGMA auto_vacuum;", [], |row| row.get(0))
            .expect("auto_vacuum pragma");
        assert_eq!(auto_vacuum, 2, "auto_vacuum should be INCREMENTAL (2)");
        db.connection.execute_batch("CREATE TABLE experience_events (event_id TEXT, ts INTEGER); INSERT INTO experience_events VALUES ('synthetic-old', 0);").expect("synthetic legacy record");
        drop(db);
        let reopened = open_plugin_kv_db(path).expect("reopen");
        let count: i64 = reopened.connection.query_row("SELECT COUNT(*) FROM experience_events WHERE event_id = 'synthetic-old'", [], |row| row.get(0)).expect("retained");
        assert_eq!(count, 1);
    });
}

#[test]
fn zip_extraction_rejects_too_many_entries_and_temp_dirs_are_unique() {
    use std::io::Write;
    let mut buffer = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut buffer);
        let options = zip::write::SimpleFileOptions::default();
        for i in 0..=ZIP_MAX_ENTRIES {
            writer.start_file(format!("f{i}.txt"), options).unwrap();
            writer.write_all(b"x").unwrap();
        }
        writer.finish().unwrap();
    }
    let parent = tempfile::tempdir().unwrap();
    let target = make_temp_dir(parent.path()).unwrap();
    let other = make_temp_dir(parent.path()).unwrap();
    assert_ne!(target, other);
    let error = extract_zip_bytes_to_dir(buffer.get_ref(), &target).unwrap_err();
    assert!(error.contains("entries"), "{error}");
}

#[test]
fn plugin_blob_round_trips_with_meta_sidecar_and_rejects_reserved_extensions() {
    with_isolated_home("plugin-blob-round-trip", |_home| {
        let saved = plugin_blob_save_bytes(
            "builtin", "demo", "b1".into(), &[1, 2, 3], "image/png".into(), Some("png".into()),
        )
        .expect("blob save");
        assert_eq!(saved.byte_size, 3);
        let (bytes, content_type) = plugin_blob_read_bytes("builtin", "demo", "b1")
            .expect("blob read")
            .expect("blob exists");
        assert_eq!((bytes, content_type.as_str()), (vec![1, 2, 3], "image/png"));
        let dir = plugin_blob_dir("builtin", "demo").expect("blob dir");
        assert!(dir.join("b1.meta").is_file());
        assert!(dir.join("b1.png").is_file());

        plugin_blob_save_bytes(
            "builtin", "demo", "b1".into(), &[4, 5], "image/webp".into(), Some("webp".into()),
        )
        .expect("overwrite with new extension");
        assert!(dir.join("b1.webp").is_file());
        assert!(dir.join("b1.meta").is_file());
        assert!(!dir.join("b1.png").exists(), "stale old extension must be removed");

        for reserved in ["json", "meta"] {
            assert!(plugin_blob_save_bytes(
                "builtin", "demo", "b2".into(), &[0], "x/y".into(), Some(reserved.into())
            )
            .is_err());
        }
        let oversized = vec![0u8; PLUGIN_BLOB_MAX_BYTES + 1];
        assert!(plugin_blob_save_bytes(
            "builtin", "demo", "b3".into(), &oversized, "x/y".into(), None
        )
        .is_err());

        plugin_blob_delete_blocking("builtin".into(), "demo".into(), "b1".into()).unwrap();
        assert!(plugin_blob_read_bytes("builtin", "demo", "b1").unwrap().is_none());
        assert!(!dir.join("b1.webp").exists());
        assert!(!dir.join("b1.meta").exists());
    });
}

#[cfg(target_os = "macos")]
#[test]
fn macos_app_icon_is_scaled_to_64x64_png() {
    let candidate = [
        "/System/Applications/Calculator.app",
        "/System/Applications/Notes.app",
        "/Applications/Safari.app",
    ]
    .into_iter()
    .map(Path::new)
    .find(|p| p.exists());
    if let Some(app_path) = candidate {
        let bytes = read_macos_app_icon_png(app_path).expect("icon png bytes");
        let decoder = png::Decoder::new(Cursor::new(bytes));
        let reader = decoder.read_info().expect("valid PNG header");
        let info = reader.info();
        assert_eq!(info.width, 64);
        assert_eq!(info.height, 64);
    }
}

#[test]
fn plugin_kv_round_trips_lists_usage_and_deletes() {
    with_isolated_home("plugin-kv-round-trip", |home| {
        plugin_kv_set_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            "items:a".to_string(),
            r#"{"text":"a"}"#.to_string(),
        )
        .expect("plugin KV set should upsert a value");
        plugin_kv_set_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            "items:b".to_string(),
            r#"{"text":"bb"}"#.to_string(),
        )
        .expect("plugin KV set should upsert a second value");
        plugin_kv_set_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            "index".to_string(),
            r#"{"entries":["a","b"]}"#.to_string(),
        )
        .expect("plugin KV set should allow non-prefixed keys");
        plugin_kv_set_blocking(
            "installed".to_string(),
            "clipboard-history".to_string(),
            "items:a".to_string(),
            r#"{"text":"isolated"}"#.to_string(),
        )
        .expect("plugin KV set should isolate sources");

        assert_eq!(
            plugin_kv_get_blocking(
                "builtin".to_string(),
                "clipboard-history".to_string(),
                "items:a".to_string(),
            )
            .expect("plugin KV get should succeed")
            .as_deref(),
            Some(r#"{"text":"a"}"#),
        );
        assert_eq!(
            plugin_kv_get_blocking(
                "builtin".to_string(),
                "clipboard-history".to_string(),
                "missing".to_string(),
            )
            .expect("missing plugin KV get should succeed"),
            None,
        );

        let mut item_keys: Vec<String> = plugin_kv_list_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            Some("items:".to_string()),
        )
        .expect("plugin KV list should succeed")
        .into_iter()
        .map(|entry| entry.key)
        .collect();
        item_keys.sort();
        assert_eq!(
            item_keys,
            vec!["items:a".to_string(), "items:b".to_string()]
        );

        let usage =
            plugin_kv_usage_blocking("builtin".to_string(), "clipboard-history".to_string())
                .expect("plugin KV usage should succeed");
        assert_eq!(usage.item_count, 3);
        assert_eq!(
            usage.bytes,
            (r#"{"text":"a"}"#.len()
                + r#"{"text":"bb"}"#.len()
                + r#"{"entries":["a","b"]}"#.len()) as i64,
        );

        plugin_kv_delete_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            "items:a".to_string(),
        )
        .expect("plugin KV delete should succeed");
        assert_eq!(
            plugin_kv_get_blocking(
                "builtin".to_string(),
                "clipboard-history".to_string(),
                "items:a".to_string(),
            )
            .expect("deleted plugin KV get should succeed"),
            None,
        );
        assert!(
            home.join(".local")
                .join("hiven")
                .join("plugin-data")
                .join("plugin-storage.sqlite")
                .exists(),
            "plugin KV DB should live under the hiven config dir",
        );
    });
}

#[test]
fn plugin_kv_prune_and_clear_are_namespace_scoped() {
    with_isolated_home("plugin-kv-prune", |_| {
        for (key, value) in [("a", r#""aaaa""#), ("b", r#""bbbb""#), ("c", r#""cccc""#)] {
            plugin_kv_set_blocking(
                "builtin".to_string(),
                "app-launcher".to_string(),
                key.to_string(),
                value.to_string(),
            )
            .expect("plugin KV fixture should be written");
        }
        plugin_kv_set_blocking(
            "builtin".to_string(),
            "other-plugin".to_string(),
            "a".to_string(),
            r#""keep""#.to_string(),
        )
        .expect("other namespace fixture should be written");

        let result = plugin_kv_prune_blocking(
            "builtin".to_string(),
            "app-launcher".to_string(),
            Some(2),
            None,
            None,
        )
        .expect("plugin KV prune should succeed");
        assert_eq!(result.removed_items, 1);
        assert!(result.removed_bytes > 0);
        assert_eq!(
            plugin_kv_usage_blocking("builtin".to_string(), "app-launcher".to_string())
                .expect("plugin KV usage should succeed")
                .item_count,
            2,
        );

        plugin_kv_clear_blocking("builtin".to_string(), "app-launcher".to_string())
            .expect("plugin KV clear should succeed");
        assert_eq!(
            plugin_kv_usage_blocking("builtin".to_string(), "app-launcher".to_string())
                .expect("cleared plugin KV usage should succeed")
                .item_count,
            0,
        );
        assert_eq!(
            plugin_kv_usage_blocking("builtin".to_string(), "other-plugin".to_string())
                .expect("other namespace usage should succeed")
                .item_count,
            1,
        );
    });
}

#[test]
fn plugin_kv_prune_supports_max_bytes_and_max_age_days() {
    with_isolated_home("plugin-kv-prune-limits", |_| {
        for (key, value) in [("a", r#""aaaa""#), ("b", r#""bbbb""#), ("c", r#""cccc""#)] {
            plugin_kv_set_blocking(
                "builtin".to_string(),
                "clipboard-history".to_string(),
                key.to_string(),
                value.to_string(),
            )
            .expect("plugin KV fixture should be written");
        }

        let result = plugin_kv_prune_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            None,
            Some(12),
            None,
        )
        .expect("plugin KV maxBytes prune should succeed");
        assert_eq!(result.removed_items, 1);
        assert!(
            plugin_kv_usage_blocking("builtin".to_string(), "clipboard-history".to_string())
                .expect("plugin KV usage should succeed")
                .bytes
                <= 12,
        );

        plugin_kv_set_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            "old".to_string(),
            r#""old""#.to_string(),
        )
        .expect("old plugin KV fixture should be written");
        with_plugin_kv_db(|db| {
            db.connection
                .execute(
                    "UPDATE plugin_kv SET updated_at = 1 WHERE source = ?1 AND plugin_id = ?2 AND key = ?3",
                    params!["builtin", "clipboard-history", "old"],
                )
                .expect("old plugin KV fixture should be backdated");
            Ok(())
        })
        .expect("plugin KV DB should open");

        let result = plugin_kv_prune_blocking(
            "builtin".to_string(),
            "clipboard-history".to_string(),
            None,
            None,
            Some(1),
        )
        .expect("plugin KV maxAgeDays prune should succeed");
        assert_eq!(result.removed_items, 1);
        assert_eq!(
            plugin_kv_get_blocking(
                "builtin".to_string(),
                "clipboard-history".to_string(),
                "old".to_string(),
            )
            .expect("plugin KV get should succeed"),
            None,
        );
    });
}

#[test]
fn plugin_kv_rejects_invalid_source_plugin_id_key_and_oversized_value() {
    with_isolated_home("plugin-kv-rejects", |_| {
        assert!(plugin_kv_set_blocking(
            "remote".to_string(),
            "app-launcher".to_string(),
            "key".to_string(),
            "1".to_string(),
        )
        .is_err());
        assert!(plugin_kv_set_blocking(
            "builtin".to_string(),
            "../escape".to_string(),
            "key".to_string(),
            "1".to_string(),
        )
        .is_err());
        assert!(plugin_kv_set_blocking(
            "builtin".to_string(),
            "app-launcher".to_string(),
            "   ".to_string(),
            "1".to_string(),
        )
        .is_err());
        let oversized = "x".repeat(PLUGIN_KV_MAX_VALUE_BYTES + 1);
        assert!(plugin_kv_set_blocking(
            "builtin".to_string(),
            "app-launcher".to_string(),
            "oversized".to_string(),
            oversized,
        )
        .is_err());
    });
}

#[test]
fn fixed_entry_summary_and_file_commands_round_trip() {
    with_isolated_home("plugin-round-trip", |_| {
        let config =
            PathBuf::from(init_config_dir_blocking().expect("config dir should initialize"));
        let installed = config.join("plugins").join("installed");
        let plugin = installed.join("authoring-e2e");

        save_plugin_file_blocking(
            plugin.join("manifest.json").to_string_lossy().to_string(),
            r#"{
  "pluginId": "authoring-e2e",
  "displayName": "Authoring E2E",
  "displayNameI18n": { "zh": "插件创作验证" },
  "version": "1.0.0",
  "capabilities": ["command"]
}"#
            .to_string(),
            false,
        )
        .expect("manifest should be writable under plugins root");
        save_plugin_file_blocking(
            plugin.join("index.js").to_string_lossy().to_string(),
            "export default { id: 'authoring-e2e', version: '1.0.0' }".to_string(),
            false,
        )
        .expect("index.js should be writable");
        save_plugin_file_blocking(
            plugin.join("index.ts").to_string_lossy().to_string(),
            "export default { id: 'authoring-e2e', version: '1.0.0' }".to_string(),
            false,
        )
        .expect("index.ts should be writable");
        save_plugin_file_blocking(
            plugin.join("README.md").to_string_lossy().to_string(),
            "# Authoring E2E".to_string(),
            false,
        )
        .expect("README should be writable");

        let summaries = list_plugin_dirs_blocking(installed.to_string_lossy().to_string())
            .expect("installed plugin root should list");
        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.plugin_id, "authoring-e2e");
        assert_eq!(summary.display_name, "Authoring E2E");
        assert_eq!(summary.entry, "index.ts");
        assert_eq!(summary.capabilities, vec!["command".to_string()]);
        assert_eq!(
            summary
                .display_name_i18n
                .as_ref()
                .and_then(|value| value.get("zh"))
                .and_then(|value| value.as_str()),
            Some("插件创作验证"),
        );

        let readme = read_plugin_file_blocking(
            plugin.join("README.md").to_string_lossy().to_string(),
            false,
        )
        .expect("editable plugin files should be readable");
        assert_eq!(readme, "# Authoring E2E");
    });
}

#[test]
fn rejects_manifest_entry_and_parent_path_writes() {
    with_isolated_home("plugin-rejects", |_| {
        let config =
            PathBuf::from(init_config_dir_blocking().expect("config dir should initialize"));
        let installed = config.join("plugins").join("installed");
        let plugin = installed.join("bad-entry");

        save_plugin_file_blocking(
            plugin.join("manifest.json").to_string_lossy().to_string(),
            r#"{
  "pluginId": "bad-entry",
  "displayName": "Bad Entry",
  "entry": "custom.js",
  "version": "1.0.0"
}"#
            .to_string(),
            false,
        )
        .expect("manifest should be writable before validation");
        save_plugin_file_blocking(
            plugin.join("index.js").to_string_lossy().to_string(),
            "export default { id: 'bad-entry', version: '1.0.0' }".to_string(),
            false,
        )
        .expect("index.js should be writable");

        let summaries = list_plugin_dirs_blocking(installed.to_string_lossy().to_string())
            .expect("malformed plugin packages should be returned as visible error summaries");
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].plugin_id, "bad-entry");
        assert_eq!(summaries[0].entry, "");
        assert!(summaries[0]
            .error
            .as_ref()
            .is_some_and(|error| error.contains("must not declare entry")));

        let parent_path = installed.join("..").join("escape").join("index.js");
        let parent_error = save_plugin_file_blocking(
            parent_path.to_string_lossy().to_string(),
            "export default {}".to_string(),
            false,
        )
        .expect_err("plugin write paths with parent components should be rejected");
        assert!(parent_error.contains("parent directory"));
    });
}

#[test]
fn plugin_file_apis_block_bridge_token_isolate_builtin_and_cap_write_size() {
    with_isolated_home("plugin-secret-builtin-and-size", |_| {
        let config =
            PathBuf::from(init_config_dir_blocking().expect("config dir should initialize"));
        let plugins_root = config.join("plugins");
        let builtin_dir = plugins_root.join("builtin");
        let installed_dir = plugins_root.join("installed");
        let extension_dir = builtin_dir.join("web-open").join("extension");
        fs::create_dir_all(&extension_dir).expect("extension dir should be created");
        let token_path = extension_dir.join("bridge-token.json");
        fs::write(&token_path, r#"{"token":"super-secret"}"#)
            .expect("token fixture should be written");
        fs::write(extension_dir.join("manifest.json"), r#"{"name":"ext"}"#)
            .expect("manifest fixture should be written");

        // 1) bridge-token.json (any casing) is rejected even when allow_builtin = true (launcher).
        for allow_builtin in [false, true] {
            assert!(
                read_plugin_file_blocking(
                    token_path.to_string_lossy().to_string(),
                    allow_builtin,
                )
                .is_err(),
                "bridge-token.json must not be readable (allow_builtin={allow_builtin})"
            );
            assert!(
                read_plugin_file_blocking(
                    extension_dir
                        .join("Bridge-Token.JSON")
                        .to_string_lossy()
                        .to_string(),
                    allow_builtin,
                )
                .is_err(),
                "case variant of bridge-token.json must not be readable (allow_builtin={allow_builtin})"
            );
            assert!(
                save_plugin_file_blocking(
                    token_path.to_string_lossy().to_string(),
                    r#"{"token":"hijacked"}"#.to_string(),
                    allow_builtin,
                )
                .is_err(),
                "bridge-token.json must not be writable (allow_builtin={allow_builtin})"
            );
            assert!(
                save_plugin_file_blocking(
                    installed_dir
                        .join("demo")
                        .join("bridge-token.json")
                        .to_string_lossy()
                        .to_string(),
                    r#"{"token":"x"}"#.to_string(),
                    allow_builtin,
                )
                .is_err(),
                "bridge-token.json must not be writable even in installed/ (allow_builtin={allow_builtin})"
            );
        }

        // 2) Launcher (allow_builtin = true) can write/read builtin/index.json for configInit release.
        let builtin_index = builtin_dir.join("index.json");
        save_plugin_file_blocking(
            builtin_index.to_string_lossy().to_string(),
            r#"{"version":1,"packages":[]}"#.to_string(),
            true,
        )
        .expect("launcher should be allowed to write plugins/builtin/index.json");
        assert_eq!(
            read_plugin_file_blocking(builtin_index.to_string_lossy().to_string(), true)
                .expect("launcher should be allowed to read plugins/builtin/index.json"),
            r#"{"version":1,"packages":[]}"#
        );

        // 3) Non-launcher windows (allow_builtin = false) cannot read, write, list, remove, or replace builtin/.
        assert!(
            read_plugin_file_blocking(builtin_index.to_string_lossy().to_string(), false)
                .is_err(),
            "non-launcher must not read plugins/builtin/index.json"
        );
        assert!(
            save_plugin_file_blocking(
                builtin_index.to_string_lossy().to_string(),
                r#"{"version":999}"#.to_string(),
                false,
            )
            .is_err(),
            "non-launcher must not overwrite plugins/builtin/index.json"
        );
        let new_builtin_file = builtin_dir.join("tampered").join("index.js");
        assert!(
            save_plugin_file_blocking(
                new_builtin_file.to_string_lossy().to_string(),
                "export default {}".to_string(),
                false,
            )
            .is_err(),
            "non-launcher must not create files under plugins/builtin/"
        );
        assert!(
            !new_builtin_file.parent().unwrap().exists(),
            "rejected builtin write must not create parent directories"
        );
        assert!(
            remove_plugin_dir_blocking(
                builtin_dir.to_string_lossy().to_string(),
                "web-open".to_string(),
                false,
            )
            .is_err(),
            "non-launcher must not remove directories under plugins/builtin/"
        );
        assert!(
            remove_plugin_dir_blocking(
                plugins_root.to_string_lossy().to_string(),
                "builtin".to_string(),
                false,
            )
            .is_err(),
            "non-launcher must not remove plugins/builtin itself"
        );

        let staging = installed_dir.join("staged-web-open");
        fs::create_dir_all(&staging).expect("staging dir should be created");
        fs::write(
            staging.join("manifest.json"),
            r#"{"pluginId":"web-open","displayName":"Web","version":"1.0.0"}"#,
        )
        .expect("staging manifest should write");
        fs::write(staging.join("index.js"), "export default {}")
            .expect("staging entry should write");
        assert!(
            replace_plugin_dir_blocking(
                staging.to_string_lossy().to_string(),
                builtin_dir.to_string_lossy().to_string(),
                "web-open".to_string(),
                false,
            )
            .is_err(),
            "non-launcher must not replace directories under plugins/builtin/"
        );

        // 4) Oversized writes above PLUGIN_FILE_MAX_WRITE_BYTES must be rejected without creating the file.
        let huge_target = installed_dir.join("oversized-demo").join("index.js");
        let huge_content = "a".repeat(PLUGIN_FILE_MAX_WRITE_BYTES + 1);
        let err = save_plugin_file_blocking(
            huge_target.to_string_lossy().to_string(),
            huge_content,
            true,
        )
        .expect_err("oversized plugin write must be rejected");
        assert!(err.contains("maximum allowed size"));
        assert!(!huge_target.exists());
    });
}

#[test]
fn find_manifest_root_caps_depth_and_skips_symlinks() {
    let dir = tempfile::tempdir().expect("tempdir should create");

    // Exactly at max depth succeeds.
    let mut at_limit = dir.path().join("at-limit");
    for i in 0..PLUGIN_MANIFEST_MAX_DEPTH {
        at_limit = at_limit.join(format!("d{i}"));
    }
    fs::create_dir_all(&at_limit).expect("nested dirs should create");
    fs::write(at_limit.join("manifest.json"), r#"{"pluginId":"ok"}"#)
        .expect("manifest should write");
    assert_eq!(
        find_manifest_root(&dir.path().join("at-limit")).unwrap(),
        at_limit
    );

    // Exceeding max depth fails.
    let mut too_deep = dir.path().join("too-deep");
    for i in 0..=PLUGIN_MANIFEST_MAX_DEPTH {
        too_deep = too_deep.join(format!("d{i}"));
    }
    fs::create_dir_all(&too_deep).expect("too-deep dirs should create");
    fs::write(too_deep.join("manifest.json"), r#"{"pluginId":"deep"}"#)
        .expect("manifest should write");
    assert!(find_manifest_root(&dir.path().join("too-deep")).is_err());

    // Symlink loop does not hang or follow symlinks to an outside manifest.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let loop_root = dir.path().join("symlink-loop");
        let sub = loop_root.join("sub");
        fs::create_dir_all(&sub).expect("sub dir should create");
        symlink(&loop_root, sub.join("back")).expect("loop symlink should create");

        let outside = dir.path().join("outside-pkg");
        fs::create_dir_all(&outside).expect("outside dir should create");
        fs::write(outside.join("manifest.json"), r#"{"pluginId":"outside"}"#)
            .expect("outside manifest should write");
        symlink(&outside, sub.join("escape")).expect("escape symlink should create");

        assert!(
            find_manifest_root(&loop_root).is_err(),
            "find_manifest_root must ignore symlink loops and symlinked directories"
        );
    }
}
