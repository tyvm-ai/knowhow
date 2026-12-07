//! Per-window state shared between the backend and the GTK signal handlers.

use crate::gui::spec::Node;
use crate::gui::GuiEmitter;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

/// Widgets for one node (preorder index): the control (or frame / scrolled
/// window) and an optional label placed above it.
#[derive(Default, Clone)]
pub struct NodeWidgets {
    pub main: Option<gtk::Widget>,
    /// The widget carrying values / focus (TextView / TreeView inside a scrolled window).
    pub inner: Option<gtk::Widget>,
    pub label: Option<gtk::Label>,
}

pub struct WinState {
    pub emitter: GuiEmitter,
    /// Set while applying programmatic patches: handlers must not emit.
    pub silent: Cell<bool>,
    /// The (patched) spec tree, used for relayout.
    pub root: RefCell<Node>,
    pub widgets: RefCell<Vec<NodeWidgets>>,
    pub ids: RefCell<HashMap<String, usize>>,
    pub progress_max: RefCell<HashMap<String, f64>>,
    pub fixed: gtk::Fixed,
    pub default_button: RefCell<Option<gtk::Button>>,
    /// Last size the layout was computed for (guards size-allocate loops).
    pub last_size: Cell<(i32, i32)>,
}

impl WinState {
    pub fn new(emitter: GuiEmitter, root: Node, fixed: gtk::Fixed) -> WinState {
        WinState {
            emitter,
            silent: Cell::new(false),
            root: RefCell::new(root),
            widgets: RefCell::new(Vec::new()),
            ids: RefCell::new(HashMap::new()),
            progress_max: RefCell::new(HashMap::new()),
            fixed,
            default_button: RefCell::new(None),
            last_size: Cell::new((-1, -1)),
        }
    }

    pub fn silently<R>(&self, f: impl FnOnce() -> R) -> R {
        let prev = self.silent.replace(true);
        let r = f();
        self.silent.set(prev);
        r
    }

    /// Drop widget references (breaks the closure <-> state cycle on destroy).
    pub fn release(&self) {
        self.widgets.borrow_mut().clear();
        *self.default_button.borrow_mut() = None;
    }
}
