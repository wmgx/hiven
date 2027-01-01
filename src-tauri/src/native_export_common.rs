//! Shared primitives for native-owned one-shot file exports (`host_text_export`
//! and `plugin_png_export`).
//!
//! Keeps default export directory resolution, atomic temp-file persistence, and
//! bounded lease TTL pruning in one place while letting each export flow retain
//! its own strongly typed lease and validation semantics.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Resource, ResourceId, ResourceTable};

pub(crate) const MAX_PENDING_EXPORTS: usize = 4;
pub(crate) const PREPARED_LEASE_TTL: Duration = Duration::from_secs(5 * 60);

#[cfg(desktop)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExportDirPreference {
    Documents,
    Pictures,
    #[allow(dead_code)]
    Desktop,
}

/// Returns the first existing absolute directory from an ordered list of
/// candidate directory lookups (e.g. Documents/Pictures/Desktop → Downloads → Home).
pub(crate) fn first_existing_absolute_dir<I, E>(candidates: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = Result<PathBuf, E>>,
{
    candidates
        .into_iter()
        .filter_map(Result::ok)
        .find(|path| path.is_absolute() && path.is_dir())
}

#[cfg(desktop)]
pub(crate) fn resolve_default_export_dir<R: tauri::Runtime>(
    paths: &tauri::path::PathResolver<R>,
    preference: ExportDirPreference,
) -> Option<PathBuf> {
    let primary = match preference {
        ExportDirPreference::Documents => paths.document_dir(),
        ExportDirPreference::Pictures => paths.picture_dir(),
        ExportDirPreference::Desktop => paths.desktop_dir(),
    };
    first_existing_absolute_dir([primary, paths.download_dir(), paths.home_dir()])
}

/// Returns true once `prepared_at` has reached or exceeded `ttl` relative to `now`.
pub(crate) fn is_lease_expired(prepared_at: Instant, now: Instant, ttl: Duration) -> bool {
    now.saturating_duration_since(prepared_at) >= ttl
}

/// Checks that `table` still holds the exact `Arc` instance at `id` (guards
/// against ResourceId reuse after close/replace).
pub(crate) fn table_has_resource<T: Resource>(
    table: &ResourceTable,
    id: ResourceId,
    expected: &Arc<T>,
) -> bool {
    table
        .get::<T>(id)
        .is_ok_and(|existing| Arc::ptr_eq(&existing, expected))
}

/// Evicts expired leases of type `T` from `table` and returns the count of
/// remaining live leases.
pub(crate) fn prune_expired_leases<T: Resource>(
    table: &mut ResourceTable,
    is_expired: impl Fn(&Arc<T>) -> bool,
) -> usize {
    let leases: Vec<_> = table
        .names()
        .filter_map(|(id, _)| table.get::<T>(id).ok().map(|lease| (id, lease)))
        .collect();
    let mut live = 0usize;
    for (id, lease) in leases {
        if is_expired(&lease) {
            let _ = table.take::<T>(id);
        } else {
            live += 1;
        }
    }
    live
}

/// Writes `bytes` into a sibling temporary file, fsyncs it, and atomically
/// persists it to `destination` (honoring `no_clobber` when requested).
pub(crate) fn write_file_atomic_with(
    destination: &Path,
    bytes: &[u8],
    no_clobber: bool,
    write_error: &str,
    write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| write_error.to_string())?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|_| write_error.to_string())?;
    write(temporary.as_file_mut(), bytes).map_err(|_| write_error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| write_error.to_string())?;
    if no_clobber {
        temporary
            .persist_noclobber(destination)
            .map_err(|_| write_error.to_string())?;
    } else {
        temporary
            .persist(destination)
            .map_err(|_| write_error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct DummyLease {
        prepared_at: Option<Instant>,
    }

    impl Resource for DummyLease {}

    #[test]
    fn resolves_first_existing_absolute_directory_with_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist");
        let file = dir.path().join("not-a-dir.txt");
        std::fs::write(&file, b"hi").unwrap();
        let fallback = dir.path().join("downloads");
        std::fs::create_dir(&fallback).unwrap();
        let relative = PathBuf::from("relative/path");

        let chosen = first_existing_absolute_dir([
            Err::<PathBuf, &str>("unavailable"),
            Ok(missing),
            Ok(file),
            Ok(relative),
            Ok(fallback.clone()),
        ]);
        assert_eq!(chosen, Some(fallback));

        let none: Option<PathBuf> = first_existing_absolute_dir([Err::<PathBuf, &str>("err")]);
        assert_eq!(none, None);
    }

    #[test]
    fn atomic_write_supports_overwrite_noclobber_and_cleanup_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("out.dat");

        write_file_atomic_with(&target, b"v1", true, "WRITE_ERR", |file, bytes| {
            file.write_all(bytes)
        })
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"v1");

        // no_clobber must reject overwriting an existing file without touching it.
        assert_eq!(
            write_file_atomic_with(&target, b"v2", true, "WRITE_ERR", |file, bytes| {
                file.write_all(bytes)
            })
            .unwrap_err(),
            "WRITE_ERR"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"v1");

        // Failed write leaves destination intact and removes temp file.
        assert_eq!(
            write_file_atomic_with(&target, b"v3", false, "WRITE_ERR", |file, _| {
                file.write_all(b"partial")?;
                Err(std::io::Error::other("simulated failure"))
            })
            .unwrap_err(),
            "WRITE_ERR"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"v1");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        // Overwrite replaces atomically.
        write_file_atomic_with(&target, b"v4", false, "WRITE_ERR", |file, bytes| {
            file.write_all(bytes)
        })
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"v4");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn lease_ttl_and_pruning_remove_only_expired_entries() {
        let now = Instant::now();
        let mut table = ResourceTable::default();
        let expired = Arc::new(DummyLease {
            prepared_at: Some(now),
        });
        let fresh = Arc::new(DummyLease {
            prepared_at: Some(now + Duration::from_secs(60)),
        });
        let pending = Arc::new(DummyLease { prepared_at: None });

        let expired_id = table.add_arc(expired.clone());
        let fresh_id = table.add_arc(fresh.clone());
        let pending_id = table.add_arc(pending.clone());

        let check_at = now + PREPARED_LEASE_TTL;
        let live = prune_expired_leases::<DummyLease>(&mut table, |lease| {
            lease
                .prepared_at
                .is_some_and(|at| is_lease_expired(at, check_at, PREPARED_LEASE_TTL))
        });

        assert_eq!(live, 2);
        assert!(!table_has_resource(&table, expired_id, &expired));
        assert!(table_has_resource(&table, fresh_id, &fresh));
        assert!(table_has_resource(&table, pending_id, &pending));
    }
}
