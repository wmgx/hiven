//! Desktop process listing (CPU-sorted, protected system-process deny list)
//! and process termination commands.

use crate::ipc_guard::{require_host_window, require_launcher_window};
use crate::telemetry::run_blocking;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::process::Command;

#[derive(Clone, serde::Serialize)]
pub struct DesktopProcess {
    pid: u32,
    name: String,
    /// CPU percent (e.g. 12.3), from `ps -o pcpu`.
    #[serde(rename = "cpuPercent")]
    cpu_percent: f64,
    /// Resident memory in bytes (from `ps -o rss` KB × 1024).
    #[serde(rename = "memoryBytes")]
    memory_bytes: u64,
    /// Installed-app id for `app-icon:` when the process belongs to a .app bundle.
    #[serde(rename = "appId", skip_serializing_if = "Option::is_none")]
    app_id: Option<String>,
}

/// Critical system processes that must never be terminated from the launcher.
const DESKTOP_PROCESS_DENY_NAMES: &[&str] = &[
    "kernel_task",
    "launchd",
    "windowserver",
    "loginwindow",
    "systemuiserver",
    "cfprefsd",
    "opendirectoryd",
    "securityd",
    "coreaudiod",
    "distnoted",
    "notifyd",
    "syslogd",
    "useractivityd",
    "dock",
    "finder",
    "coreservicesd",
    "configd",
    "mds",
    "mds_stores",
    "mdworker",
    "mdworker_shared",
    "spotlight",
    "bluetoothd",
    "airportd",
    "powerd",
    "fseventsd",
    "hidd",
    "trustd",
    "tccd",
    "amfid",
    "syspolicyd",
];

fn process_basename_lower(name: &str) -> String {
    Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(name)
        .to_lowercase()
}

fn is_denied_desktop_process_name(name: &str) -> bool {
    let base = process_basename_lower(name);
    DESKTOP_PROCESS_DENY_NAMES.contains(&base.as_str())
}

/// Snapshot size for kill-mode client-side filter (CPU-sorted). Frontend shows ~40.
const PROCESS_LIST_RETURN_MAX: usize = 500;
/// Resolve app icons only for the top rows after CPU sort.
const PROCESS_LIST_ICON_RESOLVE_MAX: usize = 48;

#[cfg(target_os = "macos")]
fn macos_process_path_for_pid(pid: u32) -> Option<String> {
    crate::macos_ffi::proc_pidpath_string(pid)
}

/// Split the first three whitespace-delimited fields (`pid`, `pcpu`, `rss`)
/// while preserving the exact command string (including consecutive spaces).
fn parse_ps_line(line: &str) -> Option<(u32, f64, u64, String)> {
    let rest = line.trim_start();
    let (pid_str, rest) = rest.split_once(char::is_whitespace)?;
    let pid: u32 = pid_str.parse().ok()?;
    let rest = rest.trim_start();
    let (cpu_str, rest) = rest.split_once(char::is_whitespace)?;
    let rest = rest.trim_start();
    let (rss_str, rest) = rest.split_once(char::is_whitespace)?;
    let cpu_percent: f64 = cpu_str.parse().unwrap_or(0.0);
    let rss_kb: u64 = rss_str.parse().unwrap_or(0);
    let name = rest.trim().to_string();
    if name.is_empty() {
        return None;
    }
    Some((pid, cpu_percent, rss_kb.saturating_mul(1024), name))
}

#[cfg(target_os = "macos")]
fn list_macos_desktop_processes(query: Option<&str>) -> Result<Vec<DesktopProcess>, String> {
    // pid, cpu%, rss(KB), command — enough for kill list UX
    let output = Command::new("ps")
        .args(["-axo", "pid=,pcpu=,rss=,comm="])
        .output()
        .map_err(|e| format!("Failed to list processes: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Failed to list processes".to_string()
        } else {
            stderr
        });
    }
    let needle = query
        .map(|q| q.trim().to_lowercase())
        .filter(|q| !q.is_empty());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut processes = Vec::new();
    for line in stdout.lines() {
        let Some((pid, cpu_percent, memory_bytes, name)) = parse_ps_line(line) else {
            continue;
        };
        if is_denied_desktop_process_name(&name) {
            continue;
        }
        if let Some(ref q) = needle {
            let name_l = name.to_lowercase();
            let base_l = process_basename_lower(&name);
            if !name_l.contains(q.as_str()) && !base_l.contains(q.as_str()) {
                continue;
            }
        }
        // Defer app_id until after sort+cap — never resolve for 900+ system processes.
        processes.push(DesktopProcess {
            pid,
            name,
            cpu_percent,
            memory_bytes,
            app_id: None,
        });
    }
    // Highest CPU first (kill UX: noisy processes on top)
    processes.sort_by(|a, b| {
        b.cpu_percent
            .partial_cmp(&a.cpu_percent)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    if processes.len() > PROCESS_LIST_RETURN_MAX {
        processes.truncate(PROCESS_LIST_RETURN_MAX);
    }
    let icon_n = processes.len().min(PROCESS_LIST_ICON_RESOLVE_MAX);
    for proc in processes.iter_mut().take(icon_n) {
        proc.app_id = crate::desktop_windows::app_id_for_pid(proc.pid);
    }
    Ok(processes)
}

#[tauri::command]
pub async fn list_desktop_processes(
    window: tauri::WebviewWindow,
    query: Option<String>,
) -> Result<Vec<DesktopProcess>, String> {
    require_host_window(&window)?;
    run_blocking(move || list_desktop_processes_blocking(query)).await
}

fn list_desktop_processes_blocking(query: Option<String>) -> Result<Vec<DesktopProcess>, String> {
    let raw = query.as_deref().map(str::trim).filter(|s| !s.is_empty());
    // Empty query: return nothing (normal launcher search must not list processes).
    // Special token "*" = process-mode bare "kill": list all non-denied (frontend only).
    if raw.is_none() {
        return Ok(Vec::new());
    }
    let q = if raw == Some("*") { None } else { raw.map(|s| s.to_string()) };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        list_macos_desktop_processes(q.as_deref())
    })) {
        Ok(result) => result,
        Err(_) => Err("list_desktop_processes panicked".to_string()),
    }
}

#[tauri::command]
pub async fn terminate_desktop_process(
    window: tauri::WebviewWindow,
    pid: u32,
    force: bool,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    run_blocking(move || terminate_desktop_process_blocking(pid, force)).await
}

fn terminate_desktop_process_blocking(pid: u32, force: bool) -> Result<(), String> {
    if pid == 0 {
        return Err("Invalid process id".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        if pid == std::process::id() {
            return Err("Refusing to terminate hiven itself".to_string());
        }
        // Fail closed: resolve live process path via libproc before signalling so system
        // processes can never slip through, with zero subprocess overhead.
        let name = macos_process_path_for_pid(pid).ok_or_else(|| {
            format!("Process {pid} is no longer running or could not be inspected")
        })?;
        if is_denied_desktop_process_name(&name) {
            return Err(format!(
                "Refusing to terminate protected system process: {name}"
            ));
        }
        let pid_t = libc::pid_t::try_from(pid).map_err(|_| format!("Invalid process id: {pid}"))?;
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        let rc = unsafe { libc::kill(pid_t, signal) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        Err(format!("Failed to terminate process {pid}: {err}"))
    }
}

#[cfg(test)]
mod desktop_process_deny_tests {
    use super::*;

    #[test]
    fn deny_list_blocks_critical_system_process_names() {
        assert!(is_denied_desktop_process_name("kernel_task"));
        assert!(is_denied_desktop_process_name("launchd"));
        assert!(is_denied_desktop_process_name("WindowServer"));
        assert!(is_denied_desktop_process_name("loginwindow"));
        assert!(is_denied_desktop_process_name("SystemUIServer"));
        assert!(is_denied_desktop_process_name("cfprefsd"));
        assert!(is_denied_desktop_process_name("opendirectoryd"));
        assert!(is_denied_desktop_process_name("securityd"));
        assert!(is_denied_desktop_process_name("/usr/sbin/WindowServer"));
        assert!(is_denied_desktop_process_name("/sbin/launchd"));
    }

    #[test]
    fn deny_list_allows_ordinary_user_processes() {
        assert!(!is_denied_desktop_process_name("node"));
        assert!(!is_denied_desktop_process_name("Chrome"));
        assert!(!is_denied_desktop_process_name("/Applications/Example.app/Contents/MacOS/Example"));
    }

    #[test]
    fn list_desktop_processes_empty_query_returns_empty() {
        let result = list_desktop_processes_blocking(None).expect("empty query should succeed");
        assert!(result.is_empty());
        let result = list_desktop_processes_blocking(Some("   ".to_string())).expect("blank query should succeed");
        assert!(result.is_empty());
    }

    #[test]
    fn parse_ps_line_preserves_spaces_in_command_path_and_rejects_malformed() {
        let parsed = parse_ps_line("  4219   12.5   81920  /Applications/My   App.app/Contents/MacOS/My  App ")
            .expect("valid ps line should parse");
        assert_eq!(parsed.0, 4219);
        assert!((parsed.1 - 12.5).abs() < 1e-6);
        assert_eq!(parsed.2, 81920 * 1024);
        assert_eq!(parsed.3, "/Applications/My   App.app/Contents/MacOS/My  App");
        assert!(parse_ps_line("").is_none());
        assert!(parse_ps_line("notapid 1.0 100 cmd").is_none());
        assert!(parse_ps_line("123 1.0 100   ").is_none());
    }
}
