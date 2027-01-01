use crate::ipc_guard::{reject_toast_hud, reject_toast_hud_label, require_host_window};
#[cfg(target_os = "macos")]
use crate::macos_panel::{nsstring_to_rust, nsstring_utf8};
use base64::Engine;
use tauri::{image::JsImage, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

const MAX_CLIPBOARD_IMAGE_SIDE: u32 = 8192;
const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_CLIPBOARD_PNG_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPublicImagePng {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub hash: String,
    pub change_count: Option<i64>,
}

enum RawClipboardImage {
    None,
    #[cfg(target_os = "macos")]
    Png {
        bytes: Vec<u8>,
        change_count: Option<i64>,
    },
    Rgba {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        change_count: Option<i64>,
    },
}

fn is_valid_clipboard_image_size(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width <= MAX_CLIPBOARD_IMAGE_SIDE
        && height <= MAX_CLIPBOARD_IMAGE_SIDE
        && u64::from(width) * u64::from(height) <= MAX_CLIPBOARD_IMAGE_PIXELS
}

fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 24 || &bytes[0..8] != PNG_SIG {
        return None;
    }
    let ihdr_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if ihdr_len != 13 || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if !is_valid_clipboard_image_size(width, height) {
        return None;
    }
    Some((width, height))
}

fn hash_sampled_image_bytes(bytes: &[u8], width: u32, height: u32) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    let mut mix = |b: u8| {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    };
    for value in [width, height, bytes.len() as u32] {
        mix((value & 0xff) as u8);
        mix(((value >> 8) & 0xff) as u8);
        mix(((value >> 16) & 0xff) as u8);
    }
    let len = bytes.len();
    let step = (len / 512).max(1);
    let mut i = 0;
    while i < len {
        mix(bytes[i]);
        i += step;
    }
    if let Some(&last) = bytes.last() {
        mix(last);
    }
    format!("img:{width}x{height}:{hash:x}")
}

fn encode_rgba_to_png_fast(rgba: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    if !is_valid_clipboard_image_size(width, height) {
        return None;
    }
    let expected_len = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if rgba.len() != expected_len {
        return None;
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(rgba).ok()?;
    }
    if out.is_empty() || out.len() > MAX_CLIPBOARD_PNG_BYTES {
        return None;
    }
    Some(out)
}

fn build_public_image_png_from_png_bytes(
    bytes: &[u8],
    change_count: Option<i64>,
) -> Option<ClipboardPublicImagePng> {
    if bytes.is_empty() || bytes.len() > MAX_CLIPBOARD_PNG_BYTES {
        return None;
    }
    let (width, height) = parse_png_dimensions(bytes)?;
    let hash = hash_sampled_image_bytes(bytes, width, height);
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(ClipboardPublicImagePng {
        data_url: format!("data:image/png;base64,{encoded}"),
        width,
        height,
        hash,
        change_count,
    })
}

#[path = "history_copy_clipboard.rs"]
mod history_copy_clipboard;
static HISTORY_COPY: std::sync::Mutex<history_copy_clipboard::HistoryCopy> =
    std::sync::Mutex::new(history_copy_clipboard::HistoryCopy::new());

// NSPasteboard's cache is shared with WebKit and our privacy/file readers.
// The clipboard plugin's own mutex cannot protect those other callers.
pub(crate) fn with_clipboard<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce(tauri::AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    let operation = move || operation(handle);
    #[cfg(target_os = "macos")]
    {
        let run = move || {
            debug_assert!(objc2::MainThreadMarker::new().is_some());
            crate::telemetry::catch_objc_exception("clipboard", move || {
                objc2::rc::autoreleasepool(|_| operation())
            })?
        };
        if objc2::MainThreadMarker::new().is_some() {
            return run();
        }
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(run());
        })
        .map_err(|error| error.to_string())?;
        rx.recv().map_err(|error| error.to_string())?
    }
}

pub(crate) async fn with_clipboard_async<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce(tauri::AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    // Uses tokio::sync::oneshot so async workers never block waiting on AppKit main thread.
    let operation = move || operation(handle);
    #[cfg(target_os = "macos")]
    {
        let run = move || {
            debug_assert!(objc2::MainThreadMarker::new().is_some());
            crate::telemetry::catch_objc_exception("clipboard", move || {
                objc2::rc::autoreleasepool(|_| operation())
            })?
        };
        if objc2::MainThreadMarker::new().is_some() {
            return run();
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(run());
        })
        .map_err(|error| error.to_string())?;
        rx.await.map_err(|error| error.to_string())?
    }
}

#[tauri::command]
pub async fn clipboard_write_text(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    text: String,
    record_in_history: Option<bool>,
) -> Result<(), String> {
    reject_toast_hud_label(window.label())?;
    let result = with_clipboard_async(&app, move |app| {
        let mut history = HISTORY_COPY.lock().map_err(|_| "Clipboard unavailable")?;
        history.write(text, record_in_history != Some(false), |text| {
            write_owned_text(&app, text)
        })
    })
    .await;
    if result.is_ok() {
        crate::clipboard_watch::notify_clipboard_watch_activity();
    }
    result
}

#[cfg(target_os = "macos")]
unsafe fn read_macos_public_image_raw_from_board(
    board: *mut objc2::runtime::AnyObject,
    fallback_rgba: impl FnOnce() -> Result<tauri::image::Image<'static>, String>,
) -> Result<RawClipboardImage, String> {
    use objc2::{class, msg_send, runtime::AnyObject};

    if board.is_null() {
        return Ok(RawClipboardImage::None);
    }
    let revision: isize = msg_send![board, changeCount];
    if has_private_marker(board)? {
        return Ok(RawClipboardImage::None);
    }
    let types: *mut AnyObject = msg_send![board, types];
    if types.is_null() {
        return Ok(RawClipboardImage::None);
    }

    let contains_type = |uti: &std::ffi::CStr| -> bool {
        let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: uti.as_ptr()];
        if kind.is_null() {
            return false;
        }
        msg_send![types, containsObject: kind]
    };

    // Fast path: macOS screenshots & browser copies already carry `public.png`.
    // Copying raw NSData avoids decoding 10MB+ RGBA on the main thread and
    // skips canvas re-encoding on the WebView thread altogether.
    if contains_type(c"public.png") {
        let png_kind: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: c"public.png".as_ptr()];
        let data: *mut AnyObject = msg_send![board, dataForType: png_kind];
        if !data.is_null() {
            let len: usize = msg_send![data, length];
            let ptr: *const u8 = msg_send![data, bytes];
            if !ptr.is_null() && len > 0 && len <= MAX_CLIPBOARD_PNG_BYTES {
                let bytes = std::slice::from_raw_parts(ptr, len).to_vec();
                let current: isize = msg_send![board, changeCount];
                return Ok(if current == revision {
                    RawClipboardImage::Png {
                        bytes,
                        change_count: Some(revision as i64),
                    }
                } else {
                    RawClipboardImage::None
                });
            }
            return Ok(RawClipboardImage::None);
        }
    }

    // Rare non-PNG image clipboard (e.g. TIFF-only from Preview/Keynote):
    // read RGBA natively and let the worker thread encode PNG + base64.
    if contains_type(c"public.tiff")
        || contains_type(c"public.jpeg")
        || contains_type(c"public.heic")
    {
        let Ok(image) = fallback_rgba() else {
            return Ok(RawClipboardImage::None);
        };
        let current: isize = msg_send![board, changeCount];
        if current != revision {
            return Ok(RawClipboardImage::None);
        }
        return Ok(RawClipboardImage::Rgba {
            width: image.width(),
            height: image.height(),
            rgba: image.rgba().to_vec(),
            change_count: Some(revision as i64),
        });
    }

    Ok(RawClipboardImage::None)
}

/// Fast launcher clipboard image reader: copies raw `public.png` bytes on the
/// main thread (zero pixel decode) and performs PNG header validation + base64
/// (or fast Rust PNG encoding for TIFF-only images) on a background worker thread.
#[tauri::command]
pub async fn clipboard_read_public_image_png(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<Option<ClipboardPublicImagePng>, String> {
    require_host_window(&window)?;
    let raw = with_clipboard_async(&app, |app| {
        #[cfg(target_os = "macos")]
        unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            read_macos_public_image_raw_from_board(board, || {
                app.clipboard()
                    .read_image()
                    .map(|image| image.to_owned())
                    .map_err(|error| error.to_string())
            })
        }
    })
    .await?;

    tauri::async_runtime::spawn_blocking(move || match raw {
        RawClipboardImage::None => None,
        #[cfg(target_os = "macos")]
        RawClipboardImage::Png {
            bytes,
            change_count,
        } => build_public_image_png_from_png_bytes(&bytes, change_count),
        RawClipboardImage::Rgba {
            rgba,
            width,
            height,
            change_count,
        } => {
            let png_bytes = encode_rgba_to_png_fast(&rgba, width, height)?;
            build_public_image_png_from_png_bytes(&png_bytes, change_count)
        }
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn clipboard_read_image(webview: tauri::Webview) -> Result<tauri::ResourceId, String> {
    reject_toast_hud_label(webview.label())?;
    let image = with_clipboard_async(webview.app_handle(), |app| {
        #[cfg(target_os = "macos")]
        unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            if has_private_marker(board)? {
                return Err("Clipboard image is private".into());
            }
        }
        app.clipboard()
            .read_image()
            .map(|image| image.to_owned())
            .map_err(|error| error.to_string())
    })
    .await?;
    Ok(webview.resources_table().add(image))
}

#[tauri::command]
pub async fn clipboard_write_image(webview: tauri::Webview, image: JsImage) -> Result<(), String> {
    reject_toast_hud_label(webview.label())?;
    // Release the resource-table lock before waiting for the main thread.
    let image = image
        .into_img(&webview.resources_table())
        .map_err(|error| error.to_string())?
        .as_ref()
        .clone()
        .to_owned();
    let result = with_clipboard_async(webview.app_handle(), move |app| {
        app.clipboard()
            .write_image(&image)
            .map_err(|error| error.to_string())?;
        mark_owned_clipboard()
    })
    .await;
    if result.is_ok() {
        crate::clipboard_watch::notify_clipboard_watch_activity();
    }
    result
}

// One native operation checks the marker and reads the same pasteboard snapshot.
// A separate JS check followed by readText could capture a newly copied secret.
#[tauri::command]
pub async fn clipboard_read_public_text(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<String, String> {
    reject_toast_hud_label(window.label())?;
    read_clipboard_text_async(&app, false).await
}

#[tauri::command]
pub async fn clipboard_read_history_text(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<String, String> {
    reject_toast_hud_label(window.label())?;
    read_clipboard_text_async(&app, true).await
}

async fn read_clipboard_text_async(app: &tauri::AppHandle, for_history: bool) -> Result<String, String> {
    with_clipboard_async(app, move |app| {
        #[cfg(target_os = "macos")]
        let text = unsafe {
            let _ = app;
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            read_public_text(board)?
        };
        if for_history {
            let mut history = HISTORY_COPY.lock().map_err(|_| "Clipboard unavailable")?;
            Ok(history.read(text))
        } else {
            Ok(text)
        }
    })
    .await
}

#[tauri::command]
pub async fn clipboard_write_sensitive_text(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    text: String,
) -> Result<(), String> {
    reject_toast_hud_label(window.label())?;
    with_clipboard_async(&app, move |_app| {
        #[cfg(target_os = "macos")]
        unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            write_marked_text(board, text, true)
        }
    })
    .await
    .inspect(|()| crate::clipboard_watch::notify_clipboard_watch_activity())
}

#[cfg(target_os = "macos")]
unsafe fn read_public_text(board: *mut objc2::runtime::AnyObject) -> Result<String, String> {
    use objc2::{class, msg_send, runtime::AnyObject};
    if board.is_null() {
        return Err("Clipboard unavailable".into());
    }
    let revision: isize = msg_send![board, changeCount];
    if has_private_marker(board)? {
        return Ok(String::new());
    }
    let kind: *mut AnyObject =
        msg_send![class!(NSString), stringWithUTF8String: c"public.utf8-plain-text".as_ptr()];
    let value: *mut AnyObject = msg_send![board, stringForType: kind];
    if value.is_null() {
        return Ok(String::new());
    }
    let bytes: *const std::ffi::c_char = msg_send![value, UTF8String];
    if bytes.is_null() {
        return Ok(String::new());
    }
    let text = std::ffi::CStr::from_ptr(bytes)
        .to_string_lossy()
        .into_owned();
    let current: isize = msg_send![board, changeCount];
    Ok(if revision == current {
        text
    } else {
        String::new()
    })
}

#[cfg(target_os = "macos")]
pub(crate) const PRIVATE_PASTEBOARD_MARKERS: &[&std::ffi::CStr] = &[
    c"org.nspasteboard.ConcealedType",
    c"org.nspasteboard.TransientType",
    c"org.nspasteboard.AutoGeneratedType",
];

#[cfg(all(test, target_os = "macos"))]
pub(crate) fn is_private_pasteboard_marker(type_name: &str) -> bool {
    PRIVATE_PASTEBOARD_MARKERS
        .iter()
        .any(|marker| marker.to_str().is_ok_and(|name| name == type_name))
}

#[cfg(target_os = "macos")]
pub(crate) unsafe fn has_private_marker(
    board: *mut objc2::runtime::AnyObject,
) -> Result<bool, String> {
    use objc2::{class, msg_send, runtime::AnyObject};
    if board.is_null() {
        return Err("Clipboard unavailable".into());
    }
    let types: *mut AnyObject = msg_send![board, types];
    if types.is_null() {
        return Ok(false);
    }
    for marker in PRIVATE_PASTEBOARD_MARKERS {
        let name: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: marker.as_ptr()];
        let contains: bool = msg_send![types, containsObject: name];
        if contains {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_os = "macos")]
pub(crate) unsafe fn write_marked_text(
    board: *mut objc2::runtime::AnyObject,
    text: String,
    sensitive: bool,
) -> Result<(), String> {
    use objc2::{class, msg_send, runtime::AnyObject};
    if board.is_null() {
        return Err("Clipboard unavailable".into());
    }
    let value: *mut AnyObject = msg_send![class!(NSString), alloc];
    let value: *mut AnyObject = msg_send![value, initWithBytes: text.as_ptr(), length: text.len(), encoding: 4usize];
    if value.is_null() { return Err("Invalid clipboard text".into()); }
    let _: *mut AnyObject = msg_send![value, autorelease];
    let item: *mut AnyObject = msg_send![class!(NSPasteboardItem), new];
    let empty: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"".as_ptr()];
    for (kind, content) in [
        (c"public.utf8-plain-text", value),
        (c"org.nspasteboard.ConcealedType", empty),
        (c"org.nspasteboard.TransientType", empty),
        (c"org.hiven.ClipboardOrigin", empty),
    ] {
        if !sensitive && (kind == c"org.nspasteboard.ConcealedType" || kind == c"org.nspasteboard.TransientType") { continue; }
        let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: kind.as_ptr()];
        let accepted: bool = msg_send![item, setString: content, forType: kind];
        if !accepted {
            let _: () = msg_send![item, release];
            return Err("Sensitive clipboard preparation failed".into());
        }
    }
    let items: *mut AnyObject = msg_send![class!(NSArray), arrayWithObject: item];
    let _: isize = msg_send![board, clearContents];
    let written: bool = msg_send![board, writeObjects: items];
    let _: () = msg_send![item, release];
    if written {
        Ok(())
    } else {
        Err("Sensitive clipboard write failed".into())
    }
}

// Called inside with_clipboard, shared by every host write path.
pub(crate) fn write_owned_text(app: &tauri::AppHandle, text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    unsafe {
        let _ = app;
        let board = objc2::msg_send![objc2::class!(NSPasteboard), generalPasteboard];
        write_marked_text(board, text.to_owned(), false)
    }
}

pub(crate) fn mark_owned_clipboard() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    unsafe {
        use objc2::{class, msg_send, runtime::AnyObject};
        let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
        if board.is_null() {
            return Err("Clipboard unavailable".into());
        }
        let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"org.hiven.ClipboardOrigin".as_ptr()];
        let types: *mut AnyObject = msg_send![class!(NSArray), arrayWithObject: kind];
        let _: isize = msg_send![board, addTypes: types, owner: std::ptr::null::<AnyObject>()];
        let empty: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"".as_ptr()];
        let written: bool = msg_send![board, setString: empty, forType: kind];
        if !written { return Err("Clipboard marker write failed".into()); }
    }
    Ok(())
}

#[tauri::command]
pub async fn clipboard_origin(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    expected_count: isize,
) -> Result<Option<&'static str>, String> {
    reject_toast_hud_label(window.label())?;
    with_clipboard_async(&app, move |_| {
        #[cfg(target_os = "macos")]
        unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            if board.is_null() {
                return Err("Clipboard unavailable".into());
            }
            let count: isize = msg_send![board, changeCount];
            if count != expected_count { return Err("Clipboard changed".into()); }
            let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"org.hiven.ClipboardOrigin".as_ptr()];
            let types: *mut AnyObject = msg_send![board, types];
            if types.is_null() {
                return Ok(None);
            }
            let owned: bool = msg_send![types, containsObject: kind];
            Ok(owned.then_some("hiven"))
        }
    })
    .await
}

#[cfg(target_os = "macos")]
pub(crate) async fn read_clipboard_change_count(app: &tauri::AppHandle) -> Option<i64> {
    with_clipboard_async(app, |_| unsafe {
        let pasteboard_cls = objc2::runtime::AnyClass::get(c"NSPasteboard")
            .ok_or_else(|| "NSPasteboard unavailable".to_string())?;
        let pasteboard: *mut objc2::runtime::AnyObject =
            objc2::msg_send![pasteboard_cls, generalPasteboard];
        if pasteboard.is_null() {
            return Err("Clipboard unavailable".into());
        }
        let change_count: i64 = objc2::msg_send![pasteboard, changeCount];
        Ok(change_count)
    })
    .await
    .ok()
}

/// Cheap "did the pasteboard change" probe so JS polling can skip image and text reads.
#[tauri::command]
pub async fn clipboard_change_count(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Option<i64> {
    if reject_toast_hud(&window).is_err() {
        return None;
    }
    read_clipboard_change_count(&app).await
}

/// Read local file paths from the system clipboard (Finder / file manager copy).
/// Prefer this over plain text: macOS often puts only the bare filename in the text flavor.
#[tauri::command]
pub async fn read_clipboard_file_paths(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    require_host_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        with_clipboard_async(&app, |_| read_macos_clipboard_file_paths()).await
    }
}

#[cfg(target_os = "macos")]
fn read_macos_clipboard_file_paths() -> Result<Vec<String>, String> {
    unsafe {
        let pasteboard_cls = objc2::runtime::AnyClass::get(c"NSPasteboard")
            .ok_or_else(|| "NSPasteboard unavailable".to_string())?;
        let pasteboard: *mut objc2::runtime::AnyObject =
            objc2::msg_send![pasteboard_cls, generalPasteboard];
        if pasteboard.is_null() {
            return Ok(Vec::new());
        }
        let revision: isize = objc2::msg_send![pasteboard, changeCount];
        if has_private_marker(pasteboard)? {
            return Ok(Vec::new());
        }

        // 1) NSFilenamesPboardType -> NSArray of POSIX paths (Finder classic)
        if let Some(type_str) = nsstring_utf8("NSFilenamesPboardType") {
            let plist: *mut objc2::runtime::AnyObject =
                objc2::msg_send![pasteboard, propertyListForType: type_str];
            let is_array = !plist.is_null()
                && objc2::runtime::AnyClass::get(c"NSArray").is_some_and(|cls| {
                    let ok: bool = objc2::msg_send![plist, isKindOfClass: cls];
                    ok
                });
            if is_array {
                let nsstring_cls = objc2::runtime::AnyClass::get(c"NSString");
                let count: usize = objc2::msg_send![plist, count];
                let mut paths = Vec::with_capacity(count.min(1024));
                for i in 0..count.min(1024) {
                    let item: *mut objc2::runtime::AnyObject =
                        objc2::msg_send![plist, objectAtIndex: i];
                    let is_string = !item.is_null()
                        && nsstring_cls.is_some_and(|cls| {
                            let ok: bool = objc2::msg_send![item, isKindOfClass: cls];
                            ok
                        });
                    if !is_string {
                        continue;
                    }
                    if let Some(path) = nsstring_to_rust(item) {
                        if !path.is_empty() {
                            paths.push(path);
                        }
                    }
                }
                if !paths.is_empty() {
                    let current: isize = objc2::msg_send![pasteboard, changeCount];
                    return Ok(if current == revision {
                        paths
                    } else {
                        Vec::new()
                    });
                }
            }
        }

        // 2) public.file-url -> file URL
        if let Some(type_str) = nsstring_utf8("public.file-url") {
            let data: *mut objc2::runtime::AnyObject =
                objc2::msg_send![pasteboard, dataForType: type_str];
            if !data.is_null() {
                let nsdata_len: usize = objc2::msg_send![data, length];
                let bytes: *const u8 = objc2::msg_send![data, bytes];
                if !bytes.is_null() && nsdata_len > 0 {
                    let slice = std::slice::from_raw_parts(bytes, nsdata_len);
                    if let Ok(url_str) = std::str::from_utf8(slice) {
                        if let Some(path) = file_url_to_path(url_str.trim()) {
                            let current: isize = objc2::msg_send![pasteboard, changeCount];
                            return Ok(if current == revision {
                                vec![path]
                            } else {
                                Vec::new()
                            });
                        }
                    }
                }
            }
        }

        Ok(Vec::new())
    }
}

fn file_url_to_path(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("file://") {
        return None;
    }
    let rest = &trimmed["file://".len()..];
    let without_host = if rest.len() >= "localhost/".len()
        && rest[.."localhost/".len()].eq_ignore_ascii_case("localhost/")
    {
        &rest["localhost".len()..]
    } else {
        rest
    };
    let decoded = urlencoding_decode(without_host);
    if decoded.is_empty() {
        return None;
    }
    Some(decoded)
}

/// Minimal percent-decoding for file URLs (spaces, CJK, etc.).
fn urlencoding_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = |c: u8| -> Option<u8> {
                match c {
                    b'0'..=b'9' => Some(c - b'0'),
                    b'a'..=b'f' => Some(c - b'a' + 10),
                    b'A'..=b'F' => Some(c - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(a), Some(b)) = (h(bytes[i + 1]), h(bytes[i + 2])) {
                out.push((a << 4) | b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod file_url_tests {
    use super::*;

    #[test]
    fn file_url_to_path_decodes_utf8_spaces_and_rejects_non_file_urls() {
        assert_eq!(
            file_url_to_path("file:///Users/me/My%20Docs/%E4%B8%AD%E6%96%87.txt"),
            Some("/Users/me/My Docs/中文.txt".to_string())
        );
        assert_eq!(
            file_url_to_path("  FILE:///tmp/hello%20world%21.csv  "),
            Some("/tmp/hello world!.csv".to_string())
        );
        assert_eq!(file_url_to_path("https://example.com/a.txt"), None);
        assert_eq!(file_url_to_path("http://localhost/file.txt"), None);
        assert_eq!(file_url_to_path("/Users/me/plain-path.txt"), None);
        assert_eq!(file_url_to_path("file://"), None);
        assert_eq!(file_url_to_path(""), None);
    }

    #[test]
    fn urlencoding_decode_handles_percent_sequences_utf8_and_malformed_escapes() {
        assert_eq!(urlencoding_decode("hello%20world"), "hello world");
        assert_eq!(
            urlencoding_decode("%E6%B5%8B%E8%AF%95%2F%E6%96%87%E4%BB%B6%201.png"),
            "测试/文件 1.png"
        );
        assert_eq!(urlencoding_decode("%2f%2F%61%41"), "//aA");
        assert_eq!(urlencoding_decode("100%"), "100%");
        assert_eq!(urlencoding_decode("bad%2"), "bad%2");
        assert_eq!(urlencoding_decode("bad%ZZok"), "bad%ZZok");
    }
    #[test]
    fn png_dimension_parsing_and_fast_encode_roundtrip() {
        // 2x2 RGBA image -> fast PNG encode -> parse dimensions & build dataUrl
        let rgba: Vec<u8> = vec![
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
        ];
        let png_bytes = encode_rgba_to_png_fast(&rgba, 2, 2).expect("valid 2x2 PNG");
        assert_eq!(parse_png_dimensions(&png_bytes), Some((2, 2)));

        let built = build_public_image_png_from_png_bytes(&png_bytes, Some(42))
            .expect("built public image");
        assert_eq!(built.width, 2);
        assert_eq!(built.height, 2);
        assert_eq!(built.change_count, Some(42));
        assert!(built.data_url.starts_with("data:image/png;base64,"));
        assert!(built.hash.starts_with("img:2x2:"));

        // Invalid signatures, truncated headers, and out-of-bounds dimensions are rejected.
        assert_eq!(parse_png_dimensions(b"not-a-png"), None);
        assert_eq!(parse_png_dimensions(&png_bytes[..16]), None);
        let mut oversized = png_bytes.clone();
        oversized[16..20].copy_from_slice(&9000u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&oversized), None);
        assert!(encode_rgba_to_png_fast(&rgba, 0, 2).is_none());
        assert!(encode_rgba_to_png_fast(&rgba[..4], 2, 2).is_none());
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn private_marker_list_includes_standard_nspasteboard_markers() {
        assert!(super::is_private_pasteboard_marker(
            "org.nspasteboard.ConcealedType"
        ));
        assert!(super::is_private_pasteboard_marker(
            "org.nspasteboard.TransientType"
        ));
        assert!(super::is_private_pasteboard_marker(
            "org.nspasteboard.AutoGeneratedType"
        ));
        assert!(!super::is_private_pasteboard_marker(
            "public.utf8-plain-text"
        ));
        assert!(!super::is_private_pasteboard_marker("public.file-url"));
    }

    #[test]
    fn sensitive_copy_is_readable_by_destination_but_not_history() {
        objc2::rc::autoreleasepool(|_| unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            // A private pasteboard leaves the user's clipboard untouched.
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
            assert!(
                !board.is_null(),
                "Private macOS pasteboard unavailable in this environment"
            );
            let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"public.utf8-plain-text".as_ptr()];
            let ordinary: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: c"ordinary".as_ptr()];
            let _: bool = msg_send![board, setString: ordinary, forType: kind];
            assert_eq!(super::read_public_text(board).unwrap(), "ordinary");
            super::write_marked_text(board, "  dummy-secret  ".into(), true).unwrap();
            assert_eq!(super::read_public_text(board).unwrap(), "");
            let value: *mut AnyObject = msg_send![board, stringForType: kind];
            let bytes: *const std::ffi::c_char = msg_send![value, UTF8String];
            assert_eq!(
                std::ffi::CStr::from_ptr(bytes).to_str().unwrap(),
                "  dummy-secret  "
            );
            let _: () = msg_send![board, releaseGlobally];
        })
    }

    #[test]
    fn marked_text_keeps_non_ascii_text_intact() {
        objc2::rc::autoreleasepool(|_| unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
            assert!(!board.is_null());
            let kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"public.utf8-plain-text".as_ptr()];
            for sensitive in [false, true] {
                let text = "合成文本 第一段 😀 é\nline two";
                super::write_marked_text(board, text.into(), sensitive).unwrap();
                let value: *mut AnyObject = msg_send![board, stringForType: kind];
                let bytes: *const std::ffi::c_char = msg_send![value, UTF8String];
                assert_eq!(std::ffi::CStr::from_ptr(bytes).to_str().unwrap(), text);
            }
            let _: () = msg_send![board, releaseGlobally];
        })
    }

    #[test]
    fn macos_public_image_fast_path_reads_png_and_respects_private_markers() {
        objc2::rc::autoreleasepool(|_| unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};

            let board: *mut AnyObject = msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
            assert!(!board.is_null());

            // 1) Plain text pasteboard skips fallback completely and returns None.
            let text_kind: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"public.utf8-plain-text".as_ptr()];
            let sample: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"plain".as_ptr()];
            let _: isize = msg_send![board, clearContents];
            let _: bool = msg_send![board, setString: sample, forType: text_kind];
            let raw = super::read_macos_public_image_raw_from_board(board, || {
                panic!("fallback_rgba must not be called for non-image pasteboard")
            })
            .unwrap();
            assert!(matches!(raw, super::RawClipboardImage::None));

            // 2) public.png pasteboard returns raw PNG bytes directly without fallback.
            let rgba = vec![10, 20, 30, 255, 40, 50, 60, 255];
            let png_bytes = super::encode_rgba_to_png_fast(&rgba, 2, 1).unwrap();
            let ns_data: *mut AnyObject = msg_send![
                class!(NSData),
                dataWithBytes: png_bytes.as_ptr(),
                length: png_bytes.len()
            ];
            let png_kind: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: c"public.png".as_ptr()];
            let _: isize = msg_send![board, clearContents];
            let _: bool = msg_send![board, setData: ns_data, forType: png_kind];
            let raw = super::read_macos_public_image_raw_from_board(board, || {
                panic!("fallback_rgba must not be called when public.png is present")
            })
            .unwrap();
            match raw {
                super::RawClipboardImage::Png { bytes, change_count } => {
                    assert_eq!(bytes, png_bytes);
                    assert!(change_count.is_some());
                }
                _ => panic!("expected fast RawClipboardImage::Png"),
            }

            // 3) Concealed/private marker blocks public image read.
            let concealed_kind: *mut AnyObject = msg_send![
                class!(NSString),
                stringWithUTF8String: c"org.nspasteboard.ConcealedType".as_ptr()
            ];
            let empty: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: c"".as_ptr()];
            let item: *mut AnyObject = msg_send![class!(NSPasteboardItem), new];
            let _: bool = msg_send![item, setData: ns_data, forType: png_kind];
            let _: bool = msg_send![item, setString: empty, forType: concealed_kind];
            let items: *mut AnyObject = msg_send![class!(NSArray), arrayWithObject: item];
            let _: isize = msg_send![board, clearContents];
            let _: bool = msg_send![board, writeObjects: items];
            let _: () = msg_send![item, release];
            let raw = super::read_macos_public_image_raw_from_board(board, || {
                panic!("fallback_rgba must not be called for concealed pasteboard")
            })
            .unwrap();
            assert!(matches!(raw, super::RawClipboardImage::None));

            let _: () = msg_send![board, releaseGlobally];
        })
    }
}
