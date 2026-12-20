// Smart Snap helper. Reads "<x> <y> <radius>" lines (global screen points, top-left origin) on stdin and prints one
// JSON line per query: {"snapped":true,"x","y","role","title","bounds":{x,y,width,height}} or {"snapped":false}.
// Build: swiftc -O macos_ax_snap.swift -o .build/macos_ax_snap
import Foundation
import ApplicationServices

setvbuf(stdout, nil, _IOLBF, 0)
let system = AXUIElementCreateSystemWide()
let interactive: Set<String> = ["AXButton", "AXLink", "AXTextField", "AXTextArea", "AXPopUpButton", "AXCheckBox",
  "AXRadioButton", "AXTab", "AXMenuItem", "AXComboBox", "AXSlider", "AXDisclosureTriangle", "AXMenuBarItem", "AXMenuButton"]

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? (v as AnyObject?) : nil
}
func rect(_ e: AXUIElement) -> CGRect? {
  guard let pv = attr(e, kAXPositionAttribute), let sv = attr(e, kAXSizeAttribute) else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  guard AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s), s.width > 0, s.height > 0 else { return nil }
  return CGRect(origin: p, size: s)
}
func isInteractive(_ e: AXUIElement) -> Bool {
  guard let role = attr(e, kAXRoleAttribute) as? String else { return false }
  if interactive.contains(role) { return true }
  if role == "AXStaticText" || role == "AXImage" || role == "AXGroup" {
    var names: CFArray?
    if AXUIElementCopyActionNames(e, &names) == .success, let a = names as? [String], a.contains("AXPress") { return true }
  }
  return false
}
func owner(_ e: AXUIElement) -> AXUIElement? {
  var cur: AXUIElement? = e
  for _ in 0..<6 {
    guard let c = cur else { return nil }
    if isInteractive(c) { return c }
    cur = attr(c, kAXParentAttribute) as! AXUIElement?
  }
  return nil
}
func title(_ e: AXUIElement) -> String {
  for n in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute] {
    if let s = attr(e, n) as? String, !s.isEmpty { return String(s.prefix(80)) }
  }
  return ""
}
func json(_ o: [String: Any]) -> String {
  guard let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) else { return "{\"snapped\":false}" }
  return s
}

func query(_ x: Double, _ y: Double, _ r: Double) -> String {
  var offsets: [(Double, Double)] = [(0, 0)]
  for f in [0.45, 0.85] { for k in 0..<8 { let a = Double(k) * Double.pi / 4; offsets.append((cos(a) * r * f, sin(a) * r * f)) } }
  var best: (d: Double, e: AXUIElement, r: CGRect)? = nil
  var seen: [CGRect] = []
  for (dx, dy) in offsets {
    var el: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(x + dx), Float(y + dy), &el) == .success, let hit = el, let o = owner(hit), let rc = rect(o) else { continue }
    if seen.contains(rc) { continue }
    seen.append(rc)
    let d = hypot(rc.midX - x, rc.midY - y)
    // The cursor inside the element counts as distance 0 so we never snap away from what is already under the gaze.
    let dd = rc.contains(CGPoint(x: x, y: y)) ? 0 : d
    if d <= r && (best == nil || dd < best!.d) { best = (dd, o, rc) }
  }
  guard let b = best else { return "{\"snapped\":false}" }
  return json(["snapped": true, "x": b.r.midX, "y": b.r.midY, "role": (attr(b.e, kAXRoleAttribute) as? String) ?? "", "title": title(b.e),
    "bounds": ["x": b.r.minX, "y": b.r.minY, "width": b.r.width, "height": b.r.height]])
}

let trusted = AXIsProcessTrusted()
while let line = readLine() {
  let p = line.split(separator: " ").compactMap { Double($0) }
  if p.count < 3 { print("{\"snapped\":false}"); continue }
  if !trusted { print("{\"snapped\":false,\"error\":\"not-trusted\"}"); continue }
  print(query(p[0], p[1], p[2]))
}
