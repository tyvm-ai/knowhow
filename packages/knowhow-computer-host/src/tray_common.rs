//! Platform-neutral tray pieces shared by the macOS/Windows tray (`tray.rs`)
//! and the Linux GUI helper protocol (`gui::helper_proto`): menu actions,
//! `perform`, the KH badge pixels.

use crate::host::{Host, UiEvent};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub enum Action {
    Pause(String),
    Resume(String),
    Suspend(String),
    Restart(String),
    Stop(String),
    ShowLog(String),
    Custom(String, String),
    PauseAll,
    ResumeAll,
    StopAll,
    Rearm,
    Quit,
}

// 44px = 22pt menu-bar height at 2x; the OS downsamples elsewhere (Windows/Linux trays).
pub const SIZE: u32 = 44;

/// Knowhow "KH" mark (same geometry as knowhow-web `brand/knowhow-icon.svg`, 64x64 grid):
/// white rounded tile (no border ring), dark flat-edged KH letters, plus an optional status dot (bottom-right).
/// Rendered with 4x4 supersampling so it stays crisp on both light and dark menu bars.
pub fn make_icon_rgba(dot: Option<[u8; 3]>) -> Vec<u8> {
    const INK: [f32; 3] = [15.0, 23.0, 42.0]; // #0f172a
    const PAPER: [f32; 3] = [255.0, 255.0, 255.0];
    // Flat-edged KH letterform (64-grid filled polygons; mirrors KH_PATH in knowhow-web brand/generate-icons.mjs):
    // K stem, K arms (chevron), H.
    const KH: [&[(f32, f32)]; 3] = [
        &[(10.5, 18.0), (17.0, 18.0), (17.0, 46.0), (10.5, 46.0)],
        &[(24.5, 18.0), (32.7, 18.0), (22.2, 32.0), (32.7, 46.0), (24.5, 46.0), (14.0, 32.0)],
        &[
            (35.5, 18.0),
            (42.0, 18.0),
            (42.0, 29.0),
            (47.0, 29.0),
            (47.0, 18.0),
            (53.5, 18.0),
            (53.5, 46.0),
            (47.0, 46.0),
            (47.0, 35.0),
            (42.0, 35.0),
            (42.0, 46.0),
            (35.5, 46.0),
        ],
    ];
    const GLYPH_GROW: f32 = 0.75; // letters are grown by this many units (mitre-free) so they stay bold at 22pt
    const DOT: (f32, f32, f32) = (52.0, 52.0, 10.0); // cx, cy, r
    const DOT_BORDER: f32 = 3.5;

    fn seg(x: f32, y: f32, (ax, ay, bx, by): (f32, f32, f32, f32)) -> f32 {
        let (dx, dy) = (bx - ax, by - ay);
        let t = (((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        ((x - (ax + t * dx)).powi(2) + (y - (ay + t * dy)).powi(2)).sqrt()
    }
    /// Even-odd point-in-polygon, or within `GLYPH_GROW` of an edge.
    fn in_glyph(x: f32, y: f32, poly: &[(f32, f32)]) -> bool {
        let mut inside = false;
        let mut near = false;
        for i in 0..poly.len() {
            let (a, b) = (poly[i], poly[(i + 1) % poly.len()]);
            if (a.1 > y) != (b.1 > y) && x < (b.0 - a.0) * (y - a.1) / (b.1 - a.1) + a.0 {
                inside = !inside;
            }
            if seg(x, y, (a.0, a.1, b.0, b.1)) <= GLYPH_GROW {
                near = true;
            }
        }
        inside || near
    }
    /// Signed distance to the rounded square x,y in [2.75, 61.25], radius 14.
    fn rrect(x: f32, y: f32) -> f32 {
        let (c, half, r) = (32.0, 29.25, 14.0);
        let qx = (x - c).abs() - (half - r);
        let qy = (y - c).abs() - (half - r);
        (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt() + qx.max(qy).min(0.0) - r
    }

    const SS: u32 = 4;
    let scale = 64.0 / SIZE as f32;
    let mut px = vec![0u8; (SIZE * SIZE * 4) as usize];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let (mut acc, mut alpha) = ([0.0f32; 3], 0.0f32);
            for sy in 0..SS {
                for sx in 0..SS {
                    let gx = (x as f32 + (sx as f32 + 0.5) / SS as f32) * scale;
                    let gy = (y as f32 + (sy as f32 + 0.5) / SS as f32) * scale;
                    let d = rrect(gx, gy);
                    let mut col: Option<[f32; 3]> = None;
                    if d <= 0.0 {
                        col = Some(if KH.iter().any(|&poly| in_glyph(gx, gy, poly)) {
                            INK
                        } else {
                            PAPER
                        });
                    }
                    if let Some(rgb) = dot {
                        let dd = ((gx - DOT.0).powi(2) + (gy - DOT.1).powi(2)).sqrt();
                        if dd <= DOT.2 {
                            col = Some([rgb[0] as f32, rgb[1] as f32, rgb[2] as f32]);
                        } else if dd <= DOT.2 + DOT_BORDER {
                            col = Some(PAPER);
                        }
                    }
                    if let Some(c) = col {
                        for k in 0..3 {
                            acc[k] += c[k];
                        }
                        alpha += 1.0;
                    }
                }
            }
            if alpha > 0.0 {
                let i = ((y * SIZE + x) * 4) as usize;
                for k in 0..3 {
                    px[i + k] = (acc[k] / alpha).round() as u8;
                }
                px[i + 3] = (alpha / (SS * SS) as f32 * 255.0).round() as u8;
            }
        }
    }
    px
}

pub const COLOR_PAUSED: [u8; 3] = [0xf5, 0x9e, 0x0b];
pub const COLOR_HALTED: [u8; 3] = [0xef, 0x44, 0x44];

pub fn live_ids(host: &Host) -> Vec<String> {
    host.sup.select(None, None, true).iter().map(|p| p.id()).collect()
}

pub fn pause_one(host: &Host, id: &str, paused: bool) {
    if let Some(p) = host.sup.find_by_id(id) {
        match host.sup.set_paused(&p, paused) {
            Ok(()) => host.set_suspended(id, paused),
            Err(e) => eprintln!("knowhow-computer-host: {e}"),
        }
    }
}

pub fn open_path(path: &str) {
    #[cfg(target_os = "macos")]
    let prog = "open";
    #[cfg(target_os = "windows")]
    let prog = "explorer";
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let prog = "xdg-open";
    let _ = std::process::Command::new(prog).arg(path).spawn();
}

pub async fn perform(host: Arc<Host>, action: Action) {
    match action {
        Action::Pause(id) => pause_one(&host, &id, true),
        Action::Resume(id) => pause_one(&host, &id, false),
        Action::Suspend(id) => {
            let now = host.is_suspended(&id);
            host.set_suspended(&id, !now);
        }
        Action::Restart(id) => {
            if let Err(e) = host.restart(None, Some(&id)).await {
                eprintln!("knowhow-computer-host: restart failed: {e}");
            }
        }
        Action::Stop(id) => {
            let sel = host.sup.select(None, Some(&id), false);
            host.sup.stop_many(sel).await;
        }
        Action::ShowLog(path) => open_path(&path),
        Action::Custom(wid, item_id) => {
            host.sup.send(&wid, &crate::proto::ev_tray_menu(&item_id));
        }
        Action::PauseAll => {
            for id in live_ids(&host) {
                pause_one(&host, &id, true);
            }
        }
        Action::ResumeAll => {
            for id in live_ids(&host) {
                pause_one(&host, &id, false);
            }
        }
        Action::StopAll => host.sup.stop_all().await,
        Action::Rearm => {
            if let Err(e) = host.rearm().await {
                eprintln!("knowhow-computer-host: re-arm failed: {e}");
            }
        }
        Action::Quit => {
            host.sup.stop_all().await;
            host.emit(UiEvent::Quit);
            host.shutdown.notify_one();
        }
    }
}

// ---------------------------------------------------------------- menu model

use crate::gui::helper_proto::MenuEntry;
use std::collections::HashMap;

/// The tray menu as plain data (used by the Linux helper protocol), plus the
/// action behind each clickable entry id, the status-dot colour and tooltip.
pub struct MenuModel {
    pub entries: Vec<MenuEntry>,
    pub actions: HashMap<String, Action>,
    pub dot: Option<[u8; 3]>,
    pub tooltip: String,
}

pub fn menu_model(host: &Host, halted: bool) -> MenuModel {
    use std::sync::atomic::Ordering::SeqCst;
    let mut actions = HashMap::new();
    let mut n = 0usize;
    let mut leaf = |label: &str, enabled: bool, a: Option<Action>, actions: &mut HashMap<String, Action>| {
        let id = a.map(|a| {
            n += 1;
            let id = format!("m{n}");
            actions.insert(id.clone(), a);
            id
        });
        MenuEntry::item(id, label, enabled)
    };
    let armed = if host.armed.load(SeqCst) { "armed" } else { "NOT ARMED" };
    let mut e = vec![
        leaf(&format!("Kill switch: {} ({armed})", host.kill_switch), false, None, &mut actions),
        MenuEntry::sep(),
    ];
    let workers: Vec<_> = host.list().into_iter().filter(|w| w.status != "exited").collect();
    if workers.is_empty() {
        e.push(leaf("No automations running", false, None, &mut actions));
    }
    let custom = host.tray_items.lock().unwrap().clone();
    for w in &workers {
        let dot = if w.status == "paused" { "paused" } else { "active" };
        let mut title = format!("{}  ● {dot}", w.name);
        if let Some(t) = &w.tray_status {
            title.push_str(&format!(" — {t}"));
        }
        let id = w.id.clone();
        let mut sub = Vec::new();
        if w.status == "paused" {
            sub.push(leaf("Resume", true, Some(Action::Resume(id.clone())), &mut actions));
        } else {
            sub.push(leaf("Pause", true, Some(Action::Pause(id.clone())), &mut actions));
        }
        let susp = if w.hotkeys_suspended { "Resume hotkeys" } else { "Suspend hotkeys" };
        sub.push(leaf(susp, true, Some(Action::Suspend(id.clone())), &mut actions));
        sub.push(leaf("Restart", true, Some(Action::Restart(id.clone())), &mut actions));
        sub.push(leaf("Stop", true, Some(Action::Stop(id.clone())), &mut actions));
        sub.push(leaf("Show log…", true, Some(Action::ShowLog(w.log_path.clone())), &mut actions));
        if let Some(items) = custom.get(&w.id) {
            sub.push(MenuEntry::sep());
            for (item_id, label) in items {
                sub.push(leaf(label, true, Some(Action::Custom(id.clone(), item_id.clone())), &mut actions));
            }
        }
        e.push(MenuEntry::submenu(&title, sub));
    }
    e.push(MenuEntry::sep());
    let any = !workers.is_empty();
    e.push(leaf("Pause all", any, Some(Action::PauseAll), &mut actions));
    e.push(leaf("Resume all", any, Some(Action::ResumeAll), &mut actions));
    e.push(leaf(&format!("Stop all ({})", host.kill_switch), any, Some(Action::StopAll), &mut actions));
    e.push(MenuEntry::sep());
    if host.halted.load(SeqCst) {
        e.push(leaf("Kill switch tripped — re-arm automations…", true, Some(Action::Rearm), &mut actions));
    }
    e.push(leaf("Quit knowhow host (stops all)", true, Some(Action::Quit), &mut actions));
    let any_paused = workers.iter().any(|w| w.status == "paused");
    let dot = if halted {
        Some(COLOR_HALTED)
    } else if any_paused {
        Some(COLOR_PAUSED)
    } else {
        None
    };
    let tooltip = if halted {
        "knowhow: kill switch tripped — automations blocked until re-armed".to_string()
    } else {
        format!("knowhow host — {} running", workers.len())
    };
    MenuModel { entries: e, actions, dot, tooltip }
}
