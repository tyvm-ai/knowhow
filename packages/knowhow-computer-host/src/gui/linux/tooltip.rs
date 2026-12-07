//! Tooltip: a borderless pale-yellow popup near the cursor / at a point.

use crate::gui::TooltipRequest;
use gtk::prelude::*;
use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

pub struct Tip {
    window: gtk::Window,
    label: gtk::Label,
    generation: Rc<Cell<u64>>,
}

impl Tip {
    pub fn hide(&self) {
        self.generation.set(self.generation.get() + 1);
        self.window.hide();
    }
}

fn make() -> Tip {
    let window = gtk::Window::new(gtk::WindowType::Popup);
    window.set_type_hint(gdk::WindowTypeHint::Tooltip);
    window.set_decorated(false);
    window.set_keep_above(true);
    window.set_accept_focus(false);
    window.set_skip_taskbar_hint(true);
    window.set_widget_name("kh-tip");
    let label = gtk::Label::new(None);
    label.set_margin(5);
    label.set_xalign(0.0);
    window.add(&label);
    let css = gtk::CssProvider::new();
    let _ = css.load_from_data(
        b"#kh-tip { background-color: #fffee0; border: 1px solid #8c8c73; } #kh-tip label { color: #111111; }",
    );
    if let Some(screen) = gdk::Screen::default() {
        gtk::StyleContext::add_provider_for_screen(&screen, &css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
    Tip { window, label, generation: Rc::new(Cell::new(0)) }
}

fn pointer() -> (i32, i32) {
    gdk::Display::default()
        .and_then(|d| d.default_seat())
        .and_then(|s| s.pointer())
        .map(|p| {
            let (_, x, y) = p.position();
            (x, y)
        })
        .unwrap_or((100, 100))
}

pub fn show(slot: &mut Option<Tip>, req: &TooltipRequest) {
    if req.text.is_empty() {
        if let Some(t) = slot.as_ref() {
            t.hide();
        }
        return;
    }
    let tip = slot.get_or_insert_with(make);
    tip.label.set_text(&req.text);
    let (x, y) = match req.at {
        Some((x, y)) => (x.round() as i32, y.round() as i32),
        None => {
            let (px, py) = pointer();
            (px + 16, py + 16)
        }
    };
    tip.window.resize(1, 1);
    tip.window.show_all();
    tip.window.move_(x, y);
    let gen = tip.generation.get() + 1;
    tip.generation.set(gen);
    if req.ms > 0 {
        let g = tip.generation.clone();
        let w = tip.window.downgrade();
        gtk::glib::timeout_add_local_once(Duration::from_millis(req.ms), move || {
            if g.get() == gen {
                if let Some(w) = w.upgrade() {
                    w.hide();
                }
            }
        });
    }
}
