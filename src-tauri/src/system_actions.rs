//! OS-level actions: validated URL opening, system power actions (restart,
//! shutdown, lock screen), and macOS Carbon TIS input source switching/restore.

use crate::ipc_guard::{reject_toast_hud, require_host_window, require_launcher_window};
use crate::telemetry::run_blocking;
#[cfg(target_os = "macos")]
use std::ffi::CString;
#[cfg(target_os = "macos")]
use std::os::raw::{c_int, c_void};
#[cfg(target_os = "macos")]
use std::path::Path;
use std::process::Command;
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
use std::thread;

#[cfg(target_os = "macos")]
static PREVIOUS_LAUNCHER_INPUT_SOURCE_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();

pub(crate) fn validate_open_system_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    if url.is_empty() {
        return Err("url must not be empty".into());
    }
    // Host filters schemes; here block empty / flag-like / dangerous schemes / whitespace / control chars.
    if url.starts_with('-') {
        return Err("url must not look like a CLI flag".into());
    }
    if url.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("url contains invalid characters".into());
    }
    let Some((scheme_raw, _rest)) = url.split_once(':') else {
        return Err(format!("expected scheme:// URL, got: {url}"));
    };
    let mut scheme_chars = scheme_raw.chars();
    let valid_scheme = scheme_chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme_chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid_scheme {
        return Err(format!("invalid URL scheme: {scheme_raw}"));
    }
    let scheme = scheme_raw.to_ascii_lowercase();
    if matches!(
        scheme.as_str(),
        "file" | "javascript" | "vbscript" | "data" | "blob" | "about" | "filesystem" | "view-source"
    ) {
        return Err(format!("{scheme}:// URLs are not allowed"));
    }
    if !url.contains("://") && !matches!(scheme.as_str(), "mailto" | "tel") {
        return Err(format!("expected scheme:// URL, got: {url}"));
    }
    Ok(url.to_string())
}

fn open_system_url_blocking(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .arg(url)
            .status()
            .map_err(|e| format!("failed to open url: {e}"))?;
        return if status.success() {
            Ok(())
        } else {
            Err(format!("open exited with {status}"))
        };
    }

    #[allow(unreachable_code)]
    Err("open_system_url unsupported on this platform".into())
}

/// Open a URL with the OS default handler (no plugin-shell scope).
///
/// Product allowlist lives in host JS (`urlSchemeRegistry` + plugin register).
/// This command is intentionally product-agnostic: no app hardcoding.
/// Plugins that need special delivery (e.g. `open -a Example.app`) do it via shell.run.
#[tauri::command]
pub async fn open_system_url(window: tauri::WebviewWindow, url: String) -> Result<(), String> {
    reject_toast_hud(&window)?;
    let validated = validate_open_system_url(&url)?;
    run_blocking(move || open_system_url_blocking(&validated)).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SystemPowerAction {
    Restart,
    Shutdown,
    LockScreen,
}

/// Spawns a fire-and-forget child and reaps it on a helper thread so it never lingers as a zombie.
pub(crate) fn spawn_and_reap(command: &mut Command) -> std::io::Result<()> {
    let mut child = command.spawn()?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn spawn_system_command(program: &str, args: &[&str]) -> Result<(), String> {
    spawn_and_reap(Command::new(program).args(args)).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn previous_launcher_input_source_id() -> &'static Mutex<Option<String>> {
    PREVIOUS_LAUNCHER_INPUT_SOURCE_ID.get_or_init(|| Mutex::new(None))
}

const PREFERRED_ENGLISH_INPUT_SOURCE_IDS: &[&str] = &[
    "com.apple.keylayout.ABC",
    "com.apple.keylayout.US",
    "com.apple.keylayout.British",
];

fn is_preferred_english_input_source(source_id: Option<&str>) -> bool {
    source_id.is_some_and(|id| PREFERRED_ENGLISH_INPUT_SOURCE_IDS.contains(&id))
}

fn english_input_source_candidates(
    enabled_ids: &[String],
    ascii_capable_fallback: Option<&str>,
) -> Vec<String> {
    let mut candidates = Vec::new();
    for preferred in PREFERRED_ENGLISH_INPUT_SOURCE_IDS {
        if enabled_ids.iter().any(|id| id == preferred) {
            candidates.push((*preferred).to_string());
        }
    }
    if let Some(fallback) = ascii_capable_fallback
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        if !candidates.iter().any(|id| id == fallback) {
            candidates.push(fallback.to_string());
        }
    }
    candidates
}

fn next_previous_input_source_to_store(
    existing_stored: Option<&str>,
    previous: Option<&str>,
    target: &str,
) -> Option<String> {
    if existing_stored.is_some() {
        return None;
    }
    previous
        .filter(|id| !id.is_empty() && *id != target)
        .map(str::to_string)
}

#[cfg(target_os = "macos")]
unsafe fn tis_input_source_id(source: *const c_void) -> Option<String> {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        static kTISPropertyInputSourceID: CFStringRef;
        fn TISGetInputSourceProperty(
            input_source: *const c_void,
            property_key: CFStringRef,
        ) -> *const c_void;
    }

    if source.is_null() {
        return None;
    }
    let property = TISGetInputSourceProperty(source, kTISPropertyInputSourceID);
    if property.is_null() {
        return None;
    }
    let source_id = CFString::wrap_under_get_rule(property as CFStringRef).to_string();
    (!source_id.is_empty()).then_some(source_id)
}

#[cfg(target_os = "macos")]
fn current_keyboard_input_source_id() -> Option<String> {
    use core_foundation::base::{CFType, TCFType};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn TISCopyCurrentKeyboardInputSource() -> *const c_void;
    }

    unsafe {
        let source = TISCopyCurrentKeyboardInputSource();
        if source.is_null() {
            return None;
        }
        let _source_owner =
            CFType::wrap_under_create_rule(source as core_foundation::base::CFTypeRef);
        tis_input_source_id(source)
    }
}

#[cfg(target_os = "macos")]
fn current_ascii_capable_input_source_id() -> Option<String> {
    use core_foundation::base::{CFType, TCFType};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn TISCopyCurrentASCIICapableKeyboardInputSource() -> *const c_void;
    }

    unsafe {
        let source = TISCopyCurrentASCIICapableKeyboardInputSource();
        if source.is_null() {
            return None;
        }
        let _source_owner =
            CFType::wrap_under_create_rule(source as core_foundation::base::CFTypeRef);
        tis_input_source_id(source)
    }
}

#[cfg(target_os = "macos")]
fn enabled_keyboard_input_source_ids() -> Vec<String> {
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFTypeRef, TCFType};
    use core_foundation::dictionary::CFDictionaryRef;

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn TISCreateInputSourceList(
            properties: CFDictionaryRef,
            include_all_installed: bool,
        ) -> CFArrayRef;
    }

    let list_ref = unsafe { TISCreateInputSourceList(std::ptr::null(), false) };
    if list_ref.is_null() {
        return Vec::new();
    }
    let list = unsafe { CFArray::<CFTypeRef>::wrap_under_create_rule(list_ref) };
    let mut ids = Vec::with_capacity(list.len() as usize);
    for index in 0..list.len() {
        if let Some(input_source) = list.get(index) {
            if let Some(id) = unsafe { tis_input_source_id(*input_source as *const c_void) } {
                ids.push(id);
            }
        }
    }
    ids
}

#[cfg(target_os = "macos")]
fn select_keyboard_input_source_by_id(source_id: &str) -> Result<(), String> {
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFTypeRef, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        static kTISPropertyInputSourceID: CFStringRef;
        fn TISCreateInputSourceList(
            properties: CFDictionaryRef,
            include_all_installed: bool,
        ) -> CFArrayRef;
        fn TISSelectInputSource(input_source: *const c_void) -> c_int;
    }

    let source_id = CFString::new(source_id);
    let key = unsafe { CFString::wrap_under_get_rule(kTISPropertyInputSourceID) };
    let properties = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), source_id.as_CFType())]);
    // Query enabled input sources only (include_all_installed = false).
    let list_ref = unsafe { TISCreateInputSourceList(properties.as_concrete_TypeRef(), false) };
    if list_ref.is_null() {
        return Err("Unable to query enabled macOS input sources".to_string());
    }

    let list = unsafe { CFArray::<CFTypeRef>::wrap_under_create_rule(list_ref) };
    let Some(input_source) = list.get(0) else {
        return Err(format!(
            "macOS input source is not enabled: {}",
            source_id
        ));
    };
    let status = unsafe { TISSelectInputSource(*input_source as *const c_void) };
    if status == 0 {
        Ok(())
    } else {
        Err(format!(
            "TISSelectInputSource failed with status {}",
            status
        ))
    }
}

#[cfg(target_os = "macos")]
fn select_current_ascii_capable_input_source() -> Result<(), String> {
    use core_foundation::base::{CFType, TCFType};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn TISCopyCurrentASCIICapableKeyboardInputSource() -> *const c_void;
        fn TISSelectInputSource(input_source: *const c_void) -> c_int;
    }

    unsafe {
        let source = TISCopyCurrentASCIICapableKeyboardInputSource();
        if source.is_null() {
            return Err("No ASCII-capable macOS input source available".to_string());
        }
        let _source_owner =
            CFType::wrap_under_create_rule(source as core_foundation::base::CFTypeRef);
        let status = TISSelectInputSource(source);
        if status == 0 {
            Ok(())
        } else {
            Err(format!(
                "TISSelectInputSource(ASCII fallback) failed with status {}",
                status
            ))
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn switch_to_default_english_input_source() -> Result<(), String> {
    let previous = current_keyboard_input_source_id();
    // Fast-path: already on an English keyboard layout; avoid enumerating all
    // enabled TIS input sources on every launcher hotkey open.
    if is_preferred_english_input_source(previous.as_deref()) {
        return Ok(());
    }
    let enabled_ids = enabled_keyboard_input_source_ids();
    let ascii_fallback_id = current_ascii_capable_input_source_id();
    let candidates = english_input_source_candidates(&enabled_ids, ascii_fallback_id.as_deref());
    if candidates.is_empty() {
        return Err("No enabled English or ASCII macOS input source available".to_string());
    }

    let mut last_error = None;
    for candidate in &candidates {
        // Already on the target English input source: skip switching and recording.
        if previous.as_deref() == Some(candidate.as_str()) {
            return Ok(());
        }
        let switched = select_keyboard_input_source_by_id(candidate).or_else(|err| {
            if ascii_fallback_id.as_deref() == Some(candidate.as_str()) {
                select_current_ascii_capable_input_source()
            } else {
                Err(err)
            }
        });
        match switched {
            Ok(()) => {
                if let Ok(mut stored) = previous_launcher_input_source_id().lock() {
                    if let Some(to_store) = next_previous_input_source_to_store(
                        stored.as_deref(),
                        previous.as_deref(),
                        candidate,
                    ) {
                        *stored = Some(to_store);
                    }
                }
                return Ok(());
            }
            Err(err) => {
                last_error = Some(err);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        "Unable to switch to an enabled English or ASCII macOS input source".to_string()
    }))
}

#[cfg(target_os = "macos")]
pub(crate) fn restore_launcher_previous_input_source() -> Result<(), String> {
    let previous = previous_launcher_input_source_id()
        .lock()
        .map_err(|_| "launcher input source lock poisoned".to_string())?
        .take();
    if let Some(source_id) = previous {
        select_keyboard_input_source_by_id(&source_id)
    } else {
        Ok(())
    }
}

#[tauri::command]
pub async fn restore_launcher_input_source(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    reject_toast_hud(&window)?;
    run_launcher_input_source_on_main_thread(app, restore_launcher_previous_input_source).await
}

#[cfg(target_os = "macos")]
async fn run_launcher_input_source_on_main_thread(
    app: tauri::AppHandle,
    operation: fn() -> Result<(), String>,
) -> Result<(), String> {
    if objc2::MainThreadMarker::new().is_some() {
        return operation();
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = crate::telemetry::catch_objc_exception("input-source", operation)
            .and_then(|inner| inner);
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await
        .unwrap_or_else(|_| Err("launcher input source operation did not complete".to_string()))
}

#[cfg(target_os = "macos")]
fn macos_lock_screen_immediate() -> Result<(), String> {
    type SacLockScreenImmediate = unsafe extern "C" fn();

    let path = CString::new("/System/Library/PrivateFrameworks/login.framework/login")
        .map_err(|e| e.to_string())?;
    let symbol = CString::new("SACLockScreenImmediate").map_err(|e| e.to_string())?;
    unsafe {
        let handle = libc::dlopen(path.as_ptr(), libc::RTLD_LAZY);
        if handle.is_null() {
            return Err("login.framework is not available".to_string());
        }
        let function = libc::dlsym(handle, symbol.as_ptr());
        if function.is_null() {
            let _ = libc::dlclose(handle);
            return Err("SACLockScreenImmediate is not available".to_string());
        }
        let lock_screen: SacLockScreenImmediate = std::mem::transmute(function);
        lock_screen();
        let _ = libc::dlclose(handle);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_send_lock_screen_shortcut() -> Result<(), String> {
    use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

    if !crate::ax_is_trusted(false) {
        return Err("Accessibility permission not granted for Lock Screen shortcut".into());
    }

    const KEY_Q: u16 = 12;
    let src = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| "Failed to create event source")?;
    let dn = CGEvent::new_keyboard_event(src.clone(), KEY_Q, true)
        .map_err(|_| "Failed to create key down event")?;
    let up = CGEvent::new_keyboard_event(src, KEY_Q, false)
        .map_err(|_| "Failed to create key up event")?;
    let flags = CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagControl;
    dn.set_flags(flags);
    up.set_flags(flags);
    dn.post(CGEventTapLocation::HID);
    up.post(CGEventTapLocation::HID);
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_lock_screen() -> Result<(), String> {
    if macos_lock_screen_immediate().is_ok() {
        return Ok(());
    }

    for path in [
        "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession",
        "/System/Library/CoreServices/CGSession",
    ] {
        if Path::new(path).exists() && spawn_system_command(path, &["-suspend"]).is_ok() {
            return Ok(());
        }
    }
    macos_send_lock_screen_shortcut()
}

#[cfg(target_os = "macos")]
fn run_macos_system_events_script(script: &str) -> Result<(), String> {
    let output = Command::new("osascript")
        .args(["-e", script])
        .output()
        .map_err(|e| format!("Failed to invoke osascript: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if stderr.contains("-1743") || stderr.to_ascii_lowercase().contains("not authorized") {
        return Err("automation-permission-denied".to_string());
    }
    Err(format!(
        "System Events script failed: {}",
        stderr.trim()
    ))
}

#[cfg(target_os = "macos")]
fn perform_platform_system_power_action(action: SystemPowerAction) -> Result<(), String> {
    match action {
        SystemPowerAction::Restart => {
            run_macos_system_events_script(r#"tell application "System Events" to restart"#)
        }
        SystemPowerAction::Shutdown => {
            run_macos_system_events_script(r#"tell application "System Events" to shut down"#)
        }
        SystemPowerAction::LockScreen => macos_lock_screen(),
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionsSnapshot {
    pub accessibility: &'static str,
    pub screen_recording: &'static str,
    pub automation: &'static str,
}

#[cfg(target_os = "macos")]
fn screen_recording_preflight_granted() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    unsafe { CGPreflightScreenCaptureAccess() }
}

fn system_settings_pane_url(pane: &str) -> Option<&'static str> {
    match pane {
        "accessibility" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "screen-recording" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        "automation" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation")
        }
        "full-disk-access" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        }
        _ => None,
    }
}

/// Three-state system permission check (`granted` | `missing` | `unknown`).
/// Permissions without a public preflight API honestly report `unknown`.
#[tauri::command]
pub async fn check_macos_permissions(
    window: tauri::WebviewWindow,
) -> Result<MacosPermissionsSnapshot, String> {
    require_launcher_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        run_blocking(|| {
            Ok(MacosPermissionsSnapshot {
                accessibility: if crate::ax_is_trusted(false) {
                    "granted"
                } else {
                    "missing"
                },
                screen_recording: if screen_recording_preflight_granted() {
                    "granted"
                } else {
                    "missing"
                },
                automation: "unknown",
            })
        })
        .await
    }
}

/// Semantic deep-link to a macOS System Settings privacy pane (host-only, allowlisted).
#[tauri::command]
pub async fn open_system_settings_pane(
    window: tauri::WebviewWindow,
    pane: String,
) -> Result<(), String> {
    require_host_window(&window)?;
    let url = system_settings_pane_url(&pane)
        .ok_or_else(|| format!("Unsupported System Settings pane: {pane}"))?;
    #[cfg(target_os = "macos")]
    {
        let prompt_ax = pane == "accessibility";
        run_blocking(move || {
            if prompt_ax {
                let _ = crate::ax_is_trusted(true);
            }
            let status = Command::new("open").arg(url).status();
            if status.is_ok_and(|s| s.success()) {
                return Ok(());
            }
            // Fallback to opening System Settings root app if the deep-link fails on an OS update.
            spawn_system_command("open", &["/System/Applications/System Settings.app"])
        })
        .await
    }
}

#[tauri::command]
pub async fn perform_system_power_action(
    window: tauri::WebviewWindow,
    action: SystemPowerAction,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || perform_platform_system_power_action(action)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_system_url_rejects_file_scheme_and_control_chars() {
        assert!(validate_open_system_url("https://example.com/a?b=1&c=2").is_ok());
        assert!(validate_open_system_url("mailto:test@example.com").is_ok());
        assert!(validate_open_system_url("demo-chat://applink.example/open").is_ok());
        assert!(validate_open_system_url("file:///etc/passwd").is_err());
        assert!(validate_open_system_url("FILE:///Users/test/a.txt").is_err());
        assert!(validate_open_system_url("file:/etc/passwd").is_err());
        assert!(validate_open_system_url("javascript:alert(1)").is_err());
        assert!(validate_open_system_url("data:text/html,<script>alert(1)</script>").is_err());
        assert!(validate_open_system_url("https://example.com/with space").is_err());
        assert!(validate_open_system_url("https://example.com/\x07bell").is_err());
        assert!(validate_open_system_url("https://example.com/\nline").is_err());
        assert!(validate_open_system_url("-a Safari").is_err());
    }

    #[test]
    fn english_input_source_fallback_chain_and_previous_recording() {
        let enabled_all: Vec<String> = vec![
            "com.apple.inputmethod.SCIM.ITABC".into(),
            "com.apple.keylayout.British".into(),
            "com.apple.keylayout.US".into(),
            "com.apple.keylayout.ABC".into(),
        ];
        assert_eq!(
            english_input_source_candidates(&enabled_all, Some("com.apple.keylayout.US")),
            vec![
                "com.apple.keylayout.ABC",
                "com.apple.keylayout.US",
                "com.apple.keylayout.British",
            ]
        );

        let enabled_us_only: Vec<String> = vec![
            "com.apple.inputmethod.SCIM.ITABC".into(),
            "com.apple.keylayout.US".into(),
        ];
        assert_eq!(
            english_input_source_candidates(&enabled_us_only, Some("com.apple.keylayout.Dvorak")),
            vec!["com.apple.keylayout.US", "com.apple.keylayout.Dvorak"]
        );

        let enabled_british_only: Vec<String> = vec!["com.apple.keylayout.British".into()];
        assert_eq!(
            english_input_source_candidates(&enabled_british_only, None),
            vec!["com.apple.keylayout.British"]
        );

        let enabled_custom_only: Vec<String> = vec!["com.apple.inputmethod.SCIM.ITABC".into()];
        assert_eq!(
            english_input_source_candidates(&enabled_custom_only, Some("com.apple.keylayout.Colemak")),
            vec!["com.apple.keylayout.Colemak"]
        );
        assert!(english_input_source_candidates(&enabled_custom_only, Some("   ")).is_empty());

        // Only record previous IME when switching away from a different input source
        // and no earlier previous input source is already saved.
        assert_eq!(
            next_previous_input_source_to_store(
                None,
                Some("com.apple.inputmethod.SCIM.ITABC"),
                "com.apple.keylayout.ABC",
            ),
            Some("com.apple.inputmethod.SCIM.ITABC".to_string())
        );
        assert_eq!(
            next_previous_input_source_to_store(
                None,
                Some("com.apple.keylayout.ABC"),
                "com.apple.keylayout.ABC",
            ),
            None
        );
        assert_eq!(
            next_previous_input_source_to_store(
                Some("com.apple.inputmethod.SCIM.ITABC"),
                Some("com.apple.keylayout.US"),
                "com.apple.keylayout.ABC",
            ),
            None
        );

        assert!(is_preferred_english_input_source(Some("com.apple.keylayout.ABC")));
        assert!(is_preferred_english_input_source(Some("com.apple.keylayout.US")));
        assert!(is_preferred_english_input_source(Some("com.apple.keylayout.British")));
        assert!(!is_preferred_english_input_source(Some("com.apple.inputmethod.SCIM.ITABC")));
        assert!(!is_preferred_english_input_source(None));
    }
}
