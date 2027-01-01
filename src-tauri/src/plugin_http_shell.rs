//! Configuration directory resolution & legacy migration, bounded plugin shell
//! execution, and SSRF-hardened bounded HTTP client / fetch commands.

use crate::ipc_guard::{
    parse_plugin_surface_label, reject_toast_hud, reject_toast_hud_label,
    require_host_window_label,
};
use crate::telemetry::{log_launcher_perf, run_blocking};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(test)]
thread_local! {
    static TEST_HOME_OVERRIDE: std::cell::RefCell<Option<PathBuf>> = const {
        std::cell::RefCell::new(None)
    };
}

#[cfg(test)]
pub(crate) fn replace_test_home_override(next: Option<PathBuf>) -> Option<PathBuf> {
    TEST_HOME_OVERRIDE.with(|value| value.replace(next))
}

pub(crate) fn dirs_next_home() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(home) = TEST_HOME_OVERRIDE.with(|value| value.borrow().clone()) {
        return Some(home);
    }

    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub(crate) fn expand_path(path: &str) -> PathBuf {
    if path.starts_with("~/") || path.starts_with("~\\") {
        if let Some(home) = dirs_next_home() {
            return home.join(&path[2..]);
        }
    }
    PathBuf::from(path)
}

/// 配置根目录: ~/.local/hiven
pub(crate) fn config_dir() -> Result<PathBuf, String> {
    dirs_next_home()
        .map(|h| h.join(".local").join("hiven"))
        .ok_or_else(|| "Cannot resolve home directory".to_string())
}

#[tauri::command]
pub fn get_config_dir(window: tauri::WebviewWindow) -> Result<String, String> {
    reject_toast_hud(&window)?;
    config_dir().map(|p| p.to_string_lossy().to_string())
}

pub(crate) fn init_config_dir_blocking() -> Result<String, String> {
    let base = config_dir()?;
    let scripts_dir = base.join("scripts");
    let builtin_dir = scripts_dir.join("builtin");
    let plugins_dir = base.join("plugins");
    let app_icon_cache_dir = base.join("cache").join("app-icons");
    let plugin_builtin_dir = plugins_dir.join("builtin");
    let plugin_installed_dir = plugins_dir.join("installed");
    let plugin_dev_dir = plugins_dir.join("dev");
    fs::create_dir_all(&builtin_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&plugin_builtin_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&plugin_installed_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&plugin_dev_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&app_icon_cache_dir).map_err(|e| e.to_string())?;
    Ok(base.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn init_config_dir(window: tauri::WebviewWindow) -> Result<String, String> {
    reject_toast_hud(&window)?;
    run_blocking(init_config_dir_blocking).await
}

#[tauri::command]
pub async fn read_text_material_file(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    path: String,
) -> Result<String, String> {
    crate::ipc_guard::require_host_window(&window)?;
    let app_config_dir = app.path().app_config_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        crate::text_material::read_text_file_with_config(
            Path::new(&path),
            app_config_dir.as_deref(),
        )
    })
    .await
    .map_err(|_| "read_failed".to_owned())?
}

#[derive(serde::Deserialize)]
pub struct ProxyHttpRequest {
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
    /// "text" (default) or "binary" — binary returns bodyBytes (no UTF-8 corruption for images).
    #[serde(rename = "responseType")]
    response_type: Option<String>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
}

#[derive(serde::Serialize)]
pub struct ProxyHttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
    /// Present when responseType is "binary".
    #[serde(rename = "bodyBytes", skip_serializing_if = "Option::is_none")]
    body_bytes: Option<Vec<u8>>,
}

#[derive(serde::Deserialize)]
pub struct PluginShellRunRequest {
    command: String,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
    #[serde(rename = "maxOutputBytes")]
    max_output_bytes: Option<u64>,
    #[serde(rename = "shellProgram")]
    shell_program: Option<String>,
    #[serde(rename = "shellArgs")]
    shell_args: Option<Vec<String>>,
}

#[derive(serde::Serialize)]
pub struct PluginShellRunResult {
    stdout: String,
    stderr: String,
    #[serde(rename = "exitCode")]
    exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal: Option<String>,
    #[serde(rename = "timedOut")]
    timed_out: bool,
    #[serde(rename = "durationMs")]
    duration_ms: u64,
    #[serde(rename = "stdoutBytes")]
    stdout_bytes: usize,
    #[serde(rename = "stderrBytes")]
    stderr_bytes: usize,
}

fn default_shell_program() -> String {
    {
        std::env::var("SHELL").unwrap_or_else(|_| {
            if Path::new("/bin/zsh").exists() {
                "/bin/zsh".to_string()
            } else {
                "/bin/sh".to_string()
            }
        })
    }
}

fn default_shell_args() -> Vec<String> {
    {
        vec!["-lc".to_string()]
    }
}

pub(crate) fn read_limited_output(reader: Option<impl Read>, max_bytes: usize) -> (Vec<u8>, usize) {
    let Some(mut reader) = reader else {
        return (Vec::new(), 0);
    };
    let mut buf = Vec::new();
    let mut total = 0usize;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                total = total.saturating_add(n);
                if buf.len() < max_bytes {
                    let take = (max_bytes - buf.len()).min(n);
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
            Err(_) => break,
        }
    }
    (buf, total)
}

/// Kill shell process tree. On Unix, prefer process-group kill (negative pid).
fn kill_shell_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        // Negative pid = process group. SIGKILL entire tree (shell + CLI).
        unsafe {
            let _ = libc::kill(-pid, libc::SIGKILL);
        }
        let _ = child.kill();
    }
}

const PLUGIN_SHELL_DEFAULT_TIMEOUT_MS: u64 = 10_000;
const PLUGIN_SHELL_MIN_TIMEOUT_MS: u64 = 100;
const PLUGIN_SHELL_MAX_TIMEOUT_MS: u64 = 60_000;
const PLUGIN_SHELL_DEFAULT_MAX_OUTPUT_BYTES: usize = 512_000;
const PLUGIN_SHELL_MIN_OUTPUT_BYTES: usize = 1024;
const PLUGIN_SHELL_MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

fn bounded_plugin_shell_timeout_ms(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .filter(|value| *value > 0)
        .unwrap_or(PLUGIN_SHELL_DEFAULT_TIMEOUT_MS)
        .clamp(PLUGIN_SHELL_MIN_TIMEOUT_MS, PLUGIN_SHELL_MAX_TIMEOUT_MS)
}

fn bounded_plugin_shell_max_output_bytes(max_output_bytes: Option<u64>) -> usize {
    let raw = max_output_bytes
        .filter(|value| *value > 0)
        .unwrap_or(PLUGIN_SHELL_DEFAULT_MAX_OUTPUT_BYTES as u64);
    raw.clamp(
        PLUGIN_SHELL_MIN_OUTPUT_BYTES as u64,
        PLUGIN_SHELL_MAX_OUTPUT_BYTES as u64,
    ) as usize
}

fn is_blocked_shell_env_key(key: &str) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    upper.is_empty()
        || upper.starts_with("DYLD_")
        || upper.starts_with("LD_")
        || matches!(
            upper.as_str(),
            "BASH_ENV"
                | "ENV"
                | "IFS"
                | "ZDOTDIR"
                | "PATH"
                | "CDPATH"
                | "GLOBIGNORE"
                | "NODE_OPTIONS"
                | "PYTHONSTARTUP"
                | "PYTHONPATH"
                | "PERL5OPT"
                | "PERL5LIB"
                | "RUBYOPT"
                | "RUBYLIB"
                | "JAVA_TOOL_OPTIONS"
        )
}

fn require_plugin_permission_for_label(label: &str, permission: &str) -> Result<(), String> {
    reject_toast_hud_label(label)?;
    if label.starts_with("plugin-surface:") {
        let Some((source, plugin_id, _)) = parse_plugin_surface_label(label) else {
            return Err("Invalid plugin-surface window identity".to_string());
        };
        let declared = crate::plugin_packages::plugin_manifest_declares_permission(
            source,
            plugin_id,
            permission,
        )?;
        if !declared {
            return Err(format!("Plugin does not declare {permission} permission"));
        }
        return Ok(());
    }
    require_host_window_label(label)
}

fn require_shell_run_access_label(label: &str) -> Result<(), String> {
    require_plugin_permission_for_label(label, "shell.run")
}

/// Blocking implementation. Must not run on the async runtime / UI thread —
/// a multi-second CLI call would freeze the launcher webview.
fn plugin_shell_run_blocking(request: PluginShellRunRequest) -> Result<PluginShellRunResult, String> {
    if request.command.trim().is_empty() {
        return Err("Shell command must not be empty".to_string());
    }
    if let Some(env) = request.env.as_ref() {
        for key in env.keys() {
            if is_blocked_shell_env_key(key) {
                return Err(format!("Blocked shell environment variable: {}", key));
            }
        }
    }

    let timeout_ms = bounded_plugin_shell_timeout_ms(request.timeout_ms);
    let max_output_bytes = bounded_plugin_shell_max_output_bytes(request.max_output_bytes);

    let program = request
        .shell_program
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(default_shell_program);
    let mut args = request
        .shell_args
        .filter(|value| !value.is_empty())
        .unwrap_or_else(default_shell_args);
    args.push(request.command);

    let mut cmd = Command::new(&program);
    cmd.args(&args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    // Put shell + descendants in their own process group so timeout can kill the
    // whole tree (zsh -lc → CLI). Without this, kill(child) leaves CLI running
    // and try_wait/wait can hang well past timeout_ms (seen 12–19s on 8s budgets).
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                // SAFETY: setpgid(0,0) in the child is standard process-group isolation.
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    if let Some(cwd) = request.cwd.as_ref() {
        let cwd_path = Path::new(cwd);
        if !cwd_path.exists() {
            return Err(format!("Shell cwd does not exist: {}", cwd));
        }
        cmd.current_dir(cwd_path);
    }

    if let Some(env) = request.env {
        for (key, value) in env {
            cmd.env(key, value);
        }
    }

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn shell `{}`: {}", program, e))?;

    let stdout_reader = child.stdout.take();
    let stderr_reader = child.stderr.take();
    let max_out = max_output_bytes;
    let stdout_thread = thread::spawn(move || read_limited_output(stdout_reader, max_out));
    let stderr_thread = thread::spawn(move || read_limited_output(stderr_reader, max_out));

    let timeout = Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    kill_shell_process_tree(&mut child);
                    // Bounded wait after kill so we never hang past timeout + grace.
                    let kill_deadline = Instant::now() + Duration::from_millis(800);
                    break loop {
                        match child.try_wait() {
                            Ok(Some(status)) => break status,
                            Ok(None) if Instant::now() < kill_deadline => {
                                thread::sleep(Duration::from_millis(20));
                            }
                            Ok(None) => {
                                kill_shell_process_tree(&mut child);
                                // Last resort wait — process group already SIGKILL'd.
                                break child
                                    .wait()
                                    .map_err(|e| format!("Failed to wait after kill: {}", e))?;
                            }
                            Err(e) => return Err(format!("Failed to wait for shell: {}", e)),
                        }
                    };
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("Failed to wait for shell: {}", e)),
        }
    };

    let (stdout_bytes_buf, stdout_total) = stdout_thread
        .join()
        .unwrap_or_else(|_| (Vec::new(), 0));
    let (stderr_bytes_buf, stderr_total) = stderr_thread
        .join()
        .unwrap_or_else(|_| (Vec::new(), 0));

    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = status.code();
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal().map(|sig| sig.to_string())
    };

    // Compact native perf line (no command body / secrets).
    log_launcher_perf(
        "native:plugin-shell-run",
        started,
        format!(
            "timedOut={} exitCode={:?} stdoutBytes={} stderrBytes={}",
            timed_out, exit_code, stdout_total, stderr_total
        ),
    );

    Ok(PluginShellRunResult {
        stdout: String::from_utf8_lossy(&stdout_bytes_buf).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes_buf).into_owned(),
        exit_code,
        signal,
        timed_out,
        duration_ms,
        stdout_bytes: stdout_total,
        stderr_bytes: stderr_total,
    })
}

/// Run a one-shot shell command for plugins on a blocking pool.
/// Non-zero exit codes return Ok(result). Must stay async + spawn_blocking so
/// long CLI calls (a slow search) never freeze the launcher UI thread.
#[tauri::command]
pub async fn plugin_shell_run(
    window: tauri::WebviewWindow,
    request: PluginShellRunRequest,
) -> Result<PluginShellRunResult, String> {
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        require_shell_run_access_label(&label)?;
        plugin_shell_run_blocking(request)
    })
    .await
    .map_err(|e| format!("Shell task join failed: {}", e))?
}

pub(crate) const HTTP_DEFAULT_TIMEOUT_MS: u64 = 30_000;
const HTTP_MAX_TIMEOUT_MS: u64 = 120_000;
const HTTP_MAX_REDIRECTS: usize = 5;
/// Response caps: plugin text/binary replies, plain text fetches, and package archives.
pub(crate) const HTTP_MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
const HTTP_MAX_BINARY_BYTES: usize = 32 * 1024 * 1024;
pub(crate) const HTTP_MAX_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn is_local_v4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || octets[0] == 0
        // Carrier-grade NAT / internal metadata ranges (100.64.0.0/10, e.g. 100.100.100.200)
        || (octets[0] == 100 && (octets[1] & 0xc0) == 64)
        // IETF protocol assignments (192.0.0.0/24), benchmarking (198.18.0.0/15), reserved (240.0.0.0/4)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 198 && (octets[1] & 0xfe) == 18)
        || octets[0] >= 240
}

pub(crate) fn is_local_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_local_v4(v4);
    }
    let segs = ip.segments();
    // IPv4-compatible IPv6 (::a.b.c.d)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] && (segs[6] != 0 || segs[7] > 1) {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_local_v4(v4);
    }
    // NAT64 well-known prefix (64:ff9b::/96)
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_local_v4(v4);
    }
    // 6to4 (2002::/16) — extract embedded IPv4
    if segs[0] == 0x2002 {
        let v4 = Ipv4Addr::new(
            (segs[1] >> 8) as u8,
            (segs[1] & 0xff) as u8,
            (segs[2] >> 8) as u8,
            (segs[2] & 0xff) as u8,
        );
        if is_local_v4(v4) {
            return true;
        }
    }
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), Teredo (2001:0000::/32)
        || (segs[0] & 0xfe00) == 0xfc00
        || (segs[0] & 0xffc0) == 0xfe80
        || (segs[0] & 0xffc0) == 0xfec0
        || (segs[0] == 0x2001 && segs[1] == 0x0000)
}

pub(crate) fn is_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_local_v4(v4),
        IpAddr::V6(v6) => is_local_v6(v6),
    }
}

fn filter_public_socket_addrs(addrs: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, std::io::Error> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "DNS returned no addresses",
        ));
    }
    if addrs.iter().any(|addr| is_local_ip(addr.ip())) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "DNS resolved to a local or private network address",
        ));
    }
    Ok(addrs)
}

/// DNS resolver for `shared_bounded_http_client` that rejects any host resolving to
/// loopback, private LAN, link-local, or CGNAT addresses (defeating DNS rebinding SSRF).
struct PublicDnsResolver;

impl reqwest::dns::Resolve for PublicDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs = tokio::task::spawn_blocking(move || {
                (host.as_str(), 0u16)
                    .to_socket_addrs()
                    .map(|iter| iter.collect::<Vec<_>>())
            })
            .await
            .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(std::io::Error::other(e.to_string()))
            })?
            .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { Box::new(e) })?;
            let checked = filter_public_socket_addrs(addrs)
                .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { Box::new(e) })?;
            let iter: reqwest::dns::Addrs = Box::new(checked.into_iter());
            Ok(iter)
        })
    }
}

/// True for hosts that only resolve inside this machine, LAN, link-local, or cloud metadata.
/// Both initial requests and redirects must never target these addresses.
pub(crate) fn is_local_network_host(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return true;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return is_local_v4(ip);
    }
    if let Ok(ip) = host.parse::<Ipv6Addr>() {
        return is_local_v6(ip);
    }
    let domain = host.trim_end_matches('.').to_ascii_lowercase();
    domain == "localhost"
        || domain.ends_with(".localhost")
        || domain.ends_with(".local")
        || domain == "metadata.google.internal"
}

pub(crate) fn validate_public_http_url(raw: &str, label: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw).map_err(|e| e.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("{label} must use http or https"));
    }
    if is_local_network_host(&parsed) {
        return Err(format!(
            "{label} must not target a local or private network address"
        ));
    }
    Ok(parsed)
}

/// Shared HTTP client with bounded redirect policy and post-DNS IP guard that refuses local targets;
/// callers apply per-request timeouts on the `RequestBuilder`.
/// Install `ring` as the process-wide `rustls` crypto provider once (idempotent).
/// Required because `reqwest 0.13` uses `rustls-no-provider` to share `ring` with
/// `tauri-plugin-updater` instead of compiling a duplicate `aws-lc-rs` / `native-tls` stack.
pub(crate) fn ensure_rustls_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub(crate) fn shared_bounded_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            ensure_rustls_crypto_provider();
            reqwest::Client::builder()
                .dns_resolver(Arc::new(PublicDnsResolver))
                .connect_timeout(Duration::from_secs(15))
                .pool_idle_timeout(Duration::from_secs(60))
                .redirect(reqwest::redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() >= HTTP_MAX_REDIRECTS {
                        attempt.error("too many redirects")
                    } else if !matches!(attempt.url().scheme(), "http" | "https") {
                        attempt.error("redirect to a non-http(s) URL is not allowed")
                    } else if is_local_network_host(attempt.url()) {
                        attempt.error("redirect to a local network address is not allowed")
                    } else {
                        attempt.follow()
                    }
                }))
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn bounded_http_timeout(timeout_ms: Option<u64>) -> Duration {
    Duration::from_millis(
        timeout_ms
            .unwrap_or(HTTP_DEFAULT_TIMEOUT_MS)
            .clamp(100, HTTP_MAX_TIMEOUT_MS),
    )
}

/// Reads at most `max_bytes`; fails instead of buffering an oversized body.
async fn read_body_capped(mut resp: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    if resp.content_length().is_some_and(|len| len > max_bytes as u64) {
        return Err(format!("Response exceeds {} bytes", max_bytes));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?
    {
        if out.len() + chunk.len() > max_bytes {
            return Err(format!("Response exceeds {} bytes", max_bytes));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) async fn http_get_capped(
    url: reqwest::Url,
    max_bytes: usize,
    timeout_ms: u64,
) -> Result<Vec<u8>, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("URL must use http or https".to_string());
    }
    if is_local_network_host(&url) {
        return Err("URL must not target a local or private network address".to_string());
    }
    let resp = shared_bounded_http_client()?
        .get(url)
        .timeout(bounded_http_timeout(Some(timeout_ms)))
        .send()
        .await
        .map_err(|e| format!("Request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    read_body_capped(resp, max_bytes).await
}

#[tauri::command]
pub async fn plugin_http_request(
    window: tauri::WebviewWindow,
    request: ProxyHttpRequest,
) -> Result<ProxyHttpResponse, String> {
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        require_plugin_permission_for_label(&label, "network.request")
    })
    .await
    .map_err(|e| format!("Permission check task failed: {}", e))??;
    let parsed = validate_public_http_url(&request.url, "Plugin network request URL")?;

    let method_text = request.method.unwrap_or_else(|| "GET".to_string());
    let method = reqwest::Method::from_bytes(method_text.as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {}", e))?;
    let client = shared_bounded_http_client()?;
    let mut builder = client
        .request(method, parsed)
        .timeout(bounded_http_timeout(request.timeout_ms));

    if let Some(headers) = request.headers {
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("host") || name.eq_ignore_ascii_case("content-length") {
                continue;
            }
            builder = builder.header(name, value);
        }
    }

    if let Some(body) = request.body {
        builder = builder.body(body);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("Request failed: {}", e))?;
    let status = resp.status().as_u16();
    let mut headers = HashMap::new();
    for (name, value) in resp.headers().iter() {
        if let Ok(text) = value.to_str() {
            headers.insert(name.to_string(), text.to_string());
        }
    }

    let want_binary = request
        .response_type
        .as_deref()
        .map(|v| v.eq_ignore_ascii_case("binary"))
        .unwrap_or(false);

    if want_binary {
        let bytes = read_body_capped(resp, HTTP_MAX_BINARY_BYTES).await?;
        Ok(ProxyHttpResponse {
            status,
            headers,
            body: String::new(),
            body_bytes: Some(bytes),
        })
    } else {
        let bytes = read_body_capped(resp, HTTP_MAX_TEXT_BYTES).await?;
        let body = String::from_utf8_lossy(&bytes).into_owned();
        Ok(ProxyHttpResponse {
            status,
            headers,
            body,
            body_bytes: None,
        })
    }
}

#[tauri::command]
pub async fn fetch_url(window: tauri::WebviewWindow, url: String) -> Result<String, String> {
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        require_plugin_permission_for_label(&label, "network.request")
    })
    .await
    .map_err(|e| format!("Permission check task failed: {}", e))??;
    let parsed = validate_public_http_url(&url, "URL")?;
    let bytes = http_get_capped(parsed, HTTP_MAX_TEXT_BYTES, HTTP_DEFAULT_TIMEOUT_MS).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod bounded_http_tests {
    use super::*;

    #[test]
    fn redirect_targets_on_local_networks_are_flagged() {
        for url in [
            "http://127.0.0.1/x",
            "http://localhost:8080/",
            "http://[::1]/",
            "http://192.168.1.2/",
            "http://10.0.0.1/",
            "http://169.254.169.254/",
            "http://printer.local/",
        ] {
            assert!(
                is_local_network_host(&reqwest::Url::parse(url).unwrap()),
                "{url}"
            );
        }
        for url in ["https://example.com/", "https://8.8.8.8/"] {
            assert!(
                !is_local_network_host(&reqwest::Url::parse(url).unwrap()),
                "{url}"
            );
        }
    }

    #[test]
    fn initial_http_url_validation_blocks_ssrf_and_allows_public_hosts() {
        for blocked in [
            "http://127.0.0.1:19246/v1/sources/x/targets",
            "http://localhost:8080/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]:8080/",
            "http://[::ffff:127.0.0.1]/",
            "http://10.0.0.1/internal",
            "http://172.16.0.1/internal",
            "http://192.168.1.1/router",
            "http://100.100.100.200/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://0.0.0.0/",
            "file:///etc/passwd",
            "ftp://example.com/file.zip",
        ] {
            assert!(
                validate_public_http_url(blocked, "URL").is_err(),
                "expected SSRF guard to block {blocked}"
            );
        }
        for allowed in [
            "https://api.example.com/v1/rates",
            "http://example.com/data.json",
            "https://8.8.8.8/dns-query",
        ] {
            assert!(
                validate_public_http_url(allowed, "URL").is_ok(),
                "expected SSRF guard to allow {allowed}"
            );
        }
    }

    #[test]
    fn plugin_shell_run_bounds_timeout_and_output_bytes() {
        assert_eq!(
            bounded_plugin_shell_timeout_ms(None),
            PLUGIN_SHELL_DEFAULT_TIMEOUT_MS
        );
        assert_eq!(
            bounded_plugin_shell_timeout_ms(Some(0)),
            PLUGIN_SHELL_DEFAULT_TIMEOUT_MS
        );
        assert_eq!(
            bounded_plugin_shell_timeout_ms(Some(10)),
            PLUGIN_SHELL_MIN_TIMEOUT_MS
        );
        assert_eq!(bounded_plugin_shell_timeout_ms(Some(15_000)), 15_000);
        assert_eq!(
            bounded_plugin_shell_timeout_ms(Some(u64::MAX)),
            PLUGIN_SHELL_MAX_TIMEOUT_MS
        );

        assert_eq!(
            bounded_plugin_shell_max_output_bytes(None),
            PLUGIN_SHELL_DEFAULT_MAX_OUTPUT_BYTES
        );
        assert_eq!(
            bounded_plugin_shell_max_output_bytes(Some(0)),
            PLUGIN_SHELL_DEFAULT_MAX_OUTPUT_BYTES
        );
        assert_eq!(
            bounded_plugin_shell_max_output_bytes(Some(64)),
            PLUGIN_SHELL_MIN_OUTPUT_BYTES
        );
        assert_eq!(
            bounded_plugin_shell_max_output_bytes(Some(256 * 1024)),
            256 * 1024
        );
        assert_eq!(
            bounded_plugin_shell_max_output_bytes(Some(u64::MAX)),
            PLUGIN_SHELL_MAX_OUTPUT_BYTES
        );
    }

    #[test]
    fn dns_post_resolution_guard_blocks_private_and_loopback_addrs() {
        let public = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443);
        let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 443);
        let private = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), 443);
        let cgnat = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)), 80);
        let v6_mapped = SocketAddr::new(IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()), 443);

        assert!(filter_public_socket_addrs(vec![public]).is_ok());
        assert!(filter_public_socket_addrs(vec![]).is_err());
        assert!(filter_public_socket_addrs(vec![public, loopback]).is_err());
        assert!(filter_public_socket_addrs(vec![private]).is_err());
        assert!(filter_public_socket_addrs(vec![cgnat]).is_err());
        assert!(filter_public_socket_addrs(vec![v6_mapped]).is_err());
    }

    #[test]
    fn blocked_shell_env_keys_reject_injection_vectors() {
        for key in [
            "DYLD_INSERT_LIBRARIES",
            "dyld_library_path",
            "LD_PRELOAD",
            "BASH_ENV",
            "NODE_OPTIONS",
            "IFS",
        ] {
            assert!(is_blocked_shell_env_key(key), "expected {key} to be blocked");
        }
        for key in ["LANG", "LC_ALL", "MY_CUSTOM_FLAG"] {
            assert!(!is_blocked_shell_env_key(key), "expected {key} to be allowed");
        }
    }

    #[test]
    fn shared_bounded_http_client_initializes_with_tls() {
        assert!(
            shared_bounded_http_client().is_ok(),
            "shared HTTP client must initialize cleanly with rustls"
        );
    }

    #[test]
    fn plugin_permission_guard_allows_hosts_and_rejects_unknown_and_hud() {
        assert!(require_plugin_permission_for_label("launcher", "network.request").is_ok());
        assert!(require_plugin_permission_for_label("quick-editor", "shell.run").is_ok());
        assert!(require_plugin_permission_for_label("toast-hud", "network.request").is_err());
        assert!(require_plugin_permission_for_label("unknown-window", "network.request").is_err());
        assert!(require_plugin_permission_for_label("plugin-surface:bad", "shell.run").is_err());
    }
}
