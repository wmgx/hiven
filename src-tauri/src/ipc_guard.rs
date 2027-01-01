//! Canonical WebView window identity & plugin-namespace IPC guards.
//!
//! Window hierarchy in Hiven:
//! - `"launcher"` — Global Launcher, Settings, Plugins, and inline Quick Editor.
//! - `"quick-editor"` — Detached Quick Editor window (including its ⌘K command palette).
//! - `"settings"` — Settings kept in their own window (⌘D).
//! - `"plugin-surface:<source>:<plugin_id>:<surface_id>"` — Standalone plugin surface window.
//! - `"toast-hud"` — Passive non-interactive HUD overlay; must never invoke host/plugin IPCs.

pub(crate) fn reject_toast_hud_label(label: &str) -> Result<(), String> {
    if label == "toast-hud" {
        return Err("Command is not allowed from toast-hud window".to_string());
    }
    Ok(())
}

pub(crate) fn reject_toast_hud(window: &tauri::WebviewWindow) -> Result<(), String> {
    reject_toast_hud_label(window.label())
}

pub(crate) fn require_launcher_window_label(label: &str) -> Result<(), String> {
    if label != "launcher" {
        return Err("Command is only allowed from the launcher window".to_string());
    }
    Ok(())
}

pub(crate) fn require_launcher_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_launcher_window_label(window.label())
}

pub(crate) const SETTINGS_WINDOW_LABEL: &str = "settings";

pub(crate) fn require_settings_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != SETTINGS_WINDOW_LABEL {
        return Err("Command is only allowed from the settings window".to_string());
    }
    Ok(())
}

/// Allows host windows (`"launcher"`, `"quick-editor"` and `"settings"`), rejecting `"toast-hud"`
/// and standalone `"plugin-surface:*"` windows.
pub(crate) fn require_host_window_label(label: &str) -> Result<(), String> {
    if matches!(label, "launcher" | "quick-editor" | SETTINGS_WINDOW_LABEL) {
        Ok(())
    } else {
        Err("Command is only allowed from host windows".to_string())
    }
}

pub(crate) fn require_host_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_host_window_label(window.label())
}

/// Parses `"plugin-surface:<source>:<plugin_id>:<surface_id>"`.
pub(crate) fn parse_plugin_surface_label(label: &str) -> Option<(&str, &str, &str)> {
    let rest = label.strip_prefix("plugin-surface:")?;
    let mut parts = rest.split(':');
    let source = parts.next()?;
    let plugin_id = parts.next()?;
    let surface_id = parts.next()?;
    if parts.next().is_some()
        || !matches!(source, "builtin" | "installed" | "dev")
        || plugin_id.is_empty()
        || surface_id.is_empty()
    {
        return None;
    }
    Some((source, plugin_id, surface_id))
}

/// Returns true for every legitimate interactive app surface WebView label
/// (`"launcher"`, `"quick-editor"`, `"settings"`, or a valid `"plugin-surface:<source>:<plugin_id>:<surface_id>"`).
pub(crate) fn is_app_surface_label(label: &str) -> bool {
    matches!(label, "launcher" | "quick-editor" | SETTINGS_WINDOW_LABEL) || parse_plugin_surface_label(label).is_some()
}

pub(crate) fn require_app_surface_window_label(label: &str) -> Result<(), String> {
    if is_app_surface_label(label) {
        Ok(())
    } else {
        Err("Command is only allowed from app surface windows".to_string())
    }
}

pub(crate) fn require_app_surface_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_app_surface_window_label(window.label())
}

/// Allows host windows (`"launcher"`, `"quick-editor"`, `"settings"`) to target any surface label,
/// while standalone `"plugin-surface:*"` windows may only target themselves.
pub(crate) fn require_own_plugin_surface_or_host_label(
    label: &str,
    target_label: &str,
) -> Result<(), String> {
    reject_toast_hud_label(label)?;
    if label.starts_with("plugin-surface:") {
        if parse_plugin_surface_label(label).is_none() {
            return Err("Invalid plugin-surface window identity".to_string());
        }
        if label != target_label {
            return Err("Cross-surface window action denied".to_string());
        }
        return Ok(());
    }
    require_host_window_label(label)
}

pub(crate) fn require_own_plugin_surface_or_host(
    window: &tauri::WebviewWindow,
    target_label: &str,
) -> Result<(), String> {
    require_own_plugin_surface_or_host_label(window.label(), target_label)
}

/// Enforces per-plugin storage namespace isolation for `plugin-surface:*` windows.
/// Host windows (`launcher`, `quick-editor`) retain host-level access; unknown
/// window labels and `toast-hud` are rejected.
pub(crate) fn require_plugin_namespace_access_label(
    label: &str,
    source: &str,
    plugin_id: &str,
) -> Result<(), String> {
    reject_toast_hud_label(label)?;
    if label.starts_with("plugin-surface:") {
        let Some((win_source, win_plugin_id, _)) = parse_plugin_surface_label(label) else {
            return Err("Invalid plugin-surface window identity".to_string());
        };
        if win_source != source || win_plugin_id != plugin_id {
            return Err("Cross-plugin storage access denied".to_string());
        }
        return Ok(());
    }
    require_host_window_label(label)
}

pub(crate) fn require_plugin_namespace_access(
    window: &tauri::WebviewWindow,
    source: &str,
    plugin_id: &str,
) -> Result<(), String> {
    require_plugin_namespace_access_label(window.label(), source, plugin_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_toast_hud_label_blocks_only_toast_hud() {
        assert!(reject_toast_hud_label("toast-hud").is_err());
        assert!(reject_toast_hud_label("launcher").is_ok());
        assert!(reject_toast_hud_label("quick-editor").is_ok());
        assert!(reject_toast_hud_label("plugin-surface:builtin:csv:main").is_ok());
    }

    #[test]
    fn host_and_launcher_window_guards_reject_plugin_surfaces_and_hud() {
        assert!(require_launcher_window_label("launcher").is_ok());
        assert!(require_launcher_window_label("quick-editor").is_err());
        assert!(require_launcher_window_label("settings").is_err());
        assert!(require_host_window_label("settings").is_ok());
        assert!(require_launcher_window_label("toast-hud").is_err());
        assert!(require_launcher_window_label("plugin-surface:builtin:csv:main").is_err());

        assert!(require_host_window_label("launcher").is_ok());
        assert!(require_host_window_label("quick-editor").is_ok());
        assert!(require_host_window_label("toast-hud").is_err());
        assert!(require_host_window_label("plugin-surface:builtin:csv:main").is_err());
        assert!(require_host_window_label("plugin-surface:installed:untrusted:main").is_err());
        assert!(require_host_window_label("unknown-window").is_err());
    }

    #[test]
    fn plugin_namespace_guard_isolates_plugin_surfaces_and_allows_host_windows() {
        assert!(require_plugin_namespace_access_label("launcher", "builtin", "clipboard-history").is_ok());
        assert!(require_plugin_namespace_access_label("quick-editor", "installed", "custom").is_ok());
        assert!(require_plugin_namespace_access_label("plugin-surface:builtin:csv:main", "builtin", "csv").is_ok());
        assert!(require_plugin_namespace_access_label("plugin-surface:builtin:csv:main", "builtin", "clipboard-history").is_err());
        assert!(require_plugin_namespace_access_label("plugin-surface:installed:foo:main", "builtin", "foo").is_err());
        assert!(require_plugin_namespace_access_label("plugin-surface:invalid", "builtin", "csv").is_err());
        assert!(require_plugin_namespace_access_label("toast-hud", "builtin", "csv").is_err());
        assert!(require_plugin_namespace_access_label("unknown-window", "builtin", "csv").is_err());
    }

    #[test]
    fn app_surface_guard_accepts_only_active_window_kinds() {
        assert!(is_app_surface_label("launcher"));
        assert!(is_app_surface_label("quick-editor"));
        assert!(is_app_surface_label("plugin-surface:builtin:csv:main"));
        assert!(is_app_surface_label("plugin-surface:installed:demo:panel"));
        assert!(is_app_surface_label("plugin-surface:dev:demo:panel"));

        assert!(!is_app_surface_label("toast-hud"));
        assert!(!is_app_surface_label("main"));
        assert!(!is_app_surface_label("editor:1"));
        assert!(!is_app_surface_label("plugin-surface:bad:csv:main"));
        assert!(!is_app_surface_label("unknown"));
        assert!(require_app_surface_window_label("launcher").is_ok());
        assert!(require_app_surface_window_label("toast-hud").is_err());
    }

    #[test]
    fn own_plugin_surface_or_host_blocks_cross_surface_mutations() {
        let csv = "plugin-surface:builtin:csv:main";
        let diff = "plugin-surface:builtin:text-diff:main";
        assert!(require_own_plugin_surface_or_host_label("launcher", csv).is_ok());
        assert!(require_own_plugin_surface_or_host_label("quick-editor", diff).is_ok());
        assert!(require_own_plugin_surface_or_host_label(csv, csv).is_ok());
        assert!(require_own_plugin_surface_or_host_label(csv, diff).is_err());
        assert!(require_own_plugin_surface_or_host_label(csv, "launcher").is_err());
        assert!(require_own_plugin_surface_or_host_label(
            "plugin-surface:bad:csv:main",
            "plugin-surface:bad:csv:main"
        )
        .is_err());
        assert!(require_own_plugin_surface_or_host_label("toast-hud", csv).is_err());
    }
}
