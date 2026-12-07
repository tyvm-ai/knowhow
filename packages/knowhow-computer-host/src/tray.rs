//! Tray / menu-bar UI (tray-icon + muda, driven by a tao event loop on the
//! main thread). macOS: Accessory activation policy (no Dock icon).

use crate::gui::GuiCommand;
use crate::host::{Host, UiEvent};
use crate::tray_common::{make_icon_rgba, perform, Action, COLOR_HALTED, COLOR_PAUSED, SIZE};
use std::collections::HashMap;
use std::sync::Arc;
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

enum UserEvent {
    Ui(UiEvent),
    Menu(MenuId),
    /// Native GUI work for the platform backend (runs on this main thread).
    Gui(GuiCommand),
}


fn make_icon(dot: Option<[u8; 3]>) -> Icon {
    Icon::from_rgba(make_icon_rgba(dot), SIZE, SIZE).expect("valid icon buffer")
}

fn item(menu: &Submenu, text: &str, enabled: bool, action: Option<Action>, map: &mut HashMap<MenuId, Action>) {
    let it = MenuItem::new(text, enabled, None);
    if let Some(a) = action {
        map.insert(it.id().clone(), a);
    }
    let _ = menu.append(&it);
}

fn top_item(menu: &Menu, text: &str, enabled: bool, action: Option<Action>, map: &mut HashMap<MenuId, Action>) {
    let it = MenuItem::new(text, enabled, None);
    if let Some(a) = action {
        map.insert(it.id().clone(), a);
    }
    let _ = menu.append(&it);
}

/// Build the whole menu from current host state.
fn build_menu(host: &Host) -> (Menu, HashMap<MenuId, Action>) {
    let mut map = HashMap::new();
    let menu = Menu::new();
    let armed = if host.armed.load(std::sync::atomic::Ordering::SeqCst) {
        "armed"
    } else {
        "NOT ARMED"
    };
    top_item(
        &menu,
        &format!("Kill switch: {} ({armed})", host.kill_switch),
        false,
        None,
        &mut map,
    );
    let _ = menu.append(&PredefinedMenuItem::separator());

    let workers: Vec<_> = host.list().into_iter().filter(|w| w.status != "exited").collect();
    if workers.is_empty() {
        top_item(&menu, "No automations running", false, None, &mut map);
    }
    let custom = host.tray_items.lock().unwrap().clone();
    for w in &workers {
        let dot = if w.status == "paused" { "paused" } else { "active" };
        let mut title = format!("{}  ● {dot}", w.name);
        if let Some(t) = &w.tray_status {
            title.push_str(&format!(" — {t}"));
        }
        let sub = Submenu::new(title, true);
        let id = w.id.clone();
        if w.status == "paused" {
            item(&sub, "Resume", true, Some(Action::Resume(id.clone())), &mut map);
        } else {
            item(&sub, "Pause", true, Some(Action::Pause(id.clone())), &mut map);
        }
        let susp = if w.hotkeys_suspended { "Resume hotkeys" } else { "Suspend hotkeys" };
        item(&sub, susp, true, Some(Action::Suspend(id.clone())), &mut map);
        item(&sub, "Restart", true, Some(Action::Restart(id.clone())), &mut map);
        item(&sub, "Stop", true, Some(Action::Stop(id.clone())), &mut map);
        item(&sub, "Show log…", true, Some(Action::ShowLog(w.log_path.clone())), &mut map);
        if let Some(items) = custom.get(&w.id) {
            let _ = sub.append(&PredefinedMenuItem::separator());
            for (item_id, label) in items {
                item(&sub, label, true, Some(Action::Custom(id.clone(), item_id.clone())), &mut map);
            }
        }
        let _ = menu.append(&sub);
    }
    let _ = menu.append(&PredefinedMenuItem::separator());
    top_item(&menu, "Pause all", !workers.is_empty(), Some(Action::PauseAll), &mut map);
    top_item(&menu, "Resume all", !workers.is_empty(), Some(Action::ResumeAll), &mut map);
    top_item(
        &menu,
        &format!("Stop all ({})", host.kill_switch),
        !workers.is_empty(),
        Some(Action::StopAll),
        &mut map,
    );
    let _ = menu.append(&PredefinedMenuItem::separator());
    if host.halted.load(std::sync::atomic::Ordering::SeqCst) {
        top_item(&menu, "Kill switch tripped — re-arm automations…", true, Some(Action::Rearm), &mut map);
    }
    top_item(&menu, "Quit knowhow host (stops all)", true, Some(Action::Quit), &mut map);
    (menu, map)
}



fn refresh(tray: &TrayIcon, host: &Host, halted: bool, actions: &mut HashMap<MenuId, Action>) {
    let (menu, map) = build_menu(host);
    *actions = map;
    tray.set_menu(Some(Box::new(menu)));
    let workers: Vec<_> = host.list().into_iter().filter(|w| w.status != "exited").collect();
    let any_paused = workers.iter().any(|w| w.status == "paused");
    // Same KH badge in every state; a status dot signals paused (amber) / halted (red).
    let dot = if halted {
        Some(COLOR_HALTED)
    } else if any_paused {
        Some(COLOR_PAUSED)
    } else {
        None
    };
    let _ = tray.set_icon(Some(make_icon(dot)));
    let tip = if halted {
        "knowhow: kill switch tripped — automations blocked until re-armed".to_string()
    } else {
        format!("knowhow host — {} running", workers.len())
    };
    let _ = tray.set_tooltip(Some(tip));
    #[cfg(target_os = "macos")]
    tray.set_title(Some(if halted {
        "■".to_string()
    } else if workers.is_empty() {
        String::new()
    } else {
        workers.len().to_string()
    }));
}

/// Run the tao event loop on the calling (main) thread. Never returns.
/// With `with_tray` the tray icon / menu is created; without it (`--no-tray`)
/// the loop still runs so native GUI windows work. GUI commands from
/// [`Host::gui`] are executed here against [`crate::gui::platform_backend`].
pub fn run(host: Arc<Host>, rt: tokio::runtime::Handle, with_tray: bool) -> ! {
    #[allow(unused_mut)]
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
    }
    let proxy = event_loop.create_proxy();
    host.set_ui(Arc::new(move |e| {
        let _ = proxy.send_event(UserEvent::Ui(e));
    }));
    let gui_proxy = event_loop.create_proxy();
    host.gui.set_dispatcher(Arc::new(move |cmd| {
        if let Err(tao::event_loop::EventLoopClosed(UserEvent::Gui(cmd))) = gui_proxy.send_event(UserEvent::Gui(cmd)) {
            cmd.fail("GUI event loop is closed");
        }
    }));
    let mut backend = crate::gui::platform_backend();
    let menu_proxy = event_loop.create_proxy();
    MenuEvent::set_event_handler(Some(move |e: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::Menu(e.id));
    }));

    let mut tray: Option<TrayIcon> = None;
    let mut actions: HashMap<MenuId, Action> = HashMap::new();
    let mut halted = false;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            // The tray icon must be created once the loop is running (macOS).
            Event::NewEvents(StartCause::Init) if with_tray => {
                let (menu, map) = build_menu(&host);
                actions = map;
                match TrayIconBuilder::new()
                    .with_menu(Box::new(menu))
                    .with_tooltip("knowhow host")
                    .with_icon(make_icon(None))
                    .build()
                {
                    Ok(t) => {
                        refresh(&t, &host, halted, &mut actions);
                        tray = Some(t);
                    }
                    Err(e) => eprintln!("knowhow-computer-host: tray unavailable: {e}"),
                }
            }
            Event::UserEvent(UserEvent::Ui(ev)) => match ev {
                UiEvent::StateChanged => {
                    if let Some(t) = &tray {
                        refresh(t, &host, halted, &mut actions);
                    }
                }
                UiEvent::Halted(h) => {
                    halted = h;
                    if let Some(t) = &tray {
                        refresh(t, &host, halted, &mut actions);
                    }
                }
                UiEvent::Quit => {
                    host.gui.destroy_all();
                    #[cfg(unix)]
                    let _ = std::fs::remove_file(crate::config::socket_path());
                    *control_flow = ControlFlow::Exit
                }
            },
            Event::UserEvent(UserEvent::Gui(cmd)) => cmd.execute(&mut *backend),
            Event::UserEvent(UserEvent::Menu(id)) => {
                if let Some(a) = actions.get(&id).cloned() {
                    rt.spawn(perform(host.clone(), a));
                }
            }
            _ => {}
        }
    })
}
