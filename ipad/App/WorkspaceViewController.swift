import UIKit
import WebKit

final class WorkspaceViewController: UIViewController, WKNavigationDelegate {
    private let bridge: SSHBridge
    private(set) var browser: WKWebView!
    private let progress = UIActivityIndicatorView(style: .large)
    private var loaded = false
    private var started = false
    private var closed = false
    private var inBackground = false
    private var softwareKeyboard = false
    private weak var question: UIAlertController?
    var leave: (() -> Void)?

    init(host: Host, password: String) throws {
        bridge = try SSHBridge(host: host, password: password)
        super.init(nibName: nil, bundle: nil)
        bridge.page = self
    }

    required init?(coder: NSCoder) { fatalError("Use the SSH login form.") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = LoginViewController.background
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(BundleScheme(), forURLScheme: BundleScheme.scheme)
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: SSHBridge.name)
        browser = WKWebView(frame: .zero, configuration: config)
        browser.navigationDelegate = self
        browser.isOpaque = false
        browser.backgroundColor = .clear
        browser.allowsLinkPreview = false
        browser.allowsBackForwardNavigationGestures = false
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        browser.scrollView.isScrollEnabled = false
        browser.scrollView.bounces = false
        browser.translatesAutoresizingMaskIntoConstraints = false
        progress.translatesAutoresizingMaskIntoConstraints = false
        progress.startAnimating()
        view.addSubview(browser)
        view.addSubview(progress)
        let safe = view.safeAreaLayoutGuide
        // The docked keyboard resizes the whole workbench. An undocked
        // keyboard can move over it without folding the layout to one side.
        let keyboard = view.keyboardLayoutGuide
        keyboard.followsUndockedKeyboard = false
        NSLayoutConstraint.activate([
            browser.topAnchor.constraint(equalTo: safe.topAnchor),
            browser.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            browser.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            browser.bottomAnchor.constraint(equalTo: keyboard.topAnchor),
            progress.centerXAnchor.constraint(equalTo: browser.centerXAnchor),
            progress.centerYAnchor.constraint(equalTo: browser.centerYAnchor)
        ])
        installPolicy()
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, !self.loaded else { return }
            self.showError("Could not start the bundled editor. Run ipad/prepare.sh on your Mac and reinstall the app.")
        }
    }

    private func installPolicy() {
        guard let script = Bundle.main.url(forResource: "browser", withExtension: "js"),
              let source = try? String(contentsOf: script, encoding: .utf8),
              let policy = Bundle.main.url(forResource: "web-rules", withExtension: "json"),
              let rules = try? String(contentsOf: policy, encoding: .utf8),
              let store = WKContentRuleListStore.default() else {
            showError("The packaged browser policy is missing.")
            return
        }
        let controller = browser.configuration.userContentController
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true))
        store.compileContentRuleList(forIdentifier: "FairEdit", encodedContentRuleList: rules) {
            [weak self] list, _ in
            guard let self, !self.closed else { return }
            guard let list else {
                self.showError("The browser policy could not be installed.")
                return
            }
            controller.add(list)
            self.browser.load(URLRequest(url: BundleScheme.home))
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let height = view.safeAreaLayoutGuide.layoutFrame.maxY - browser.frame.maxY
        let visible = height > 96
        guard visible != softwareKeyboard else { return }
        softwareKeyboard = visible
        updateKeyboard()
    }

    private func updateKeyboard() {
        guard loaded, !closed else { return }
        browser.callAsyncJavaScript("window.fairEdit.keyboard(visible)", arguments: ["visible": softwareKeyboard],
                                    in: nil, in: .page, completionHandler: nil)
    }

    func ready() {
        guard !loaded else { return }
        loaded = true
        progress.stopAnimating()
        updateKeyboard()
    }

    func background(_ away: Bool) {
        guard !closed, away != inBackground else { return }
        inBackground = away
        if away { question?.dismiss(animated: false) }
        if !away { fe_background(bridge.scene, false) }
        if loaded {
            browser.callAsyncJavaScript("window.fairEdit.foreground(active)", arguments: ["active": !away],
                                        in: nil, in: .page, completionHandler: nil)
        }
        if away { fe_background(bridge.scene, true) }
    }

    func close() {
        guard !closed else { return }
        closed = true
        bridge.close()
        browser?.configuration.userContentController.removeScriptMessageHandler(
            forName: SSHBridge.name, contentWorld: .page)
        browser?.stopLoading()
        browser?.navigationDelegate = nil
    }

    func returnToLogin() {
        close()
        leave?()
    }

    func verify(_ fingerprint: String, reply: @escaping (Bool) -> Void) {
        guard !closed, !inBackground, presentedViewController == nil else { reply(false); return }
        let alert = UIAlertController(title: "Trust \(bridge.host.server)?",
            message: "Verify this SSH host key with the server administrator or console before connecting.\n\n" + fingerprint,
            preferredStyle: .alert)
        question = alert
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply(false) })
        alert.addAction(UIAlertAction(title: "Trust and Connect", style: .default) { _ in reply(true) })
        present(alert, animated: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 85) { [weak alert] in
            if let alert, alert.presentingViewController != nil {
                alert.dismiss(animated: true)
                reply(false)
            }
        }
    }

    func showError(_ message: String) {
        guard !closed, presentedViewController == nil else { return }
        let alert = UIAlertController(title: "FairEdit", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Return to SSH Hosts", style: .default) { [weak self] _ in
            self?.returnToLogin()
        })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let allow = !started && action.targetFrame?.isMainFrame == true &&
            action.request.url == BundleScheme.home && !action.shouldPerformDownload
        if allow { started = true }
        decisionHandler(allow ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        if !loaded { showError("The packaged editor could not be opened.") }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fe_background(bridge.scene, true)
        showError("iPadOS stopped the editor. Unsaved text may have been lost. Reconnect under Active Sessions to resume retained terminals.")
    }

    // WebKit owns ordinary typing, marked text, selection, paste, and all
    // physical Control combinations. Reserve only workbench Command chords.
    override var keyCommands: [UIKeyCommand]? {
        let shortcuts = [
            ("s", false, "Save"), ("o", false, "Open Remote Folder or File"),
            ("p", false, "Go to File"), ("p", true, "Command Palette"),
            ("b", false, "Toggle Sidebar"), ("j", false, "Toggle Terminal"),
            ("t", true, "New Terminal Tab"), ("w", false, "Close Tab"),
            ("f", false, "Find"), ("f", true, "Search in Folder"),
            ("e", true, "Explorer"), ("g", true, "Source Control"),
            (",", false, "Settings")
        ]
        return shortcuts.map { key, shifted, title in
            let command = UIKeyCommand(input: key, modifierFlags: shifted ? [.command, .shift] : [.command],
                                       action: #selector(shortcut(_:)))
            command.discoverabilityTitle = title
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    @objc private func shortcut(_ command: UIKeyCommand) {
        guard !closed, !inBackground, loaded, presentedViewController == nil, let key = command.input else { return }
        browser.callAsyncJavaScript("window.fairEdit.shortcut(key, shifted)",
            arguments: ["key": key, "shifted": command.modifierFlags.contains(.shift)],
            in: nil, in: .page, completionHandler: nil)
    }
}
