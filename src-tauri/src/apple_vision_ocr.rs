#[cfg(target_os = "macos")]
use objc2::rc::autoreleasepool;
#[cfg(target_os = "macos")]
use objc2::runtime::{AnyClass, AnyObject};
use serde::Serialize;
#[cfg(target_os = "macos")]
use std::ffi::CStr;

#[cfg(target_os = "macos")]
#[link(name = "Vision", kind = "framework")]
unsafe extern "C" {}

const MAX_TEXT_CHARS: usize = 32_768;
const MAX_TEXT_LINES: usize = 1_000;

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct VisionRect {
    origin: [f64; 2],
    size: [f64; 2],
}

#[cfg(target_os = "macos")]
unsafe impl objc2::encode::Encode for VisionRect {
    const ENCODING: objc2::encode::Encoding = objc2::encode::Encoding::Struct(
        "CGRect",
        &[
            objc2::encode::Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]),
            objc2::encode::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]),
        ],
    );
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedTextLine {
    text: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedTextResult {
    text: String,
    lines: Vec<RecognizedTextLine>,
}

/// Raw OCR observation in Apple Vision's normalized bottom-left coordinate space.
#[derive(Debug, Clone)]
pub(crate) struct RawOcrObservation {
    pub text: String,
    pub origin_x: f64,
    pub origin_y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct NormalizedBox {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Converts a normalized Vision bounding box (bottom-left origin) into top-left
/// normalized coordinates clamped to `[0.0, 1.0]`.
pub(crate) fn flip_vision_bounding_box(
    origin_x: f64,
    origin_y: f64,
    raw_width: f64,
    raw_height: f64,
) -> Option<NormalizedBox> {
    if !origin_x.is_finite()
        || !origin_y.is_finite()
        || !raw_width.is_finite()
        || !raw_height.is_finite()
    {
        return None;
    }
    let x = origin_x.clamp(0.0, 1.0);
    let height = raw_height.clamp(0.0, 1.0);
    let width = raw_width.clamp(0.0, 1.0 - x);
    let y = (1.0 - origin_y - height).clamp(0.0, 1.0 - height);
    if width > 0.0 && height > 0.0 {
        Some(NormalizedBox {
            x,
            y,
            width,
            height,
        })
    } else {
        None
    }
}

struct PreparedObservation {
    text: String,
    bounds: Option<NormalizedBox>,
    original_index: usize,
}

/// Orders observations into visual reading order (top-to-bottom visual lines,
/// left-to-right within each line) using a deterministic two-pass line grouping
/// so the sort never violates strict weak ordering.
fn sort_prepared_reading_order(items: &mut Vec<PreparedObservation>) {
    let mut with_box = Vec::with_capacity(items.len());
    let mut without_box = Vec::new();
    for item in items.drain(..) {
        if item.bounds.is_some() {
            with_box.push(item);
        } else {
            without_box.push(item);
        }
    }

    with_box.sort_by(|a, b| {
        let ab = a.bounds.as_ref();
        let bb = b.bounds.as_ref();
        match (ab, bb) {
            (Some(a_box), Some(b_box)) => {
                let a_center = a_box.y + a_box.height * 0.5;
                let b_center = b_box.y + b_box.height * 0.5;
                a_center
                    .total_cmp(&b_center)
                    .then_with(|| a_box.y.total_cmp(&b_box.y))
                    .then_with(|| a_box.x.total_cmp(&b_box.x))
                    .then_with(|| a.original_index.cmp(&b.original_index))
            }
            _ => a.original_index.cmp(&b.original_index),
        }
    });

    let mut rows: Vec<(f64, f64, Vec<PreparedObservation>)> = Vec::new();
    for item in with_box {
        if let Some(bounds) = item.bounds {
            let center_y = bounds.y + bounds.height * 0.5;
            let same_row = rows.last().is_some_and(|(row_center, row_height, _)| {
                let tolerance = row_height.max(bounds.height) * 0.5;
                (center_y - *row_center).abs() <= tolerance
            });
            if same_row {
                if let Some((row_center, row_height, row_items)) = rows.last_mut() {
                    let prev_len = row_items.len() as f64;
                    *row_center = (*row_center * prev_len + center_y) / (prev_len + 1.0);
                    *row_height = row_height.max(bounds.height);
                    row_items.push(item);
                }
            } else {
                rows.push((center_y, bounds.height, vec![item]));
            }
        }
    }

    for (_, _, mut row_items) in rows {
        row_items.sort_by(|a, b| match (a.bounds, b.bounds) {
            (Some(a_box), Some(b_box)) => a_box
                .x
                .total_cmp(&b_box.x)
                .then_with(|| a_box.y.total_cmp(&b_box.y))
                .then_with(|| a.original_index.cmp(&b.original_index)),
            _ => a.original_index.cmp(&b.original_index),
        });
        items.extend(row_items);
    }
    items.extend(without_box);
}

pub(crate) fn assemble_recognized_text_with_limits(
    observations: Vec<RawOcrObservation>,
    max_lines: usize,
    max_chars: usize,
) -> RecognizedTextResult {
    let mut prepared: Vec<PreparedObservation> = observations
        .into_iter()
        .enumerate()
        .filter_map(|(original_index, obs)| {
            let trimmed = obs.text.trim();
            if trimmed.is_empty() {
                return None;
            }
            let bounds =
                flip_vision_bounding_box(obs.origin_x, obs.origin_y, obs.width, obs.height);
            Some(PreparedObservation {
                text: trimmed.to_string(),
                bounds,
                original_index,
            })
        })
        .collect();

    sort_prepared_reading_order(&mut prepared);

    let mut text = String::new();
    let mut lines = Vec::new();
    let mut chars = 0usize;

    for item in prepared.into_iter().take(max_lines) {
        let separator = usize::from(chars > 0);
        let remaining = max_chars.saturating_sub(chars.saturating_add(separator));
        let line: String = item.text.chars().take(remaining).collect();
        if line.is_empty() {
            break;
        }
        if chars > 0 && chars < max_chars {
            text.push('\n');
            chars += 1;
        }
        text.push_str(&line);
        chars += line.chars().count();
        if let Some(bounds) = item.bounds {
            lines.push(RecognizedTextLine {
                text: line,
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
            });
        }
        if chars >= max_chars {
            break;
        }
    }

    RecognizedTextResult { text, lines }
}

pub(crate) fn assemble_recognized_text(
    observations: Vec<RawOcrObservation>,
) -> RecognizedTextResult {
    assemble_recognized_text_with_limits(observations, MAX_TEXT_LINES, MAX_TEXT_CHARS)
}

#[cfg(target_os = "macos")]
unsafe fn nsstring(value: &CStr) -> Result<*mut AnyObject, String> {
    let class = AnyClass::get(c"NSString").ok_or("NSString unavailable")?;
    let result: *mut AnyObject = objc2::msg_send![class, stringWithUTF8String: value.as_ptr()];
    if result.is_null() {
        Err("Could not create OCR language identifier".to_string())
    } else {
        Ok(result)
    }
}

#[cfg(target_os = "macos")]
unsafe fn rust_string(value: *mut AnyObject) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let utf8: *const std::ffi::c_char = objc2::msg_send![value, UTF8String];
    if utf8.is_null() {
        return None;
    }
    Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
unsafe fn error_message(error: *mut AnyObject) -> String {
    if error.is_null() {
        return "Apple Vision OCR failed".to_string();
    }
    let description: *mut AnyObject = objc2::msg_send![error, localizedDescription];
    rust_string(description).unwrap_or_else(|| "Apple Vision OCR failed".to_string())
}

const MAX_OCR_IMAGE_DIMENSION: u32 = 8_192;
const MAX_OCR_IMAGE_PIXELS: u64 = 25_000_000;

/// Inspect compressed image headers (PNG/GIF/JPEG/BMP/WebP) before passing bytes to Vision
/// so decompression bombs (tiny file expanding to multi-GB bitmaps) are rejected early.
pub(crate) fn validate_ocr_image_dimensions(bytes: &[u8]) -> Result<(), String> {
    let dims = if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        Some((w, h))
    } else if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        Some((w, h))
    } else if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        parse_jpeg_dimensions(bytes)
    } else if bytes.len() >= 26 && &bytes[0..2] == b"BM" {
        let w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs();
        let h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs();
        Some((w, h))
    } else if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        parse_webp_dimensions(bytes)
    } else {
        None
    };

    if let Some((w, h)) = dims {
        if w == 0 || h == 0 {
            return Err("OCR image has empty dimensions".to_string());
        }
        if w > MAX_OCR_IMAGE_DIMENSION
            || h > MAX_OCR_IMAGE_DIMENSION
            || (w as u64).saturating_mul(h as u64) > MAX_OCR_IMAGE_PIXELS
        {
            return Err(format!(
                "OCR image dimensions ({w}x{h}) exceed safety limit ({MAX_OCR_IMAGE_DIMENSION}px / {MAX_OCR_IMAGE_PIXELS} pixels)"
            ));
        }
    }
    Ok(())
}

fn parse_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" if bytes.len() >= 30 => {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            Some((w, h))
        }
        b"VP8 " if bytes.len() >= 30 && bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A => {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
            Some((w, h))
        }
        b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2F => {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            Some((w, h))
        }
        _ => None,
    }
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return Some((w, h));
        }
        i += seg_len;
    }
    None
}

#[cfg(target_os = "macos")]
unsafe fn recognize(bytes: &[u8]) -> Result<RecognizedTextResult, String> {
    validate_ocr_image_dimensions(bytes)?;
    let data_class = AnyClass::get(c"NSData").ok_or("NSData unavailable")?;
    let data: *mut AnyObject =
        objc2::msg_send![data_class, dataWithBytes: bytes.as_ptr(), length: bytes.len()];
    if data.is_null() {
        return Err("Could not read OCR image bytes".to_string());
    }

    let request_class =
        AnyClass::get(c"VNRecognizeTextRequest").ok_or("Apple Vision OCR unavailable")?;
    let request: *mut AnyObject = objc2::msg_send![request_class, new];
    if request.is_null() {
        return Err("Could not create Apple Vision OCR request".to_string());
    }
    let request: *mut AnyObject = objc2::msg_send![request, autorelease];
    let _: () = objc2::msg_send![request, setRecognitionLevel: 0isize];
    let _: () = objc2::msg_send![request, setUsesLanguageCorrection: true];
    // macOS 13+: enable automatic language detection so mixed CJK/Latin/European screenshots
    // work accurately without requiring manual language configuration.
    let auto_detect_sel = objc2::sel!(setAutomaticallyDetectsLanguage:);
    let supports_auto_detect: bool = objc2::msg_send![request, respondsToSelector: auto_detect_sel];
    if supports_auto_detect {
        let _: () = objc2::msg_send![request, setAutomaticallyDetectsLanguage: true];
    }

    // Ask Vision which languages this OS revision supports before preferring Chinese and English.
    let revision: usize = objc2::msg_send![request, revision];
    let mut language_error: *mut AnyObject = std::ptr::null_mut();
    let supported: *mut AnyObject = objc2::msg_send![
        request_class,
        supportedRecognitionLanguagesForTextRecognitionLevel: 0isize,
        revision: revision,
        error: &mut language_error
    ];
    if !supported.is_null() {
        let array_class = AnyClass::get(c"NSMutableArray").ok_or("NSMutableArray unavailable")?;
        let preferred: *mut AnyObject = objc2::msg_send![array_class, arrayWithCapacity: 2usize];
        if !preferred.is_null() {
            for code in [c"zh-Hans", c"en-US"] {
                let language = nsstring(code)?;
                let available: bool = objc2::msg_send![supported, containsObject: language];
                if available {
                    let _: () = objc2::msg_send![preferred, addObject: language];
                }
            }
            let count: usize = objc2::msg_send![preferred, count];
            if count > 0 {
                let _: () = objc2::msg_send![request, setRecognitionLanguages: preferred];
            }
        }
    }

    let dictionary_class = AnyClass::get(c"NSDictionary").ok_or("NSDictionary unavailable")?;
    let options: *mut AnyObject = objc2::msg_send![dictionary_class, dictionary];
    if options.is_null() {
        return Err("NSDictionary allocation failed".to_string());
    }
    let handler_class =
        AnyClass::get(c"VNImageRequestHandler").ok_or("Apple Vision image handler unavailable")?;
    let handler: *mut AnyObject = objc2::msg_send![handler_class, alloc];
    if handler.is_null() {
        return Err("VNImageRequestHandler allocation failed".to_string());
    }
    let handler: *mut AnyObject = objc2::msg_send![handler, initWithData: data, options: options];
    if handler.is_null() {
        return Err("Could not decode OCR image".to_string());
    }
    let handler: *mut AnyObject = objc2::msg_send![handler, autorelease];

    let array_class = AnyClass::get(c"NSArray").ok_or("NSArray unavailable")?;
    let requests: *mut AnyObject = objc2::msg_send![array_class, arrayWithObject: request];
    if requests.is_null() {
        return Err("Could not build Vision request array".to_string());
    }
    let mut error: *mut AnyObject = std::ptr::null_mut();
    let completed: bool = objc2::msg_send![handler, performRequests: requests, error: &mut error];
    if !completed {
        return Err(error_message(error));
    }

    let results: *mut AnyObject = objc2::msg_send![request, results];
    if results.is_null() {
        return Ok(RecognizedTextResult {
            text: String::new(),
            lines: Vec::new(),
        });
    }
    let count: usize = objc2::msg_send![results, count];
    let mut observations = Vec::with_capacity(count.min(MAX_TEXT_LINES));
    for index in 0..count.min(MAX_TEXT_LINES) {
        let observation: *mut AnyObject = objc2::msg_send![results, objectAtIndex: index];
        let candidates: *mut AnyObject = objc2::msg_send![observation, topCandidates: 1usize];
        if candidates.is_null() {
            continue;
        }
        let candidate_count: usize = objc2::msg_send![candidates, count];
        if candidate_count == 0 {
            continue;
        }
        let candidate: *mut AnyObject = objc2::msg_send![candidates, objectAtIndex: 0usize];
        let value: *mut AnyObject = objc2::msg_send![candidate, string];
        let Some(text) = rust_string(value) else {
            continue;
        };
        let rect: VisionRect = objc2::msg_send![observation, boundingBox];
        observations.push(RawOcrObservation {
            text,
            origin_x: rect.origin[0],
            origin_y: rect.origin[1],
            width: rect.size[0],
            height: rect.size[1],
        });
    }
    Ok(assemble_recognized_text(observations))
}

#[cfg(target_os = "macos")]
pub fn recognize_text(bytes: &[u8]) -> Result<RecognizedTextResult, String> {
    autoreleasepool(|_| unsafe { recognize(bytes) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(text: &str, origin_x: f64, origin_y: f64, width: f64, height: f64) -> RawOcrObservation {
        RawOcrObservation {
            text: text.to_string(),
            origin_x,
            origin_y,
            width,
            height,
        }
    }

    #[test]
    fn flips_vision_y_axis_and_clamps_bounds() {
        // Vision origin (0.1, 0.7) with height 0.2 sits near top -> top-left y = 1.0 - 0.7 - 0.2 = 0.1.
        let flipped = flip_vision_bounding_box(0.1, 0.7, 0.3, 0.2).unwrap();
        assert!((flipped.x - 0.1).abs() < 1e-9);
        assert!((flipped.y - 0.1).abs() < 1e-9);
        assert!((flipped.width - 0.3).abs() < 1e-9);
        assert!((flipped.height - 0.2).abs() < 1e-9);

        // Out-of-range coordinates clamp inside [0.0, 1.0] and keep width <= 1.0 - x.
        let clamped = flip_vision_bounding_box(0.8, -0.2, 0.5, 0.25).unwrap();
        assert!((clamped.x - 0.8).abs() < 1e-9);
        assert!((clamped.width - 0.2).abs() < 1e-9);
        assert!((clamped.y - 0.75).abs() < 1e-9);
        assert!((clamped.height - 0.25).abs() < 1e-9);

        // Degenerate or non-finite boxes return None.
        assert!(flip_vision_bounding_box(0.1, 0.1, 0.0, 0.2).is_none());
        assert!(flip_vision_bounding_box(0.1, 0.1, 0.2, -0.1).is_none());
        assert!(flip_vision_bounding_box(f64::NAN, 0.1, 0.2, 0.2).is_none());
        assert!(flip_vision_bounding_box(0.1, f64::INFINITY, 0.2, 0.2).is_none());
    }

    #[test]
    fn sorts_observations_into_visual_reading_order() {
        // Two visual rows supplied out of order, with slight baseline jitter on the first row.
        // Vision y=0.80 (top-left y=0.10) is top row; Vision y=0.20 (top-left y=0.70) is bottom row.
        let result = assemble_recognized_text(vec![
            obs("bottom-right", 0.55, 0.20, 0.30, 0.10),
            obs("top-right", 0.60, 0.805, 0.25, 0.10),
            obs("bottom-left", 0.10, 0.195, 0.30, 0.10),
            obs("top-left", 0.10, 0.80, 0.30, 0.10),
        ]);

        assert_eq!(result.text, "top-left\ntop-right\nbottom-left\nbottom-right");
        let ordered: Vec<&str> = result.lines.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(ordered, vec!["top-left", "top-right", "bottom-left", "bottom-right"]);
    }

    #[test]
    fn filters_empty_and_whitespace_lines_and_trims_text() {
        let result = assemble_recognized_text(vec![
            obs("   \t\n ", 0.1, 0.8, 0.2, 0.1),
            obs("  hello  ", 0.1, 0.6, 0.3, 0.1),
            obs("", 0.1, 0.4, 0.2, 0.1),
            obs("\t世界\n", 0.1, 0.2, 0.3, 0.1),
            obs("no-box-text", 0.1, 0.1, 0.0, 0.0),
        ]);

        assert_eq!(result.text, "hello\n世界\nno-box-text");
        assert_eq!(result.lines.len(), 2);
        assert_eq!(result.lines[0].text, "hello");
        assert_eq!(result.lines[1].text, "世界");
    }

    #[test]
    fn truncates_at_max_chars_including_newlines_and_multibyte_utf8() {
        // Explicit 32,768 char constant cap check with CJK characters.
        let big_line = "中".repeat(MAX_TEXT_CHARS + 500);
        let capped = assemble_recognized_text(vec![
            obs(&big_line, 0.1, 0.8, 0.8, 0.1),
            obs("ignored-after-cap", 0.1, 0.5, 0.5, 0.1),
        ]);
        assert_eq!(capped.text.chars().count(), MAX_TEXT_CHARS);
        assert_eq!(capped.lines.len(), 1);
        assert_eq!(capped.lines[0].text.chars().count(), MAX_TEXT_CHARS);

        // Multi-line boundary accounting for '\n' separator.
        let small = assemble_recognized_text_with_limits(
            vec![
                obs("abcde", 0.1, 0.8, 0.3, 0.1),
                obs("12345", 0.1, 0.6, 0.3, 0.1),
                obs("zzzzz", 0.1, 0.4, 0.3, 0.1),
            ],
            10,
            8,
        );
        // "abcde" (5) + "\n" (1) + "12" (2) = 8 chars total.
        assert_eq!(small.text, "abcde\n12");
        assert_eq!(small.lines.len(), 2);
        assert_eq!(small.lines[1].text, "12");
    }

    #[test]
    fn truncates_at_max_lines_limit() {
        let mut observations = Vec::with_capacity(MAX_TEXT_LINES + 50);
        for i in 0..(MAX_TEXT_LINES + 50) {
            let origin_y = 1.0 - ((i as f64 + 1.0) / ((MAX_TEXT_LINES + 60) as f64));
            observations.push(obs(&format!("L{i}"), 0.05, origin_y, 0.2, 0.0005));
        }
        let result = assemble_recognized_text(observations);
        assert_eq!(result.lines.len(), MAX_TEXT_LINES);
        assert_eq!(result.text.lines().count(), MAX_TEXT_LINES);
        assert_eq!(result.lines[0].text, "L0");
        assert_eq!(result.lines[MAX_TEXT_LINES - 1].text, format!("L{}", MAX_TEXT_LINES - 1));
    }

    #[test]
    fn validates_bmp_and_webp_dimensions_and_rejects_decompression_bombs() {
        // Valid 640x480 BMP header
        let mut bmp_ok = vec![0u8; 26];
        bmp_ok[0..2].copy_from_slice(b"BM");
        bmp_ok[18..22].copy_from_slice(&640i32.to_le_bytes());
        bmp_ok[22..26].copy_from_slice(&480i32.to_le_bytes());
        assert!(validate_ocr_image_dimensions(&bmp_ok).is_ok());

        // Bomb 20000x20000 BMP header
        let mut bmp_bomb = bmp_ok.clone();
        bmp_bomb[18..22].copy_from_slice(&20_000i32.to_le_bytes());
        bmp_bomb[22..26].copy_from_slice(&20_000i32.to_le_bytes());
        assert!(validate_ocr_image_dimensions(&bmp_bomb).is_err());

        // Valid 1024x768 WebP VP8X header (width-1 = 1023, height-1 = 767)
        let mut webp_ok = vec![0u8; 30];
        webp_ok[0..4].copy_from_slice(b"RIFF");
        webp_ok[8..12].copy_from_slice(b"WEBP");
        webp_ok[12..16].copy_from_slice(b"VP8X");
        let w_m1 = 1023u32;
        let h_m1 = 767u32;
        webp_ok[24] = (w_m1 & 0xFF) as u8;
        webp_ok[25] = ((w_m1 >> 8) & 0xFF) as u8;
        webp_ok[26] = ((w_m1 >> 16) & 0xFF) as u8;
        webp_ok[27] = (h_m1 & 0xFF) as u8;
        webp_ok[28] = ((h_m1 >> 8) & 0xFF) as u8;
        webp_ok[29] = ((h_m1 >> 16) & 0xFF) as u8;
        assert!(validate_ocr_image_dimensions(&webp_ok).is_ok());

        // Bomb 16384x16384 WebP VP8X header
        let mut webp_bomb = webp_ok.clone();
        let big = 16_383u32;
        webp_bomb[24] = (big & 0xFF) as u8;
        webp_bomb[25] = ((big >> 8) & 0xFF) as u8;
        webp_bomb[26] = ((big >> 16) & 0xFF) as u8;
        webp_bomb[27] = (big & 0xFF) as u8;
        webp_bomb[28] = ((big >> 8) & 0xFF) as u8;
        webp_bomb[29] = ((big >> 16) & 0xFF) as u8;
        assert!(validate_ocr_image_dimensions(&webp_bomb).is_err());
    }
}
