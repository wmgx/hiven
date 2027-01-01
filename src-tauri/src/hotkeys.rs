#[cfg(target_os = "macos")]
use crate::rotating_log::{AsyncRotatingLog, RotatingFileWriter, DEFAULT_ROTATE_BYTES};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
#[cfg(target_os = "macos")]
use std::time::Instant;

#[cfg(target_os = "macos")]
static HOTKEY_LOG_CHANNEL: OnceLock<AsyncRotatingLog> = OnceLock::new();

#[cfg(target_os = "macos")]
fn hotkey_log_channel() -> &'static AsyncRotatingLog {
    HOTKEY_LOG_CHANNEL.get_or_init(|| {
        AsyncRotatingLog::spawn(
            "hiven-hotkey-log",
            512,
            RotatingFileWriter::new(
                || {
                    crate::plugin_http_shell::config_dir()
                        .map(|root| root.join("logs").join("hotkey.log"))
                },
                "log.1",
                DEFAULT_ROTATE_BYTES,
            ),
        )
    })
}

/// Flush and join the hotkey diagnostic log writer thread on app exit.
#[cfg(target_os = "macos")]
pub(crate) fn shutdown_hotkey_log_writer() {
    if let Some(channel) = HOTKEY_LOG_CHANNEL.get() {
        channel.shutdown();
    }
}

/// Diagnostic log for hotkey routing. Written only in debug builds or with `HIVEN_LAUNCHER_PERF=1`,
/// into `<config>/logs/` (not a fixed, world-writable /tmp path), with 5 MiB soft rotation.
#[cfg(target_os = "macos")]
pub(crate) fn hotkey_log(msg: &str) {
    if !(cfg!(debug_assertions) || std::env::var("HIVEN_LAUNCHER_PERF").ok().as_deref() == Some("1")) {
        return;
    }
    hotkey_log_channel().send(format!("[{:?}] {}", Instant::now(), msg));
}

const DEFAULT_DOUBLE_MODIFIER_PRESS_MS: u64 = 220;
const DEFAULT_DOUBLE_MODIFIER_THRESHOLD_MS: u64 = 500;

#[derive(Clone, Debug, serde::Serialize)]
pub struct HotkeyRegistrationStatus {
    pub status: String,
}

#[cfg(target_os = "macos")]
struct InstalledMonitors {
    global_monitor: usize,
    local_monitor: usize,
    _global_block: block2::RcBlock<dyn Fn(*mut objc2::runtime::AnyObject)>,
    _local_block: Option<
        block2::RcBlock<
            dyn Fn(*mut objc2::runtime::AnyObject) -> *mut objc2::runtime::AnyObject,
        >,
    >,
    _key_tap: Option<KeyDownTap>,
}

// SAFETY: Monitor installation, `NSEvent::removeMonitor:`, Objective-C `release`, and
// dropping `InstalledMonitors` are exclusively executed on the macOS main thread.
#[cfg(target_os = "macos")]
unsafe impl Send for InstalledMonitors {}

// macOS: hotkey detection runs in-process via NSEvent global monitors.
#[cfg(target_os = "macos")]
struct DoubleModifierHotkeyInner {
    enabled: bool,
    listener_running: bool,
    modifier: DoubleModifier,
    monitors: Option<InstalledMonitors>,
}

#[cfg(target_os = "macos")]
struct DoubleModifierHotkeyState {
    inner: Mutex<DoubleModifierHotkeyInner>,
}

#[cfg(target_os = "macos")]
static DOUBLE_MODIFIER_HOTKEY_STATE: OnceLock<Arc<DoubleModifierHotkeyState>> = OnceLock::new();

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
pub enum DoubleModifier {
    Command,
    Shift,
    Option,
}

pub(crate) fn debug_double_modifier_registered(modifier: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Some(state) = DOUBLE_MODIFIER_HOTKEY_STATE.get() else {
            return false;
        };
        state.inner.lock().is_ok_and(|inner| {
            inner.enabled
                && inner.listener_running
                && format!("{:?}", inner.modifier) == modifier
        })
    }
}

impl DoubleModifier {
    fn label(self) -> &'static str {
        match self {
            DoubleModifier::Command => "Cmd",
            DoubleModifier::Shift => "Shift",
            DoubleModifier::Option => "Option",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Key {
    Modifier,
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum KeyPhase {
    Down,
    Up,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Modifiers {
    pub other: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct KeyEvent {
    pub key: Key,
    pub phase: KeyPhase,
    pub timestamp: Duration,
    pub modifiers: Modifiers,
}

impl KeyEvent {
    pub fn new(key: Key, phase: KeyPhase, timestamp_ms: u64, modifiers: Modifiers) -> Self {
        Self {
            key,
            phase,
            timestamp: Duration::from_millis(timestamp_ms),
            modifiers,
        }
    }
}

pub struct DoubleModifierDetector {
    threshold: Duration,
    press_threshold: Duration,
    last_modifier_up: Option<Duration>,
    current_modifier_down: Option<Duration>,
    current_modifier_press_valid: bool,
}

impl DoubleModifierDetector {
    pub fn new(threshold: Duration) -> Self {
        Self {
            threshold,
            press_threshold: threshold.min(Duration::from_millis(DEFAULT_DOUBLE_MODIFIER_PRESS_MS)),
            last_modifier_up: None,
            current_modifier_down: None,
            current_modifier_press_valid: false,
        }
    }

    pub fn handle_event(&mut self, event: KeyEvent) -> bool {
        match (event.key, event.phase) {
            (Key::Modifier, KeyPhase::Down) => self.handle_modifier_down(event),
            (Key::Modifier, KeyPhase::Up) => self.handle_modifier_up(event),
            (Key::Other, _) => {
                self.reset();
                false
            }
        }
    }

    fn handle_modifier_down(&mut self, event: KeyEvent) -> bool {
        if event.modifiers.other {
            self.reset();
            return false;
        }

        self.current_modifier_press_valid = true;
        self.current_modifier_down = Some(event.timestamp);
        false
    }

    fn handle_modifier_up(&mut self, event: KeyEvent) -> bool {
        let mut triggered = false;
        if self.current_modifier_press_valid && !event.modifiers.other {
            if let Some(current_modifier_down) = self.current_modifier_down {
                let was_short_press = event.timestamp >= current_modifier_down
                    && event.timestamp - current_modifier_down <= self.press_threshold;
                triggered = was_short_press
                    && self.last_modifier_up.is_some_and(|last_up| {
                        current_modifier_down >= last_up
                            && current_modifier_down - last_up <= self.threshold
                    });
                self.last_modifier_up = (was_short_press && !triggered).then_some(event.timestamp);
            } else {
                self.last_modifier_up = None;
            }
        } else {
            self.last_modifier_up = None;
        }
        self.current_modifier_down = None;
        self.current_modifier_press_valid = false;
        triggered
    }

    pub fn reset(&mut self) {
        self.last_modifier_up = None;
        self.current_modifier_down = None;
        self.current_modifier_press_valid = false;
    }
}

struct DoubleModifierListenerState {
    detector: DoubleModifierDetector,
    modifier: DoubleModifier,
    was_down: bool,
}

impl DoubleModifierListenerState {
    fn new(threshold: Duration, modifier: DoubleModifier) -> Self {
        Self {
            detector: DoubleModifierDetector::new(threshold),
            modifier,
            was_down: false,
        }
    }

    fn handle_flags_changed(
        &mut self,
        modifier: DoubleModifier,
        mod_now: bool,
        has_other: bool,
        timestamp: Duration,
    ) -> bool {
        if self.modifier != modifier {
            self.detector.reset();
            self.modifier = modifier;
        }

        if has_other {
            self.detector.reset();
            self.was_down = mod_now;
            return false;
        }

        let triggered = if mod_now != self.was_down {
            self.detector.handle_event(KeyEvent {
                key: Key::Modifier,
                phase: if mod_now {
                    KeyPhase::Down
                } else {
                    KeyPhase::Up
                },
                timestamp,
                modifiers: Modifiers { other: has_other },
            })
        } else {
            false
        };
        self.was_down = mod_now;
        triggered
    }

    fn handle_other_key_down(&mut self, timestamp: Duration) {
        self.detector.handle_event(KeyEvent {
            key: Key::Other,
            phase: KeyPhase::Down,
            timestamp,
            modifiers: Modifiers { other: true },
        });
    }
}

#[tauri::command]
pub fn register_double_modifier_hotkey(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    modifier: DoubleModifier,
) -> Result<HotkeyRegistrationStatus, String> {
    crate::ipc_guard::require_launcher_window(&window)?;
    register_double_modifier_hotkey_impl(app, modifier)
}

#[tauri::command]
pub fn unregister_double_modifier_hotkey(
    window: tauri::WebviewWindow,
) -> Result<HotkeyRegistrationStatus, String> {
    crate::ipc_guard::require_launcher_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let app = window.app_handle().clone();
        crate::telemetry::run_on_main_thread_sync(&app, unregister_double_modifier_hotkey_on_main_thread)?;
    }
    Ok(HotkeyRegistrationStatus {
        status: "Double modifier detector unregistered".to_string(),
    })
}

#[cfg(target_os = "macos")]
fn unregister_double_modifier_hotkey_on_main_thread() {
    debug_assert!(objc2::MainThreadMarker::new().is_some());
    let Some(state) = DOUBLE_MODIFIER_HOTKEY_STATE.get() else {
        return;
    };
    let removed = {
        let mut inner = state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.enabled = false;
        inner.listener_running = false;
        inner.monitors.take()
    };
    if let Some(monitors) = removed {
        remove_nsevent_monitors_on_main_thread(monitors);
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn shutdown_double_modifier_hotkey() {
    if objc2::MainThreadMarker::new().is_some() {
        unregister_double_modifier_hotkey_on_main_thread();
    }
}

#[cfg(target_os = "macos")]
fn register_double_modifier_hotkey_impl(
    app: tauri::AppHandle,
    modifier: DoubleModifier,
) -> Result<HotkeyRegistrationStatus, String> {
    hotkey_log(&format!(
        "register_double_modifier_hotkey_impl NSEvent path {:?}",
        modifier
    ));

    if !crate::ax_is_trusted(false) {
        return Err(
            "Accessibility permission is required to monitor double-modifier hotkeys globally"
                .to_string(),
        );
    }

    let state = DOUBLE_MODIFIER_HOTKEY_STATE
        .get_or_init(|| {
            Arc::new(DoubleModifierHotkeyState {
                inner: Mutex::new(DoubleModifierHotkeyInner {
                    enabled: false,
                    listener_running: false,
                    modifier: DoubleModifier::Command,
                    monitors: None,
                }),
            })
        })
        .clone();

    let app_for_main = app.clone();
    crate::telemetry::run_on_main_thread_sync(&app, move || -> Result<(), String> {
        let needs_install = {
            let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
            inner.enabled = true;
            inner.modifier = modifier;
            if inner.monitors.is_some() {
                inner.listener_running = true;
                false
            } else {
                true
            }
        };
        if needs_install {
            match install_nsevent_monitors_on_main_thread(Arc::clone(&state), app_for_main) {
                Some(installed) => {
                    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
                    inner.monitors = Some(installed);
                    inner.listener_running = true;
                }
                None => {
                    let mut inner = state
                        .inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    inner.listener_running = false;
                    inner.enabled = false;
                    return Err(
                        "Failed to install macOS NSEvent global monitor for double modifier hotkey"
                            .to_string(),
                    );
                }
            }
        }
        Ok(())
    })??;

    Ok(HotkeyRegistrationStatus {
        status: format!("Double {} registered", modifier.label()),
    })
}

/// Install a `NSEvent` global monitor for FlagsChanged, KeyDown, and mouse-down events.
/// These are delivered on the main thread without requiring Accessibility.
#[cfg(target_os = "macos")]
const MACOS_NSEVENT_MONITOR_MASK: u64 =
    (1u64 << 12) // NSEventMaskFlagsChanged
    | (1u64 << 10) // NSEventMaskKeyDown
    | (1u64 << 1) // NSEventMaskLeftMouseDown
    | (1u64 << 3) // NSEventMaskRightMouseDown
    | (1u64 << 25); // NSEventMaskOtherMouseDown

#[cfg(target_os = "macos")]
fn remove_nsevent_monitors_on_main_thread(monitors: InstalledMonitors) {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};

    debug_assert!(objc2::MainThreadMarker::new().is_some());
    objc2::rc::autoreleasepool(|_| unsafe {
        if let Some(cls) = AnyClass::get(c"NSEvent") {
            if monitors.global_monitor != 0 {
                let ptr = monitors.global_monitor as *mut AnyObject;
                let _: () = msg_send![cls, removeMonitor: ptr];
                let _: () = msg_send![ptr, release];
            }
            if monitors.local_monitor != 0 {
                let ptr = monitors.local_monitor as *mut AnyObject;
                let _: () = msg_send![cls, removeMonitor: ptr];
                let _: () = msg_send![ptr, release];
            }
        }
    });
    drop(monitors);
}

/// Owns the key-down tap thread; dropping it ends the thread and the tap.
#[cfg(target_os = "macos")]
struct KeyDownTap {
    stop: Arc<std::sync::atomic::AtomicBool>,
    run_loop: core_foundation::runloop::CFRunLoop,
}

#[cfg(target_os = "macos")]
impl Drop for KeyDownTap {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        self.run_loop.stop();
    }
}

/// Sets `pressed` on every key press, including shortcuts the system consumes.
///
/// NSEvent monitors never receive the Tab of Cmd+Tab, so switching apps twice
/// quickly looked like a bare double Cmd tap. The HID location sits before the
/// system handles its own shortcuts.
///
/// Accessibility normally covers this tap. A stale Input Monitoring entry from
/// an older signature still blocks it: `tccutil reset ListenEvent com.hiven.app`.
///
/// Default taps sit in the delivery path, so it runs on its own thread, only
/// sets a flag, and always passes the event through unchanged.
#[cfg(target_os = "macos")]
fn install_key_down_tap(pressed: Arc<std::sync::atomic::AtomicBool>) -> Option<KeyDownTap> {
    use core_foundation::base::TCFType;
    use core_foundation::mach_port::CFMachPortRef;
    use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop};
    use core_graphics::event::{
        CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventType,
        CallbackResult,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    unsafe extern "C" {
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("hiven-key-tap".into())
        .spawn(move || {
            let port = Arc::new(AtomicUsize::new(0));
            let callback_port = Arc::clone(&port);
            let tap = CGEventTap::new(
                CGEventTapLocation::HID,
                CGEventTapPlacement::HeadInsertEventTap,
                CGEventTapOptions::Default,
                vec![CGEventType::KeyDown],
                move |_, event_type, _| {
                    match event_type {
                        CGEventType::KeyDown => pressed.store(true, Ordering::Release),
                        CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput => {
                            let port = callback_port.load(Ordering::Relaxed);
                            if port != 0 {
                                // SAFETY: the callback only runs while the tap owns this port.
                                unsafe { CGEventTapEnable(port as CFMachPortRef, true) };
                            }
                        }
                        _ => {}
                    }
                    CallbackResult::Keep
                },
            );
            let Some((tap, source)) = tap.ok().and_then(|tap| {
                let source = tap.mach_port().create_runloop_source(0).ok()?;
                Some((tap, source))
            }) else {
                let _ = ready_tx.send(None);
                return;
            };
            port.store(tap.mach_port().as_concrete_TypeRef() as usize, Ordering::Relaxed);
            let run_loop = CFRunLoop::get_current();
            run_loop.add_source(&source, unsafe { kCFRunLoopDefaultMode });
            tap.enable();
            let _ = ready_tx.send(Some(run_loop));
            // The bounded wait covers a stop that lands just before the loop starts.
            while !thread_stop.load(Ordering::Acquire) {
                CFRunLoop::run_in_mode(
                    unsafe { kCFRunLoopDefaultMode },
                    Duration::from_secs(60),
                    false,
                );
            }
        })
        .ok()?;
    let run_loop = ready_rx.recv().ok()??;
    Some(KeyDownTap { stop, run_loop })
}

#[cfg(target_os = "macos")]
fn install_nsevent_monitors_on_main_thread(
    state: Arc<DoubleModifierHotkeyState>,
    app: tauri::AppHandle,
) -> Option<InstalledMonitors> {
    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};

    debug_assert!(objc2::MainThreadMarker::new().is_some());

    let mask: u64 = MACOS_NSEVENT_MONITOR_MASK;
    const FLAGS_CHANGED: u64 = 12; // NSEventTypeFlagsChanged

    // NSEventModifierFlags bit positions
    const CMD: u64 = 1 << 20;
    const SHIFT: u64 = 1 << 17;
    const OPTION: u64 = 1 << 19;
    const CTRL: u64 = 1 << 18;

    struct ListenerState {
        started_at: Instant,
        double_modifier: DoubleModifierListenerState,
    }

    let ls = Arc::new(Mutex::new(ListenerState {
        double_modifier: DoubleModifierListenerState::new(
            Duration::from_millis(DEFAULT_DOUBLE_MODIFIER_THRESHOLD_MS),
            DoubleModifier::Command,
        ),
        started_at: Instant::now(),
    }));

    // Set from the tap thread; consumed before each modifier change is judged.
    let key_pressed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let tap_pressed = Arc::clone(&key_pressed);
    let handle_event = move |event: *mut AnyObject,
                             state: &Arc<DoubleModifierHotkeyState>,
                             listener_state: &Arc<Mutex<ListenerState>>,
                             app: &tauri::AppHandle| {
        if event.is_null() {
            return;
        }
        let (enabled, modifier) = {
            let inner = state
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (inner.enabled, inner.modifier)
        };
        if !enabled {
            return;
        }

        let event_type: u64 = unsafe { msg_send![event, type] };
        let mut ls = match listener_state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let timestamp = ls.started_at.elapsed();

        if tap_pressed.swap(false, std::sync::atomic::Ordering::AcqRel) {
            ls.double_modifier.handle_other_key_down(timestamp);
        }
        if event_type == FLAGS_CHANGED {
            let flags: u64 = unsafe { msg_send![event, modifierFlags] };
            let (mod_now, has_other) = match modifier {
                DoubleModifier::Command => (flags & CMD != 0, flags & (CTRL | SHIFT | OPTION) != 0),
                DoubleModifier::Shift => (flags & SHIFT != 0, flags & (CTRL | CMD | OPTION) != 0),
                DoubleModifier::Option => (flags & OPTION != 0, flags & (CTRL | CMD | SHIFT) != 0),
            };
            if ls
                .double_modifier
                .handle_flags_changed(modifier, mod_now, has_other, timestamp)
            {
                // Drop lock before routing; route_pinned_launcher_hotkey schedules non-blocking
                // main-thread work + wakes the RunLoop directly without spawning an extra OS thread.
                drop(ls);
                route_pinned_launcher_hotkey(app.clone());
            }
        } else {
            // KeyDown or mouse down (e.g. Cmd+Click) — invalidate any in-progress double-tap
            ls.double_modifier.handle_other_key_down(timestamp);
        }
    };

    objc2::rc::autoreleasepool(|_| {
        let Some(cls) = AnyClass::get(c"NSEvent") else {
            hotkey_log("NSEvent class not found; cannot install double modifier monitor");
            eprintln!("[hiven] NSEvent class not found; double modifier hotkey disabled");
            return None;
        };

        let ls2 = Arc::clone(&ls);
        let state2 = Arc::clone(&state);
        let app2 = app.clone();
        let global_handler = handle_event.clone();

        let global_block = RcBlock::new(move |event: *mut AnyObject| {
            global_handler(event, &state2, &ls2, &app2);
        });

        let global_monitor: *mut AnyObject = unsafe {
            msg_send![
                cls,
                addGlobalMonitorForEventsMatchingMask: mask,
                handler: &*global_block
            ]
        };
        if global_monitor.is_null() {
            hotkey_log("NSEvent addGlobalMonitorForEventsMatchingMask returned null");
            eprintln!("[hiven] NSEvent global monitor installation returned null");
            return None;
        }
        // Retain the autoreleased monitor object so we can safely remove and release it later.
        let global_monitor: *mut AnyObject = unsafe { msg_send![global_monitor, retain] };

        let ls3 = Arc::clone(&ls);
        let state3 = Arc::clone(&state);
        let app3 = app.clone();
        let local_block = RcBlock::new(move |event: *mut AnyObject| -> *mut AnyObject {
            handle_event(event, &state3, &ls3, &app3);
            event
        });
        let local_monitor: *mut AnyObject = unsafe {
            msg_send![
                cls,
                addLocalMonitorForEventsMatchingMask: mask,
                handler: &*local_block
            ]
        };
        let (local_monitor_ptr, local_block_opt) = if local_monitor.is_null() {
            hotkey_log("NSEvent addLocalMonitorForEventsMatchingMask returned null");
            eprintln!("[hiven] NSEvent local monitor installation returned null");
            (0usize, None)
        } else {
            let retained: *mut AnyObject = unsafe { msg_send![local_monitor, retain] };
            (retained as usize, Some(local_block))
        };

        let key_tap = install_key_down_tap(key_pressed);
        if key_tap.is_none() {
            hotkey_log("Key-down event tap unavailable; Cmd+Tab may look like a double tap");
            eprintln!("[hiven] Key-down event tap unavailable for double modifier hotkey");
        }

        hotkey_log("NSEvent global and local monitors installed (local covers in-app focus)");
        Some(InstalledMonitors {
            global_monitor: global_monitor as usize,
            local_monitor: local_monitor_ptr,
            _global_block: global_block,
            _local_block: local_block_opt,
            _key_tap: key_tap,
        })
    })
}

#[cfg(target_os = "macos")]
fn route_pinned_launcher_hotkey(app: tauri::AppHandle) {
    hotkey_log("route_pinned_launcher_hotkey entered");

    hotkey_log("calling show_launcher_window_for_hotkey");
    if let Err(error) = crate::show_launcher_window_for_hotkey(app) {
        hotkey_log(&format!("show_launcher_window_for_hotkey ERROR: {}", error));
        eprintln!(
            "[hiven] Failed to show launcher window from double modifier hotkey: {}",
            error
        );
    } else {
        hotkey_log("show_launcher_window_for_hotkey returned Ok");
    }

    // Wake the main RunLoop AFTER submitting the closure via run_on_main_thread
    // (inside show_launcher_window_for_hotkey). If we wake before submitting,
    // the main thread may process the wake, find nothing pending, and go back
    // to sleep before the closure arrives. Waking after ensures the queued
    // closure is dispatched promptly.
    wake_main_runloop();
    hotkey_log("wake_main_runloop called");
}

/// Poke the main CFRunLoop so it wakes from any idle/nap state immediately.
#[cfg(target_os = "macos")]
fn wake_main_runloop() {
    use core_foundation::base::TCFType;
    use core_foundation::runloop::CFRunLoop;
    unsafe {
        core_foundation::runloop::CFRunLoopWakeUp(CFRunLoop::get_main().as_concrete_TypeRef());
    }
}

#[cfg(test)]
mod double_modifier_tests {
    use super::*;

    fn detector() -> DoubleModifierDetector {
        DoubleModifierDetector::new(Duration::from_millis(300))
    }

    fn default_detector() -> DoubleModifierDetector {
        DoubleModifierDetector::new(Duration::from_millis(DEFAULT_DOUBLE_MODIFIER_THRESHOLD_MS))
    }

    fn modifier_down(timestamp_ms: u64) -> KeyEvent {
        KeyEvent::new(
            Key::Modifier,
            KeyPhase::Down,
            timestamp_ms,
            Modifiers { other: false },
        )
    }

    fn modifier_up(timestamp_ms: u64) -> KeyEvent {
        KeyEvent::new(
            Key::Modifier,
            KeyPhase::Up,
            timestamp_ms,
            Modifiers { other: false },
        )
    }

    fn other_down(timestamp_ms: u64) -> KeyEvent {
        KeyEvent::new(
            Key::Other,
            KeyPhase::Down,
            timestamp_ms,
            Modifiers { other: true },
        )
    }

    fn modifier_combo_down(timestamp_ms: u64) -> KeyEvent {
        KeyEvent::new(
            Key::Modifier,
            KeyPhase::Down,
            timestamp_ms,
            Modifiers { other: true },
        )
    }

    fn timestamp(timestamp_ms: u64) -> Duration {
        Duration::from_millis(timestamp_ms)
    }

    #[test]
    fn double_modifier_within_threshold_triggers() {
        let mut detector = detector();

        assert!(!detector.handle_event(modifier_down(0)));
        assert!(!detector.handle_event(modifier_up(20)));
        assert!(!detector.handle_event(modifier_down(140)));
        assert!(detector.handle_event(modifier_up(160)));
    }

    #[test]
    fn default_double_modifier_window_accepts_500ms() {
        let mut detector = default_detector();

        assert!(!detector.handle_event(modifier_down(0)));
        assert!(!detector.handle_event(modifier_up(20)));
        assert!(!detector.handle_event(modifier_down(500)));
        assert!(detector.handle_event(modifier_up(520)));
    }

    #[test]
    fn listener_accepts_repeated_complete_double_taps() {
        let mut listener =
            DoubleModifierListenerState::new(Duration::from_millis(300), DoubleModifier::Command);
        for start in [0, 1_000] {
            for (offset, down, expected) in [
                (0, true, false),
                (20, false, false),
                (140, true, false),
                (160, false, true),
            ] {
                assert_eq!(
                    listener.handle_flags_changed(
                        DoubleModifier::Command,
                        down,
                        false,
                        timestamp(start + offset)
                    ),
                    expected
                );
            }
        }
    }

    #[test]
    fn listener_rejects_shortcuts_during_either_tap() {
        let mut listener =
            DoubleModifierListenerState::new(Duration::from_millis(300), DoubleModifier::Command);
        assert!(!listener.handle_flags_changed(DoubleModifier::Command, true, false, timestamp(0)));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            false,
            timestamp(20)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            false,
            timestamp(100)
        ));
        listener.handle_other_key_down(timestamp(110));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            false,
            timestamp(120)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            false,
            timestamp(160)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            true,
            timestamp(170)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            false,
            timestamp(180)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            false,
            timestamp(190)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            false,
            timestamp(220)
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            false,
            timestamp(240)
        ));
    }

    #[test]
    fn listener_invalidates_first_tap_when_other_modifier_is_pressed_between_taps() {
        let mut listener =
            DoubleModifierListenerState::new(Duration::from_millis(300), DoubleModifier::Command);

        assert!(!listener.handle_flags_changed(DoubleModifier::Command, true, false, timestamp(0),));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            false,
            timestamp(20),
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            false,
            true,
            timestamp(80),
        ));
        assert!(!listener.handle_flags_changed(
            DoubleModifier::Command,
            true,
            false,
            timestamp(140),
        ));
    }

    #[test]
    fn double_modifier_after_threshold_does_not_trigger() {
        let mut detector = detector();

        assert!(!detector.handle_event(modifier_down(0)));
        assert!(!detector.handle_event(modifier_up(20)));
        assert!(!detector.handle_event(modifier_down(380)));
    }

    #[test]
    fn double_modifier_with_interleaved_other_key_does_not_trigger() {
        let mut detector = detector();

        assert!(!detector.handle_event(modifier_down(0)));
        assert!(!detector.handle_event(modifier_up(20)));
        assert!(!detector.handle_event(other_down(80)));
        assert!(!detector.handle_event(modifier_down(140)));
    }

    #[test]
    fn double_modifier_with_key_combo_does_not_trigger() {
        let mut detector = detector();

        assert!(!detector.handle_event(modifier_combo_down(0)));
        assert!(!detector.handle_event(modifier_up(20)));
        assert!(!detector.handle_event(modifier_down(140)));
    }

    #[test]
    fn long_modifier_hold_then_second_down_does_not_trigger() {
        let mut detector = detector();

        assert!(!detector.handle_event(modifier_down(0)));
        assert!(!detector.handle_event(modifier_up(900)));
        assert!(!detector.handle_event(modifier_down(980)));
    }

    #[test]
    fn repeated_app_switching_never_triggers() {
        let mut listener =
            DoubleModifierListenerState::new(Duration::from_millis(500), DoubleModifier::Command);
        // Cmd down -> Tab -> Cmd up, three times inside the double-tap window.
        for start in [0, 200, 400] {
            for (offset, down) in [(0, true), (100, false)] {
                if !down {
                    listener.handle_other_key_down(timestamp(start + 50));
                }
                assert!(!listener.handle_flags_changed(
                    DoubleModifier::Command,
                    down,
                    false,
                    timestamp(start + offset)
                ));
            }
        }
    }

    #[test]
    fn cmd_click_resets_double_tap_and_never_misfires() {
        let mut listener =
            DoubleModifierListenerState::new(Duration::from_millis(300), DoubleModifier::Command);
        // First Cmd+Click: Cmd down -> mouse down (other) -> Cmd up
        assert!(!listener.handle_flags_changed(DoubleModifier::Command, true, false, timestamp(0)));
        listener.handle_other_key_down(timestamp(30));
        assert!(!listener.handle_flags_changed(DoubleModifier::Command, false, false, timestamp(60)));
        // Immediately followed by another Cmd+Click or single Cmd tap must not trigger
        assert!(!listener.handle_flags_changed(DoubleModifier::Command, true, false, timestamp(100)));
        assert!(!listener.handle_flags_changed(DoubleModifier::Command, false, false, timestamp(140)));

        #[cfg(target_os = "macos")]
        {
            assert_ne!(MACOS_NSEVENT_MONITOR_MASK & (1u64 << 1), 0); // LeftMouseDown
            assert_ne!(MACOS_NSEVENT_MONITOR_MASK & (1u64 << 3), 0); // RightMouseDown
            assert_ne!(MACOS_NSEVENT_MONITOR_MASK & (1u64 << 25), 0); // OtherMouseDown
        }
    }
}
