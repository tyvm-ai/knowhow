//! Rust FFI bindings to the Objective-C ScreenCaptureKit stream bridge.
//! Exposes `start_stream`, `latest_frame`, and `stop_stream` to `lib.rs`.
//! Types (`ScreenStreamOptions`, `ScreenFrame`) are defined in `types.rs`.

#![cfg(target_os = "macos")]

use napi::bindgen_prelude::Buffer;
use napi::{Error, Result, Status};

use crate::types::{
    ScreenDiffOptions, ScreenDiffRegion, ScreenDiffResult, ScreenFrame, ScreenStreamOptions,
};

// ── C struct mirroring KnowhowStreamOptions in macos_stream.m ───────────────

/// Must be kept in sync with `KnowhowStreamOptions` in `macos_stream.m`.
#[repr(C)]
struct RawStreamOptions {
    region_x: f64,
    region_y: f64,
    region_w: f64,
    region_h: f64,
    use_region: i32,
    display_id: u32,
    scale: f32,
    fps: f32,
    frames_to_keep: u32,
}

#[repr(C)]
struct RawDiffOptions {
    roi_x: f64,
    roi_y: f64,
    roi_w: f64,
    roi_h: f64,
    use_roi: i32,
    pixel_threshold: u32,
    tile_size: u32,
    min_changed_pixels: u32,
    max_changed_fraction: f64,
    max_regions: u32,
}

#[repr(C)]
struct RawDiffRegion {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    cx: f64,
    cy: f64,
    changed_pixels: u32,
}

#[repr(C)]
struct RawDiffResult {
    sequence: u64,
    captured_at_ms: i64,
    width: u32,
    height: u32,
    has_prev: i32,
    full_change: i32,
    total_changed_pixels: u32,
    changed_fraction: f64,
    regions: *mut RawDiffRegion,
    region_count: u32,
}

extern "C" {
    fn knowhow_stream_start(opts: *const RawStreamOptions) -> u64;

    fn knowhow_stream_latest_frame(
        stream_id: u64,
        after_sequence: u64,
        out_data: *mut *mut u8,
        out_width: *mut u32,
        out_height: *mut u32,
        out_sequence: *mut u64,
        out_captured_at_ms: *mut i64,
    ) -> i32;

    fn knowhow_stream_diff(
        stream_id: u64,
        after_sequence: u64,
        opts: *const RawDiffOptions,
        out_res: *mut RawDiffResult,
    ) -> i32;

    fn knowhow_stream_free_diff_regions(regions: *mut RawDiffRegion);

    fn knowhow_stream_stop(stream_id: u64);

    fn knowhow_stream_last_error(buf: *mut std::os::raw::c_char, len: usize) -> usize;
}

/// Last diagnostic recorded by the native bridge (phase + reason), if any.
fn last_native_error() -> Option<String> {
    let mut buf = [0 as std::os::raw::c_char; 512];
    let n = unsafe { knowhow_stream_last_error(buf.as_mut_ptr(), buf.len()) };
    if n == 0 {
        return None;
    }
    let bytes: Vec<u8> = buf[..n].iter().map(|c| *c as u8).collect();
    String::from_utf8(bytes).ok().filter(|s| !s.is_empty())
}

// ── Public API (called from lib.rs) ─────────────────────────────────────────

/// Start a persistent ScreenCaptureKit stream. Returns a numeric stream id.
pub fn start_stream(options: Option<ScreenStreamOptions>) -> Result<f64> {
    let opts = options.unwrap_or_default();

    let (use_region, region_x, region_y, region_w, region_h) =
        if let Some(r) = opts.region {
            if r.width > 0.0 && r.height > 0.0 {
                (1i32, r.x, r.y, r.width, r.height)
            } else {
                (0i32, 0.0, 0.0, 0.0, 0.0)
            }
        } else {
            (0i32, 0.0, 0.0, 0.0, 0.0)
        };

    let display_id = opts.display_id.unwrap_or(0.0) as u32;

    let scale = opts
        .scale
        .map(|s| s.clamp(0.01, 1.0) as f32)
        .unwrap_or(1.0f32);

    let fps = opts
        .fps
        .map(|f| f.clamp(1.0, 60.0) as f32)
        .unwrap_or(10.0f32);

    let frames_to_keep = opts.frames_to_keep.unwrap_or(4).clamp(1, 256);

    let raw = RawStreamOptions {
        region_x,
        region_y,
        region_w,
        region_h,
        use_region,
        display_id,
        scale,
        fps,
        frames_to_keep,
    };

    let id = unsafe { knowhow_stream_start(&raw as *const RawStreamOptions) };

    if id == u64::MAX {
        Err(Error::new(
            Status::GenericFailure,
            "SCStreamErrorDomain Code=-3801: Screen Recording permission denied",
        ))
    } else if id == 0 {
        let detail = last_native_error()
            .unwrap_or_else(|| "no native diagnostic recorded".to_string());
        Err(Error::new(
            Status::GenericFailure,
            format!(
                "Failed to start ScreenCaptureKit stream: {} (if this is a timeout, replayd/ScreenCaptureKit is unresponsive or Screen Recording TCC is not applied to this process' responsible app)",
                detail
            ),
        ))
    } else {
        Ok(id as f64)
    }
}

/// Poll for the latest frame newer than `after_sequence` (0 = any frame).
/// Returns `None` when no new frame is available yet.
pub fn latest_frame(stream_id: f64, after_sequence: Option<f64>) -> Result<Option<ScreenFrame>> {
    let id = stream_id as u64;
    let after = after_sequence.unwrap_or(0.0) as u64;

    let mut out_data: *mut u8 = std::ptr::null_mut();
    let mut out_width: u32 = 0;
    let mut out_height: u32 = 0;
    let mut out_seq: u64 = 0;
    let mut out_ts_ms: i64 = 0;

    let found = unsafe {
        knowhow_stream_latest_frame(
            id,
            after,
            &mut out_data,
            &mut out_width,
            &mut out_height,
            &mut out_seq,
            &mut out_ts_ms,
        )
    };

    if found == 0 || out_data.is_null() {
        return Ok(None);
    }

    // Take ownership of the C-malloc'd buffer into a Vec<u8>, then into Buffer.
    let len = (out_width as usize) * (out_height as usize) * 4;
    let data_vec: Vec<u8> = unsafe { Vec::from_raw_parts(out_data, len, len) };

    Ok(Some(ScreenFrame {
        sequence: out_seq as f64,
        captured_at: out_ts_ms as f64,
        width: out_width,
        height: out_height,
        data: Buffer::from(data_vec),
    }))
}

/// Diff the latest frame (sequence > after_sequence) against the previous frame
/// directly on the native ring buffer and return localized changed regions.
pub fn diff_stream(
    stream_id: f64,
    after_sequence: Option<f64>,
    options: Option<ScreenDiffOptions>,
) -> Result<Option<ScreenDiffResult>> {
    let id = stream_id as u64;
    let after = after_sequence.unwrap_or(0.0) as u64;
    let opts = options.unwrap_or_default();

    let (use_roi, roi_x, roi_y, roi_w, roi_h) = if let Some(r) = opts.roi {
        if r.width > 0.0 && r.height > 0.0 {
            (1i32, r.x, r.y, r.width, r.height)
        } else {
            (0i32, 0.0, 0.0, 0.0, 0.0)
        }
    } else {
        (0i32, 0.0, 0.0, 0.0, 0.0)
    };

    let raw_opts = RawDiffOptions {
        roi_x,
        roi_y,
        roi_w,
        roi_h,
        use_roi,
        pixel_threshold: opts.pixel_threshold.unwrap_or(18),
        tile_size: opts.tile_size.unwrap_or(16),
        min_changed_pixels: opts.min_changed_pixels.unwrap_or(2),
        max_changed_fraction: opts.max_changed_fraction.unwrap_or(0.25),
        max_regions: opts.max_regions.unwrap_or(16),
    };

    let mut raw_res = std::mem::MaybeUninit::<RawDiffResult>::zeroed();
    let found = unsafe {
        knowhow_stream_diff(id, after, &raw_opts as *const RawDiffOptions, raw_res.as_mut_ptr())
    };
    if found == 0 {
        return Ok(None);
    }

    let res = unsafe { raw_res.assume_init() };
    let mut regions = Vec::with_capacity(res.region_count as usize);
    if !res.regions.is_null() && res.region_count > 0 {
        let slice = unsafe { std::slice::from_raw_parts(res.regions, res.region_count as usize) };
        for r in slice {
            regions.push(ScreenDiffRegion {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                cx: r.cx,
                cy: r.cy,
                changed_pixels: r.changed_pixels,
            });
        }
        unsafe { knowhow_stream_free_diff_regions(res.regions) };
    }

    Ok(Some(ScreenDiffResult {
        sequence: res.sequence as f64,
        captured_at: res.captured_at_ms as f64,
        width: res.width,
        height: res.height,
        has_prev: res.has_prev != 0,
        full_change: res.full_change != 0,
        total_changed_pixels: res.total_changed_pixels,
        changed_fraction: res.changed_fraction,
        regions,
    }))
}

/// Stop a running stream and free its resources.
pub fn stop_stream(stream_id: f64) {
    unsafe { knowhow_stream_stop(stream_id as u64) };
}
