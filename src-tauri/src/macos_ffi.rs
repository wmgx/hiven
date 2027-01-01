//! Shared macOS C/Framework FFI declarations (ApplicationServices AX APIs & libproc).
//!
//! Single source of truth so `desktop_windows`, `desktop_processes`, `foreground_menus`,
//! and `paste_handoff` do not repeat diverging `extern "C"` blocks.

use core_foundation::base::{CFTypeID, CFTypeRef};
use core_foundation::dictionary::CFDictionaryRef;
use core_foundation::string::CFStringRef;
use std::os::raw::c_void;

pub(crate) type AXUIElementRef = *mut c_void;
pub(crate) type AXError = i32;

pub(crate) const AX_SUCCESS: AXError = 0;
pub(crate) const AX_VALUE_TYPE_CGPOINT: u32 = 1;
pub(crate) const AX_VALUE_TYPE_CGSIZE: u32 = 2;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    pub(crate) fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    pub(crate) fn AXUIElementGetTypeID() -> CFTypeID;
    pub(crate) fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    pub(crate) fn AXUIElementSetMessagingTimeout(
        element: AXUIElementRef,
        timeout_in_seconds: f32,
    ) -> AXError;
    pub(crate) fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    pub(crate) fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> AXError;
    pub(crate) fn AXUIElementPerformAction(
        element: AXUIElementRef,
        action: CFStringRef,
    ) -> AXError;
    pub(crate) fn AXValueGetValue(value: CFTypeRef, value_type: u32, out: *mut c_void) -> bool;
}

unsafe extern "C" {
    fn proc_pidpath(pid: libc::c_int, buffer: *mut libc::c_char, buffersize: u32) -> libc::c_int;
}

/// Thread-safe executable path lookup via `libproc` (`PROC_PIDPATHINFO_MAXSIZE = 4096`).
/// Safe to invoke from worker threads without touching AppKit.
pub(crate) fn proc_pidpath_string(pid: u32) -> Option<String> {
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;
    let pid_i32 = libc::c_int::try_from(pid).ok()?;
    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
    let len = unsafe {
        proc_pidpath(
            pid_i32,
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len() as u32,
        )
    };
    if len <= 0 {
        return None;
    }
    let slice = &buf[..(len as usize).min(buf.len())];
    let path = String::from_utf8_lossy(slice).trim().to_string();
    (!path.is_empty()).then_some(path)
}
