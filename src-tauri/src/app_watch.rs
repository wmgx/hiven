//! Native macOS `kqueue` (`EVFILT_VNODE`) watcher for installed application
//! directories. Parks at 0% CPU when idle, coalesces bursts with a kernel-timed
//! debounce window, and wakes cleanly via a self-pipe on application exit.

#[cfg(target_os = "macos")]
use std::ffi::CString;
#[cfg(target_os = "macos")]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
#[cfg(target_os = "macos")]
use std::os::unix::ffi::OsStrExt;
#[cfg(target_os = "macos")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use std::thread;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use tauri::Emitter;

pub(crate) const INSTALLED_APPS_CHANGED_EVENT: &str = "hiven://installed-apps-changed";

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InstalledAppsChangedPayload {
    reason: &'static str,
}

#[cfg(target_os = "macos")]
const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(1500);
#[cfg(target_os = "macos")]
const DEFAULT_MAX_WAIT: Duration = Duration::from_secs(6);
#[cfg(target_os = "macos")]
const VNODE_WATCH_FFLAGS: u32 =
    libc::NOTE_WRITE | libc::NOTE_RENAME | libc::NOTE_DELETE | libc::NOTE_EXTEND | libc::NOTE_REVOKE;
#[cfg(target_os = "macos")]
const VNODE_REOPEN_FFLAGS: u32 = libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE;
// macOS `<sys/fcntl.h>`: `#define F_SETNOSIGPIPE 73` (not yet re-exported by libc 0.2).
#[cfg(target_os = "macos")]
const F_SETNOSIGPIPE: libc::c_int = 73;

#[cfg(target_os = "macos")]
static INSTALLED_APPS_WATCHER: OnceLock<Mutex<Option<DirectoryChangeWatcher>>> = OnceLock::new();

#[cfg(target_os = "macos")]
fn macos_app_watch_dirs() -> Vec<PathBuf> {
    let mut dirs = crate::app_discovery::macos_app_discovery_roots();
    for extra in [
        PathBuf::from("/System/Applications/Utilities"),
        PathBuf::from("/Applications/Utilities"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs.into_iter().filter(|dir| dir.is_dir()).collect()
}

#[cfg(target_os = "macos")]
fn zeroed_kevent() -> libc::kevent {
    libc::kevent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    }
}

#[cfg(target_os = "macos")]
fn duration_to_timespec(duration: Duration) -> libc::timespec {
    libc::timespec {
        tv_sec: duration.as_secs().min(libc::time_t::MAX as u64) as libc::time_t,
        tv_nsec: duration.subsec_nanos() as libc::c_long,
    }
}

#[cfg(target_os = "macos")]
fn create_kqueue() -> Result<OwnedFd, std::io::Error> {
    let fd = unsafe { libc::kqueue() };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `kqueue` returned a valid, newly allocated descriptor (>= 0).
    let kq = unsafe { OwnedFd::from_raw_fd(fd) };
    let rc = unsafe { libc::fcntl(kq.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(kq)
}

#[cfg(target_os = "macos")]
fn configure_pipe_fd(fd: RawFd, disable_sigpipe: bool) -> Result<(), std::io::Error> {
    let rc = unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let rc = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if disable_sigpipe {
        // Best-effort defense against SIGPIPE if the read end already closed.
        let _ = unsafe { libc::fcntl(fd, F_SETNOSIGPIPE, 1) };
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn create_control_pipe() -> Result<(OwnedFd, OwnedFd), std::io::Error> {
    let mut fds = [-1 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `pipe` succeeded and initialized both descriptors. Wrap them immediately
    // so any subsequent `fcntl` failure closes both ends via RAII.
    let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    configure_pipe_fd(read_fd.as_raw_fd(), false)?;
    configure_pipe_fd(write_fd.as_raw_fd(), true)?;
    Ok((read_fd, write_fd))
}

#[cfg(target_os = "macos")]
fn register_kevent(kq: RawFd, change: &libc::kevent) -> Result<(), std::io::Error> {
    let rc = unsafe {
        libc::kevent(
            kq,
            change as *const libc::kevent,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    if rc < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn register_pipe_read(kq: RawFd, pipe_rx: RawFd) -> Result<(), std::io::Error> {
    let change = libc::kevent {
        ident: pipe_rx as usize,
        filter: libc::EVFILT_READ,
        flags: libc::EV_ADD | libc::EV_ENABLE,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    register_kevent(kq, &change)
}

#[cfg(target_os = "macos")]
fn register_vnode_watch(kq: RawFd, dir_fd: RawFd) -> Result<(), std::io::Error> {
    let change = libc::kevent {
        ident: dir_fd as usize,
        filter: libc::EVFILT_VNODE,
        flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR,
        fflags: VNODE_WATCH_FFLAGS,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    register_kevent(kq, &change)
}

#[cfg(target_os = "macos")]
fn open_dir_evtonly(path: &Path) -> Option<OwnedFd> {
    if !path.is_dir() {
        return None;
    }
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_EVTONLY | libc::O_CLOEXEC) };
    if fd < 0 {
        return None;
    }
    // SAFETY: `open` returned a valid, newly allocated descriptor (>= 0).
    Some(unsafe { OwnedFd::from_raw_fd(fd) })
}

#[cfg(target_os = "macos")]
struct WatchedDir {
    path: PathBuf,
    fd: Option<OwnedFd>,
}

#[cfg(target_os = "macos")]
impl WatchedDir {
    fn open_and_register(path: PathBuf, kq: RawFd) -> Option<Self> {
        let fd = open_dir_evtonly(&path)?;
        if register_vnode_watch(kq, fd.as_raw_fd()).is_err() {
            return None;
        }
        Some(Self { path, fd: Some(fd) })
    }

    fn raw_fd(&self) -> Option<RawFd> {
        self.fd.as_ref().map(AsRawFd::as_raw_fd)
    }

    fn reopen_and_register(&mut self, kq: RawFd) {
        // Closing the old descriptor automatically removes its knotes from `kq`.
        self.fd = None;
        self.reopen_if_missing(kq);
    }

    fn reopen_if_missing(&mut self, kq: RawFd) {
        if self.fd.is_none() {
            if let Some(fd) = open_dir_evtonly(&self.path) {
                if register_vnode_watch(kq, fd.as_raw_fd()).is_ok() {
                    self.fd = Some(fd);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn reopen_missing_dirs(watched: &mut [WatchedDir], kq: RawFd) {
    for entry in watched {
        entry.reopen_if_missing(kq);
    }
}

#[cfg(target_os = "macos")]
fn run_watch_loop<F>(
    kq: OwnedFd,
    shutdown_rx: OwnedFd,
    mut watched: Vec<WatchedDir>,
    debounce: Duration,
    max_wait: Duration,
    mut on_change: F,
) where
    F: FnMut(),
{
    let shutdown_rx_ident = shutdown_rx.as_raw_fd() as usize;
    let mut pending_since: Option<Instant> = None;
    let mut pending_deadline: Option<Instant> = None;
    let mut events = [zeroed_kevent(); 32];

    loop {
        let ts_storage: libc::timespec;
        let timeout_ptr = match pending_deadline {
            None => std::ptr::null(),
            Some(deadline) => {
                let now = Instant::now();
                ts_storage = if now >= deadline {
                    libc::timespec {
                        tv_sec: 0,
                        tv_nsec: 0,
                    }
                } else {
                    duration_to_timespec(deadline.duration_since(now))
                };
                &ts_storage as *const libc::timespec
            }
        };

        let n = unsafe {
            libc::kevent(
                kq.as_raw_fd(),
                std::ptr::null(),
                0,
                events.as_mut_ptr(),
                events.len() as libc::c_int,
                timeout_ptr,
            )
        };

        if n < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            // Unrecoverable kqueue error — exit rather than busy-spinning.
            break;
        }

        if n == 0 {
            if pending_deadline.is_some() {
                pending_since = None;
                pending_deadline = None;
                reopen_missing_dirs(&mut watched, kq.as_raw_fd());
                on_change();
            }
            continue;
        }

        let mut shutdown_requested = false;
        let mut saw_dir_change = false;
        let mut reopen_indices: Vec<usize> = Vec::new();

        for ev in &events[..(n as usize)] {
            if ev.filter == libc::EVFILT_READ && ev.ident == shutdown_rx_ident {
                shutdown_requested = true;
                break;
            }
            if ev.filter == libc::EVFILT_VNODE {
                saw_dir_change = true;
                if (ev.fflags & VNODE_REOPEN_FFLAGS) != 0 {
                    if let Some(idx) = watched
                        .iter()
                        .position(|entry| entry.raw_fd() == Some(ev.ident as RawFd))
                    {
                        if !reopen_indices.contains(&idx) {
                            reopen_indices.push(idx);
                        }
                    }
                }
            }
        }

        if shutdown_requested {
            break;
        }

        for idx in reopen_indices {
            watched[idx].reopen_and_register(kq.as_raw_fd());
        }

        if saw_dir_change {
            let now = Instant::now();
            let since = *pending_since.get_or_insert(now);
            let max_deadline = since + max_wait;
            pending_deadline = Some((now + debounce).min(max_deadline));

            if now >= max_deadline {
                pending_since = None;
                pending_deadline = None;
                reopen_missing_dirs(&mut watched, kq.as_raw_fd());
                on_change();
            }
        } else if let Some(deadline) = pending_deadline {
            if Instant::now() >= deadline {
                pending_since = None;
                pending_deadline = None;
                reopen_missing_dirs(&mut watched, kq.as_raw_fd());
                on_change();
            }
        }
    }
}

/// Watches one or more directories via macOS `kqueue` (`EVFILT_VNODE`) and
/// invokes a callback after coalescing bursts with a kernel-timed debounce.
#[cfg(target_os = "macos")]
pub(crate) struct DirectoryChangeWatcher {
    shutdown_tx: Option<OwnedFd>,
    thread: Option<thread::JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
impl DirectoryChangeWatcher {
    pub(crate) fn start<F>(
        dirs: Vec<PathBuf>,
        debounce: Duration,
        max_wait: Duration,
        on_change: F,
    ) -> Result<Self, String>
    where
        F: FnMut() + Send + 'static,
    {
        let kq = create_kqueue().map_err(|e| format!("kqueue: {e}"))?;
        let (shutdown_rx, shutdown_tx) =
            create_control_pipe().map_err(|e| format!("control pipe: {e}"))?;
        register_pipe_read(kq.as_raw_fd(), shutdown_rx.as_raw_fd())
            .map_err(|e| format!("register control pipe: {e}"))?;

        let mut deduped_dirs: Vec<PathBuf> = Vec::new();
        for dir in dirs {
            if !deduped_dirs.contains(&dir) {
                deduped_dirs.push(dir);
            }
        }

        let mut watched: Vec<WatchedDir> = Vec::new();
        for dir in deduped_dirs {
            if let Some(entry) = WatchedDir::open_and_register(dir, kq.as_raw_fd()) {
                watched.push(entry);
            }
        }

        if watched.is_empty() {
            return Err("no watchable directories".to_string());
        }

        let effective_max_wait = max_wait.max(debounce);
        let thread = thread::Builder::new()
            .name("hiven-app-watch".into())
            .spawn(move || {
                run_watch_loop(
                    kq,
                    shutdown_rx,
                    watched,
                    debounce,
                    effective_max_wait,
                    on_change,
                );
            })
            .map_err(|e| format!("spawn watcher thread: {e}"))?;

        Ok(Self {
            shutdown_tx: Some(shutdown_tx),
            thread: Some(thread),
        })
    }

    pub(crate) fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let signal: u8 = 1;
            // Wake `kevent` immediately; dropping `tx` right afterwards also closes the pipe.
            let _ = unsafe {
                libc::write(
                    tx.as_raw_fd(),
                    (&signal as *const u8).cast::<libc::c_void>(),
                    1,
                )
            };
            drop(tx);
        }
        if let Some(handle) = self.thread.take() {
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for DirectoryChangeWatcher {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn start_installed_apps_watcher(app: tauri::AppHandle) {
    let slot = INSTALLED_APPS_WATCHER.get_or_init(|| Mutex::new(None));
    let Ok(mut guard) = slot.lock() else {
        return;
    };
    if guard.is_some() {
        return;
    }

    let dirs = macos_app_watch_dirs();
    if dirs.is_empty() {
        return;
    }

    match DirectoryChangeWatcher::start(dirs, DEFAULT_DEBOUNCE, DEFAULT_MAX_WAIT, move || {
        let _ = app.emit(
            INSTALLED_APPS_CHANGED_EVENT,
            InstalledAppsChangedPayload { reason: "fs-watch" },
        );
    }) {
        Ok(watcher) => {
            *guard = Some(watcher);
        }
        Err(error) => {
            log::warn!(
                "[app_watch] failed to start installed apps directory watcher: {}",
                error
            );
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn shutdown_installed_apps_watcher() {
    let Some(slot) = INSTALLED_APPS_WATCHER.get() else {
        return;
    };
    let watcher = slot.lock().ok().and_then(|mut guard| guard.take());
    if let Some(mut watcher) = watcher {
        watcher.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_apps_changed_event_contract_matches_frontend() {
        assert_eq!(
            INSTALLED_APPS_CHANGED_EVENT,
            "hiven://installed-apps-changed"
        );
        let value = serde_json::to_value(InstalledAppsChangedPayload { reason: "fs-watch" })
            .expect("serialize payload");
        assert_eq!(value, serde_json::json!({ "reason": "fs-watch" }));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn triggers_once_after_debounce_when_app_bundle_created() {
        use std::fs;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{mpsc, Arc};

        let dir = tempfile::tempdir().expect("create tempdir");
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel();
        let calls_cb = Arc::clone(&calls);

        let mut watcher = DirectoryChangeWatcher::start(
            vec![dir.path().to_path_buf()],
            Duration::from_millis(60),
            Duration::from_secs(2),
            move || {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                let _ = tx.send(());
            },
        )
        .expect("start watcher");

        fs::create_dir(dir.path().join("Sample.app")).expect("create mock .app bundle");

        rx.recv_timeout(Duration::from_secs(2))
            .expect("expected debounced callback after .app creation");
        assert!(
            rx.recv_timeout(Duration::from_millis(180)).is_err(),
            "should not emit spurious duplicate callbacks while idle"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        watcher.shutdown();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn coalesces_burst_of_directory_mutations_into_single_callback() {
        use std::fs;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{mpsc, Arc};

        let dir = tempfile::tempdir().expect("create tempdir");
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel();
        let calls_cb = Arc::clone(&calls);

        let mut watcher = DirectoryChangeWatcher::start(
            vec![dir.path().to_path_buf()],
            Duration::from_millis(100),
            Duration::from_secs(2),
            move || {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                let _ = tx.send(());
            },
        )
        .expect("start watcher");

        let app1 = dir.path().join("App1.app");
        let app1_renamed = dir.path().join("App1Renamed.app");
        let app2 = dir.path().join("App2.app");
        let app3 = dir.path().join("App3.app");

        fs::create_dir(&app1).expect("create app1");
        thread::sleep(Duration::from_millis(5));
        fs::create_dir(&app2).expect("create app2");
        thread::sleep(Duration::from_millis(5));
        fs::rename(&app1, &app1_renamed).expect("rename app1");
        thread::sleep(Duration::from_millis(5));
        fs::create_dir(&app3).expect("create app3");
        thread::sleep(Duration::from_millis(5));
        fs::remove_dir(&app2).expect("remove app2");

        rx.recv_timeout(Duration::from_secs(2))
            .expect("expected single coalesced callback for burst");
        assert!(
            rx.recv_timeout(Duration::from_millis(220)).is_err(),
            "burst of 5 mutations should coalesce into 1 callback"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        watcher.shutdown();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn shutdown_unblocks_idle_watcher_promptly() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().expect("create tempdir");
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = Arc::clone(&calls);

        let mut watcher = DirectoryChangeWatcher::start(
            vec![dir.path().to_path_buf()],
            Duration::from_millis(500),
            Duration::from_secs(5),
            move || {
                calls_cb.fetch_add(1, Ordering::SeqCst);
            },
        )
        .expect("start watcher");

        // Let the background thread settle into infinite kernel `kevent` sleep.
        thread::sleep(Duration::from_millis(30));

        let started = Instant::now();
        watcher.shutdown();
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(300),
            "idle watcher shutdown took {:?}, expected < 300ms",
            elapsed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Second shutdown must be an instant no-op.
        watcher.shutdown();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reattaches_after_watched_directory_is_recreated() {
        use std::fs;
        use std::sync::mpsc;

        let parent = tempfile::tempdir().expect("create parent tempdir");
        let apps_dir = parent.path().join("Applications");
        fs::create_dir(&apps_dir).expect("create watched subdir");

        let (tx, rx) = mpsc::channel();
        let mut watcher = DirectoryChangeWatcher::start(
            vec![apps_dir.clone()],
            Duration::from_millis(60),
            Duration::from_secs(2),
            move || {
                let _ = tx.send(());
            },
        )
        .expect("start watcher");

        fs::remove_dir(&apps_dir).expect("remove watched subdir");
        fs::create_dir(&apps_dir).expect("recreate watched subdir");

        rx.recv_timeout(Duration::from_secs(2))
            .expect("expected callback after watched dir delete+recreate");

        fs::create_dir(apps_dir.join("Recovered.app")).expect("create app in recreated dir");
        rx.recv_timeout(Duration::from_secs(2))
            .expect("expected callback after watcher re-attached to recreated dir");

        watcher.shutdown();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn max_wait_flushes_during_continuous_churn() {
        use std::fs;
        use std::sync::mpsc;

        let dir = tempfile::tempdir().expect("create tempdir");
        let (tx, rx) = mpsc::channel();
        let mut watcher = DirectoryChangeWatcher::start(
            vec![dir.path().to_path_buf()],
            Duration::from_millis(80),
            Duration::from_millis(180),
            move || {
                let _ = tx.send(());
            },
        )
        .expect("start watcher");

        let mut flushed_while_churning = false;
        for i in 0..30 {
            let entry = dir.path().join(format!("Churn{i}.app"));
            fs::create_dir(&entry).expect("create churn app");
            thread::sleep(Duration::from_millis(25));
            if rx.try_recv().is_ok() {
                flushed_while_churning = true;
                break;
            }
        }

        assert!(
            flushed_while_churning,
            "expected max_wait cap to flush callback despite continuous mutations"
        );

        watcher.shutdown();
    }
}
