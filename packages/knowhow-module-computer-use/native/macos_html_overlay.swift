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

final class OverlayWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class ScreenOverlay {
    let index: Int
    var isPrimary: Bool
    var cgX: Double
    var cgY: Double
    var width: Double
    var height: Double
    let panel: OverlayPanel
    let webView: WKWebView
    var frame: NSRect
    // CGDirectDisplayID (NSScreenNumber) this panel belongs to; 0 when unknown.
    let displayID: UInt32
    // False while the display is disconnected (the panel is hidden and ignores gaze/pointer).
    var active = true
    var isReady = false
    // Interactive (click-capturing) rects in local top-left CSS coordinates.
    var interactiveRects: [NSRect] = []
    var lastInside = false
    var lastGazeInside = false

    init(index: Int, isPrimary: Bool, cgX: Double, cgY: Double, frame: NSRect, displayID: UInt32 = 0, delegate: WKNavigationDelegate & WKScriptMessageHandler) {
        self.index = index
        self.displayID = displayID
        self.frame = frame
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
        panel.acceptsMouseMovedEvents = true

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.mediaTypesRequiringUserActionForPlayback = []

        // Helper API for selective hit-testing: window.knowhowOverlay.setInteractiveRegions(rects)
        let helperJS = """
        (function() {
          if (window.knowhowOverlay) return;
          window.knowhowOverlay = {
            setInteractiveRegions: function(rects) {
              var list = Array.isArray(rects) ? rects : [];
              var clean = list.map(function(r) {
                return { x: Number(r.x) || 0, y: Number(r.y) || 0, width: Number(r.width) || 0, height: Number(r.height) || 0 };
              });
              window.webkit.messageHandlers.knowhowInteractive.postMessage({ rects: clean });
              return clean.length;
            },
            clearInteractiveRegions: function() { return this.setInteractiveRegions([]); }
          };
        })();
        """
        config.userContentController.addUserScript(
            WKUserScript(source: helperJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        config.userContentController.add(delegate, name: "knowhowInteractive")

        let webView = OverlayWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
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

final class OverlayController: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private var overlays: [ScreenOverlay] = []
    private var globalInteractive = false
    private var primaryHeight: Double = 0
    private var globalMonitor: Any?
    private var localMonitor: Any?
    private var lastPointerTime: TimeInterval = 0
    private var trailingScheduled = false
    private let pointerInterval: TimeInterval = 0.016
    private var allReady = false
    private var pendingCommands: [[String: Any]] = []

    func setup() {
        let screens = NSScreen.screens
        guard let primary = screens.first else {
            sendResponse(["event": "error", "error": "No screens found"])
            return
        }
        let primaryHeight = Double(primary.frame.size.height)
        self.primaryHeight = primaryHeight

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
                displayID: OverlayController.displayID(of: screen),
                delegate: self
            )
            overlays.append(ov)
            ov.webView.loadHTMLString(baseHTML, baseURL: URL(string: "https://localhost/"))
        }
        startPointerMonitors()
        startScreenWatchdog()
    }

    // MARK: - Display topology changes

    static func displayID(of screen: NSScreen) -> UInt32 {
        let key = NSDeviceDescriptionKey("NSScreenNumber")
        return (screen.deviceDescription[key] as? NSNumber)?.uint32Value ?? 0
    }

    /// macOS relocates windows when a display sleeps, disconnects or is rearranged, and never moves them back.
    /// Re-pin every panel to its NSScreen (and recompute the CG offsets used for gaze/pointer/mount math).
    func syncScreens() {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return }
        primaryHeight = Double(primary.frame.size.height)
        var seen = Set<UInt32>()
        for (idx, screen) in screens.enumerated() {
            let id = OverlayController.displayID(of: screen)
            seen.insert(id)
            guard let ov = overlays.first(where: { $0.displayID == id && id != 0 }) ?? (id == 0 ? overlays.first(where: { $0.displayID == 0 && $0.index == idx }) : nil) else { continue }
            let f = screen.frame
            ov.frame = f
            ov.isPrimary = idx == 0
            ov.cgX = Double(f.origin.x)
            ov.cgY = primaryHeight - Double(f.origin.y + f.size.height)
            ov.width = Double(f.size.width)
            ov.height = Double(f.size.height)
            if !ov.active || ov.panel.frame != f || !windowServerBoundsMatch(ov) {
                // Nudge first: setFrame to an identical frame is a no-op even if the window server moved the window.
                ov.panel.setFrame(f.offsetBy(dx: 1, dy: 1), display: false)
                ov.panel.setFrame(f, display: true)
            }
            if !ov.active || !ov.panel.isVisible {
                ov.panel.orderFrontRegardless()
            }
            ov.active = true
        }
        for ov in overlays where !seen.contains(ov.displayID) && ov.active {
            // Display went away: hide its panel so macOS' relocation does not draw a duplicate on another monitor.
            ov.active = false
            ov.lastInside = false
            ov.lastGazeInside = false
            ov.panel.orderOut(nil)
        }
    }

    /// True when the window server places the panel where its display is (AppKit's own frame can be stale after a relocation).
    private func windowServerBoundsMatch(_ ov: ScreenOverlay) -> Bool {
        let number = ov.panel.windowNumber
        guard number > 0,
              let infos = CGWindowListCreateDescriptionFromArray([NSNumber(value: number)] as CFArray) as? [[String: Any]],
              let info = infos.first,
              let b = info[kCGWindowBounds as String] as? [String: Any],
              let x = (b["X"] as? NSNumber)?.doubleValue, let y = (b["Y"] as? NSNumber)?.doubleValue,
              let w = (b["Width"] as? NSNumber)?.doubleValue, let h = (b["Height"] as? NSNumber)?.doubleValue else { return true }
        return abs(x - ov.cgX) < 1 && abs(y - ov.cgY) < 1 && abs(w - ov.width) < 1 && abs(h - ov.height) < 1
    }

    private func startScreenWatchdog() {
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.syncScreens()
        }
        // Panels can also be displaced without a notification (sleep/wake, Spaces), so re-check cheaply.
        let timer = Timer(timeInterval: 2.0, repeats: true) { [weak self] _ in self?.syncScreens() }
        RunLoop.main.add(timer, forMode: .common)
    }

    // MARK: - Pointer / gaze forwarding and selective hit-testing

    private let pointerMask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .rightMouseDragged]

    private func startPointerMonitors() {
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: pointerMask) { [weak self] _ in
            self?.throttledPointerUpdate()
        }
        // Local monitor: events delivered to our own windows (when a region is interactive).
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: pointerMask) { [weak self] event in
            self?.throttledPointerUpdate()
            return event
        }
    }

    private func throttledPointerUpdate() {
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = now - lastPointerTime
        if elapsed >= pointerInterval {
            lastPointerTime = now
            updatePointer()
        } else if !trailingScheduled {
            // Trailing update so the final position (and hit-testing state) is never stale.
            trailingScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + (pointerInterval - elapsed)) { [weak self] in
                guard let self = self else { return }
                self.trailingScheduled = false
                self.lastPointerTime = ProcessInfo.processInfo.systemUptime
                self.updatePointer()
            }
        }
    }

    private func localPoint(_ ov: ScreenOverlay, cocoaX: Double, cocoaY: Double) -> (x: Double, y: Double, inside: Bool) {
        let lx = cocoaX - Double(ov.frame.minX)
        let ly = Double(ov.frame.maxY) - cocoaY
        let inside = ov.active && lx >= 0 && lx < ov.width && ly >= 0 && ly < ov.height
        return (lx, ly, inside)
    }

    private func updatePointer() {
        guard allReady else { return }
        let loc = NSEvent.mouseLocation
        let globalX = Double(loc.x)
        let globalY = primaryHeight - Double(loc.y)
        for ov in overlays {
            let p = localPoint(ov, cocoaX: Double(loc.x), cocoaY: Double(loc.y))
            applyHitTesting(ov, x: p.x, y: p.y, inside: p.inside)
            // Only forward while inside, plus one final "outside" notification.
            if p.inside || ov.lastInside {
                forwardEvent(ov, kind: "pointer", x: p.x, y: p.y, globalX: globalX, globalY: globalY, inside: p.inside, extra: [:])
            }
            ov.lastInside = p.inside
        }
    }

    private func applyHitTesting(_ ov: ScreenOverlay, x: Double, y: Double, inside: Bool) {
        var shouldCapture = globalInteractive
        if !shouldCapture && inside {
            for r in ov.interactiveRects where x >= Double(r.minX) && x <= Double(r.maxX) && y >= Double(r.minY) && y <= Double(r.maxY) {
                shouldCapture = true
                break
            }
        }
        let ignore = !shouldCapture
        if ov.panel.ignoresMouseEvents != ignore {
            ov.panel.ignoresMouseEvents = ignore
        }
    }

    private func refreshHitTesting() {
        let loc = NSEvent.mouseLocation
        for ov in overlays {
            let p = localPoint(ov, cocoaX: Double(loc.x), cocoaY: Double(loc.y))
            applyHitTesting(ov, x: p.x, y: p.y, inside: p.inside)
        }
    }

    private func forwardEvent(_ ov: ScreenOverlay, kind: String, x: Double, y: Double, globalX: Double, globalY: Double, inside: Bool, extra: [String: Any]) {
        var detail: [String: Any] = ["x": x, "y": y, "globalX": globalX, "globalY": globalY, "inside": inside]
        for (k, v) in extra { detail[k] = v }
        guard JSONSerialization.isValidJSONObject(detail),
              let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        let isGaze = kind == "gaze"
        let globalName = isGaze ? "__knowhowGaze" : "__knowhowPointer"
        let eventName = isGaze ? "knowhow:gaze" : "knowhow:pointer"
        let cssPrefix = isGaze ? "--knowhow-gaze" : "--knowhow-mouse"
        let js = """
        (function() {
          var d = \(json);
          window.\(globalName) = d;
          var s = document.documentElement.style;
          s.setProperty('\(cssPrefix)-x', d.x + 'px');
          s.setProperty('\(cssPrefix)-y', d.y + 'px');
          window.dispatchEvent(new CustomEvent('\(eventName)', { detail: d }));
        })();
        """
        ov.webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func handleGaze(_ cmd: [String: Any]) {
        guard let gx = (cmd["x"] as? NSNumber)?.doubleValue,
              let gy = (cmd["y"] as? NSNumber)?.doubleValue else { return }
        var extra: [String: Any] = [:]
        if let snapped = cmd["snapped"] { extra["snapped"] = snapped }
        if let el = cmd["snappedElement"] { extra["snappedElement"] = el }
        // Global CG (top-left origin) -> per-screen local coordinates.
        for ov in overlays {
            let lx = gx - ov.cgX
            let ly = gy - ov.cgY
            let inside = ov.active && lx >= 0 && lx < ov.width && ly >= 0 && ly < ov.height
            if inside || ov.lastGazeInside {
                forwardEvent(ov, kind: "gaze", x: lx, y: ly, globalX: gx, globalY: gy, inside: inside, extra: extra)
            }
            ov.lastGazeInside = inside
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "knowhowInteractive",
              let body = message.body as? [String: Any],
              let rawRects = body["rects"] as? [[String: Any]] else { return }
        guard let ov = overlays.first(where: { $0.webView === message.webView }) else { return }
        var rects: [NSRect] = []
        for r in rawRects {
            let x = (r["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (r["y"] as? NSNumber)?.doubleValue ?? 0
            let w = (r["width"] as? NSNumber)?.doubleValue ?? 0
            let h = (r["height"] as? NSNumber)?.doubleValue ?? 0
            if w > 0 && h > 0 { rects.append(NSRect(x: x, y: y, width: w, height: h)) }
        }
        ov.interactiveRects = rects
        if rects.isEmpty && !globalInteractive { ov.panel.ignoresMouseEvents = true }
        refreshHitTesting()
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
        let op = cmd["op"] as? String ?? cmd["cmd"] as? String ?? ""

        if op == "gaze" {
            handleGaze(cmd)
            if !reqId.isEmpty { sendResponse(["reqId": reqId, "ok": true]) }
            return
        }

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
            globalInteractive = interactive
            for ov in overlays {
                ov.panel.ignoresMouseEvents = !interactive
            }
            refreshHitTesting()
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
            for ov in overlays { ov.interactiveRects = [] }
            refreshHitTesting()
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
