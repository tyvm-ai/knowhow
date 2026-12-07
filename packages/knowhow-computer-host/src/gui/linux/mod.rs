//! GTK3 [`UiBackend`] (Linux). Lives on the GTK main thread of the
//! `knowhow-computer-gui` helper (see `gui::helper_proto`).

mod controls;
pub mod dialogs;
mod measure;
mod state;
mod tooltip;
mod window;

use super::{DialogReply, DialogRequest, GuiEmitter, Patch, TooltipRequest, UiBackend, WindowSpec};
use gtk::prelude::*;
use std::collections::HashMap;
use window::Win;

pub struct GtkBackend {
    windows: HashMap<(String, String), Win>,
    tips: HashMap<String, tooltip::Tip>,
}

impl GtkBackend {
    /// Initialise GTK (must run on the thread that will run the main loop).
    pub fn new() -> Result<GtkBackend, String> {
        gtk::init().map_err(|e| format!("gtk init failed: {e}"))?;
        Ok(GtkBackend { windows: HashMap::new(), tips: HashMap::new() })
    }

    fn win(&self, owner: &str, id: &str) -> Result<&Win, String> {
        self.windows
            .get(&(owner.to_string(), id.to_string()))
            .ok_or_else(|| format!("unknown window '{id}'"))
    }
}

impl UiBackend for GtkBackend {
    fn create_window(
        &mut self,
        owner: &str,
        window_id: &str,
        spec: &WindowSpec,
        emitter: GuiEmitter,
    ) -> Result<(), String> {
        let w = window::create(spec, emitter)?;
        self.windows.insert((owner.to_string(), window_id.to_string()), w);
        Ok(())
    }

    fn apply_patch(&mut self, owner: &str, window_id: &str, patches: &[Patch]) -> Result<(), String> {
        window::apply_patches(self.win(owner, window_id)?, patches)
    }

    fn show(&mut self, owner: &str, window_id: &str) -> Result<(), String> {
        let w = self.win(owner, window_id)?;
        w.window.show();
        w.window.present();
        Ok(())
    }

    fn hide(&mut self, owner: &str, window_id: &str) -> Result<(), String> {
        self.win(owner, window_id)?.window.hide();
        Ok(())
    }

    fn focus(&mut self, owner: &str, window_id: &str, control: Option<&str>) -> Result<(), String> {
        let w = self.win(owner, window_id)?;
        w.window.present();
        match control {
            Some(c) => window::focus_control(w, c),
            None => Ok(()),
        }
    }

    fn set_title(&mut self, owner: &str, window_id: &str, title: &str) -> Result<(), String> {
        self.win(owner, window_id)?.window.set_title(title);
        Ok(())
    }

    fn destroy(&mut self, owner: &str, window_id: &str) -> Result<(), String> {
        let w = self
            .windows
            .remove(&(owner.to_string(), window_id.to_string()))
            .ok_or_else(|| format!("unknown window '{window_id}'"))?;
        w.st.silent.set(true);
        w.window.hide();
        w.st.release();
        w.window.close();
        unsafe { w.window.destroy() };
        Ok(())
    }

    fn dialog(&mut self, _owner: &str, req: &DialogRequest, reply: DialogReply) {
        dialogs::run(req, reply);
    }

    fn tooltip(&mut self, owner: &str, req: &TooltipRequest) -> Result<(), String> {
        let mut slot = self.tips.remove(owner);
        tooltip::show(&mut slot, req);
        if let Some(t) = slot {
            self.tips.insert(owner.to_string(), t);
        }
        Ok(())
    }

    fn clear_tooltip(&mut self, owner: &str) {
        if let Some(t) = self.tips.remove(owner) {
            t.hide();
        }
    }
}
