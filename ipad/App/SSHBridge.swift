import Foundation
import WebKit

// Bound delivery through the main queue as well as the native RPC stream.
// Release credit only when WebKit has run the callback. A stalled WebView
// disconnects the transport instead of buffering terminal output indefinitely.
private final class EventBudget: @unchecked Sendable {
    static let shared = EventBudget()
    private let lock = NSLock()
    private var count = 0
    private var bytes = 0

    func take(_ size: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard count < 256, bytes + size <= (8 << 20) else { return false }
        count += 1
        bytes += size
        return true
    }

    func release(_ size: Int) {
        lock.lock()
        bytes -= size
        count -= 1
        lock.unlock()
    }
}

// The C callback outlives individual pages. Copy its borrowed UTF-8 bytes now.
// Scene numbers prevent a delayed callback reaching a different SSH account.
private func deliver(_ scene: UInt64, _ tag: UInt64, _ json: UnsafePointer<CChar>?) -> Bool {
    guard let json else { return false }
    let size = tag == 0 ? strlen(json) : 0
    if tag == 0 && !EventBudget.shared.take(size) { return false }
    let text = String(cString: json)
    DispatchQueue.main.async {
        let done = { if tag == 0 { EventBudget.shared.release(size) } }
        guard let bridge = SSHBridge.current, bridge.scene == scene else {
            done()
            return
        }
        bridge.receive(tag: tag, text: text, done: done)
    }
    return true
}

@MainActor
final class SSHBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "fairEdit"
    static weak var current: SSHBridge?
    private static var serial: UInt64 = 0
    private typealias Handler = @MainActor @Sendable (Any?, String?) -> Void
    private struct Reply {
        let bytes: Int
        let handler: Handler
    }
    weak var page: WorkspaceViewController?
    let scene: UInt64
    let host: Host
    private var pending: [UInt64: Reply] = [:]
    private var bytes = 0
    private var ticket: UInt64 = 2
    private var closed = false

    init(host: Host, password: String) throws {
        self.host = host
        SSHBridge.serial += 1
        scene = SSHBridge.serial
        super.init()
        let fingerprint = try Identity.pin(for: host.server)
        let key = host.deviceKey ? try Identity.deviceKey().rawRepresentation : nil
        func open(_ pin: UnsafePointer<CChar>?) -> Bool {
            if let key {
                guard key.count == 32 else { return false }
                return key.withUnsafeBytes { raw in
                    fe_open(scene, host.address, host.port, host.user, nil,
                            raw.bindMemory(to: UInt8.self).baseAddress, pin, host.install, deliver)
                }
            }
            return fe_open(scene, host.address, host.port, host.user, password, nil, pin, host.install, deliver)
        }
        let accepted = fingerprint.map { $0.withCString(open) } ?? open(nil)
        guard accepted else {
            throw NSError(domain: "FairEdit", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Check the host, port and username. Enter the address without a URL or SSH options."
            ])
        }
        SSHBridge.current = self
    }

    func close() {
        guard !closed else { return }
        closed = true
        if SSHBridge.current === self { SSHBridge.current = nil }
        fe_close(scene)
        let callbacks = pending.values
        pending.removeAll()
        bytes = 0
        for callback in callbacks { callback.handler(nil, "SSH window closed.") }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard !closed, let page, message.webView === page.browser, message.frameInfo.isMainFrame,
              message.frameInfo.request.url == BundleScheme.home, message.webView?.url == BundleScheme.home,
              let text = message.body as? String else {
            replyHandler(nil, "Unavailable origin.")
            return
        }
        switch text {
        case "ready":
            page.ready()
            replyHandler("{}", nil)
        case "leave":
            replyHandler("{}", nil)
            page.returnToLogin()
        default:
            let size = text.utf8.count
            guard pending.count < 64, size <= (17 << 20), bytes + size <= (24 << 20), !text.utf8.contains(0) else {
                replyHandler(nil, "Workspace busy or request too large.")
                return
            }
            ticket += 1
            guard fe_request(scene, ticket, text) else {
                replyHandler(nil, "SSH request unavailable.")
                return
            }
            bytes += size
            pending[ticket] = Reply(bytes: size, handler: replyHandler)
        }
    }

    fileprivate func receive(tag: UInt64, text: String, done: @escaping () -> Void) {
        guard !closed, let page else { done(); return }
        switch tag {
        case 0, 2:
            page.browser.callAsyncJavaScript("window.fairEdit.receive(message)", arguments: ["message": text],
                in: nil, in: .page) { _ in done() }
        case 1:
            done()
            struct Challenge: Decodable { let challenge: UInt64; let fingerprint: String }
            guard let question = try? JSONDecoder().decode(Challenge.self, from: Data(text.utf8)) else { return }
            page.verify(question.fingerprint) { [weak self] approved in
                guard let self, !self.closed else { return }
                var trusted = false
                if approved {
                    do {
                        try Identity.trust(question.fingerprint, server: self.host.server)
                        trusted = true
                    } catch {
                        self.page?.showError(error.localizedDescription)
                    }
                }
                fe_confirm(self.scene, question.challenge, trusted)
            }
        default:
            done()
            if let reply = pending.removeValue(forKey: tag) {
                bytes -= reply.bytes
                reply.handler(text, nil)
            }
        }
    }
}
