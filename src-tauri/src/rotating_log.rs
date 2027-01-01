//! Shared soft-rotating append log writer and bounded background channel.
//!
//! Keeps the log file handle open across lines (avoiding per-line `metadata` +
//! `open` + `close` syscalls on hot paths) and rotates `<name>.<ext>` to
//! `<name>.<ext>.1` once `max_bytes` is reached.

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc::{self, SyncSender};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};

pub(crate) const DEFAULT_ROTATE_BYTES: u64 = 5 * 1024 * 1024;

pub(crate) struct RotatingFileWriter {
    resolve_path: Box<dyn Fn() -> Result<PathBuf, String> + Send>,
    backup_extension: &'static str,
    max_bytes: u64,
    file: Option<fs::File>,
    written: u64,
}

impl RotatingFileWriter {
    pub(crate) fn new(
        resolve_path: impl Fn() -> Result<PathBuf, String> + Send + 'static,
        backup_extension: &'static str,
        max_bytes: u64,
    ) -> Self {
        Self {
            resolve_path: Box::new(resolve_path),
            backup_extension,
            max_bytes,
            file: None,
            written: 0,
        }
    }

    fn open(&mut self) -> Option<&mut fs::File> {
        if self.file.is_none() {
            let path = (self.resolve_path)().ok()?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).ok()?;
            }
            let file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .ok()?;
            self.written = file.metadata().map(|meta| meta.len()).unwrap_or(0);
            self.file = Some(file);
        }
        self.file.as_mut()
    }

    fn rotate(&mut self) {
        self.file = None;
        if let Ok(path) = (self.resolve_path)() {
            let _ = fs::rename(&path, path.with_extension(self.backup_extension));
        }
        self.written = 0;
    }

    pub(crate) fn write_line(&mut self, line: &str) {
        if self.file.is_none() {
            let _ = self.open();
        }
        if self.written >= self.max_bytes {
            self.rotate();
        }
        let Some(file) = self.open() else { return };
        if writeln!(file, "{}", line).is_ok() {
            self.written += line.len() as u64 + 1;
        } else {
            // Reopen on the next line (e.g. if the log directory was removed).
            self.file = None;
        }
    }

    pub(crate) fn flush(&mut self) {
        if let Some(file) = self.file.as_mut() {
            let _ = file.flush();
        }
    }
}

/// Bounded background writer channel so main-thread / NSEvent / perf paths never
/// block on disk I/O. If the disk stalls and the channel fills, lines drop instead
/// of growing memory without bound.
pub(crate) struct AsyncRotatingLog {
    sender: Mutex<Option<SyncSender<String>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl AsyncRotatingLog {
    pub(crate) fn spawn(
        thread_name: &'static str,
        capacity: usize,
        mut writer: RotatingFileWriter,
    ) -> Self {
        let (tx, rx) = mpsc::sync_channel::<String>(capacity);
        let handle = thread::Builder::new()
            .name(thread_name.into())
            .spawn(move || {
                for line in rx {
                    writer.write_line(&line);
                }
                writer.flush();
            })
            .ok();
        Self {
            sender: Mutex::new(Some(tx)),
            handle: Mutex::new(handle),
        }
    }

    pub(crate) fn send(&self, line: String) {
        if let Ok(guard) = self.sender.lock() {
            if let Some(sender) = guard.as_ref() {
                let _ = sender.try_send(line);
            }
        }
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut sender) = self.sender.lock() {
            sender.take();
        }
        if let Ok(mut handle) = self.handle.lock() {
            if let Some(join_handle) = handle.take() {
                let _ = join_handle.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotating_file_writer_rotates_once_file_reaches_limit() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("nested").join("hotkey.log");
        let rotated_path = dir.path().join("nested").join("hotkey.log.1");
        let path_for_writer = log_path.clone();

        let mut writer = RotatingFileWriter::new(
            move || Ok(path_for_writer.clone()),
            "log.1",
            32,
        );

        writer.write_line("first-line-1234567890");
        writer.write_line("second-line-1234567890");
        writer.flush();
        assert!(!rotated_path.exists());

        // Active log is now >= 32 bytes; next write rotates it to hotkey.log.1 first.
        writer.write_line("third-after-rotate");
        writer.flush();

        assert!(rotated_path.exists());
        let rotated_contents = fs::read_to_string(&rotated_path).unwrap();
        assert!(rotated_contents.contains("first-line-1234567890"));
        assert!(rotated_contents.contains("second-line-1234567890"));
        let active_contents = fs::read_to_string(&log_path).unwrap();
        assert_eq!(active_contents, "third-after-rotate\n");
    }

    #[test]
    fn async_rotating_log_flushes_pending_lines_on_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("perf.ndjson");
        let path_for_writer = log_path.clone();

        let log = AsyncRotatingLog::spawn(
            "test-rotating-log",
            16,
            RotatingFileWriter::new(
                move || Ok(path_for_writer.clone()),
                "ndjson.1",
                DEFAULT_ROTATE_BYTES,
            ),
        );
        log.send("{\"seq\":1}".to_string());
        log.send("{\"seq\":2}".to_string());
        log.shutdown();

        let contents = fs::read_to_string(&log_path).unwrap();
        assert_eq!(contents, "{\"seq\":1}\n{\"seq\":2}\n");
    }
}
