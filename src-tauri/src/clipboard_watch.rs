//! Native macOS clipboard `changeCount` monitor.
//!
//! Keeps lightweight `NSPasteboard.changeCount` polling inside the native process
//! and only emits `hiven://clipboard-changed` to the frontend when the pasteboard
//! actually changes — eliminating idle WKWebView IPC wakeups while preserving
//! responsive 250ms detection during active copy bursts and launcher usage.

use std::time::Duration;

pub(crate) const CLIPBOARD_CHANGED_EVENT: &str = "hiven://clipboard-changed";

const ACTIVE_POLL_INTERVAL: Duration = Duration::from_millis(250);
const IDLE_TIER_1_AFTER: Duration = Duration::from_secs(15);
const IDLE_TIER_2_AFTER: Duration = Duration::from_secs(60);
const IDLE_TIER_3_AFTER: Duration = Duration::from_secs(300);
const IDLE_POLL_INTERVAL_1: Duration = Duration::from_millis(1_000);
const IDLE_POLL_INTERVAL_2: Duration = Duration::from_millis(1_500);
const IDLE_POLL_INTERVAL_3: Duration = Duration::from_millis(3_000);
const SCREEN_LOCKED_POLL_INTERVAL: Duration = Duration::from_millis(5_000);

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardChangedPayload {
    change_count: i64,
}

fn compute_native_poll_delay_with_lock(
    idle_elapsed: Duration,
    foreground: bool,
    screen_locked: bool,
) -> Duration {
    if screen_locked {
        return SCREEN_LOCKED_POLL_INTERVAL;
    }
    if foreground {
        return ACTIVE_POLL_INTERVAL;
    }
    if idle_elapsed >= IDLE_TIER_3_AFTER {
        return IDLE_POLL_INTERVAL_3;
    }
    if idle_elapsed >= IDLE_TIER_2_AFTER {
        return IDLE_POLL_INTERVAL_2;
    }
    if idle_elapsed >= IDLE_TIER_1_AFTER {
        return IDLE_POLL_INTERVAL_1;
    }
    ACTIVE_POLL_INTERVAL
}

#[cfg(test)]
fn compute_native_poll_delay(idle_elapsed: Duration, foreground: bool) -> Duration {
    compute_native_poll_delay_with_lock(idle_elapsed, foreground, false)
}

/// Records the latest observed `changeCount` and returns `true` only when a
/// real transition occurred after the initial baseline was seeded.
fn observe_change_count(last_seen: &mut Option<i64>, current: i64) -> bool {
    let changed = matches!(*last_seen, Some(previous) if previous != current);
    *last_seen = Some(current);
    changed
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        compute_native_poll_delay_with_lock, observe_change_count, ClipboardChangedPayload,
        CLIPBOARD_CHANGED_EVENT,
    };
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    }

    fn is_macos_screen_locked() -> bool {
        let dict_ref = unsafe { CGSessionCopyCurrentDictionary() };
        if dict_ref.is_null() {
            return false;
        }
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(dict_ref) };
        let key = CFString::new("CGSSessionScreenIsLocked");
        dict.find(key)
            .and_then(|value| value.downcast::<CFBoolean>())
            .map(bool::from)
            .unwrap_or(false)
    }
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Instant;
    use tauri::Emitter;
    use tokio::sync::Notify;

    struct ClipboardWatcherControl {
        stopped: AtomicBool,
        foreground: AtomicBool,
        last_activity: Mutex<Instant>,
        wake: Notify,
    }

    impl ClipboardWatcherControl {
        fn new() -> Self {
            Self {
                stopped: AtomicBool::new(false),
                foreground: AtomicBool::new(false),
                last_activity: Mutex::new(Instant::now()),
                wake: Notify::new(),
            }
        }

        fn touch_activity(&self) {
            let mut guard = self
                .last_activity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Instant::now();
        }

        fn idle_elapsed(&self) -> std::time::Duration {
            let guard = self
                .last_activity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.elapsed()
        }
    }

    static WATCHER_CONTROL: OnceLock<Mutex<Option<Arc<ClipboardWatcherControl>>>> = OnceLock::new();

    fn control_slot() -> &'static Mutex<Option<Arc<ClipboardWatcherControl>>> {
        WATCHER_CONTROL.get_or_init(|| Mutex::new(None))
    }

    pub(crate) fn start(app: tauri::AppHandle) {
        let mut slot = control_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_some() {
            return;
        }
        let control = Arc::new(ClipboardWatcherControl::new());
        *slot = Some(control.clone());
        drop(slot);

        tauri::async_runtime::spawn(async move {
            let mut last_seen: Option<i64> = None;
            loop {
                if control.stopped.load(Ordering::Acquire) {
                    break;
                }

                if let Some(count) = crate::read_clipboard_change_count(&app).await {
                    if observe_change_count(&mut last_seen, count) {
                        control.touch_activity();
                        let _ = app.emit(
                            CLIPBOARD_CHANGED_EVENT,
                            ClipboardChangedPayload {
                                change_count: count,
                            },
                        );
                    }
                }

                if control.stopped.load(Ordering::Acquire) {
                    break;
                }

                let delay = compute_native_poll_delay_with_lock(
                    control.idle_elapsed(),
                    control.foreground.load(Ordering::Acquire),
                    is_macos_screen_locked(),
                );
                let _ = tokio::time::timeout(delay, control.wake.notified()).await;
            }
        });
    }

    pub(crate) fn shutdown() {
        let control = {
            let mut slot = control_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take()
        };
        if let Some(control) = control {
            control.stopped.store(true, Ordering::Release);
            control.wake.notify_waiters();
        }
    }

    pub(crate) fn notify_activity() {
        let control = {
            let slot = control_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.clone()
        };
        if let Some(control) = control {
            control.touch_activity();
            control.wake.notify_one();
        }
    }

    pub(crate) fn set_foreground(active: bool) {
        let control = {
            let slot = control_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.clone()
        };
        if let Some(control) = control {
            let previous = control.foreground.swap(active, Ordering::AcqRel);
            if active && !previous {
                control.touch_activity();
                control.wake.notify_one();
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn start_clipboard_watcher(app: tauri::AppHandle) {
    macos::start(app);
}

#[cfg(target_os = "macos")]
pub(crate) fn shutdown_clipboard_watcher() {
    macos::shutdown();
}

#[cfg(target_os = "macos")]
pub(crate) fn notify_clipboard_watch_activity() {
    macos::notify_activity();
}

#[tauri::command]
pub fn set_clipboard_watch_foreground(window: tauri::WebviewWindow, active: bool) {
    if crate::ipc_guard::require_app_surface_window(&window).is_err() {
        return;
    }
    #[cfg(target_os = "macos")]
    macos::set_foreground(active);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_delay_backs_off_while_hidden_and_stays_fast_in_foreground() {
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(0), false),
            ACTIVE_POLL_INTERVAL
        );
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(14), false),
            ACTIVE_POLL_INTERVAL
        );
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(15), false),
            IDLE_POLL_INTERVAL_1
        );
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(59), false),
            IDLE_POLL_INTERVAL_1
        );
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(60), false),
            IDLE_POLL_INTERVAL_2
        );
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(300), false),
            IDLE_POLL_INTERVAL_3
        );
        // Locked screen always backs off to the slowest interval even if foreground flag was set.
        assert_eq!(
            compute_native_poll_delay_with_lock(Duration::from_secs(0), true, true),
            SCREEN_LOCKED_POLL_INTERVAL
        );
        // Foreground always stays responsive regardless of idle time when unlocked.
        assert_eq!(
            compute_native_poll_delay(Duration::from_secs(300), true),
            ACTIVE_POLL_INTERVAL
        );
    }

    #[test]
    fn observe_change_count_seeds_without_emitting_then_detects_transitions() {
        let mut last = None;
        assert!(!observe_change_count(&mut last, 42));
        assert_eq!(last, Some(42));
        assert!(!observe_change_count(&mut last, 42));
        assert!(observe_change_count(&mut last, 43));
        assert_eq!(last, Some(43));
        assert!(!observe_change_count(&mut last, 43));
    }
}
