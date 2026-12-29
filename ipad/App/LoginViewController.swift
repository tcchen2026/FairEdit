import UIKit

// No WebView exists while editing the account or accessing the device key.
final class LoginViewController: UIViewController, UITextFieldDelegate {
    static let accent = UIColor(red: 0.34, green: 0.68, blue: 1, alpha: 1)
    static let background = UIColor(red: 0.082, green: 0.09, blue: 0.102, alpha: 1)
    var connect: ((Host, String) throws -> Void)?

    private let address = UITextField()
    private let port = UITextField()
    private let user = UITextField()
    private let password = UITextField()
    private let method = UISegmentedControl(items: ["Password", "iPad key"])
    private let install = UISwitch()
    private let copyKey = UIButton(type: .system)
    private let status = UILabel()
    private let scroll = UIScrollView()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        view.addSubview(scroll)
        let content = UIView()
        content.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(content)
        let stack = UIStackView()
        stack.axis = .vertical
        stack.spacing = 13
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        let guide = view.safeAreaLayoutGuide
        let width = stack.widthAnchor.constraint(equalToConstant: 456)
        width.priority = .defaultHigh
        let height = content.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor)
        height.priority = .defaultLow
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: guide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            content.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            content.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
            content.heightAnchor.constraint(greaterThanOrEqualTo: scroll.frameLayoutGuide.heightAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, constant: -40),
            stack.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            stack.topAnchor.constraint(greaterThanOrEqualTo: content.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: content.bottomAnchor, constant: -24),
            width, height
        ])

        let title = UILabel()
        title.font = .systemFont(ofSize: 34, weight: .semibold)
        title.text = "FairEdit"
        let recent = UIButton(type: .system)
        recent.setTitle("Recent Hosts", for: .normal)
        recent.showsMenuAsPrimaryAction = true
        recent.menu = UIMenu(children: Host.recent.map { host in
            UIAction(title: host.label) { [weak self] _ in self?.fill(host) }
        })
        recent.isHidden = Host.recent.isEmpty
        stack.addArrangedSubview(row(title, recent))
        let subtitle = UILabel()
        subtitle.font = .preferredFont(forTextStyle: .headline)
        subtitle.textColor = .secondaryLabel
        subtitle.text = "Connect to Linux over SSH"
        stack.addArrangedSubview(subtitle)
        stack.setCustomSpacing(22, after: subtitle)

        field(address, "Hostname or IP address")
        address.keyboardType = .URL
        field(port, "Port")
        port.keyboardType = .numberPad
        port.widthAnchor.constraint(equalToConstant: 88).isActive = true
        port.text = "22"
        stack.addArrangedSubview(row(address, port))
        field(user, "Username")
        user.textContentType = .username
        stack.addArrangedSubview(user)
        method.selectedSegmentIndex = 0
        method.addTarget(self, action: #selector(updateMethod), for: .valueChanged)
        stack.addArrangedSubview(method)
        field(password, "Password")
        password.textContentType = .password
        password.isSecureTextEntry = true
        password.returnKeyType = .go
        stack.addArrangedSubview(password)
        copyKey.setTitle("Copy iPad Public Key", for: .normal)
        copyKey.addTarget(self, action: #selector(copyPublicKey), for: .touchUpInside)
        let copyHeight = copyKey.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        copyHeight.priority = .defaultHigh
        copyHeight.isActive = true
        stack.addArrangedSubview(copyKey)

        let allow = UILabel()
        allow.numberOfLines = 0
        allow.text = "Install ~/.fairedit/faird if missing"
        allow.font = .preferredFont(forTextStyle: .subheadline)
        install.isOn = true
        install.onTintColor = .systemBlue
        install.accessibilityLabel = allow.text
        stack.addArrangedSubview(row(allow, install))

        let open = UIButton(type: .system)
        var style = UIButton.Configuration.filled()
        style.title = "Connect"
        style.baseBackgroundColor = UIColor(red: 0.08, green: 0.45, blue: 0.77, alpha: 1)
        style.baseForegroundColor = .white
        style.buttonSize = .large
        open.configuration = style
        open.addTarget(self, action: #selector(submit), for: .touchUpInside)
        stack.addArrangedSubview(open)

        let keys = UIButton(type: .system)
        keys.setTitle("View Saved Host Key", for: .normal)
        keys.addTarget(self, action: #selector(showPin), for: .touchUpInside)
        stack.addArrangedSubview(keys)
        status.numberOfLines = 0
        status.textAlignment = .center
        status.textColor = .secondaryLabel
        status.font = .preferredFont(forTextStyle: .footnote)
        stack.addArrangedSubview(status)
        if let last = Host.recent.first { fill(last) } else { updateMethod() }
    }

    private func row(_ first: UIView, _ second: UIView) -> UIStackView {
        let line = UIStackView(arrangedSubviews: [first, second])
        line.spacing = 12
        line.alignment = .center
        return line
    }

    private func field(_ input: UITextField, _ name: String) {
        input.placeholder = name
        input.accessibilityLabel = name
        input.autocorrectionType = .no
        input.autocapitalizationType = .none
        input.smartQuotesType = .no
        input.smartDashesType = .no
        input.spellCheckingType = .no
        input.returnKeyType = .next
        input.backgroundColor = UIColor(white: 1, alpha: 0.065)
        input.layer.cornerRadius = 7
        input.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        input.leftViewMode = .always
        let height = input.heightAnchor.constraint(equalToConstant: 46)
        height.priority = .defaultHigh
        height.isActive = true
        input.delegate = self
    }

    private func fill(_ host: Host) {
        address.text = host.address
        port.text = String(host.port)
        user.text = host.user
        password.text = ""
        install.isOn = host.install
        method.selectedSegmentIndex = host.deviceKey ? 1 : 0
        updateMethod()
    }

    @objc private func updateMethod() {
        password.isHidden = method.selectedSegmentIndex != 0
        if password.isHidden { password.text = "" }
        copyKey.isHidden = !password.isHidden
        status.text = password.isHidden
            ? "Add the public key to your Linux account before connecting."
            : "Your password stays in memory until you leave this host."
    }

    private func selectedHost() -> Host? {
        let name = (address.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let login = (user.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let number = UInt16(port.text ?? ""), number > 0 else {
            status.text = "Enter the hostname and a port from 1 to 65535."
            return nil
        }
        return Host(address: name, user: login, port: number, deviceKey: password.isHidden, install: install.isOn)
    }

    @objc private func submit() {
        guard let host = selectedHost() else { return }
        let value = password.text ?? ""
        guard !host.user.isEmpty else { user.becomeFirstResponder(); return }
        guard host.deviceKey || !value.isEmpty else { password.becomeFirstResponder(); return }
        view.endEditing(true)
        do {
            try connect?(host, value)
            password.text = ""
            host.remember()
        } catch {
            status.text = error.localizedDescription
        }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === address || textField === port { user.becomeFirstResponder() }
        else if textField === user && !password.isHidden { password.becomeFirstResponder() }
        else { submit() }
        return false
    }

    @objc private func copyPublicKey() {
        do {
            UIPasteboard.general.string = try Identity.publicKey()
            status.text = "Public key copied. Add it to ~/.ssh/authorized_keys on the server."
        } catch { status.text = error.localizedDescription }
    }

    @objc private func showPin() {
        guard let host = selectedHost() else { return }
        do {
            guard let pin = try Identity.pin(for: host.server) else {
                status.text = "No saved host key for \(host.server)."
                return
            }
            let alert = UIAlertController(title: host.server,
                message: pin + "\n\nOnly forget this key after independently verifying a server key change.",
                preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Keep", style: .cancel))
            alert.addAction(UIAlertAction(title: "Forget Host Key", style: .destructive) { [weak self] _ in
                do {
                    try Identity.forget(host.server)
                    self?.status.text = "Host key removed. Verify the new fingerprint on your next connection."
                } catch { self?.status.text = error.localizedDescription }
            })
            present(alert, animated: true)
        } catch { status.text = error.localizedDescription }
    }
}
