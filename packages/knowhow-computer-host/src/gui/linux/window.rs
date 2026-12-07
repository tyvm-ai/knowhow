//! Window creation, relayout, patching, positioning.

use super::controls;
use super::measure::NativeMeasure;
use super::state::WinState;
use crate::gui::layout::{effective_size, layout_window, min_window_size, zip_walk, Rect, Size};
use crate::gui::spec::{Kind, Node, Patch, Position, PropsPatch, WindowSpec};
use crate::gui::GuiEmitter;
use gtk::prelude::*;
use std::rc::Rc;

pub struct Win {
    pub window: gtk::Window,
    pub st: Rc<WinState>,
}

fn px(r: Rect) -> (i32, i32, i32, i32) {
    (r.x.round() as i32, r.y.round() as i32, (r.w.round() as i32).max(1), (r.h.round() as i32).max(1))
}

/// Re-run the layout engine for a content area of `w`x`h` and move the widgets.
pub fn relayout(st: &WinState, w: i32, h: i32) {
    let root = st.root.borrow();
    let widgets = st.widgets.borrow();
    let layout = layout_window(&root, Size { w: w as f32, h: h as f32 }, &NativeMeasure);
    let mut i = 0usize;
    zip_walk(&root, &layout, &mut |_n, l| {
        if let Some(nw) = widgets.get(i) {
            if let Some(m) = &nw.main {
                if l.hidden {
                    m.hide();
                } else {
                    let (x, y, ww, hh) = px(l.frame);
                    m.show();
                    st.fixed.move_(m, x, y);
                    m.set_size_request(ww, hh);
                }
            }
            if let Some(lb) = &nw.label {
                match (l.hidden, l.label_frame) {
                    (false, Some(lf)) => {
                        let (x, y, ww, hh) = px(lf);
                        lb.show();
                        st.fixed.move_(lb, x, y);
                        lb.set_size_request(ww, hh);
                    }
                    _ => lb.hide(),
                }
            }
        }
        i += 1;
    });
}

fn position(window: &gtk::Window, pos: Option<&Position>) {
    match pos {
        Some(Position::Xy { x, y }) => window.move_(x.round() as i32, y.round() as i32),
        Some(Position::Named(n)) if n == "cursor" => {
            let p = gdk::Display::default()
                .and_then(|d| d.default_seat())
                .and_then(|s| s.pointer())
                .map(|p| p.position());
            match p {
                Some((_, x, y)) => window.move_(x, y),
                None => window.set_position(gtk::WindowPosition::Center),
            }
        }
        _ => window.set_position(gtk::WindowPosition::Center),
    }
}

pub fn create(spec: &WindowSpec, emitter: GuiEmitter) -> Result<Win, String> {
    let req = Size { w: spec.content_width(), h: spec.content_height() };
    let eff = effective_size(&spec.layout, req, &NativeMeasure);
    let (ew, eh) = (eff.w.round() as i32, eff.h.round() as i32);
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(&spec.title);
    window.set_resizable(spec.is_resizable());
    window.set_keep_above(spec.is_always_on_top());
    window.set_default_size(ew, eh);

    // Frames are absolute, so the scrolled window (External policy: no
    // scrollbars, and its minimum size ignores the child) owns the window's
    // minimum size and tells us the content size on every resize.
    let sw = gtk::ScrolledWindow::builder().build();
    sw.set_policy(gtk::PolicyType::External, gtk::PolicyType::External);
    sw.set_shadow_type(gtk::ShadowType::None);
    let fixed = gtk::Fixed::new();
    sw.add(&fixed);
    if spec.is_resizable() {
        let min = min_window_size(&spec.layout, &NativeMeasure);
        sw.set_size_request(min.w.round() as i32, min.h.round() as i32);
    } else {
        sw.set_size_request(ew, eh);
    }
    window.add(&sw);

    let st = Rc::new(WinState::new(emitter, spec.layout.clone(), fixed.clone()));
    let mut widgets = Vec::new();
    let mut ids = std::collections::HashMap::new();
    controls::build(&spec.layout, &st, &fixed, &mut widgets, &mut ids);
    *st.widgets.borrow_mut() = widgets;
    *st.ids.borrow_mut() = ids;
    st.last_size.set((ew, eh));
    relayout(&st, ew, eh);
    fixed.show();
    sw.show();

    let s2 = st.clone();
    sw.connect_size_allocate(move |_, a| {
        let sz = (a.width(), a.height());
        if sz.0 > 1 && sz.1 > 1 && s2.last_size.get() != sz {
            s2.last_size.set(sz);
            relayout(&s2, sz.0, sz.1);
        }
    });
    // Window close button: hide (never destroy), then report.
    let s3 = st.clone();
    window.connect_delete_event(move |w, _| {
        w.hide();
        if !s3.silent.get() {
            s3.emitter.close();
        }
        gtk::glib::Propagation::Stop
    });
    if let Some(b) = st.default_button.borrow().as_ref() {
        window.set_default(Some(b));
    }
    position(&window, spec.position.as_ref());
    Ok(Win { window, st })
}

fn find_mut<'a>(n: &'a mut Node, id: &str) -> Option<&'a mut Node> {
    if n.id.as_deref() == Some(id) {
        return Some(n);
    }
    match &mut n.kind {
        Kind::Row { children, .. }
        | Kind::Column { children, .. }
        | Kind::Grid { children, .. }
        | Kind::Group { children, .. } => children.iter_mut().find_map(|c| find_mut(c, id)),
        _ => None,
    }
}

/// Keep the stored tree in sync (needed for relayout).
fn update_node(n: &mut Node, p: &PropsPatch) {
    if let Some(v) = p.visible {
        n.visible = Some(v);
    }
    if let Some(v) = p.enabled {
        n.enabled = Some(v);
    }
    match &mut n.kind {
        Kind::Label { text } | Kind::Button { text, .. } | Kind::Checkbox { text, .. } => {
            if let Some(t) = &p.text {
                *text = t.clone();
            }
        }
        Kind::Group { title, .. } => {
            if let Some(t) = &p.text {
                *title = Some(t.clone());
            }
        }
        Kind::Input { value, .. } => {
            if let Some(v) = p.value_str() {
                *value = Some(v);
            }
        }
        Kind::Dropdown { options, selected, .. } => {
            if let Some(o) = &p.options {
                *options = o.clone();
            }
            if p.selected.is_some() {
                *selected = p.selected;
            }
        }
        Kind::Listbox { items, selected, .. } => {
            if let Some(o) = &p.items {
                *items = o.clone();
            }
            if p.selected.is_some() {
                *selected = p.selected;
            }
        }
        _ => {}
    }
}

pub fn apply_patches(win: &Win, patches: &[Patch]) -> Result<(), String> {
    let st = &win.st;
    let mut need_layout = false;
    for patch in patches {
        let idx = *st.ids.borrow().get(&patch.id).ok_or_else(|| format!("unknown control '{}'", patch.id))?;
        let node = {
            let mut root = st.root.borrow_mut();
            let n = find_mut(&mut root, &patch.id).ok_or_else(|| format!("unknown control '{}'", patch.id))?;
            update_node(n, &patch.props);
            n.clone()
        };
        if patch.props.visible.is_some() {
            need_layout = true;
        }
        let nw = st.widgets.borrow().get(idx).cloned();
        if let Some(nw) = nw {
            need_layout |= st.silently(|| controls::apply_props(&nw, &node, &patch.props, st));
        }
    }
    if need_layout {
        let (w, h) = st.last_size.get();
        st.silently(|| relayout(st, w, h));
    }
    Ok(())
}

pub fn focus_control(win: &Win, id: &str) -> Result<(), String> {
    let st = &win.st;
    let idx = *st.ids.borrow().get(id).ok_or_else(|| format!("unknown control '{id}'"))?;
    let nw = st.widgets.borrow().get(idx).cloned();
    if let Some(nw) = nw {
        if let Some(w) = nw.inner.or(nw.main) {
            w.grab_focus();
        }
    }
    Ok(())
}
