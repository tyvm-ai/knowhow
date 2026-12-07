//! Linux Wayland backend for wlroots-style compositors (sway, Hyprland, river,
//! labwc, wayfire, ...). Pure-Rust wire protocol (`wayland-client` rs backend),
//! no libwayland / libxkbcommon link dependency.
//!
//! * capture   — `zwlr_screencopy_manager_v1` into a `wl_shm` (memfd) buffer
//! * mouse     — `zwlr_virtual_pointer_v1` (`motion_absolute` over the layout bbox)
//! * keyboard  — `zwp_virtual_keyboard_v1` with a generated xkb keymap
//!               (see `keymap.rs`; unicode via dynamic spare-keycode slots)
//! * windows   — `zwlr_foreign_toplevel_manager_v1` (title/app/active only; the
//!               protocol exposes NO geometry, so `bounds` is zeroed)
//! * clipboard — `zwlr_data_control_manager_v1` (text only)
//!
//! Known limitations (also in the task report):
//! * `mouse_position` returns the last position *we* set (Wayland clients cannot
//!   query the global pointer position).
//! * GNOME/KDE do not implement these protocols → `try_new` fails and the
//!   selector falls back to X11 (XWayland) with a degradation reason.
//!
//! Threading: one event thread owns the `EventQueue` and dispatches into `App`,
//! whose state lives in `Arc<Mutex<Data>>` + `Condvar`. Backend methods lock the
//! data, issue requests (proxies are thread-safe), flush and wait on the condvar.

mod keymap;

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use napi::{Error, Result, Status};
use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{
    wl_buffer, wl_callback, wl_output, wl_pointer, wl_registry, wl_seat, wl_shm, wl_shm_pool,
};
use wayland_client::{
    delegate_noop, event_created_child, Connection, Dispatch, Proxy, QueueHandle, WEnum,
};
use wayland_client::backend::ObjectId;
use wayland_protocols::xdg::xdg_output::zv1::client::{zxdg_output_manager_v1, zxdg_output_v1};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1, zwp_virtual_keyboard_v1,
};
use wayland_protocols_wlr::data_control::v1::client::{
    zwlr_data_control_device_v1, zwlr_data_control_manager_v1, zwlr_data_control_offer_v1,
    zwlr_data_control_source_v1,
};
use wayland_protocols_wlr::foreign_toplevel::v1::client::{
    zwlr_foreign_toplevel_handle_v1, zwlr_foreign_toplevel_manager_v1,
};
use wayland_protocols_wlr::screencopy::v1::client::{
    zwlr_screencopy_frame_v1, zwlr_screencopy_manager_v1,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1, zwlr_virtual_pointer_v1,
};

use crate::backend::Backend;
use crate::keys::Key;
use crate::types::*;

use keymap::KeyMap;

const BTN_LEFT: u32 = 0x110;
const BTN_RIGHT: u32 = 0x111;
const BTN_MIDDLE: u32 = 0x112;
const WAIT: Duration = Duration::from_secs(5);

fn err(msg: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, msg.into())
}
fn invalid(msg: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, msg.into())
}

// ───────────────────────── shm helpers ─────────────────────────

fn memfd(name: &str, size: usize) -> std::io::Result<OwnedFd> {
    let cname = std::ffi::CString::new(name).unwrap();
    let fd = unsafe { libc::memfd_create(cname.as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    if unsafe { libc::ftruncate(fd, size as libc::off_t) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(owned)
}

/// Copy `len` bytes out of a shared memfd mapping.
fn read_fd(fd: &OwnedFd, len: usize) -> Option<Vec<u8>> {
    unsafe {
        let p = libc::mmap(
            std::ptr::null_mut(),
            len,
            libc::PROT_READ,
            libc::MAP_SHARED,
            fd.as_raw_fd(),
            0,
        );
        if p == libc::MAP_FAILED {
            return None;
        }
        let v = std::slice::from_raw_parts(p as *const u8, len).to_vec();
        libc::munmap(p, len);
        Some(v)
    }
}

/// Convert a wl_shm buffer to tightly-packed RGBA8, applying y-invert.
fn to_rgba(
    raw: &[u8],
    fmt: wl_shm::Format,
    w: u32,
    h: u32,
    stride: u32,
    y_invert: bool,
) -> std::result::Result<Vec<u8>, String> {
    use wl_shm::Format as F;
    // byte offsets of (r,g,b,a) within a little-endian 32-bit pixel; a = None → opaque
    let (r, g, b, a): (usize, usize, usize, Option<usize>) = match fmt {
        F::Argb8888 => (2, 1, 0, Some(3)),
        F::Xrgb8888 => (2, 1, 0, None),
        F::Abgr8888 => (0, 1, 2, Some(3)),
        F::Xbgr8888 => (0, 1, 2, None),
        other => return Err(format!("unsupported wl_shm format {other:?}")),
    };
    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..h as usize {
        let sy = if y_invert { h as usize - 1 - y } else { y };
        let row = &raw[sy * stride as usize..];
        for x in 0..w as usize {
            let p = &row[x * 4..x * 4 + 4];
            let o = (y * w as usize + x) * 4;
            out[o] = p[r];
            out[o + 1] = p[g];
            out[o + 2] = p[b];
            out[o + 3] = a.map(|i| p[i]).unwrap_or(255);
        }
    }
    Ok(out)
}

/// Box-filter downscale of tightly-packed RGBA (same algorithm as windows.rs).
fn downscale(src: &[u8], w: u32, h: u32, nw: u32, nh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (nw as usize) * (nh as usize) * 4];
    for dy in 0..nh {
        let y0 = (dy as u64 * h as u64 / nh as u64) as u32;
        let y1 = (((dy as u64 + 1) * h as u64 + nh as u64 - 1) / nh as u64)
            .clamp(y0 as u64 + 1, h as u64) as u32;
        for dx in 0..nw {
            let x0 = (dx as u64 * w as u64 / nw as u64) as u32;
            let x1 = (((dx as u64 + 1) * w as u64 + nw as u64 - 1) / nw as u64)
                .clamp(x0 as u64 + 1, w as u64) as u32;
            let mut acc = [0u64; 4];
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let i = ((sy as usize) * (w as usize) + sx as usize) * 4;
                    for c in 0..4 {
                        acc[c] += src[i + c] as u64;
                    }
                }
            }
            let cnt = ((y1 - y0) as u64 * (x1 - x0) as u64).max(1);
            let o = ((dy as usize) * (nw as usize) + dx as usize) * 4;
            for c in 0..4 {
                out[o + c] = (acc[c] / cnt) as u8;
            }
        }
    }
    out
}


// ───────────────────────── shared state ─────────────────────────

#[derive(Default, Clone, Debug)]
struct OutInfo {
    name: u32,
    // wl_output
    gx: i32,
    gy: i32,
    mode_w: i32,
    mode_h: i32,
    scale: i32,
    // xdg_output (logical)
    lx: Option<i32>,
    ly: Option<i32>,
    lw: Option<i32>,
    lh: Option<i32>,
}

impl OutInfo {
    fn rect(&self) -> (i32, i32, i32, i32) {
        let s = self.scale.max(1);
        (
            self.lx.unwrap_or(self.gx),
            self.ly.unwrap_or(self.gy),
            self.lw.unwrap_or(self.mode_w / s).max(1),
            self.lh.unwrap_or(self.mode_h / s).max(1),
        )
    }
}

struct Toplevel {
    handle: zwlr_foreign_toplevel_handle_v1::ZwlrForeignToplevelHandleV1,
    id: u32,
    title: String,
    app_id: String,
    active: bool,
}

#[derive(Default)]
struct FrameSt {
    fmt: Option<wl_shm::Format>,
    w: u32,
    h: u32,
    stride: u32,
    fd: Option<OwnedFd>,
    buf: Option<wl_buffer::WlBuffer>,
    y_invert: bool,
    /// 0 pending, 1 ready, 2 failed
    state: u8,
    error: String,
}

#[derive(Default)]
struct Data {
    outputs: HashMap<u32, (wl_output::WlOutput, OutInfo)>,
    toplevels: Vec<Toplevel>,
    next_tl: u32,
    frame: FrameSt,
    // clipboard
    offers: HashMap<ObjectId, Vec<String>>,
    selection: Option<ObjectId>,
    offer_proxies: HashMap<ObjectId, zwlr_data_control_offer_v1::ZwlrDataControlOfferV1>,
    clip_count: i64,
    own_source: Option<(zwlr_data_control_source_v1::ZwlrDataControlSourceV1, String)>,
    dead: Option<String>,
}

struct Shared {
    m: Mutex<Data>,
    cv: Condvar,
    shm: Option<wl_shm::WlShm>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Data> {
        self.m.lock().unwrap_or_else(|e| e.into_inner())
    }
}

struct App {
    sh: Arc<Shared>,
}

// ───────────────────────── dispatch ─────────────────────────

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for App {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

delegate_noop!(App: ignore wl_shm::WlShm);
delegate_noop!(App: ignore wl_shm_pool::WlShmPool);
delegate_noop!(App: ignore wl_buffer::WlBuffer);
delegate_noop!(App: ignore wl_seat::WlSeat);
delegate_noop!(App: ignore wl_callback::WlCallback);
delegate_noop!(App: ignore zxdg_output_manager_v1::ZxdgOutputManagerV1);
delegate_noop!(App: ignore zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1);
delegate_noop!(App: ignore zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1);
delegate_noop!(App: ignore zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1);
delegate_noop!(App: ignore zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1);
delegate_noop!(App: ignore zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1);
delegate_noop!(App: ignore zwlr_data_control_manager_v1::ZwlrDataControlManagerV1);

impl Dispatch<wl_output::WlOutput, u32> for App {
    fn event(
        app: &mut Self,
        _: &wl_output::WlOutput,
        ev: wl_output::Event,
        name: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let mut d = app.sh.lock();
        let Some((_, info)) = d.outputs.get_mut(name) else { return };
        match ev {
            wl_output::Event::Geometry { x, y, .. } => {
                info.gx = x;
                info.gy = y;
            }
            wl_output::Event::Mode { flags, width, height, .. } => {
                let cur = matches!(flags, WEnum::Value(f) if f.contains(wl_output::Mode::Current));
                if cur {
                    info.mode_w = width;
                    info.mode_h = height;
                }
            }
            wl_output::Event::Scale { factor } => info.scale = factor,
            _ => {}
        }
    }
}

impl Dispatch<zxdg_output_v1::ZxdgOutputV1, u32> for App {
    fn event(
        app: &mut Self,
        _: &zxdg_output_v1::ZxdgOutputV1,
        ev: zxdg_output_v1::Event,
        name: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let mut d = app.sh.lock();
        let Some((_, info)) = d.outputs.get_mut(name) else { return };
        match ev {
            zxdg_output_v1::Event::LogicalPosition { x, y } => {
                info.lx = Some(x);
                info.ly = Some(y);
            }
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                info.lw = Some(width);
                info.lh = Some(height);
            }
            _ => {}
        }
    }
}


impl Dispatch<zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1, ()> for App {
    fn event(
        app: &mut Self,
        frame: &zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1,
        ev: zwlr_screencopy_frame_v1::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        use zwlr_screencopy_frame_v1::Event as E;
        let sh = app.sh.clone();
        let mut d = sh.lock();
        match ev {
            E::Buffer { format, width, height, stride } => {
                let WEnum::Value(f) = format else { return };
                let supported = matches!(
                    f,
                    wl_shm::Format::Argb8888
                        | wl_shm::Format::Xrgb8888
                        | wl_shm::Format::Abgr8888
                        | wl_shm::Format::Xbgr8888
                );
                // keep the first supported format (or the first at all as fallback)
                if d.frame.fmt.is_some() && !(supported && !is_supported(d.frame.fmt)) {
                    return;
                }
                d.frame.fmt = Some(f);
                d.frame.w = width;
                d.frame.h = height;
                d.frame.stride = stride;
                if frame.version() < 3 {
                    start_copy(&sh, &mut d, frame, qh);
                }
            }
            E::BufferDone => start_copy(&sh, &mut d, frame, qh),
            E::Flags { flags } => {
                d.frame.y_invert = matches!(
                    flags,
                    WEnum::Value(f) if f.contains(zwlr_screencopy_frame_v1::Flags::YInvert)
                );
            }
            E::Ready { .. } => {
                d.frame.state = 1;
                frame.destroy();
                sh.cv.notify_all();
            }
            E::Failed => {
                d.frame.state = 2;
                d.frame.error = "compositor failed to copy the frame".into();
                frame.destroy();
                sh.cv.notify_all();
            }
            _ => {}
        }
    }
}

fn is_supported(f: Option<wl_shm::Format>) -> bool {
    matches!(
        f,
        Some(wl_shm::Format::Argb8888)
            | Some(wl_shm::Format::Xrgb8888)
            | Some(wl_shm::Format::Abgr8888)
            | Some(wl_shm::Format::Xbgr8888)
    )
}

fn start_copy(
    sh: &Arc<Shared>,
    d: &mut Data,
    frame: &zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1,
    qh: &QueueHandle<App>,
) {
    let fail = |d: &mut Data, m: String| {
        d.frame.state = 2;
        d.frame.error = m;
        frame.destroy();
        sh.cv.notify_all();
    };
    let (Some(fmt), Some(shm)) = (d.frame.fmt, sh.shm.as_ref()) else {
        return fail(d, "no wl_shm available".into());
    };
    let size = d.frame.stride as usize * d.frame.h as usize;
    let fd = match memfd("knowhow-shot", size) {
        Ok(fd) => fd,
        Err(e) => return fail(d, format!("memfd: {e}")),
    };
    let pool = shm.create_pool(fd.as_fd(), size as i32, qh, ());
    let buf = pool.create_buffer(
        0,
        d.frame.w as i32,
        d.frame.h as i32,
        d.frame.stride as i32,
        fmt,
        qh,
        (),
    );
    pool.destroy();
    frame.copy(&buf);
    d.frame.fd = Some(fd);
    d.frame.buf = Some(buf);
}

// ── foreign toplevels ──

impl Dispatch<zwlr_foreign_toplevel_manager_v1::ZwlrForeignToplevelManagerV1, ()> for App {
    fn event(
        app: &mut Self,
        _: &zwlr_foreign_toplevel_manager_v1::ZwlrForeignToplevelManagerV1,
        ev: zwlr_foreign_toplevel_manager_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let zwlr_foreign_toplevel_manager_v1::Event::Toplevel { toplevel } = ev {
            let mut d = app.sh.lock();
            d.next_tl += 1;
            let id = d.next_tl;
            d.toplevels.push(Toplevel {
                handle: toplevel,
                id,
                title: String::new(),
                app_id: String::new(),
                active: false,
            });
        }
    }

    event_created_child!(App, zwlr_foreign_toplevel_manager_v1::ZwlrForeignToplevelManagerV1, [
        zwlr_foreign_toplevel_manager_v1::EVT_TOPLEVEL_OPCODE => (zwlr_foreign_toplevel_handle_v1::ZwlrForeignToplevelHandleV1, ()),
    ]);
}

impl Dispatch<zwlr_foreign_toplevel_handle_v1::ZwlrForeignToplevelHandleV1, ()> for App {
    fn event(
        app: &mut Self,
        h: &zwlr_foreign_toplevel_handle_v1::ZwlrForeignToplevelHandleV1,
        ev: zwlr_foreign_toplevel_handle_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use zwlr_foreign_toplevel_handle_v1::Event as E;
        let mut d = app.sh.lock();
        if let E::Closed = ev {
            d.toplevels.retain(|t| &t.handle != h);
            h.destroy();
            return;
        }
        let Some(t) = d.toplevels.iter_mut().find(|t| &t.handle == h) else { return };
        match ev {
            E::Title { title } => t.title = title,
            E::AppId { app_id } => t.app_id = app_id,
            E::State { state } => {
                t.active = state
                    .chunks_exact(4)
                    .any(|c| u32::from_ne_bytes([c[0], c[1], c[2], c[3]]) == 2);
            }
            _ => {}
        }
    }
}

// ── clipboard (data-control) ──

impl Dispatch<zwlr_data_control_device_v1::ZwlrDataControlDeviceV1, ()> for App {
    fn event(
        app: &mut Self,
        _: &zwlr_data_control_device_v1::ZwlrDataControlDeviceV1,
        ev: zwlr_data_control_device_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use zwlr_data_control_device_v1::Event as E;
        let mut d = app.sh.lock();
        match ev {
            E::DataOffer { id } => {
                d.offers.insert(id.id(), Vec::new());
                d.offer_proxies.insert(id.id(), id);
            }
            E::Selection { id } => {
                let new = id.map(|o| o.id());
                // drop stale offers
                let stale: Vec<ObjectId> =
                    d.offers.keys().filter(|k| Some(*k) != new.as_ref()).cloned().collect();
                for k in stale {
                    d.offers.remove(&k);
                    if let Some(p) = d.offer_proxies.remove(&k) {
                        p.destroy();
                    }
                }
                d.selection = new;
                d.clip_count += 1;
                app.sh.cv.notify_all();
            }
            _ => {}
        }
    }

    event_created_child!(App, zwlr_data_control_device_v1::ZwlrDataControlDeviceV1, [
        zwlr_data_control_device_v1::EVT_DATA_OFFER_OPCODE => (zwlr_data_control_offer_v1::ZwlrDataControlOfferV1, ()),
    ]);
}

impl Dispatch<zwlr_data_control_offer_v1::ZwlrDataControlOfferV1, ()> for App {
    fn event(
        app: &mut Self,
        o: &zwlr_data_control_offer_v1::ZwlrDataControlOfferV1,
        ev: zwlr_data_control_offer_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let zwlr_data_control_offer_v1::Event::Offer { mime_type } = ev {
            let mut d = app.sh.lock();
            d.offers.entry(o.id()).or_default().push(mime_type);
        }
    }
}

impl Dispatch<zwlr_data_control_source_v1::ZwlrDataControlSourceV1, ()> for App {
    fn event(
        app: &mut Self,
        src: &zwlr_data_control_source_v1::ZwlrDataControlSourceV1,
        ev: zwlr_data_control_source_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use zwlr_data_control_source_v1::Event as E;
        match ev {
            E::Send { fd, .. } => {
                let text = {
                    let d = app.sh.lock();
                    match &d.own_source {
                        Some((s, t)) if s == src => t.clone(),
                        _ => String::new(),
                    }
                };
                // write off-thread so a slow reader can't stall the event loop
                std::thread::spawn(move || {
                    use std::io::Write;
                    let mut f = std::fs::File::from(fd);
                    let _ = f.write_all(text.as_bytes());
                });
            }
            E::Cancelled => {
                let mut d = app.sh.lock();
                if matches!(&d.own_source, Some((s, _)) if s == src) {
                    d.own_source = None;
                }
                src.destroy();
            }
            _ => {}
        }
    }
}


// ───────────────────────── backend ─────────────────────────

struct Kbd {
    km: KeyMap,
    uploaded_gen: u64,
    held: HashSet<u32>,
}

pub struct WaylandBackend {
    conn: Connection,
    qh: QueueHandle<App>,
    sh: Arc<Shared>,
    pointer: Option<zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1>,
    keyboard: Option<zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1>,
    screencopy: Option<zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1>,
    toplevels: bool,
    data_ctl: Option<(
        zwlr_data_control_manager_v1::ZwlrDataControlManagerV1,
        zwlr_data_control_device_v1::ZwlrDataControlDeviceV1,
    )>,
    kbd: Mutex<Kbd>,
    last_pos: Mutex<Point>,
    shot_lock: Mutex<()>,
    start: Instant,
    alive: Arc<AtomicBool>,
    note: Mutex<Option<String>>,
    _gen: AtomicU64,
}

impl WaylandBackend {
    pub fn with_note(self, note: Option<String>) -> Self {
        *self.note.lock().unwrap() = note;
        self
    }

    pub fn try_new() -> Result<Self> {
        let conn = Connection::connect_to_env()
            .map_err(|e| err(format!("cannot connect to Wayland display: {e}")))?;
        let (gl, mut queue) = registry_queue_init::<App>(&conn)
            .map_err(|e| err(format!("wayland registry init failed: {e}")))?;
        let qh = queue.handle();
        let reg = gl.registry();

        let ver = |iface: &str| -> Option<(u32, u32)> {
            gl.contents().with_list(|l| {
                l.iter().find(|g| g.interface == iface).map(|g| (g.name, g.version))
            })
        };
        macro_rules! bind {
            ($ty:ty, $iface:expr, $max:expr) => {
                ver($iface).map(|(n, v)| reg.bind::<$ty, _, _>(n, v.min($max), &qh, ()))
            };
        }

        let shm = bind!(wl_shm::WlShm, "wl_shm", 1);
        let seat = bind!(wl_seat::WlSeat, "wl_seat", 1);
        let xdg_mgr = bind!(zxdg_output_manager_v1::ZxdgOutputManagerV1, "zxdg_output_manager_v1", 3);
        let vp_mgr = bind!(
            zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
            "zwlr_virtual_pointer_manager_v1",
            2
        );
        let vk_mgr = bind!(
            zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1,
            "zwp_virtual_keyboard_manager_v1",
            1
        );
        let sc = bind!(
            zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1,
            "zwlr_screencopy_manager_v1",
            3
        );
        let tl_mgr = bind!(
            zwlr_foreign_toplevel_manager_v1::ZwlrForeignToplevelManagerV1,
            "zwlr_foreign_toplevel_manager_v1",
            3
        );
        let dc_mgr = bind!(
            zwlr_data_control_manager_v1::ZwlrDataControlManagerV1,
            "zwlr_data_control_manager_v1",
            2
        );

        let sh = Arc::new(Shared { m: Mutex::new(Data::default()), cv: Condvar::new(), shm });

        // outputs
        let outs: Vec<(u32, u32)> = gl.contents().with_list(|l| {
            l.iter()
                .filter(|g| g.interface == "wl_output")
                .map(|g| (g.name, g.version))
                .collect()
        });
        for (name, v) in outs {
            let o = reg.bind::<wl_output::WlOutput, _, _>(name, v.min(3), &qh, name);
            let info = OutInfo { name, scale: 1, ..Default::default() };
            if let Some(m) = &xdg_mgr {
                m.get_xdg_output(&o, &qh, name);
            }
            sh.lock().outputs.insert(name, (o, info));
        }

        let pointer = match (&vp_mgr, &seat) {
            (Some(m), s) => Some(m.create_virtual_pointer(s.as_ref(), &qh, ())),
            _ => None,
        };
        let keyboard = match (&vk_mgr, &seat) {
            (Some(m), Some(s)) => Some(m.create_virtual_keyboard(s, &qh, ())),
            _ => None,
        };
        let data_ctl = match (dc_mgr, &seat) {
            (Some(m), Some(s)) => {
                let dev = m.get_data_device(s, &qh, ());
                Some((m, dev))
            }
            _ => None,
        };
        let have_tl = tl_mgr.is_some();

        if pointer.is_none() && keyboard.is_none() && sc.is_none() {
            return Err(err(
                "compositor exposes none of zwlr_virtual_pointer_v1, zwp_virtual_keyboard_v1, \
                 zwlr_screencopy_v1 (not a wlroots-style compositor; GNOME/KDE need the \
                 xdg-desktop-portal backend, which is not implemented)",
            ));
        }

        let mut app = App { sh: sh.clone() };
        queue.roundtrip(&mut app).map_err(|e| err(format!("wayland roundtrip: {e}")))?;
        queue.roundtrip(&mut app).map_err(|e| err(format!("wayland roundtrip: {e}")))?;

        let alive = Arc::new(AtomicBool::new(true));
        let (sh2, alive2) = (sh.clone(), alive.clone());
        std::thread::Builder::new()
            .name("knowhow-wayland".into())
            .spawn(move || {
                let mut app = App { sh: sh2.clone() };
                loop {
                    if let Err(e) = queue.blocking_dispatch(&mut app) {
                        sh2.lock().dead = Some(format!("wayland connection lost: {e}"));
                        alive2.store(false, Ordering::SeqCst);
                        sh2.cv.notify_all();
                        return;
                    }
                }
            })
            .map_err(|e| err(format!("spawn wayland thread: {e}")))?;

        let b = WaylandBackend {
            conn,
            qh,
            sh,
            pointer,
            keyboard,
            screencopy: sc,
            toplevels: have_tl,
            data_ctl,
            kbd: Mutex::new(Kbd { km: KeyMap::new(), uploaded_gen: 0, held: HashSet::new() }),
            last_pos: Mutex::new(Point { x: 0.0, y: 0.0 }),
            shot_lock: Mutex::new(()),
            start: Instant::now(),
            alive,
            note: Mutex::new(None),
            _gen: AtomicU64::new(0),
        };
        Ok(b)
    }

    fn check_alive(&self) -> Result<()> {
        if self.alive.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(err(self.sh.lock().dead.clone().unwrap_or_else(|| "wayland connection closed".into())))
        }
    }

    fn flush(&self) {
        let _ = self.conn.flush();
    }

    fn time(&self) -> u32 {
        self.start.elapsed().as_millis() as u32
    }

    /// Outputs sorted by (x, y) with logical rects.
    fn outputs(&self) -> Vec<(OutInfo, (i32, i32, i32, i32))> {
        let d = self.sh.lock();
        let mut v: Vec<_> = d.outputs.values().map(|(_, i)| (i.clone(), i.rect())).collect();
        v.sort_by_key(|(i, r)| (r.0, r.1, i.name));
        v
    }

    /// Bounding box of the output layout.
    fn layout(&self) -> (i32, i32, i32, i32) {
        let outs = self.outputs();
        if outs.is_empty() {
            return (0, 0, 1, 1);
        }
        let x0 = outs.iter().map(|(_, r)| r.0).min().unwrap();
        let y0 = outs.iter().map(|(_, r)| r.1).min().unwrap();
        let x1 = outs.iter().map(|(_, r)| r.0 + r.2).max().unwrap();
        let y1 = outs.iter().map(|(_, r)| r.1 + r.3).max().unwrap();
        (x0, y0, (x1 - x0).max(1), (y1 - y0).max(1))
    }
}


impl WaylandBackend {
    /// Capture one whole output → (w, h, RGBA) in the output's physical pixels.
    fn capture_output(&self, name: u32) -> Result<(u32, u32, Vec<u8>)> {
        self.check_alive()?;
        let mgr = self.screencopy.as_ref().ok_or_else(|| {
            err("screen capture unavailable: compositor lacks zwlr_screencopy_manager_v1")
        })?;
        let _g = self.shot_lock.lock().unwrap_or_else(|e| e.into_inner());
        let out = {
            let mut d = self.sh.lock();
            d.frame = FrameSt::default();
            d.outputs
                .get(&name)
                .map(|(o, _)| o.clone())
                .ok_or_else(|| invalid("unknown display id"))?
        };
        let _frame = mgr.capture_output(0, &out, &self.qh, ());
        self.flush();
        let deadline = Instant::now() + WAIT;
        let mut d = self.sh.lock();
        while d.frame.state == 0 {
            if let Some(m) = &d.dead {
                return Err(err(m.clone()));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(err("screencopy timed out"));
            }
            d = self.sh.cv.wait_timeout(d, deadline - now).unwrap_or_else(|e| e.into_inner()).0;
        }
        let fr = std::mem::take(&mut d.frame);
        drop(d);
        if let Some(b) = &fr.buf {
            b.destroy();
        }
        if fr.state == 2 {
            return Err(err(format!("screencopy failed: {}", fr.error)));
        }
        let (Some(fd), Some(fmt)) = (fr.fd.as_ref(), fr.fmt) else {
            return Err(err("screencopy: no buffer"));
        };
        let raw = read_fd(fd, fr.stride as usize * fr.h as usize)
            .ok_or_else(|| err("mmap of screencopy buffer failed"))?;
        let rgba = to_rgba(&raw, fmt, fr.w, fr.h, fr.stride, fr.y_invert).map_err(err)?;
        Ok((fr.w, fr.h, rgba))
    }

    /// Capture a logical-coordinate rect of the desktop (nearest-neighbour
    /// sampling per output; areas outside every output stay black/opaque).
    fn capture_rect(&self, x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>> {
        let mut canvas = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in canvas.chunks_exact_mut(4) {
            px[3] = 255;
        }
        let mut hit = false;
        for (info, (ox, oy, ow, oh)) in self.outputs() {
            let ix0 = x.max(ox);
            let iy0 = y.max(oy);
            let ix1 = (x + w).min(ox + ow);
            let iy1 = (y + h).min(oy + oh);
            if ix0 >= ix1 || iy0 >= iy1 {
                continue;
            }
            hit = true;
            let (pw, ph, img) = self.capture_output(info.name)?;
            for gy in iy0..iy1 {
                let sy = (((gy - oy) as u64 * ph as u64) / oh as u64).min(ph as u64 - 1) as usize;
                for gx in ix0..ix1 {
                    let sx = (((gx - ox) as u64 * pw as u64) / ow as u64).min(pw as u64 - 1) as usize;
                    let s = (sy * pw as usize + sx) * 4;
                    let o = (((gy - y) as usize) * w as usize + (gx - x) as usize) * 4;
                    canvas[o..o + 4].copy_from_slice(&img[s..s + 4]);
                }
            }
        }
        if !hit {
            return Err(invalid("capture region is outside every display"));
        }
        Ok(canvas)
    }

    fn pointer(&self) -> Result<&zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1> {
        self.check_alive()?;
        self.pointer.as_ref().ok_or_else(|| {
            err("mouse input unavailable: compositor lacks zwlr_virtual_pointer_manager_v1")
        })
    }

    fn keyboard(&self) -> Result<&zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1> {
        self.check_alive()?;
        self.keyboard.as_ref().ok_or_else(|| {
            err("keyboard input unavailable: compositor lacks zwp_virtual_keyboard_manager_v1")
        })
    }

    /// (Re)upload the keymap if it changed since the last upload.
    fn sync_keymap(&self, kb: &mut Kbd) -> Result<()> {
        if kb.uploaded_gen == kb.km.generation {
            return Ok(());
        }
        let mut text = kb.km.to_xkb().into_bytes();
        text.push(0);
        let fd = memfd("knowhow-keymap", text.len()).map_err(|e| err(format!("memfd: {e}")))?;
        let n = unsafe { libc::write(fd.as_raw_fd(), text.as_ptr() as *const _, text.len()) };
        if n != text.len() as isize {
            return Err(err("failed to write keymap"));
        }
        // xkb_v1 format = 1
        self.keyboard()?.keymap(1, fd.as_fd(), text.len() as u32);
        kb.uploaded_gen = kb.km.generation;
        self.flush();
        Ok(())
    }

    fn mods_of(held: &HashSet<u32>) -> u32 {
        held.iter().fold(0, |a, c| a | keymap::mod_bit(*c))
    }

    fn send_key(&self, kb: &mut Kbd, code: u32, down: bool) -> Result<()> {
        let k = self.keyboard()?;
        if down {
            kb.held.insert(code);
        } else {
            kb.held.remove(&code);
        }
        let bit = keymap::mod_bit(code);
        let mods = Self::mods_of(&kb.held);
        // modifier state must be correct *before* a non-modifier press / after a modifier change
        if bit != 0 && down {
            k.key(self.time(), code, 1);
            k.modifiers(mods, 0, 0, 0);
        } else if bit != 0 {
            k.modifiers(mods, 0, 0, 0);
            k.key(self.time(), code, 0);
        } else {
            k.key(self.time(), code, if down { 1 } else { 0 });
        }
        self.flush();
        Ok(())
    }

    fn tl_by_active(&self) -> Vec<WindowInfo> {
        let d = self.sh.lock();
        // Wayland has no stacking order: active window first, then newest-first.
        let mut order: Vec<&Toplevel> = d.toplevels.iter().rev().collect();
        order.sort_by_key(|t| !t.active);
        order
            .into_iter()
            .map(|t| WindowInfo {
                id: t.id,
                title: t.title.clone(),
                app: t.app_id.clone(),
                bounds: Region { x: 0.0, y: 0.0, width: 0.0, height: 0.0 },
                active: t.active,
                pid: None,
                exe: None,
                bundle_id: None,
            })
            .collect()
    }

    fn roundtrip_wait(&self) {
        // Ask the server to echo back: guarantees prior events were processed.
        let cb = self.conn.display().sync(&self.qh, ());
        self.flush();
        let _ = cb;
        std::thread::sleep(Duration::from_millis(30));
    }
}


impl Backend for WaylandBackend {
    fn name(&self) -> Option<String> {
        Some("linux-wayland".to_string())
    }

    fn capabilities(&self) -> Capabilities {
        let mut missing: Vec<&str> = Vec::new();
        if self.pointer.is_none() {
            missing.push("zwlr_virtual_pointer_v1 (mouse)");
        }
        if self.keyboard.is_none() {
            missing.push("zwp_virtual_keyboard_v1 (keyboard)");
        }
        if self.screencopy.is_none() {
            missing.push("zwlr_screencopy_v1 (capture)");
        }
        if !self.toplevels {
            missing.push("zwlr_foreign_toplevel_v1 (windows)");
        }
        if self.data_ctl.is_none() {
            missing.push("zwlr_data_control_v1 (clipboard)");
        }
        let mut reasons: Vec<String> = Vec::new();
        if let Some(n) = self.note.lock().unwrap().clone() {
            reasons.push(n);
        }
        if !missing.is_empty() {
            reasons.push(format!("compositor lacks: {}", missing.join(", ")));
        }
        reasons.push("window bounds and global pointer position are not exposed by Wayland".into());
        Capabilities {
            input: self.pointer.is_some() && self.keyboard.is_some(),
            capture: self.screencopy.is_some(),
            windows: self.toplevels,
            clipboard: Some(self.data_ctl.is_some()),
            key_state: Some(self.keyboard.is_some()),
            reason: Some(reasons.join("; ")),
        }
    }

    fn permissions_status(&self) -> PermissionsStatus {
        let input_ok = self.pointer.is_some() && self.keyboard.is_some();
        let capture_ok = self.screencopy.is_some();
        let fix = if input_ok && capture_ok {
            None
        } else {
            Some(
                "Use a wlroots-based compositor (sway, Hyprland, river, labwc, wayfire) that \
                 exposes zwlr_virtual_pointer, zwp_virtual_keyboard and zwlr_screencopy. \
                 GNOME/KDE: run an X11 session or rely on XWayland (set DISPLAY)."
                    .to_string(),
            )
        };
        PermissionsStatus { platform: "linux-wayland".into(), input_ok, capture_ok, fix }
    }

    fn list_windows(&self) -> Result<Vec<WindowInfo>> {
        self.check_alive()?;
        if !self.toplevels {
            return Ok(Vec::new());
        }
        Ok(self.tl_by_active())
    }

    fn get_displays(&self) -> Result<Vec<Display>> {
        self.check_alive()?;
        let outs = self.outputs();
        let (lx, ly, _, _) = self.layout();
        let primary = outs
            .iter()
            .position(|(_, r)| r.0 == lx && r.1 == ly)
            .unwrap_or(0);
        Ok(outs
            .iter()
            .enumerate()
            .map(|(i, (info, r))| Display {
                id: info.name as f64,
                x: r.0 as f64,
                y: r.1 as f64,
                width: r.2 as f64,
                height: r.3 as f64,
                scale_factor: info.scale.max(1) as f64,
                primary: i == primary,
            })
            .collect())
    }

    fn screen_size(&self) -> Result<Size> {
        let d = self.get_displays()?;
        let p = d.iter().find(|d| d.primary).or(d.first()).ok_or_else(|| err("no outputs"))?;
        Ok(Size { width: p.width, height: p.height })
    }

    fn screenshot(&self, opts: &ScreenshotOptions) -> Result<(u32, u32, Vec<u8>)> {
        let scale = opts.scale.unwrap_or(1.0);
        if !scale.is_finite() || scale <= 0.0 || scale > 1.0 {
            return Err(invalid("capture scale must be finite and in (0, 1]"));
        }
        let (x, y, w, h) = if let Some(r) = opts.region {
            if !r.x.is_finite()
                || !r.y.is_finite()
                || !r.width.is_finite()
                || !r.height.is_finite()
                || r.width <= 0.0
                || r.height <= 0.0
            {
                return Err(invalid("capture region must be finite and non-empty"));
            }
            (
                r.x.round() as i32,
                r.y.round() as i32,
                (r.width.round() as i32).max(1),
                (r.height.round() as i32).max(1),
            )
        } else {
            let ds = self.get_displays()?;
            let d = opts
                .display_id
                .and_then(|id| ds.iter().find(|d| d.id == id))
                .or_else(|| ds.iter().find(|d| d.primary))
                .or(ds.first())
                .ok_or_else(|| err("no outputs"))?;
            (d.x as i32, d.y as i32, d.width as i32, d.height as i32)
        };
        let rgba = self.capture_rect(x, y, w, h)?;
        let (mut ow, mut oh) = (w as u32, h as u32);
        if scale < 1.0 {
            let nw = ((ow as f64 * scale).round() as u32).max(1);
            let nh = ((oh as f64 * scale).round() as u32).max(1);
            let scaled = downscale(&rgba, ow, oh, nw, nh);
            ow = nw;
            oh = nh;
            return Ok((ow, oh, scaled));
        }
        Ok((ow, oh, rgba))
    }

    fn pixel_color(&self, p: Point) -> Result<String> {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(invalid("pixel out of bounds"));
        }
        let (px, py) = (p.x.floor() as i32, p.y.floor() as i32);
        let inside = self
            .outputs()
            .iter()
            .any(|(_, (ox, oy, ow, oh))| px >= *ox && py >= *oy && px < ox + ow && py < oy + oh);
        if !inside {
            return Err(invalid("pixel out of bounds"));
        }
        let data = self.capture_rect(px, py, 1, 1)?;
        Ok(format!("#{:02X}{:02X}{:02X}", data[0], data[1], data[2]))
    }

    fn beep(&self, _freq: u32, _ms: u32) -> Result<()> {
        // No Wayland protocol for the system bell (frequency/duration are ignored): ring the
        // terminal bell if there is a controlling tty; never fail.
        use std::io::Write;
        if let Ok(mut tty) = std::fs::OpenOptions::new().write(true).open("/dev/tty") {
            let _ = tty.write_all(b"\x07");
        }
        Ok(())
    }

    fn mouse_position(&self) -> Result<Point> {
        // Wayland clients can't query the global pointer: report the last position we set.
        Ok(*self.last_pos.lock().unwrap())
    }

    fn move_mouse(&self, p: Point) -> Result<()> {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(invalid("mouse position must be finite"));
        }
        let ptr = self.pointer()?;
        let (lx, ly, lw, lh) = self.layout();
        let x = (p.x.round() as i32 - lx).clamp(0, lw - 1) as u32;
        let y = (p.y.round() as i32 - ly).clamp(0, lh - 1) as u32;
        ptr.motion_absolute(self.time(), x, y, lw as u32, lh as u32);
        ptr.frame();
        self.flush();
        *self.last_pos.lock().unwrap() = Point { x: (x as i32 + lx) as f64, y: (y as i32 + ly) as f64 };
        Ok(())
    }

    fn mouse_button(&self, button: Button, down: bool) -> Result<()> {
        let ptr = self.pointer()?;
        let code = match button {
            Button::Left => BTN_LEFT,
            Button::Right => BTN_RIGHT,
            Button::Middle => BTN_MIDDLE,
        };
        let st = if down {
            wl_pointer::ButtonState::Pressed
        } else {
            wl_pointer::ButtonState::Released
        };
        ptr.button(self.time(), code, st);
        ptr.frame();
        self.flush();
        Ok(())
    }

    fn scroll(&self, dx: f64, dy: f64) -> Result<()> {
        if !dx.is_finite() || !dy.is_finite() {
            return Err(invalid("scroll amounts must be finite"));
        }
        let ptr = self.pointer()?;
        use wl_pointer::{Axis, AxisSource};
        ptr.axis_source(AxisSource::Wheel);
        // Wayland: positive vertical axis = down; scroll(0,-3) must scroll DOWN.
        for (axis, v) in [(Axis::VerticalScroll, -dy), (Axis::HorizontalScroll, dx)] {
            if v == 0.0 {
                continue;
            }
            let mut clicks = v.round() as i32;
            if clicks == 0 {
                clicks = if v > 0.0 { 1 } else { -1 };
            }
            ptr.axis_discrete(self.time(), axis, v * 15.0, clicks);
        }
        ptr.frame();
        self.flush();
        Ok(())
    }


    fn type_text(&self, text: &str) -> Result<()> {
        self.keyboard()?;
        let mut kb = self.kbd.lock().unwrap_or_else(|e| e.into_inner());
        for c in text.chars() {
            let (code, shift, _) = kb.km.resolve_char(c);
            self.sync_keymap(&mut kb)?;
            let shift_code = keymap::KEY_LEFTSHIFT;
            let had_shift = kb.held.contains(&shift_code);
            if shift && !had_shift {
                self.send_key(&mut kb, shift_code, true)?;
            }
            self.send_key(&mut kb, code, true)?;
            self.send_key(&mut kb, code, false)?;
            if shift && !had_shift {
                self.send_key(&mut kb, shift_code, false)?;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(())
    }

    fn key(&self, key: Key, down: bool) -> Result<()> {
        self.keyboard()?;
        let mut kb = self.kbd.lock().unwrap_or_else(|e| e.into_inner());
        let (code, shift, _) = kb
            .km
            .resolve_key(key)
            .ok_or_else(|| invalid(format!("Unsupported key on Wayland: {key:?}")))?;
        self.sync_keymap(&mut kb)?;
        // e.g. Key::Char('A') as a chord member implies shift
        let shift_code = keymap::KEY_LEFTSHIFT;
        let implicit = shift && !kb.held.contains(&shift_code);
        if implicit && down {
            self.send_key(&mut kb, shift_code, true)?;
        }
        self.send_key(&mut kb, code, down)?;
        if implicit && !down {
            self.send_key(&mut kb, shift_code, false)?;
        }
        Ok(())
    }

    fn key_state(&self, key: Key, _physical: bool) -> Result<bool> {
        // Only keys held through *this* backend are tracked (no global key-state on Wayland).
        let mut kb = self.kbd.lock().unwrap_or_else(|e| e.into_inner());
        let Some((code, _, _)) = kb.km.resolve_key(key) else {
            return Err(invalid(format!("Unsupported key on Wayland: {key:?}")));
        };
        Ok(kb.held.contains(&code))
    }

    fn clipboard_get_text(&self) -> Result<Option<String>> {
        self.check_alive()?;
        if self.data_ctl.is_none() {
            return Err(err("clipboard unavailable: compositor lacks zwlr_data_control_manager_v1"));
        }
        self.roundtrip_wait();
        let (offer, mime) = {
            let d = self.sh.lock();
            let Some(sel) = &d.selection else { return Ok(None) };
            let Some(offer) = d.offer_proxies.get(sel) else { return Ok(None) };
            let mimes = d.offers.get(sel).cloned().unwrap_or_default();
            let pref = ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "TEXT", "STRING"];
            let Some(m) = pref.iter().find(|p| mimes.iter().any(|x| x == **p)) else {
                return Ok(None);
            };
            (offer.clone(), m.to_string())
        };
        let mut fds = [0i32; 2];
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
            return Err(err("pipe2 failed"));
        }
        let (rfd, wfd) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        offer.receive(mime, wfd.as_fd());
        self.flush();
        drop(wfd);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut f = std::fs::File::from(rfd);
            let mut buf = Vec::new();
            let _ = f.read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        match rx.recv_timeout(WAIT) {
            Ok(buf) => Ok(Some(String::from_utf8_lossy(&buf).into_owned())),
            Err(_) => Err(err("clipboard read timed out (selection owner not responding)")),
        }
    }

    fn clipboard_set_text(&self, text: &str) -> Result<()> {
        self.check_alive()?;
        let Some((mgr, dev)) = &self.data_ctl else {
            return Err(err("clipboard unavailable: compositor lacks zwlr_data_control_manager_v1"));
        };
        let src = mgr.create_data_source(&self.qh, ());
        for m in ["text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "STRING", "TEXT"] {
            src.offer(m.to_string());
        }
        {
            let mut d = self.sh.lock();
            if let Some((old, _)) = d.own_source.take() {
                old.destroy();
            }
            d.own_source = Some((src.clone(), text.to_string()));
        }
        dev.set_selection(Some(&src));
        self.flush();
        // wait for the compositor to echo our selection back
        let deadline = Instant::now() + Duration::from_millis(500);
        let start_count = self.sh.lock().clip_count;
        let mut d = self.sh.lock();
        while d.clip_count == start_count && Instant::now() < deadline {
            d = self
                .sh
                .cv
                .wait_timeout(d, Duration::from_millis(50))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        Ok(())
    }

    fn clipboard_change_count(&self) -> Result<i64> {
        self.check_alive()?;
        Ok(self.sh.lock().clip_count)
    }
}
