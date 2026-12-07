//! GTK dialogs: alert / confirm / prompt and the host approval dialog.

use crate::gui::{DialogKind, DialogReply, DialogRequest, DialogResult};
use gtk::prelude::*;
use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

/// Build a modal-ish dialog; `buttons` = (label, response id). The first
/// button is the default. Answers asynchronously via `done(response, text)`.
fn show(
    title: &str,
    message: &str,
    entry_default: Option<&str>,
    buttons: &[(&str, i32)],
    timeout: Option<Duration>,
    done: Box<dyn FnOnce(i32, String)>,
) {
    let dlg = gtk::Dialog::new();
    dlg.set_title(if title.is_empty() { message } else { title });
    dlg.set_keep_above(true);
    dlg.set_resizable(false);
    dlg.set_position(gtk::WindowPosition::Center);
    dlg.set_default_size(340, -1);
    let area = dlg.content_area();
    area.set_spacing(10);
    area.set_border_width(14);
    let main = if title.is_empty() { message } else { title };
    let l = gtk::Label::new(Some(main));
    l.set_xalign(0.0);
    l.set_line_wrap(true);
    l.set_max_width_chars(60);
    l.set_selectable(false);
    area.pack_start(&l, false, false, 0);
    if !title.is_empty() && !message.is_empty() {
        let m = gtk::Label::new(Some(message));
        m.set_xalign(0.0);
        m.set_line_wrap(true);
        m.set_max_width_chars(60);
        area.pack_start(&m, false, false, 0);
    }
    let entry = entry_default.map(|d| {
        let e = gtk::Entry::new();
        e.set_text(d);
        e.set_activates_default(true);
        area.pack_start(&e, false, false, 0);
        e
    });
    for (lbl, id) in buttons {
        dlg.add_button(lbl, gtk::ResponseType::Other(*id as u16));
    }
    if let Some((_, id)) = buttons.first() {
        dlg.set_default_response(gtk::ResponseType::Other(*id as u16));
    }
    let done = Rc::new(RefCell::new(Some(done)));
    let d2 = done.clone();
    let e2 = entry.clone();
    dlg.connect_response(move |dlg, resp| {
        let id = match resp {
            gtk::ResponseType::Other(n) => n as i32,
            _ => -1,
        };
        let text = e2.as_ref().map(|e| e.text().to_string()).unwrap_or_default();
        dlg.close();
        if let Some(f) = d2.borrow_mut().take() {
            f(id, text);
        }
    });
    if let Some(t) = timeout {
        let w = dlg.downgrade();
        gtk::glib::timeout_add_local_once(t, move || {
            if let Some(d) = w.upgrade() {
                d.response(gtk::ResponseType::DeleteEvent);
            }
        });
    }
    dlg.show_all();
    dlg.present();
    if let Some(e) = &entry {
        e.grab_focus();
    }
}

pub fn run(req: &DialogRequest, reply: DialogReply) {
    let title = req.title.clone();
    match req.kind {
        DialogKind::Alert => show(
            &title,
            &req.message,
            None,
            &[("OK", 1)],
            None,
            Box::new(move |_, _| reply(Ok(DialogResult { button: "ok".into(), value: None }))),
        ),
        DialogKind::Confirm => show(
            &title,
            &req.message,
            None,
            &[("Yes", 1), ("No", 2)],
            None,
            Box::new(move |id, _| {
                let b = if id == 1 { "yes" } else { "no" };
                reply(Ok(DialogResult { button: b.into(), value: None }))
            }),
        ),
        DialogKind::Prompt => show(
            &title,
            &req.message,
            Some(&req.default),
            &[("OK", 1), ("Cancel", 2)],
            None,
            Box::new(move |id, text| {
                let r = if id == 1 {
                    DialogResult { button: "ok".into(), value: Some(text) }
                } else {
                    DialogResult { button: "cancel".into(), value: None }
                };
                reply(Ok(r))
            }),
        ),
    }
}

/// Host approval: three-way (once / always / deny) or two-way (yes / no).
pub fn approval(
    title: &str,
    message: &str,
    three_way: bool,
    timeout: Duration,
    done: Box<dyn FnOnce(String)>,
) {
    if three_way {
        // Deny is the last button (and what Esc / timeout / close map to).
        show(
            title,
            message,
            None,
            &[("Deny", 3), ("Allow once", 1), ("Always allow", 2)],
            Some(timeout),
            Box::new(move |id, _| {
                done(match id {
                    1 => "once",
                    2 => "always",
                    _ => "deny",
                }
                .into())
            }),
        );
    } else {
        show(
            title,
            message,
            None,
            &[("Deny", 2), ("Approve", 1)],
            Some(timeout),
            Box::new(move |id, _| done(if id == 1 { "yes" } else { "no" }.into())),
        );
    }
}
