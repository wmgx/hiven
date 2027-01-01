//! Blocking / main-thread execution helpers, Objective-C exception catching,
//! always-on launcher performance NDJSON logging, and DevTools command.

use crate::ipc_guard::{require_app_surface_window, require_launcher_window};
use crate::rotating_log::{AsyncRotatingLog, RotatingFileWriter, DEFAULT_ROTATE_BYTES};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const LAUNCHER_PERF_ENV: &str = "HIVEN_LAUNCHER_PERF";
const MAX_FRONTEND_PERF_LINE_BYTES: usize = 8 * 1024;
/// The frontend flushes at 64 samples; the rest is headroom, not a target.
const MAX_FRONTEND_PERF_BATCH_LINES: usize = 256;

fn launcher_perf_enabled() -> bool {
    std::env::var(LAUNCHER_PERF_ENV).ok().as_deref() == Some("1")
}

/// Always-on diagnosis log: ~/.local/hiven/logs/launcher-perf.ndjson
fn launcher_perf_log_path() -> Result<PathBuf, String> {
    let dir = crate::plugin_http_shell::config_dir()?.join("logs");
    fs::create_dir_all(&dir).map_err(|e| format!("create logs dir: {}", e))?;
    Ok(dir.join("launcher-perf.ndjson"))
}

static PERF_LOG_CHANNEL: OnceLock<AsyncRotatingLog> = OnceLock::new();

/// Background writer so perf logging never does file I/O on the main thread.
fn perf_log_channel() -> &'static AsyncRotatingLog {
    PERF_LOG_CHANNEL.get_or_init(|| {
        AsyncRotatingLog::spawn(
            "hiven-perf-log",
            2048,
            RotatingFileWriter::new(launcher_perf_log_path, "ndjson.1", DEFAULT_ROTATE_BYTES),
        )
    })
}

/// Close the perf-log channel and flush/join the background writer thread on exit.
pub(crate) fn shutdown_perf_log_writer() {
    if let Some(channel) = PERF_LOG_CHANNEL.get() {
        channel.shutdown();
    }
}

/// Non-blocking: hand the line to the background writer thread (never blocks the
/// main thread on disk I/O).
fn append_launcher_perf_file(line: &str) {
    perf_log_channel().send(line.to_string());
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub(crate) fn log_launcher_perf(label: &str, started_at: Instant, detail: impl AsRef<str>) {
    let duration_ms = started_at.elapsed().as_millis();
    let detail = detail.as_ref();
    // NDJSON for file (always on) — no secrets, no command bodies.
    let line = format!(
        "{{\"ts\":{},\"source\":\"native\",\"label\":{},\"durationMs\":{},\"detail\":{}}}",
        now_unix_ms(),
        serde_json::to_string(label).unwrap_or_else(|_| "\"?\"".to_string()),
        duration_ms,
        serde_json::to_string(detail).unwrap_or_else(|_| "\"\"".to_string()),
    );
    append_launcher_perf_file(&line);
    if launcher_perf_enabled() {
        eprintln!(
            "[hiven:launcher-perf] {} durationMs={} {}",
            label, duration_ms, detail
        );
    }
}

/// Runs blocking work off the main thread and the async workers. Sync `#[tauri::command] fn`s
/// execute on the main thread and starve IPC, so anything that does I/O or spawns goes through here.
pub(crate) async fn run_blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("background task failed: {error}"))?
}

#[cfg(target_os = "macos")]
mod objc_exception_diag {
    use std::cell::Cell;
    use std::ffi::CStr;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{SystemTime, UNIX_EPOCH};

    const OBJC_LOG_ROTATE_BYTES: u64 = 1024 * 1024;
    const MAX_CALL_STACK_FRAMES: usize = 24;

    type ObjcExceptionPreprocessor = unsafe extern "C" fn(
        *mut objc2::runtime::AnyObject,
    ) -> *mut objc2::runtime::AnyObject;

    extern "C" {
        fn objc_setExceptionPreprocessor(
            fn_: ObjcExceptionPreprocessor,
        ) -> Option<ObjcExceptionPreprocessor>;
    }

    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static PREV_PREPROCESSOR: AtomicUsize = AtomicUsize::new(0);
    static LOG_PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    static WRITE_LOCK: Mutex<()> = Mutex::new(());
    static LAST_CAPTURED: OnceLock<Mutex<Option<String>>> = OnceLock::new();

    thread_local! {
        static IN_PREPROCESSOR: Cell<bool> = const { Cell::new(false) };
    }

    struct ReentrancyGuard;
    impl Drop for ReentrancyGuard {
        fn drop(&mut self) {
            IN_PREPROCESSOR.with(|flag| flag.set(false));
        }
    }

    fn last_captured_slot() -> &'static Mutex<Option<String>> {
        LAST_CAPTURED.get_or_init(|| Mutex::new(None))
    }

    fn resolve_log_path() -> Option<PathBuf> {
        let dir = crate::plugin_http_shell::config_dir().ok()?.join("logs");
        fs::create_dir_all(&dir).ok()?;
        Some(dir.join("objc-exceptions.log"))
    }

    unsafe fn nsstring_to_lossy(obj: *mut objc2::runtime::AnyObject) -> Option<String> {
        if obj.is_null() {
            return None;
        }
        let utf8: *const std::ffi::c_char = objc2::msg_send![obj, UTF8String];
        if utf8.is_null() {
            return None;
        }
        Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
    }

    unsafe fn format_objc_exception(exc: *mut objc2::runtime::AnyObject) -> String {
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let pid = std::process::id();
        let is_main = objc2::MainThreadMarker::new().is_some();

        let mut name = String::from("<unknown>");
        let mut reason = String::from("<none>");
        let mut symbols = Vec::new();

        objc2::rc::autoreleasepool(|_| {
            let is_ns_exception = objc2::runtime::AnyClass::get(c"NSException")
                .map(|cls| {
                    let ok: bool = objc2::msg_send![exc, isKindOfClass: cls];
                    ok
                })
                .unwrap_or(false);

            if is_ns_exception {
                let name_obj: *mut objc2::runtime::AnyObject = objc2::msg_send![exc, name];
                if let Some(s) = nsstring_to_lossy(name_obj) {
                    name = s;
                }
                let reason_obj: *mut objc2::runtime::AnyObject = objc2::msg_send![exc, reason];
                if let Some(s) = nsstring_to_lossy(reason_obj) {
                    reason = s;
                }
                let stack_obj: *mut objc2::runtime::AnyObject =
                    objc2::msg_send![exc, callStackSymbols];
                if !stack_obj.is_null() {
                    let count: usize = objc2::msg_send![stack_obj, count];
                    for idx in 0..count.min(MAX_CALL_STACK_FRAMES) {
                        let frame: *mut objc2::runtime::AnyObject =
                            objc2::msg_send![stack_obj, objectAtIndex: idx];
                        if let Some(s) = nsstring_to_lossy(frame) {
                            symbols.push(s);
                        }
                    }
                }
            } else {
                let cls: *const objc2::runtime::AnyClass = objc2::msg_send![exc, class];
                if !cls.is_null() {
                    name = (*cls).name().to_string_lossy().into_owned();
                }
            }
        });

        let mut out = format!(
            "=== objc_throw ts={ts_ms} pid={pid} mainThread={is_main} name={name} reason={reason} ===\n"
        );
        if !symbols.is_empty() {
            out.push_str("-- ObjC callStackSymbols --\n");
            for sym in &symbols {
                out.push_str("  ");
                out.push_str(sym);
                out.push('\n');
            }
        }
        let bt = std::backtrace::Backtrace::force_capture();
        let bt_str = bt.to_string();
        if !bt_str.trim().is_empty() {
            out.push_str("-- Rust Backtrace --\n");
            for line in bt_str.lines().take(48) {
                out.push_str("  ");
                out.push_str(line);
                out.push('\n');
            }
        }
        out
    }

    fn append_sync(record: &str) {
        if let Ok(mut last) = last_captured_slot().lock() {
            *last = Some(record.to_string());
        }
        if let Some(first_line) = record.lines().next() {
            eprintln!("[hiven][objc-throw] {first_line}");
        }
        let Some(Some(path)) = LOG_PATH.get() else {
            return;
        };
        let Ok(_guard) = WRITE_LOCK.lock() else {
            return;
        };
        if let Ok(meta) = fs::metadata(path) {
            if meta.len() >= OBJC_LOG_ROTATE_BYTES {
                let backup = path.with_extension("log.1");
                let _ = fs::rename(path, backup);
            }
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = file.write_all(record.as_bytes());
            let _ = file.flush();
        }
    }

    unsafe extern "C" fn hiven_objc_exception_preprocessor(
        mut exc: *mut objc2::runtime::AnyObject,
    ) -> *mut objc2::runtime::AnyObject {
        // Chain to macOS's built-in preprocessor first so NSException populates
        // callStackReturnAddresses / callStackSymbols before we inspect it.
        let prev_addr = PREV_PREPROCESSOR.load(Ordering::Acquire);
        if prev_addr != 0 {
            let prev: ObjcExceptionPreprocessor = std::mem::transmute(prev_addr);
            exc = prev(exc);
        }
        if exc.is_null() {
            return exc;
        }
        let already_in = IN_PREPROCESSOR.with(|flag| {
            if flag.get() {
                true
            } else {
                flag.set(true);
                false
            }
        });
        if already_in {
            return exc;
        }
        let _guard = ReentrancyGuard;
        let record = format_objc_exception(exc);
        append_sync(&record);
        exc
    }

    pub(crate) fn install() {
        let _ = LOG_PATH.get_or_init(resolve_log_path);
        if INSTALLED
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        unsafe {
            if let Some(prev) = objc_setExceptionPreprocessor(hiven_objc_exception_preprocessor) {
                let addr = prev as usize;
                if addr != hiven_objc_exception_preprocessor as *const () as usize {
                    PREV_PREPROCESSOR.store(addr, Ordering::Release);
                }
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn take_last_captured() -> Option<String> {
        last_captured_slot()
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }
}

/// Install a macOS Objective-C exception preprocessor that synchronously logs
/// the `NSException` name, reason, and pre-unwind call stack before unwinding
/// reaches `tao`'s `catch_unwind` (which otherwise aborts with zero details).
pub(crate) fn install_objc_exception_logger() {
    #[cfg(target_os = "macos")]
    objc_exception_diag::install();
}

/// Execute an Objective-C / AppKit closure inside an Objective-C `@try/@catch` boundary on macOS.
///
/// Rust's `catch_unwind` (including `tao`'s `stop_app_on_panic`) cannot catch foreign Objective-C
/// exceptions and immediately aborts with `fatal runtime error: Rust cannot catch foreign exceptions`.
/// Catching here prevents transient Cocoa/NSPasteboard/AppKit exceptions from killing the process
/// and logs the exact `NSException` name and reason for diagnosis.
#[cfg(target_os = "macos")]
pub(crate) fn catch_objc_exception<T>(
    context: &'static str,
    operation: impl FnOnce() -> T,
) -> Result<T, String> {
    match objc2::exception::catch(std::panic::AssertUnwindSafe(operation)) {
        Ok(value) => Ok(value),
        Err(exception) => {
            let raw = match exception {
                Some(exc) => format!("{exc:?}"),
                None => "nil Objective-C exception".to_string(),
            };
            let summary: String = raw
                .replace(['\r', '\n'], " ")
                .chars()
                .take(400)
                .collect();
            eprintln!("[hiven][objc-exception] {context}: {summary}");
            log_launcher_perf(
                "native:objc-exception",
                Instant::now(),
                format!("context={context} {summary}"),
            );
            Err(format!("Objective-C exception in {context}: {summary}"))
        }
    }
}

/// Synchronously execute an AppKit/main-thread-only closure on macOS without deadlocking
/// when the caller is already running on the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn run_on_main_thread_sync<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    if objc2::MainThreadMarker::new().is_some() {
        return catch_objc_exception("run_on_main_thread_sync", operation);
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(catch_objc_exception("run_on_main_thread_sync", operation));
    })
    .map_err(|error| error.to_string())?;
    rx.recv().map_err(|error| error.to_string())?
}

/// Asynchronously execute an AppKit/main-thread-only closure on macOS without blocking
/// Tokio async workers and without deadlocking if already on the main thread.
#[cfg(target_os = "macos")]
pub(crate) async fn run_on_main_thread_async<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    if objc2::MainThreadMarker::new().is_some() {
        return catch_objc_exception("run_on_main_thread_async", operation);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(catch_objc_exception("run_on_main_thread_async", operation));
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

pub(crate) fn sanitize_frontend_perf_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Truncate oversized lines cleanly at a UTF-8 char boundary.
    let bounded = if trimmed.len() > MAX_FRONTEND_PERF_LINE_BYTES {
        let mut end = MAX_FRONTEND_PERF_LINE_BYTES;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        &trimmed[..end]
    } else {
        trimmed
    };
    let single_line = !bounded.contains('\n') && !bounded.contains('\r');
    if single_line
        && bounded.starts_with('{')
        && serde_json::from_str::<serde_json::Value>(bounded)
            .ok()
            .is_some_and(|value| value.is_object())
    {
        return Some(bounded.to_string());
    }
    let normalized = bounded.replace(['\r', '\n'], " ");
    Some(format!(
        "{{\"ts\":{},\"source\":\"frontend\",\"line\":{}}}",
        now_unix_ms(),
        serde_json::to_string(&normalized).unwrap_or_else(|_| "\"\"".to_string()),
    ))
}

/// The frontend sends one newline-joined batch per flush; every sample is its own log line.
fn sanitize_frontend_perf_batch(batch: &str) -> Vec<String> {
    batch
        .lines()
        .filter_map(sanitize_frontend_perf_line)
        .take(MAX_FRONTEND_PERF_BATCH_LINES)
        .collect()
}

/// Frontend perf lines → always-on log file; stderr only when HIVEN_LAUNCHER_PERF=1.
#[tauri::command(async)]
pub fn log_launcher_perf_frontend(window: tauri::WebviewWindow, line: String) {
    if require_app_surface_window(&window).is_err() {
        return;
    }
    for file_line in sanitize_frontend_perf_batch(&line) {
        append_launcher_perf_file(&file_line);
        if launcher_perf_enabled() {
            eprintln!("[hiven:launcher-perf] frontend:{}", file_line);
        }
    }
}

/// Absolute path of the always-on launcher perf log (for agents / DevTools).
#[tauri::command]
pub fn launcher_perf_log_file(window: tauri::WebviewWindow) -> Result<String, String> {
    require_app_surface_window(&window)?;
    launcher_perf_log_path().map(|p| p.to_string_lossy().to_string())
}

/// Open WebView DevTools for the invoking window (or a named label).
/// Used by the host launcher command「打开控制台」so developers don't rely on
/// hard-to-hit browser shortcuts in the transparent launcher window.
#[tauri::command]
pub fn open_devtools(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    label: Option<String>,
) -> Result<(), String> {
    require_launcher_window(&window)?;
    #[cfg(debug_assertions)]
    {
        use tauri::Manager;

        let target = match label.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(name) => app
                .get_webview_window(name)
                .ok_or_else(|| format!("window not found: {name}"))?,
            None => window,
        };
        target.open_devtools();
        Ok(())
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (app, label);
        Err("DevTools disabled in release builds".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_frontend_perf_line_blocks_newline_injection_and_caps_size() {
        let injected = "{\"ok\":true}\n{\"forged\":true}";
        let sanitized = sanitize_frontend_perf_line(injected).unwrap();
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\r'));
        assert!(serde_json::from_str::<serde_json::Value>(&sanitized).unwrap().is_object());

        let valid = "{\"ts\":1,\"kind\":\"perf\",\"label\":\"x\"}";
        assert_eq!(sanitize_frontend_perf_line(valid).as_deref(), Some(valid));

        let batch = "{\"label\":\"a\"}\n\n{\"label\":\"b\"}\nnot json";
        let lines = sanitize_frontend_perf_batch(batch);
        assert_eq!(lines[..2], ["{\"label\":\"a\"}", "{\"label\":\"b\"}"]);
        assert_eq!(lines.len(), 3);
        assert!(serde_json::from_str::<serde_json::Value>(&lines[2]).unwrap().is_object());

        let huge = "a".repeat(MAX_FRONTEND_PERF_LINE_BYTES * 2);
        let capped = sanitize_frontend_perf_line(&huge).unwrap();
        assert!(capped.len() < MAX_FRONTEND_PERF_LINE_BYTES + 256);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn catch_objc_exception_converts_nsexception_to_err_without_aborting() {
        install_objc_exception_logger();
        let _ = objc_exception_diag::take_last_captured();

        let ok = catch_objc_exception("test-ok", || 42usize);
        assert_eq!(ok, Ok(42));

        let err = catch_objc_exception("test-nsarray-oob", || unsafe {
            let array: *mut objc2::runtime::AnyObject =
                objc2::msg_send![objc2::class!(NSArray), array];
            let _: *mut objc2::runtime::AnyObject =
                objc2::msg_send![array, objectAtIndex: 0usize];
        })
        .expect_err("expected NSRangeException to be caught");
        assert!(
            err.contains("NSRangeException"),
            "expected exception name in error, got: {err}"
        );

        let captured = objc_exception_diag::take_last_captured()
            .expect("expected objc_setExceptionPreprocessor to capture the thrown exception");
        assert!(
            captured.contains("name=NSRangeException"),
            "expected captured preprocessor record to contain NSRangeException, got: {captured}"
        );
        assert!(
            captured.contains("ObjC callStackSymbols") || captured.contains("Rust Backtrace"),
            "expected captured preprocessor record to include stack trace, got: {captured}"
        );
    }
}
