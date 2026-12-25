// The page's HTML, drawn by a WKWebView above the canvas. The page's code never runs in it: hud.js puts the markup there,
// without scripts, and reports presses, text and layout (runtime/dom/hud.ts). It loads nothing.
import AppKit
import WebKit

@MainActor
final class Overlay: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    final class View: WKWebView {
        override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) { menu.removeAllItems() }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        /// Files are dropped on what lies below.
        override func registerForDraggedTypes(_ newTypes: [NSPasteboard.PasteboardType]) {}
        /// A click leaves the keyboard where it is; a text field asks for it.
        override var needsPanelToBecomeKey: Bool { false }
    }
    let view: View
    var onMessage: (([String: Any]) -> Void)?
    var onType: ((Bool) -> Void)?
    var onEnd: (() -> Void)?
    private(set) var typing = false
    private var ready = false

    /// Whether there is anything to see beside canvases and what only holds them.
    static func shows(_ body: String) -> Bool {
        var left = body
        for pattern in [#"<canvas\b[^>]*>[^<]*</canvas>"#, #"<(script|style|template)\b[\s\S]*?</\1>"#, "<!--[\\s\\S]*?-->"] {
            left = left.replacingOccurrences(of: pattern, with: "", options: [.regularExpression, .caseInsensitive])
        }
        // (an empty box without a class or a style of its own)
        let empty = #"<(div|main|section)(?![^>]*\s(class|style)=)[^>]*>\s*</\1>"#
        while let r = left.range(of: empty, options: [.regularExpression, .caseInsensitive]) { left.removeSubrange(r) }
        return !left.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    init(script: String, size: CGSize) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        // hud.js talks to its host on the console.
        config.userContentController.addUserScript(WKUserScript(source: """
            (()=>{const log=console.log.bind(console);console.log=(m,...r)=>{if(typeof m==='string'&&m.startsWith('TRT:'))webkit.messageHandlers.trt.postMessage(m.slice(4));else log(m,...r)};
            const field=e=>{const t=e.composedPath()[0];return t instanceof Element&&t.matches('textarea,input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=color],[type=submit])')};
            const tell=on=>webkit.messageHandlers.trt.postMessage(JSON.stringify({type:'typing',on}));
            addEventListener('focusin',e=>{if(field(e))tell(true)},true);addEventListener('focusout',e=>{if(field(e))tell(false)},true)})();
            window.__stage={width:\(size.width),height:\(size.height)};
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        view = View(frame: .zero, configuration: config)
        super.init()
        config.userContentController.add(self, name: "trt")
        view.setValue(false, forKey: "drawsBackground")
        view.navigationDelegate = self
        view.allowsMagnification = false
        // Pictures come as data: nothing in this view goes to the network.
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        view.loadHTMLString("""
            <html><head>
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; script-src 'nonce-\(nonce)'; base-uri 'none'">
            <style>html,body{margin:0;background:transparent}</style></head><body><script nonce="\(nonce)">\(script)</script></body></html>
            """, baseURL: nil)
    }
    func close() {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "trt")
        view.navigationDelegate = nil
        view.removeFromSuperview()
        ready = false
    }
    /// The page tells everything again once the view has asked for it (hud-ready).
    func apply(_ change: String) { if ready { view.evaluateJavaScript("window.applyHUD(\(change))", completionHandler: nil) } }
    func fit(_ size: CGSize, scale: CGFloat) {
        view.frame = CGRect(x: 0, y: 0, width: size.width * scale, height: size.height * scale)
        view.pageZoom = scale
        view.evaluateJavaScript("window.applyStage?.(\(size.width),\(size.height))", completionHandler: nil)
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        MainActor.assumeIsolated { ready = true; onMessage?(["type": "hud-ready"]) }
    }
    /// Its first document is its only one.
    nonisolated func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        MainActor.assumeIsolated { decisionHandler(action.navigationType == .other && !ready ? .allow : .cancel) }
    }
    nonisolated func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { MainActor.assumeIsolated { close(); onEnd?() } }
    nonisolated func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated {
            guard let text = message.body as? String, let m = jsonObject(text), let type = m["type"] as? String else { return }
            if type == "typing" { typing = m["on"] as? Bool ?? false; onType?(typing) }
            else if ["layout", "touch", "form", "hud-ready", "fonts"].contains(type) { onMessage?(m) }
        }
    }
}
