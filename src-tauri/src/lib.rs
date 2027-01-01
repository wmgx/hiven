use std::time::Instant;
use tauri::menu::{MenuBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::Manager;

pub mod ai_openai;
mod ai_run_registry;
mod app_discovery;
mod app_watch;
mod apple_vision_ocr;
mod clipboard_privacy;
mod clipboard_watch;
mod debug_snapshot;
pub mod desktop_bridge;
mod desktop_processes;
mod desktop_windows;
mod foreground_menus;
mod history_paste_queue;
mod host_text_export;
pub mod hotkeys;
mod ipc_guard;
mod launcher_resize_state;
mod launcher_window;
#[cfg(target_os = "macos")]
mod macos_ffi;
#[doc(hidden)]
pub mod macos_panel;
mod native_export_common;
mod paste_handoff;
mod paste_recovery;
mod plugin_http_shell;
mod plugin_kv_paging;
mod plugin_packages;
mod plugin_png_export;
mod plugin_storage;
mod plugin_page_windows;
mod plugin_surface_handoff;
mod rotating_log;
mod settings_window;
mod surface_registry;
mod surface_windows;
mod system_actions;
mod telemetry;
mod text_material;
mod toast_hud;

#[cfg(test)]
mod plugin_dir_command_tests;

pub(crate) use clipboard_privacy::read_clipboard_change_count;
pub(crate) use launcher_window::{launcher_resize_state, show_launcher_window_for_hotkey};
pub(crate) use paste_handoff::clear_previous_foreground_app;
#[cfg(target_os = "macos")]
pub(crate) use paste_handoff::{
    ax_is_trusted, last_previous_foreground_process_id, simulate_paste_ignoring_held_modifiers,
};
pub(crate) use surface_windows::current_plugin_surface_window_token;

use ipc_guard::require_host_window;
use launcher_window::show_launcher_window_with_options;
#[cfg(target_os = "macos")]
use macos_panel::{
    disable_app_nap, disable_press_and_hold, install_macos_panel_alloc_hook, nsstring_to_rust,
};
use paste_handoff::attach_paste_window_events;
use telemetry::{log_launcher_perf, shutdown_perf_log_writer};

fn build_desktop_tray_menu(
    app: &tauri::AppHandle,
    is_zh: bool,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    MenuBuilder::new(app)
        .text("tray-open-launcher", desktop_tray_text_for_locale(is_zh, "open"))
        .text("tray-open-settings", desktop_tray_text_for_locale(is_zh, "settings"))
        .separator()
        .text("tray-quit", desktop_tray_text_for_locale(is_zh, "quit"))
        .build()
}

#[tauri::command]
fn set_tray_locale(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    locale: String,
) -> Result<(), String> {
    require_host_window(&window)?;
    let is_zh = locale.trim().to_ascii_lowercase().starts_with("zh");
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = telemetry::catch_objc_exception("set-tray-locale", || {
            if let Some(tray) = handle.tray_by_id("hiven-tray") {
                if let Ok(menu) = build_desktop_tray_menu(&handle, is_zh) {
                    let _ = tray.set_menu(Some(menu));
                }
            }
        });
    })
    .map_err(|e| e.to_string())
}

fn configure_desktop_tray(app: &mut tauri::App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    let tray_menu = build_desktop_tray_menu(app.handle(), desktop_tray_is_zh())?;

    let mut tray = TrayIconBuilder::with_id("hiven-tray")
        .tooltip("Hiven")
        .menu(&tray_menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open-launcher" => {
                let _ = show_launcher_window_with_options(app.clone(), "hiven://launcher-open", false);
            }
            "tray-open-settings" => {
                let _ = show_launcher_window_with_options(
                    app.clone(),
                    "hiven://open-system-settings",
                    false,
                );
            }
            "tray-quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }

    #[cfg(target_os = "macos")]
    {
        tray = tray.icon_as_template(true);
    }

    tray.build(app)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_preferred_language() -> Option<String> {
    objc2::rc::autoreleasepool(|_| unsafe {
        let locale_cls = objc2::runtime::AnyClass::get(c"NSLocale")?;
        let languages: *mut objc2::runtime::AnyObject =
            objc2::msg_send![locale_cls, preferredLanguages];
        if languages.is_null() {
            return None;
        }
        let count: usize = objc2::msg_send![languages, count];
        if count == 0 {
            return None;
        }
        let first: *mut objc2::runtime::AnyObject =
            objc2::msg_send![languages, objectAtIndex: 0usize];
        nsstring_to_rust(first)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    })
}

fn resolve_desktop_tray_is_zh(
    preferred_language: Option<&str>,
    lc_all: Option<&str>,
    lc_messages: Option<&str>,
    lang: Option<&str>,
) -> bool {
    let locale = preferred_language
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            [lc_all, lc_messages, lang]
                .into_iter()
                .flatten()
                .map(str::trim)
                .find(|value| !value.is_empty())
        });
    locale.is_some_and(|value| value.to_ascii_lowercase().starts_with("zh"))
}

fn desktop_tray_text_for_locale(is_zh: bool, key: &str) -> &'static str {
    match (is_zh, key) {
        (true, "open") => "打开 Hiven",
        (true, "settings") => "设置…",
        (true, "quit") => "退出 Hiven",
        (_, "open") => "Open Hiven",
        (_, "settings") => "Settings…",
        (_, "quit") => "Quit Hiven",
        _ => "Hiven",
    }
}

fn desktop_tray_is_zh() -> bool {
    #[cfg(target_os = "macos")]
    let preferred = macos_preferred_language();
    resolve_desktop_tray_is_zh(
        preferred.as_deref(),
        std::env::var("LC_ALL").ok().as_deref(),
        std::env::var("LC_MESSAGES").ok().as_deref(),
        std::env::var("LANG").ok().as_deref(),
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    telemetry::install_objc_exception_logger();
    #[cfg(target_os = "macos")]
    install_macos_panel_alloc_hook();
    plugin_http_shell::ensure_rustls_crypto_provider();

    #[cfg(target_os = "macos")]
    disable_press_and_hold();

    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .on_page_load(|webview, payload| {
            if webview.label() == "launcher"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                let released = webview.app_handle().global_shortcut().unregister_all().is_ok();
                log_launcher_perf(
                    "native:launcher-page-load.release-shortcuts",
                    Instant::now(),
                    format!("ok={released}"),
                );
            }
        })
        .setup(|app| {
            for window in app.webview_windows().into_values() {
                attach_paste_window_events(&window);
            }
            #[cfg(target_os = "macos")]
            disable_app_nap();

            configure_desktop_tray(app)?;

            // 构建 Edit 子菜单（macOS 需要原生 Edit 菜单才能让剪贴板快捷键生效）
            // 注意：不加 Undo/Redo，否则会拦截 Monaco 自己的撤销栈
            let edit_menu = SubmenuBuilder::new(app, "Edit")
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;
            let menu = MenuBuilder::new(app).item(&edit_menu).build()?;
            app.set_menu(menu)?;

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            desktop_bridge::start_desktop_bridge_server(app.handle().clone());
            app_watch::start_installed_apps_watcher(app.handle().clone());
            clipboard_watch::start_clipboard_watcher(app.handle().clone());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            debug_snapshot::hiven_debug_snapshot,
            history_paste_queue::begin_history_queue_paste,
            history_paste_queue::paste_history_queue_text,
            toast_hud::route_toast,
            toast_hud::hud_ready,
            toast_hud::hud_status_action,
            toast_hud::dismiss_toast,
            plugin_http_shell::get_config_dir,
            plugin_http_shell::init_config_dir,
            plugin_http_shell::read_text_material_file,
            clipboard_privacy::read_clipboard_file_paths,
            plugin_http_shell::fetch_url,
            plugin_http_shell::plugin_http_request,
            plugin_http_shell::plugin_shell_run,
            clipboard_privacy::clipboard_read_public_text,
            clipboard_privacy::clipboard_read_history_text,
            clipboard_privacy::clipboard_write_sensitive_text,
            clipboard_privacy::clipboard_write_text,
            clipboard_privacy::clipboard_origin,
            clipboard_privacy::clipboard_change_count,
            clipboard_watch::set_clipboard_watch_foreground,
            clipboard_privacy::clipboard_read_public_image_png,
            clipboard_privacy::clipboard_read_image,
            clipboard_privacy::clipboard_write_image,
            plugin_packages::list_plugin_dirs,
            plugin_packages::remove_plugin_dir,
            plugin_packages::replace_plugin_dir,
            plugin_packages::open_plugin_dir,
            plugin_packages::reveal_path_in_file_manager,
            plugin_packages::prepare_chromium_extension_package,
            plugin_packages::read_plugin_file,
            plugin_packages::save_plugin_file,
            plugin_storage::plugin_kv_get,
            plugin_storage::plugin_kv_get_many,
            plugin_storage::plugin_kv_set,
            plugin_storage::plugin_kv_delete,
            plugin_storage::plugin_kv_list,
            plugin_storage::plugin_kv_page,
            plugin_storage::plugin_kv_array_page,
            plugin_storage::plugin_kv_related_search,
            plugin_storage::plugin_kv_batch,
            plugin_storage::plugin_kv_usage,
            plugin_storage::plugin_kv_prune,
            plugin_storage::plugin_kv_clear,
            ai_openai::ai_openai_profiles_list,
            ai_openai::ai_openai_profile_upsert,
            ai_openai::ai_openai_profile_delete,
            ai_openai::ai_openai_profile_test,
            ai_openai::ai_openai_describe,
            ai_openai::ai_openai_chat_stream,
            ai_openai::ai_openai_cancel,
            plugin_storage::usage_journal_append,
            plugin_storage::usage_journal_prune,
            plugin_storage::ai_usage_record_upsert,
            plugin_storage::ai_usage_record_list,
            plugin_storage::plugin_blob_save,
            plugin_storage::plugin_blob_read,
            plugin_storage::recognize_image_text,
            plugin_storage::plugin_blob_save_json,
            plugin_storage::plugin_blob_read_json,
            plugin_storage::plugin_blob_delete,
            plugin_storage::plugin_blob_path,
            plugin_storage::plugin_blob_clear,
            plugin_png_export::plugin_blob_prepare_png_export,
            plugin_png_export::plugin_blob_commit_png_export,
            plugin_png_export::plugin_blob_discard_png_export,
            host_text_export::prepare_host_text_export,
            host_text_export::commit_host_text_export,
            host_text_export::discard_host_text_export,
            host_text_export::register_host_surface_text_export_owner,
            host_text_export::revoke_host_surface_text_export_owner,
            host_text_export::prepare_host_surface_text_export,
            host_text_export::commit_host_surface_text_export,
            host_text_export::discard_host_surface_text_export,
            plugin_packages::install_plugin_dir,
            plugin_packages::install_plugin_zip,
            plugin_packages::install_plugin_zip_url,
            plugin_packages::fetch_github_directory,
            hotkeys::register_double_modifier_hotkey,
            hotkeys::unregister_double_modifier_hotkey,
            system_actions::restore_launcher_input_source,
            launcher_window::show_launcher_window,
            launcher_window::get_launcher_window_resize_session,
            launcher_window::configure_launcher_window,
            macos_panel::set_window_frame_top_left,
            macos_panel::focus_launcher_webview,
            set_tray_locale,
            telemetry::log_launcher_perf_frontend,
            telemetry::launcher_perf_log_file,
            telemetry::open_devtools,
            system_actions::open_system_url,
            launcher_window::hide_launcher_window,
            paste_handoff::begin_paste_attempt,
            paste_handoff::cancel_paste_attempt,
            paste_handoff::get_paste_availability,
            paste_handoff::hide_launcher_and_paste,
            surface_windows::show_quick_editor_window,
            surface_windows::close_quick_editor_window,
            settings_window::show_settings_window,
            settings_window::focus_settings_window,
            settings_window::settings_task_run,
            settings_window::settings_tasks_take,
            settings_window::settings_task_finish,
            surface_windows::show_plugin_surface_window,
            surface_windows::hide_plugin_surface_window,
            surface_windows::keep_plugin_surface_window_open,
            surface_windows::focus_kept_plugin_surface_window,
            plugin_page_windows::plugin_page_window_state,
            plugin_page_windows::prepare_plugin_page_window,
            plugin_page_windows::show_plugin_page_window,
            plugin_page_windows::plugin_page_painted,
            plugin_page_windows::fit_plugin_page_window,
            plugin_page_windows::leave_plugin_page_window,
            plugin_surface_handoff::plugin_surface_draft_instance,
            plugin_surface_handoff::plugin_surface_draft_report,
            plugin_surface_handoff::plugin_surface_handoff_begin,
            plugin_surface_handoff::plugin_surface_handoff_peek,
            plugin_surface_handoff::plugin_surface_handoff_status,
            plugin_surface_handoff::plugin_surface_handoff_finish,
            plugin_surface_handoff::plugin_surface_handoff_cancel,
            macos_panel::current_foreground_app_name,
            macos_panel::current_foreground_app_context,
            app_discovery::discover_installed_apps,
            app_discovery::read_installed_app_icon_url,
            app_discovery::read_installed_app_icon_png,
            app_discovery::cache_installed_app_icons,
            app_discovery::launch_installed_app,
            app_discovery::toggle_installed_app,
            desktop_windows::get_desktop_window_platform,
            desktop_windows::list_desktop_windows,
            desktop_windows::list_desktop_windows_enriched,
            desktop_windows::focus_desktop_window,
            desktop_windows::close_desktop_window,
            foreground_menus::list_foreground_menu_items,
            foreground_menus::press_foreground_menu_item,
            desktop_processes::list_desktop_processes,
            desktop_processes::terminate_desktop_process,
            desktop_bridge::desktop_bridge_status,
            desktop_bridge::list_desktop_bridge_targets,
            desktop_bridge::focus_desktop_bridge_target,
            desktop_bridge::list_desktop_bridge_history,
            desktop_bridge::begin_desktop_bridge_history_import,
            desktop_bridge::desktop_bridge_history_import_status,
            desktop_bridge::list_desktop_bridge_events,
            desktop_bridge::open_desktop_bridge_url,
            desktop_bridge::set_desktop_bridge_source_config,
            system_actions::perform_system_power_action,
            system_actions::check_macos_permissions,
            system_actions::open_system_settings_pane,
            surface_registry::surface_registry_snapshot,
            surface_registry::surface_registry_upsert,
            surface_registry::surface_registry_mark_state,
            surface_registry::surface_registry_remove,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            let _ = &app;
            match event {
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    let _ = show_launcher_window_with_options(
                        app.clone(),
                        "hiven://launcher-open",
                        false,
                    );
                }
                tauri::RunEvent::Exit => {
                    ai_openai::cancel_all_runs();
                    #[cfg(target_os = "macos")]
                    hotkeys::shutdown_double_modifier_hotkey();
                    #[cfg(target_os = "macos")]
                    hotkeys::shutdown_hotkey_log_writer();
                    app_watch::shutdown_installed_apps_watcher();
                    clipboard_watch::shutdown_clipboard_watcher();
                    plugin_storage::shutdown_plugin_kv_db();
                    shutdown_perf_log_writer();
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tray_tests {
    use super::*;

    #[test]
    fn tray_locale_prefers_macos_preferred_language_and_falls_back_to_env() {
        assert!(resolve_desktop_tray_is_zh(Some("zh-Hans-CN"), None, None, None));
        assert!(resolve_desktop_tray_is_zh(
            Some("zh-Hant-TW"),
            None,
            None,
            Some("en_US.UTF-8")
        ));
        assert!(!resolve_desktop_tray_is_zh(
            Some("en-US"),
            None,
            None,
            Some("zh_CN.UTF-8")
        ));

        assert!(resolve_desktop_tray_is_zh(
            None,
            Some("zh_CN.UTF-8"),
            None,
            Some("en_US.UTF-8")
        ));
        assert!(!resolve_desktop_tray_is_zh(
            Some(" "),
            Some("en_US.UTF-8"),
            Some("zh_CN.UTF-8"),
            None
        ));
        assert!(resolve_desktop_tray_is_zh(
            None,
            Some(""),
            Some("zh_TW.UTF-8"),
            None
        ));
        assert!(resolve_desktop_tray_is_zh(None, None, None, Some("zh_CN.UTF-8")));
        assert!(!resolve_desktop_tray_is_zh(None, None, None, None));

        assert_eq!(desktop_tray_text_for_locale(true, "open"), "打开 Hiven");
        assert_eq!(desktop_tray_text_for_locale(true, "quit"), "退出 Hiven");
        assert_eq!(desktop_tray_text_for_locale(false, "open"), "Open Hiven");
        assert_eq!(desktop_tray_text_for_locale(false, "quit"), "Quit Hiven");
    }
}
