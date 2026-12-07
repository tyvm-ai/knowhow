//! Pango text measurement (GTK3) for the layout engine.

use crate::gui::layout::{Measure, Size};
use gtk::prelude::*;

thread_local! {
    static PROBE: gtk::Label = gtk::Label::new(None);
}

#[derive(Default, Clone, Copy)]
pub struct NativeMeasure;

impl Measure for NativeMeasure {
    fn text_size(&self, text: &str, monospace: bool) -> Size {
        PROBE.with(|probe| {
            let (mut w, mut n) = (0i32, 0usize);
            let mut line_h = 0i32;
            for line in text.split('\n') {
                n += 1;
                let layout = probe.create_pango_layout(Some(if line.is_empty() { " " } else { line }));
                if monospace {
                    let mut fd = probe.pango_context().font_description().unwrap_or_default();
                    fd.set_family("monospace");
                    layout.set_font_description(Some(&fd));
                }
                let (lw, lh) = layout.pixel_size();
                if !line.is_empty() {
                    w = w.max(lw);
                }
                line_h = line_h.max(lh);
            }
            Size { w: w as f32 + 1.0, h: (line_h.max(14) as f32) * n as f32 }
        })
    }
}
