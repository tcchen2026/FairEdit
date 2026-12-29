import CryptoKit
import Foundation
import Security

struct Host: Codable, Equatable {
    let address: String
    let user: String
    let port: UInt16
    let deviceKey: Bool
    let install: Bool

    var server: String { address.contains(":") ? "[\(address)]:\(port)" : "\(address):\(port)" }
    var label: String { "\(user)@\(server)" }

    // Recents contain only fields entered in the native form.
    static var recent: [Host] {
        guard let data = UserDefaults.standard.data(forKey: "SSH.hosts"),
              let saved = try? JSONDecoder().decode([Host].self, from: data) else { return [] }
        return Array(saved.prefix(10))
    }

    func remember() {
        let list = [self] + Host.recent.filter { $0.label != label }
        UserDefaults.standard.set(try? JSONEncoder().encode(Array(list.prefix(10))), forKey: "SSH.hosts")
    }
}

enum Identity {
    enum Failure: LocalizedError {
        case unavailable
        case conflict

        var errorDescription: String? {
            switch self {
            case .unavailable: return "Cannot access the iPad keychain. Unlock the device and try again."
            case .conflict: return "This server already has a different saved key. Check the server identity."
            }
        }
    }

    private static func query(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier! + ".ssh",
            kSecAttrAccount as String: name,
            kSecAttrSynchronizable as String: false
        ]
    }

    private static func read(_ name: String) throws -> Data? {
        var item = query(name)
        item[kSecReturnData as String] = true
        item[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(item as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure.unavailable }
        return data
    }

    private static func add(_ name: String, _ data: Data) throws {
        var item = query(name)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        item[kSecValueData as String] = data
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecDuplicateItem {
            guard try read(name) == data else { throw Failure.conflict }
            return
        }
        if status != errSecSuccess { throw Failure.unavailable }
    }

    // One signing key for this installation. Only the public line can be copied.
    static func deviceKey() throws -> Curve25519.Signing.PrivateKey {
        let name = "device.ed25519"
        if let raw = try read(name) {
            return try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
        }
        let key = Curve25519.Signing.PrivateKey()
        try add(name, key.rawRepresentation)
        return key
    }

    static func publicKey() throws -> String {
        let raw = try deviceKey().publicKey.rawRepresentation
        // OpenSSH encodes the algorithm and public bytes as two SSH strings.
        var blob = Data([0, 0, 0, 11])
        blob.append(Data("ssh-ed25519".utf8))
        blob.append(contentsOf: [0, 0, 0, 32])
        blob.append(raw)
        return "ssh-ed25519 " + blob.base64EncodedString() + " FairEdit-iPad"
    }

    static func pin(for server: String) throws -> String? {
        guard let data = try read("server." + server) else { return nil }
        guard let value = String(data: data, encoding: .utf8),
              value.hasPrefix("SHA256:") else { throw Failure.unavailable }
        return value
    }

    static func trust(_ fingerprint: String, server: String) throws {
        try add("server." + server, Data(fingerprint.utf8))
    }

    static func forget(_ server: String) throws {
        let status = SecItemDelete(query("server." + server) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw Failure.unavailable }
    }
}
