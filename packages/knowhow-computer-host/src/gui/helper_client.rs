//! Host side of the Linux GUI helper (`knowhow-computer-gui`, the only binary
//! that links GTK). The host spawns it when a display is available, forwards
//! [`GuiCommand`]s over its stdin and routes replies / events / tray clicks /
//! approval answers from its stdout. If anything is missing the host keeps its
//! `StubBackend` (GUI requests fail with `UNSUPPORTED`) and logs why.

use super::helper_proto::{to_line, FromHelper, ToHelper};
use super::{EventSink, GuiCommand, GuiRequest, Reply};
use crate::host::{Host, UiEvent};
use crate::tray_common::{menu_model, perform, Action};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

enum Pending {
    Gui(Reply),
    Approval(std::sync::mpsc::Sender<String>),
}

pub struct HelperClient {
    stdin: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, Pending>>,
    sinks: Mutex<HashMap<(String, String), EventSink>>,
    next: AtomicU64,
    alive: AtomicBool,
    actions: Mutex<HashMap<String, Action>>,
}

static CLIENT: OnceLock<Arc<HelperClient>> = OnceLock::new();

/// The running helper, if the GUI is available (used by the approval dialog).
pub fn current() -> Option<Arc<HelperClient>> {
    CLIENT.get().filter(|c| c.alive.load(Ordering::SeqCst)).cloned()
}

/// Where to look for the helper binary.
pub fn find_helper() -> Option<std::path::PathBuf> {
    if let Some(p) = std::env::var_os("KNOWHOW_COMPUTER_GUI_BIN") {
        let p = std::path::PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let name = "knowhow-computer-gui";
    let c = dir.join(name);
    c.is_file().then_some(c)
}

/// Runtime packages for the GTK3 GUI helper (windows, dialogs, tray), per distro.
pub const GTK_INSTALL_HINT: &str = "install GTK3: Debian/Ubuntu `sudo apt install libgtk-3-0 libayatana-appindicator3-1 zenity` | Fedora `sudo dnf install gtk3 libayatana-appindicator-gtk3 zenity` | Arch/Omarchy `sudo pacman -S gtk3 libayatana-appindicator zenity`";

/// Runtime packages + desktop setup for the tray icon.
pub const TRAY_INSTALL_HINT: &str = "install AppIndicator: Debian/Ubuntu `sudo apt install libayatana-appindicator3-1` | Fedora `sudo dnf install libayatana-appindicator-gtk3` | Arch/Omarchy `sudo pacman -S libayatana-appindicator`; GNOME also needs the 'AppIndicator and KStatusNotifierItem Support' extension, Hyprland/sway need a bar with a tray (e.g. waybar `tray` module)";

/// [`setup`] error text plus the most likely fix, for status / the terminal.
pub fn with_hint(err: &str) -> String {
    if err.contains("headless") {
        format!("{err}; native GUI windows/dialogs and the tray are disabled")
    } else if err.contains("not found") {
        format!("{err}; reinstall @tyvm/knowhow-computer-host (it ships the helper) or point KNOWHOW_COMPUTER_GUI_BIN at it")
    } else {
        format!("{err}; {GTK_INSTALL_HINT}")
    }
}

fn display_available() -> bool {
    let set = |k: &str| std::env::var_os(k).map(|v| !v.is_empty()).unwrap_or(false);
    set("DISPLAY") || set("WAYLAND_DISPLAY")
}

impl HelperClient {
    fn send(&self, m: &ToHelper) -> bool {
        if !self.alive.load(Ordering::SeqCst) {
            return false;
        }
        let line = to_line(m);
        let mut w = self.stdin.lock().unwrap();
        w.write_all(line.as_bytes()).and_then(|_| w.flush()).is_ok()
    }

    fn fail_all(&self, why: &str) {
        self.alive.store(false, Ordering::SeqCst);
        let p: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, p) in p {
            match p {
                Pending::Gui(r) => r(Err(why.to_string())),
                Pending::Approval(tx) => {
                    let _ = tx.send("deny".into());
                }
            }
        }
    }

    /// Route one [`GuiCommand`] to the helper (the manager's dispatcher).
    pub fn dispatch(&self, cmd: GuiCommand) {
        match cmd {
            GuiCommand::Cleanup { owner, windows } => {
                {
                    let mut s = self.sinks.lock().unwrap();
                    for w in &windows {
                        s.remove(&(owner.clone(), w.clone()));
                    }
                }
                let _ = self.send(&ToHelper::Cleanup { owner, windows });
            }
            GuiCommand::Request { owner, req, reply, sink } => {
                match &req {
                    GuiRequest::Create { window_id, .. } => {
                        self.sinks.lock().unwrap().insert((owner.clone(), window_id.clone()), sink);
                    }
                    GuiRequest::Destroy { window_id } => {
                        // events from a destroyed window must not leak; the helper
                        // never emits after destroy, so dropping the sink is safe
                        self.sinks.lock().unwrap().remove(&(owner.clone(), window_id.clone()));
                    }
                    _ => {}
                }
                let id = self.next.fetch_add(1, Ordering::SeqCst);
                if !self.alive.load(Ordering::SeqCst) {
                    return reply(Err("GUI helper is not running".into()));
                }
                self.pending.lock().unwrap().insert(id, Pending::Gui(reply));
                if !self.send(&ToHelper::Req { id, owner, req: req.into() }) {
                    if let Some(Pending::Gui(r)) = self.pending.lock().unwrap().remove(&id) {
                        r(Err("GUI helper is not running".into()));
                    }
                }
            }
        }
    }

    /// Blocking native approval dialog. `None` if the helper is gone (the
    /// caller falls back to zenity / kdialog). Three-way: once|always|deny;
    /// two-way: yes|no.
    pub fn approval(&self, title: &str, message: &str, three_way: bool, timeout: Duration) -> Option<String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = std::sync::mpsc::channel();
        self.pending.lock().unwrap().insert(id, Pending::Approval(tx));
        let ok = self.send(&ToHelper::Approval {
            id,
            title: title.into(),
            message: message.into(),
            three_way,
            timeout_secs: timeout.as_secs().max(1),
        });
        if !ok {
            self.pending.lock().unwrap().remove(&id);
            return None;
        }
        match rx.recv_timeout(timeout + Duration::from_secs(10)) {
            Ok(d) => Some(d),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Some("deny".into())
            }
        }
    }

    fn handle_line(&self, m: FromHelper, rt: &tokio::runtime::Handle, host: &Arc<Host>) {
        match m {
            FromHelper::Reply { id, ok, err } => {
                if let Some(Pending::Gui(r)) = self.pending.lock().unwrap().remove(&id) {
                    match err {
                        Some(e) => r(Err(e)),
                        None => r(Ok(ok.unwrap_or_else(|| serde_json::json!({})))),
                    }
                }
            }
            FromHelper::Event { .. } => {
                if let Some(ev) = m.into_event() {
                    let sink = self.sinks.lock().unwrap().get(&(ev.owner.clone(), ev.window_id.clone())).cloned();
                    if let Some(s) = sink {
                        s(ev);
                    }
                }
            }
            FromHelper::Menu { id } => {
                let a = self.actions.lock().unwrap().get(&id).cloned();
                if let Some(a) = a {
                    rt.spawn(perform(host.clone(), a));
                }
            }
            FromHelper::ApprovalReply { id, decision } => {
                if let Some(Pending::Approval(tx)) = self.pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(decision);
                }
            }
            FromHelper::Ready { .. } | FromHelper::Failed { .. } => {}
        }
    }
}

fn spawn_helper(path: &std::path::Path, no_tray: bool) -> std::io::Result<Child> {
    let mut c = Command::new(path);
    if no_tray {
        c.arg("--no-tray");
    }
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
    c.spawn()
}

/// Try to bring up the GUI helper and wire it into `host` (GUI dispatcher,
/// tray state, approval dialog). `Err` = reason to fall back to no-GUI mode;
/// nothing has been changed in that case.
pub fn setup(host: &Arc<Host>, rt: &tokio::runtime::Handle, no_tray: bool) -> Result<Arc<HelperClient>, String> {
    if !display_available() {
        return Err("no DISPLAY or WAYLAND_DISPLAY (headless session)".into());
    }
    let path = find_helper().ok_or_else(|| {
        "GUI helper `knowhow-computer-gui` not found next to the host binary (set KNOWHOW_COMPUTER_GUI_BIN)".to_string()
    })?;
    let mut child = spawn_helper(&path, no_tray).map_err(|e| format!("cannot start {}: {e}", path.display()))?;
    let stdin = child.stdin.take().ok_or("helper stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("helper stdout unavailable")?;
    let (rtx, rrx) = std::sync::mpsc::channel::<FromHelper>();
    let client = Arc::new(HelperClient {
        stdin: Mutex::new(stdin),
        pending: Mutex::new(HashMap::new()),
        sinks: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
        alive: AtomicBool::new(true),
        actions: Mutex::new(HashMap::new()),
    });
    // Reader thread: first message is the handshake, the rest are routed.
    let c2 = client.clone();
    let h2 = host.clone();
    let rt2 = rt.clone();
    std::thread::Builder::new()
        .name("kh-gui-helper-rx".into())
        .spawn(move || {
            let mut first = true;
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(m) = serde_json::from_str::<FromHelper>(&line) else {
                    eprintln!("knowhow-computer-host: bad line from GUI helper: {line}");
                    continue;
                };
                if first {
                    first = false;
                    let _ = rtx.send(m);
                    continue;
                }
                c2.handle_line(m, &rt2, &h2);
            }
            c2.fail_all("GUI helper exited");
        })
        .map_err(|e| format!("spawn reader: {e}"))?;
    let hello = match rrx.recv_timeout(Duration::from_secs(15)) {
        Ok(m) => m,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("GUI helper exited or did not become ready (GTK libraries missing? see its stderr above)".into());
        }
    };
    let (tray, backend) = match hello {
        FromHelper::Ready { tray, backend } => (tray, backend),
        FromHelper::Failed { error } => {
            let _ = child.wait();
            return Err(format!("GUI helper failed to start: {error}"));
        }
        other => {
            let _ = child.kill();
            return Err(format!("unexpected first message from GUI helper: {other:?}"));
        }
    };
    eprintln!(
        "knowhow-computer-host: GUI helper up ({backend}, {}) via {}",
        if tray { "tray icon" } else { "no tray icon" },
        path.display()
    );
    if !tray && !no_tray {
        let msg = format!("tray icon unavailable (libayatana-appindicator missing or no tray host); {TRAY_INSTALL_HINT}");
        eprintln!("knowhow-computer-host: {msg}");
        *host.tray_error.lock().unwrap() = Some(msg);
    }
    // Reap the child so it never zombies; the pipe closing is the shutdown signal.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    host.gui.set_dispatcher({
        let c = client.clone();
        Arc::new(move |cmd| c.dispatch(cmd))
    });

    // UI pump: tray state refresh off the emitting thread.
    let (utx, urx) = std::sync::mpsc::channel::<UiEvent>();
    host.set_ui(Arc::new(move |e| {
        let _ = utx.send(e);
    }));
    let (c3, h3) = (client.clone(), host.clone());
    std::thread::Builder::new()
        .name("kh-gui-helper-tx".into())
        .spawn(move || {
            let mut halted = false;
            let push = |c: &HelperClient, h: &Host, halted: bool| {
                if !tray {
                    return;
                }
                let m = menu_model(h, halted);
                *c.actions.lock().unwrap() = m.actions;
                c.send(&ToHelper::Tray { menu: m.entries, dot: m.dot, tooltip: m.tooltip });
            };
            push(&c3, &h3, halted);
            while let Ok(ev) = urx.recv() {
                match ev {
                    UiEvent::StateChanged => push(&c3, &h3, halted),
                    UiEvent::Halted(h) => {
                        halted = h;
                        push(&c3, &h3, halted);
                    }
                    UiEvent::Quit => {
                        h3.gui.destroy_all();
                        let _ = std::fs::remove_file(crate::config::socket_path());
                        c3.send(&ToHelper::Quit);
                        h3.shutdown.notify_one();
                    }
                }
            }
        })
        .map_err(|e| format!("spawn ui pump: {e}"))?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}
