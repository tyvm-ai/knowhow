//! evdev hook: reads `/dev/input/event*` keyboards directly. Works on any
//! compositor (and on a bare console) but needs read access to the devices
//! (membership of the `input` group). Observe-only: keys still reach the
//! focused app. Device hot-plug is picked up by re-scanning every 3 s.

use super::{linux::classify, HookCtx};
use crate::hotkeys::KeyEvent;
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::os::unix::io::AsRawFd;
use std::sync::Arc;

const EV_KEY: u16 = 1;
const KEY_A: usize = 30;
const KEY_ENTER: usize = 28;
const EVIOCGBIT_KEY: u64 = 0x8000_0000 | (96u64 << 16) | (b'E' as u64) << 8 | (0x20 + EV_KEY as u64);

/// A keyboard has letters + Enter (filters mice, power buttons, ...).
fn is_keyboard(f: &File) -> bool {
    let mut bits = [0u8; 96];
    let r = unsafe { libc::ioctl(f.as_raw_fd(), EVIOCGBIT_KEY as _, bits.as_mut_ptr()) };
    r >= 0 && bits[KEY_A / 8] & (1 << (KEY_A % 8)) != 0 && bits[KEY_ENTER / 8] & (1 << (KEY_ENTER % 8)) != 0
}

fn scan() -> (Vec<(String, File)>, Option<String>) {
    let mut out = Vec::new();
    let mut denied = None;
    let Ok(rd) = std::fs::read_dir("/dev/input") else {
        return (out, Some("/dev/input not readable".into()));
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("event") {
            continue;
        }
        match File::open(e.path()) {
            Ok(f) if is_keyboard(&f) => out.push((e.path().display().to_string(), f)),
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                denied = Some(format!("permission denied on {} (add your user to the `input` group)", e.path().display()))
            }
            Err(_) => {}
        }
    }
    (out, denied)
}

fn pump(path: String, mut f: File, ctx: Arc<HookCtx>, open: Arc<std::sync::Mutex<HashSet<String>>>) {
    // struct input_event { timeval (2 longs); u16 type; u16 code; i32 value }
    let sz = std::mem::size_of::<libc::timeval>() + 8;
    let mut buf = vec![0u8; sz * 32];
    loop {
        let n = match f.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for ev in buf[..n].chunks_exact(sz) {
            let o = sz - 8;
            let ty = u16::from_ne_bytes([ev[o], ev[o + 1]]);
            let code = u16::from_ne_bytes([ev[o + 2], ev[o + 3]]) as u32;
            let value = i32::from_ne_bytes([ev[o + 4], ev[o + 5], ev[o + 6], ev[o + 7]]);
            if ty != EV_KEY || value > 2 {
                continue;
            }
            // value 2 = autorepeat: the tracker derives repeats from keys_down itself
            ctx.handle(KeyEvent { code, down: value != 0, kind: classify(code) });
        }
    }
    open.lock().unwrap().remove(&path);
}

pub fn start(ctx: HookCtx) -> Result<(), String> {
    let (devs, denied) = scan();
    if devs.is_empty() {
        return Err(denied.unwrap_or_else(|| "no keyboard devices in /dev/input".into()));
    }
    let ctx = Arc::new(ctx);
    let open = Arc::new(std::sync::Mutex::new(HashSet::new()));
    let spawn = |path: String, f: File, ctx: &Arc<HookCtx>, open: &Arc<std::sync::Mutex<HashSet<String>>>| {
        open.lock().unwrap().insert(path.clone());
        let (c, o) = (ctx.clone(), open.clone());
        let _ = std::thread::Builder::new().name("kh-hook-evdev".into()).spawn(move || pump(path, f, c, o));
    };
    for (p, f) in devs {
        spawn(p, f, &ctx, &open);
    }
    std::thread::Builder::new()
        .name("kh-hook-evdev-scan".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(3));
            for (p, f) in scan().0 {
                if !open.lock().unwrap().contains(&p) {
                    spawn(p, f, &ctx, &open);
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}
