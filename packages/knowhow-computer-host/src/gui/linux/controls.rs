//! Building GTK3 widgets from spec nodes, and patching them.

use super::state::{NodeWidgets, WinState};
use crate::gui::spec::{Kind, Node, PropsPatch};
use gtk::prelude::*;
use std::collections::HashMap;
use std::rc::Rc;

pub fn fmt_number(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e15 {
        format!("{}", x as i64)
    } else {
        format!("{}", x)
    }
}

fn label_widget(text: &str) -> gtk::Label {
    let l = gtk::Label::new(Some(text));
    l.set_xalign(0.0);
    l.set_yalign(0.5);
    l
}

pub fn list_store(items: &[String]) -> gtk::ListStore {
    let st = gtk::ListStore::new(&[String::static_type()]);
    for i in items {
        st.insert_with_values(None, &[(0, i)]);
    }
    st
}

fn set_options(c: &gtk::ComboBoxText, options: &[String], selected: Option<i64>) {
    c.remove_all();
    for o in options {
        c.append_text(o);
    }
    match selected {
        Some(i) if i >= 0 && (i as usize) < options.len() => c.set_active(Some(i as u32)),
        _ => c.set_active(if options.is_empty() { None } else { Some(0) }),
    }
}

fn select_row(tv: &gtk::TreeView, s: i64) {
    let sel = tv.selection();
    if s < 0 {
        sel.unselect_all();
    } else {
        let path = gtk::TreePath::from_indicesv(&[s as i32]);
        sel.select_path(&path);
        tv.scroll_to_cell(Some(&path), None::<&gtk::TreeViewColumn>, false, 0.0, 0.0);
    }
}

fn scrolled(child: &impl IsA<gtk::Widget>, hscroll: bool) -> gtk::ScrolledWindow {
    let sw = gtk::ScrolledWindow::builder().build();
    sw.set_shadow_type(gtk::ShadowType::In);
    sw.set_policy(
        if hscroll { gtk::PolicyType::Automatic } else { gtk::PolicyType::Never },
        gtk::PolicyType::Automatic,
    );
    sw.add(child);
    sw
}

/// Build widgets for `node` and its subtree in preorder, adding them to `fixed`.
pub fn build(
    node: &Node,
    st: &Rc<WinState>,
    fixed: &gtk::Fixed,
    out: &mut Vec<NodeWidgets>,
    ids: &mut HashMap<String, usize>,
) {
    let index = out.len();
    out.push(NodeWidgets::default());
    let idr = node.id.clone();
    if let Some(id) = &idr {
        ids.insert(id.clone(), index);
    }
    let label = node.kind.label().map(label_widget);
    let mut inner: Option<gtk::Widget> = None;
    let emit_ok = |st: &Rc<WinState>| !st.silent.get();
    let main: Option<gtk::Widget> = match &node.kind {
        Kind::Group { title, .. } => {
            let f = gtk::Frame::new(title.as_deref());
            Some(f.upcast())
        }
        Kind::Separator => Some(gtk::Separator::new(gtk::Orientation::Horizontal).upcast()),
        Kind::Label { text } => Some(label_widget(text).upcast()),
        Kind::Input { value, placeholder, password, .. } => {
            let e = gtk::Entry::new();
            e.set_text(value.as_deref().unwrap_or(""));
            if let Some(p) = placeholder {
                e.set_placeholder_text(Some(p));
            }
            if password.unwrap_or(false) {
                e.set_visibility(false);
            }
            if let Some(id) = idr.clone() {
                let (s, i) = (st.clone(), id.clone());
                e.connect_changed(move |e| {
                    if emit_ok(&s) {
                        s.emitter.change_text(&i, e.text().as_str());
                    }
                });
                let s = st.clone();
                e.connect_activate(move |e| {
                    if emit_ok(&s) {
                        s.emitter.submit(&id, e.text().as_str());
                    }
                });
            }
            Some(e.upcast())
        }
        Kind::Number { value, .. } => {
            let e = gtk::Entry::new();
            e.set_text(&value.map(fmt_number).unwrap_or_default());
            if let Some(id) = idr.clone() {
                let s = st.clone();
                e.connect_changed(move |e| {
                    if emit_ok(&s) {
                        if let Ok(x) = e.text().trim().parse::<f64>() {
                            s.emitter.change_number(&id, x);
                        }
                    }
                });
            }
            Some(e.upcast())
        }
        Kind::Checkbox { text, checked } => {
            let c = gtk::CheckButton::with_label(text);
            c.set_active(checked.unwrap_or(false));
            if let Some(id) = idr.clone() {
                let s = st.clone();
                c.connect_toggled(move |c| {
                    if emit_ok(&s) {
                        s.emitter.change_checked(&id, c.is_active());
                    }
                });
            }
            Some(c.upcast())
        }
        Kind::Button { text, is_default } => {
            let b = gtk::Button::with_label(text);
            if let Some(id) = idr.clone() {
                let s = st.clone();
                b.connect_clicked(move |_| {
                    if emit_ok(&s) {
                        s.emitter.click(&id);
                    }
                });
            }
            if is_default.unwrap_or(false) {
                b.set_can_default(true);
                *st.default_button.borrow_mut() = Some(b.clone());
            }
            Some(b.upcast())
        }
        Kind::Dropdown { options, selected, .. } => {
            let c = gtk::ComboBoxText::new();
            set_options(&c, options, *selected);
            if let Some(id) = idr.clone() {
                let s = st.clone();
                c.connect_changed(move |c| {
                    if emit_ok(&s) {
                        s.emitter.select(&id, c.active().map(|a| a as i64).unwrap_or(-1));
                    }
                });
            }
            Some(c.upcast())
        }
        Kind::Progress { value, max } => {
            let p = gtk::ProgressBar::new();
            let m = max.unwrap_or(100.0);
            if let Some(id) = &idr {
                st.progress_max.borrow_mut().insert(id.clone(), m);
            }
            p.set_fraction(frac(value.unwrap_or(0.0), m));
            Some(p.upcast())
        }
        Kind::Textarea { value, read_only, wrap, monospace, .. } => {
            let tv = gtk::TextView::new();
            let wrap = wrap.unwrap_or(true);
            tv.set_wrap_mode(if wrap { gtk::WrapMode::WordChar } else { gtk::WrapMode::None });
            tv.set_editable(!read_only.unwrap_or(false));
            tv.set_monospace(monospace.unwrap_or(false));
            if let Some(buf) = tv.buffer() {
                buf.set_text(value.as_deref().unwrap_or(""));
                if let Some(id) = idr.clone() {
                    let s = st.clone();
                    buf.connect_changed(move |b| {
                        if emit_ok(&s) {
                            let t = b.text(&b.start_iter(), &b.end_iter(), false);
                            s.emitter.change_text(&id, t.map(|g| g.to_string()).unwrap_or_default().as_str());
                        }
                    });
                }
            }
            let sw = scrolled(&tv, !wrap);
            inner = Some(tv.upcast());
            Some(sw.upcast())
        }
        Kind::Listbox { items, selected, .. } => {
            let tv = gtk::TreeView::with_model(&list_store(items));
            let col = gtk::TreeViewColumn::new();
            let cell = gtk::CellRendererText::new();
            gtk::prelude::CellLayoutExt::pack_start(&col, &cell, true);
            gtk::prelude::CellLayoutExt::add_attribute(&col, &cell, "text", 0);
            tv.append_column(&col);
            tv.set_headers_visible(false);
            tv.selection().set_mode(gtk::SelectionMode::Single);
            if let Some(s) = selected {
                if *s >= 0 {
                    select_row(&tv, *s);
                }
            }
            if let Some(id) = idr.clone() {
                let s = st.clone();
                tv.selection().connect_changed(move |sel| {
                    if emit_ok(&s) {
                        let idx = sel
                            .selected()
                            .and_then(|(m, it)| m.path(&it).and_then(|p| p.indices().first().copied()))
                            .map(|i| i as i64)
                            .unwrap_or(-1);
                        s.emitter.select(&id, idx);
                    }
                });
            }
            let sw = scrolled(&tv, true);
            inner = Some(tv.upcast());
            Some(sw.upcast())
        }
        _ => None,
    };
    if let Some(m) = &main {
        m.show_all();
        if !node.is_enabled() {
            inner.as_ref().unwrap_or(m).set_sensitive(false);
        }
        fixed.put(m, 0, 0);
    }
    if let Some(l) = &label {
        l.show();
        fixed.put(l, 0, 0);
    }
    out[index] = NodeWidgets { main, inner, label };
    for c in node.children() {
        build(c, st, fixed, out, ids);
    }
}

fn frac(v: f64, max: f64) -> f64 {
    if max > 0.0 {
        (v / max).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// Apply the non-layout props of `p` (silent: the caller holds `silently`).
/// Returns true if the layout may change.
pub fn apply_props(w: &NodeWidgets, node: &Node, p: &PropsPatch, st: &WinState) -> bool {
    let Some(main) = &w.main else { return false };
    let inner = w.inner.as_ref().unwrap_or(main);
    let mut relayout = false;
    if let Some(en) = p.enabled {
        inner.set_sensitive(en);
    }
    match &node.kind {
        Kind::Label { .. } => {
            if let (Some(t), Some(l)) = (&p.text, main.downcast_ref::<gtk::Label>()) {
                l.set_text(t);
                relayout = true;
            }
        }
        Kind::Button { .. } => {
            if let (Some(t), Some(b)) = (&p.text, main.downcast_ref::<gtk::Button>()) {
                b.set_label(t);
                relayout = true;
            }
        }
        Kind::Checkbox { .. } => {
            if let Some(c) = main.downcast_ref::<gtk::CheckButton>() {
                if let Some(t) = &p.text {
                    c.set_label(t);
                    relayout = true;
                }
                if let Some(a) = p.checked {
                    c.set_active(a);
                }
            }
        }
        Kind::Input { .. } => {
            if let (Some(v), Some(e)) = (p.value_str(), main.downcast_ref::<gtk::Entry>()) {
                e.set_text(&v);
            }
        }
        Kind::Number { .. } => {
            if let Some(e) = main.downcast_ref::<gtk::Entry>() {
                if let Some(x) = p.value_f64() {
                    e.set_text(&fmt_number(x));
                } else if let Some(v) = p.value_str() {
                    e.set_text(&v);
                }
            }
        }
        Kind::Textarea { .. } => {
            if let (Some(v), Some(tv)) = (p.value_str(), inner.downcast_ref::<gtk::TextView>()) {
                if let Some(b) = tv.buffer() {
                    b.set_text(&v);
                }
            }
        }
        Kind::Dropdown { .. } => {
            if let Some(c) = main.downcast_ref::<gtk::ComboBoxText>() {
                if let Some(o) = &p.options {
                    set_options(c, o, p.selected);
                    relayout = true;
                } else if let Some(s) = p.selected {
                    c.set_active(if s >= 0 { Some(s as u32) } else { None });
                }
            }
        }
        Kind::Listbox { .. } => {
            if let Some(tv) = inner.downcast_ref::<gtk::TreeView>() {
                if let Some(items) = &p.items {
                    tv.set_model(Some(&list_store(items)));
                    relayout = true;
                }
                if let Some(s) = p.selected {
                    select_row(tv, s);
                }
            }
        }
        Kind::Progress { .. } => {
            if let (Some(pb), Some(id)) = (main.downcast_ref::<gtk::ProgressBar>(), &node.id) {
                if let Some(m) = p.max {
                    st.progress_max.borrow_mut().insert(id.clone(), m);
                }
                let m = st.progress_max.borrow().get(id).copied().unwrap_or(100.0);
                if let Some(x) = p.value_f64() {
                    pb.set_fraction(frac(x, m));
                }
            }
        }
        Kind::Group { .. } => {
            if let (Some(t), Some(f)) = (&p.text, main.downcast_ref::<gtk::Frame>()) {
                f.set_label(Some(t));
            }
        }
        _ => {}
    }
    relayout
}
