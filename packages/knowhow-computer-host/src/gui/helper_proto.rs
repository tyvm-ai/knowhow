//! Wire protocol between the host and the Linux GUI helper
//! (`knowhow-computer-gui`): NDJSON, one JSON object per line, over the
//! helper's stdin (host -> helper, [`ToHelper`]) and stdout (helper -> host,
//! [`FromHelper`]). Platform-neutral so it is unit-tested everywhere.
//! See PROTOCOL.md ("Linux GUI helper").

use super::spec::{Patch, WindowSpec};
use super::{DialogKind, DialogRequest, GuiEvent, GuiRequest, TooltipRequest};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A `GuiRequest` on the wire (`op` tag).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WireReq {
    Create { window_id: String, spec: Box<WindowSpec>, show: bool },
    Patch { window_id: String, patches: Vec<Patch> },
    Show { window_id: String },
    Hide { window_id: String },
    Focus { window_id: String, control_id: Option<String> },
    SetTitle { window_id: String, title: String },
    Destroy { window_id: String },
    Dialog { kind: String, title: String, message: String, default: String },
    Tooltip { text: String, ms: u64, at: Option<(f64, f64)> },
}

impl From<GuiRequest> for WireReq {
    fn from(r: GuiRequest) -> WireReq {
        match r {
            GuiRequest::Create { window_id, spec, show } => WireReq::Create { window_id, spec, show },
            GuiRequest::Patch { window_id, patches } => WireReq::Patch { window_id, patches },
            GuiRequest::Show { window_id } => WireReq::Show { window_id },
            GuiRequest::Hide { window_id } => WireReq::Hide { window_id },
            GuiRequest::Focus { window_id, control_id } => WireReq::Focus { window_id, control_id },
            GuiRequest::SetTitle { window_id, title } => WireReq::SetTitle { window_id, title },
            GuiRequest::Destroy { window_id } => WireReq::Destroy { window_id },
            GuiRequest::Dialog(d) => WireReq::Dialog {
                kind: match d.kind {
                    DialogKind::Alert => "alert",
                    DialogKind::Confirm => "confirm",
                    DialogKind::Prompt => "prompt",
                }
                .into(),
                title: d.title,
                message: d.message,
                default: d.default,
            },
            GuiRequest::Tooltip(t) => WireReq::Tooltip { text: t.text, ms: t.ms, at: t.at },
        }
    }
}

impl WireReq {
    pub fn into_request(self) -> Result<GuiRequest, String> {
        Ok(match self {
            WireReq::Create { window_id, spec, show } => GuiRequest::Create { window_id, spec, show },
            WireReq::Patch { window_id, patches } => GuiRequest::Patch { window_id, patches },
            WireReq::Show { window_id } => GuiRequest::Show { window_id },
            WireReq::Hide { window_id } => GuiRequest::Hide { window_id },
            WireReq::Focus { window_id, control_id } => GuiRequest::Focus { window_id, control_id },
            WireReq::SetTitle { window_id, title } => GuiRequest::SetTitle { window_id, title },
            WireReq::Destroy { window_id } => GuiRequest::Destroy { window_id },
            WireReq::Dialog { kind, title, message, default } => GuiRequest::Dialog(DialogRequest {
                kind: DialogKind::parse(&kind).ok_or_else(|| format!("bad dialog kind '{kind}'"))?,
                title,
                message,
                default,
            }),
            WireReq::Tooltip { text, ms, at } => GuiRequest::Tooltip(TooltipRequest { text, ms, at }),
        })
    }
}

/// One tray menu entry (a tree; non-empty `children` = submenu).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MenuEntry {
    /// Echoed back in [`FromHelper::Menu`] when clicked (leaf items only).
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub separator: bool,
    #[serde(default)]
    pub children: Vec<MenuEntry>,
}

fn yes() -> bool {
    true
}

impl MenuEntry {
    pub fn item(id: Option<String>, label: &str, enabled: bool) -> MenuEntry {
        MenuEntry { id, label: label.into(), enabled, separator: false, children: vec![] }
    }
    pub fn sep() -> MenuEntry {
        MenuEntry { id: None, label: String::new(), enabled: true, separator: true, children: vec![] }
    }
    pub fn submenu(label: &str, children: Vec<MenuEntry>) -> MenuEntry {
        MenuEntry { id: None, label: label.into(), enabled: true, separator: false, children }
    }
}

/// Host -> helper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ToHelper {
    /// A GUI request; answered by exactly one [`FromHelper::Reply`] with the same `id`.
    Req { id: u64, owner: String, req: WireReq },
    /// Destroy these windows and the owner's tooltip.
    Cleanup { owner: String, windows: Vec<String> },
    /// Tray state (menu, status-dot colour, tooltip). Ignored without a tray.
    Tray { menu: Vec<MenuEntry>, dot: Option<[u8; 3]>, tooltip: String },
    /// Native approval dialog (`three_way`: once/always/deny, else yes/no);
    /// answered by [`FromHelper::ApprovalReply`].
    Approval { id: u64, title: String, message: String, three_way: bool, timeout_secs: u64 },
    /// Exit now (also: stdin EOF).
    Quit,
}

/// Helper -> host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FromHelper {
    /// First line when GTK is up. `tray`: a tray icon was created.
    Ready { tray: bool, backend: String },
    /// GTK could not start (no display, ...). The helper exits after this.
    Failed { error: String },
    Reply { id: u64, ok: Option<Value>, err: Option<String> },
    Event {
        owner: String,
        window_id: String,
        control_id: Option<String>,
        event: String,
        value: Option<Value>,
        selected: Option<i64>,
        checked: Option<bool>,
    },
    /// A tray menu item was clicked.
    Menu { id: String },
    /// `decision`: `once` | `always` | `deny` (three-way) or `yes` | `no`.
    ApprovalReply { id: u64, decision: String },
}

impl FromHelper {
    pub fn from_event(e: &GuiEvent) -> FromHelper {
        FromHelper::Event {
            owner: e.owner.clone(),
            window_id: e.window_id.clone(),
            control_id: e.control_id.clone(),
            event: e.event.clone(),
            value: e.value.clone(),
            selected: e.selected,
            checked: e.checked,
        }
    }
    pub fn into_event(self) -> Option<GuiEvent> {
        match self {
            FromHelper::Event { owner, window_id, control_id, event, value, selected, checked } => {
                Some(GuiEvent { owner, window_id, control_id, event, value, selected, checked })
            }
            _ => None,
        }
    }
}

pub fn to_line<T: Serialize>(m: &T) -> String {
    let mut s = serde_json::to_string(m).unwrap_or_else(|_| "{}".into());
    s.push('\n');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_roundtrip_with_spec() {
        let spec: WindowSpec = serde_json::from_value(json!({
            "title": "T", "width": 300,
            "layout": {"type": "column", "children": [
                {"type": "input", "id": "a", "label": "A", "password": true},
                {"type": "button", "id": "ok", "text": "OK", "default": true},
                {"type": "listbox", "id": "l", "items": ["x", "y"], "selected": 1}
            ]}
        }))
        .unwrap();
        let req = GuiRequest::Create { window_id: "w".into(), spec: Box::new(spec), show: true };
        let line = to_line(&ToHelper::Req { id: 7, owner: "o".into(), req: req.clone().into() });
        assert!(line.ends_with('\n') && !line[..line.len() - 1].contains('\n'));
        let back: ToHelper = serde_json::from_str(&line).unwrap();
        match back {
            ToHelper::Req { id: 7, owner, req: w } => {
                assert_eq!(owner, "o");
                assert_eq!(w.into_request().unwrap(), req);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn dialog_tooltip_and_events() {
        let d = GuiRequest::Dialog(DialogRequest {
            kind: DialogKind::Prompt,
            title: "t".into(),
            message: "m".into(),
            default: "d".into(),
        });
        assert_eq!(WireReq::from(d.clone()).into_request().unwrap(), d);
        let t = GuiRequest::Tooltip(TooltipRequest { text: "hi".into(), ms: 5, at: Some((1.0, 2.0)) });
        assert_eq!(WireReq::from(t.clone()).into_request().unwrap(), t);
        let ev = GuiEvent {
            owner: "o".into(),
            window_id: "w".into(),
            control_id: None,
            event: "close".into(),
            value: None,
            selected: None,
            checked: Some(true),
        };
        let line = to_line(&FromHelper::from_event(&ev));
        let back: FromHelper = serde_json::from_str(&line).unwrap();
        assert_eq!(back.into_event().unwrap(), ev);
        assert!(serde_json::from_str::<FromHelper>(r#"{"t":"ready","tray":true,"backend":"gtk3"}"#).is_ok());
    }

    #[test]
    fn menu_defaults() {
        let m: ToHelper = serde_json::from_str(
            r#"{"t":"tray","menu":[{"label":"a"},{"separator":true}],"dot":null,"tooltip":"x"}"#,
        )
        .unwrap();
        match m {
            ToHelper::Tray { menu, .. } => assert!(menu[0].enabled && menu[1].separator),
            _ => panic!(),
        }
    }
}
