import AppKit
import WebKit
import Foundation

// Borderless, transparent, click-through WKWebView overlay panels for macOS (multi-monitor).
// Creates one OverlayPanel + WKWebView per NSScreen so layers work across all displays
// even when macOS "Displays have separate Spaces" is enabled.
// Reads newline-delimited JSON commands from stdin and writes JSON responses to stdout.

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class ScreenOverlay {
    let index: Int
    let isPrimary: Bool
    let cgX: Double
    let cgY: Double
    let width: Double
    let height: Double
    let panel: OverlayPanel
    let webView: WKWebView
    var isReady = false

    init(index: Int, isPrimary: Bool, cgX: Double, cgY: Double, frame: NSRect, delegate: WKNavigationDelegate) {
        self.index = index
        self.isPrimary = isPrimary
        self.cgX = cgX
        self.cgY = cgY
        self.width = Double(frame.size.width)
        self.height = Double(frame.size.height)

        let panel = OverlayPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.level = .screenSaver
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isReleasedWhenClosed = false

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.mediaTypesRequiringUserActionForPlayback = []

        let webView = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = delegate
        webView.setValue(false, forKey: "drawsBackground")

        panel.contentView = webView
        panel.orderFrontRegardless()

        self.panel = panel
        self.webView = webView
    }

    func toDict() -> [String: Any] {
        return [
            "index": index,
            "isPrimary": isPrimary,
            "x": cgX,
            "y": cgY,
            "width": width,
            "height": height,
        ]
    }
}

final class OverlayController: NSObject, WKNavigationDelegate {
    private var overlays: [ScreenOverlay] = []
    private var allReady = false
    private var pendingCommands: [[String: Any]] = []

    func setup() {
        let screens = NSScreen.screens
        guard let primary = screens.first else {
            sendResponse(["event": "error", "error": "No screens found"])
            return
        }
        let primaryHeight = Double(primary.frame.size.height)

        let baseHTML = """
        <!DOCTYPE html>
        <html>
        <head>
        <meta charset="utf-8" />
        <style>
          html, body {
            margin: 0;
            padding: 0;
            width: 100vw;
            height: 100vh;
            overflow: hidden;
            background: transparent !important;
            user-select: none;
            -webkit-user-select: none;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", sans-serif;
          }
          #knowhow-root {
            position: fixed;
            inset: 0;
            pointer-events: none;
            background: transparent;
          }
          .knowhow-layer {
            position: absolute;
            background: transparent;
          }
        </style>
        </head>
        <body>
          <div id="knowhow-root"></div>
          <script>
            (function() {
              const root = document.getElementById('knowhow-root');
              const cleanups = new Map();
              const loadedScripts = new Map();

              function runCleanup(id) {
                const fns = cleanups.get(id);
                if (fns) {
                  for (const fn of fns) {
                    try { fn(); } catch (e) { console.error('cleanup error', e); }
                  }
                  cleanups.delete(id);
                }
              }

              function loadScript(src) {
                if (loadedScripts.has(src)) return loadedScripts.get(src);
                const p = new Promise((resolve, reject) => {
                  const s = document.createElement('script');
                  s.src = src;
                  s.onload = () => resolve(true);
                  s.onerror = (e) => reject(new Error('Failed to load script: ' + src));
                  document.head.appendChild(s);
                });
                loadedScripts.set(src, p);
                return p;
              }

              window.__knowhowOverlay = {
                loadScript,
                onCleanup(id, fn) {
                  if (!cleanups.has(id)) cleanups.set(id, []);
                  cleanups.get(id).push(fn);
                },
                async mount(opts) {
                  const id = String(opts.id || 'default');
                  this.unmount(id);

                  const el = document.createElement('div');
                  el.id = 'knowhow-layer-' + id;
                  el.className = 'knowhow-layer';
                  if (opts.x != null) el.style.left = opts.x + 'px';
                  else el.style.left = '0px';
                  if (opts.y != null) el.style.top = opts.y + 'px';
                  else el.style.top = '0px';
                  if (opts.width != null) el.style.width = opts.width + 'px';
                  else el.style.width = '100vw';
                  if (opts.height != null) el.style.height = opts.height + 'px';
                  else el.style.height = '100vh';
                  if (opts.zIndex != null) el.style.zIndex = String(opts.zIndex);
                  if (opts.interactive) el.style.pointerEvents = 'auto';

                  if (opts.css) {
                    const style = document.createElement('style');
                    style.setAttribute('data-layer-id', id);
                    style.textContent = opts.css;
                    el.appendChild(style);
                  }

                  if (opts.html) {
                    const wrapper = document.createElement('div');
                    wrapper.style.width = '100%';
                    wrapper.style.height = '100%';
                    wrapper.innerHTML = opts.html;
                    el.appendChild(wrapper);
                  }

                  root.appendChild(el);

                  if (Array.isArray(opts.scripts)) {
                    for (const src of opts.scripts) {
                      await loadScript(src);
                    }
                  }

                  if (opts.js) {
                    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
                    const fn = new AsyncFunction('root', 'layer', 'overlay', 'id', opts.js);
                    await fn(el, el, window.__knowhowOverlay, id);
                  }
                  return { id, mounted: true };
                },
                unmount(id) {
                  runCleanup(id);
                  const existing = document.getElementById('knowhow-layer-' + id);
                  if (existing) existing.remove();
                  return { id, unmounted: true };
                },
                clear() {
                  for (const id of Array.from(cleanups.keys())) {
                    runCleanup(id);
                  }
                  root.innerHTML = '';
                  return { cleared: true };
                },
                list() {
                  return Array.from(root.children).map(el => el.id.replace(/^knowhow-layer-/, ''));
                }
              };
            })();
          </script>
        </body>
        </html>
        """

        for (idx, screen) in screens.enumerated() {
            let f = screen.frame
            let cgX = Double(f.origin.x)
            let cgY = primaryHeight - Double(f.origin.y + f.size.height)
            let ov = ScreenOverlay(
                index: idx,
                isPrimary: idx == 0,
                cgX: cgX,
                cgY: cgY,
                frame: f,
                delegate: self
            )
            overlays.append(ov)
            ov.webView.loadHTMLString(baseHTML, baseURL: URL(string: "https://localhost/"))
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        for ov in overlays where ov.webView === webView {
            ov.isReady = true
        }
        if !allReady && overlays.allSatisfy({ $0.isReady }) {
            allReady = true
            sendResponse([
                "event": "ready",
                "displays": overlays.map { $0.toDict() },
            ])
            for cmd in pendingCommands {
                handleCommand(cmd)
            }
            pendingCommands.removeAll()
        }
    }

    func enqueueCommand(_ cmd: [String: Any]) {
        DispatchQueue.main.async {
            if !self.allReady {
                self.pendingCommands.append(cmd)
                return
            }
            self.handleCommand(cmd)
        }
    }

    private func pickOverlay(for payload: [String: Any]) -> ScreenOverlay {
        guard !overlays.isEmpty else { fatalError("No overlays") }
        let xNum = (payload["x"] as? NSNumber)?.doubleValue
        let yNum = (payload["y"] as? NSNumber)?.doubleValue
        guard let x = xNum, let y = yNum else {
            return overlays[0]
        }
        let w = (payload["width"] as? NSNumber)?.doubleValue ?? 0
        let h = (payload["height"] as? NSNumber)?.doubleValue ?? 0
        let cx = x + w / 2.0
        let cy = y + h / 2.0

        // Exact containment check first
        for ov in overlays {
            if cx >= ov.cgX && cx < ov.cgX + ov.width && cy >= ov.cgY && cy < ov.cgY + ov.height {
                return ov
            }
        }
        // Fallback to nearest screen center
        var best = overlays[0]
        var bestDist = Double.greatestFiniteMagnitude
        for ov in overlays {
            let sx = ov.cgX + ov.width / 2.0
            let sy = ov.cgY + ov.height / 2.0
            let d = (cx - sx) * (cx - sx) + (cy - sy) * (cy - sy)
            if d < bestDist {
                bestDist = d
                best = ov
            }
        }
        return best
    }

    private func handleCommand(_ cmd: [String: Any]) {
        let reqId = cmd["reqId"] as? String ?? ""
        let op = cmd["op"] as? String ?? ""

        if op == "quit" {
            sendResponse(["reqId": reqId, "ok": true])
            NSApplication.shared.terminate(nil)
            return
        }

        if op == "info" {
            sendResponse([
                "reqId": reqId,
                "ok": true,
                "result": ["displays": overlays.map { $0.toDict() }],
            ])
            return
        }

        if op == "setInteractive" {
            let interactive = cmd["interactive"] as? Bool ?? false
            for ov in overlays {
                ov.panel.ignoresMouseEvents = !interactive
            }
            sendResponse(["reqId": reqId, "ok": true, "result": ["interactive": interactive]])
            return
        }

        if op == "mount" {
            guard var payload = cmd["payload"] as? [String: Any] else {
                sendResponse(["reqId": reqId, "ok": false, "error": "Invalid mount payload"])
                return
            }
            let target = pickOverlay(for: payload)
            let id = String(describing: payload["id"] ?? "default")

            // Convert global CG (x, y) to target screen's local CSS coordinates
            if let x = (payload["x"] as? NSNumber)?.doubleValue {
                payload["x"] = x - target.cgX
            }
            if let y = (payload["y"] as? NSNumber)?.doubleValue {
                payload["y"] = y - target.cgY
            }

            // Unmount any existing layer with the same id from all OTHER screens
            let escapedId = jsonString(id)
            for ov in overlays where ov !== target {
                ov.webView.callAsyncJavaScript("return window.__knowhowOverlay.unmount(\(escapedId));", arguments: [:], in: nil, in: .page, completionHandler: nil)
            }

            guard let jsonData = try? JSONSerialization.data(withJSONObject: payload),
                  let jsonStr = String(data: jsonData, encoding: .utf8) else {
                sendResponse(["reqId": reqId, "ok": false, "error": "Failed to serialize mount payload"])
                return
            }
            let script = "return await window.__knowhowOverlay.mount(\(jsonStr));"
            target.webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .success(let value):
                    var resp: [String: Any] = [
                        "reqId": reqId,
                        "ok": true,
                        "result": [
                            "id": id,
                            "mounted": true,
                            "screenIndex": target.index,
                        ],
                    ]
                    if let dict = value as? [String: Any] {
                        var merged = dict
                        merged["screenIndex"] = target.index
                        resp["result"] = merged
                    }
                    self.sendResponse(resp)
                case .failure(let error):
                    self.sendResponse(["reqId": reqId, "ok": false, "error": error.localizedDescription])
                }
            }
            return
        }

        if op == "unmount" {
            let id = cmd["id"] as? String ?? ""
            let escaped = jsonString(id)
            let script = "return window.__knowhowOverlay.unmount(\(escaped));"
            evalAll(script: script, reqId: reqId, defaultResult: ["id": id, "unmounted": true])
            return
        }

        if op == "clear" {
            let script = "return window.__knowhowOverlay.clear();"
            evalAll(script: script, reqId: reqId, defaultResult: ["cleared": true])
            return
        }

        if op == "list" {
            let group = DispatchGroup()
            var allIds: [String] = []
            for ov in overlays {
                group.enter()
                ov.webView.callAsyncJavaScript("return window.__knowhowOverlay.list();", arguments: [:], in: nil, in: .page) { result in
                    if case .success(let value) = result, let arr = value as? [String] {
                        allIds.append(contentsOf: arr)
                    }
                    group.leave()
                }
            }
            group.notify(queue: .main) {
                self.sendResponse(["reqId": reqId, "ok": true, "result": allIds])
            }
            return
        }

        if op == "eval" {
            let js = cmd["js"] as? String ?? ""
            evalAll(script: js, reqId: reqId, defaultResult: nil)
            return
        }

        sendResponse(["reqId": reqId, "ok": false, "error": "Unknown op: \(op)"])
    }

    private func evalAll(script: String, reqId: String, defaultResult: Any?) {
        let group = DispatchGroup()
        var firstValue: Any? = nil
        var anySuccess = false
        var lastError: String? = nil

        for ov in overlays {
            group.enter()
            ov.webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .success(let value):
                    anySuccess = true
                    if firstValue == nil && !(value is NSNull) {
                        firstValue = value
                    }
                case .failure(let error):
                    lastError = error.localizedDescription
                }
                group.leave()
            }
        }

        group.notify(queue: .main) {
            if anySuccess {
                var resp: [String: Any] = ["reqId": reqId, "ok": true]
                let out = firstValue ?? defaultResult
                if let out = out, JSONSerialization.isValidJSONObject(["v": out]) {
                    resp["result"] = out
                }
                self.sendResponse(resp)
            } else {
                self.sendResponse(["reqId": reqId, "ok": false, "error": lastError ?? "Eval failed"])
            }
        }
    }

    private func jsonString(_ str: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [str]),
           let arr = String(data: data, encoding: .utf8),
           arr.count >= 2 {
            return String(arr.dropFirst().dropLast())
        }
        return "\"\""
    }

    private func sendResponse(_ dict: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: dict),
           let line = String(data: data, encoding: .utf8) {
            FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller = OverlayController()
controller.setup()

DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            continue
        }
        controller.enqueueCommand(json)
    }
    DispatchQueue.main.async {
        NSApplication.shared.terminate(nil)
    }
}

app.run()
