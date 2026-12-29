import Foundation
import WebKit

// Resolve an exact URL from a finite list built from the signed application.
// Request paths are never appended to a local directory.
final class BundleScheme: NSObject, WKURLSchemeHandler {
    static let scheme = "fairedit"
    static let home = URL(string: "fairedit://app/index.html")!

    private static let mime = [
        "js": "text/javascript", "css": "text/css",
        "woff2": "font/woff2", "ttf": "font/ttf"
    ]
    private static let policy = [
        "default-src 'none'", "base-uri 'none'", "connect-src 'none'",
        "object-src 'none'", "frame-src 'none'", "frame-ancestors 'none'",
        "form-action 'none'", "script-src 'self' fairedit:", "script-src-attr 'none'",
        "worker-src 'self' fairedit:", "style-src 'self' fairedit: 'unsafe-inline'",
        "font-src 'self' fairedit:", "img-src 'self' fairedit: data:"
    ].joined(separator: "; ")

    private var files: [String: (URL, String)] = [:]

    override init() {
        super.init()
        guard let bundle = Bundle.main.resourceURL?.appendingPathComponent("Web") else { return }
        files[Self.home.absoluteString] = (bundle.appendingPathComponent("index.html"), "text/html")
        let assets = bundle.appendingPathComponent("assets")
        for file in (try? FileManager.default.contentsOfDirectory(at: assets,
                        includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])) ?? [] {
            guard let type = Self.mime[file.pathExtension],
                  let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                  values.isRegularFile == true, values.isSymbolicLink != true else { continue }
            files["fairedit://app/assets/" + file.lastPathComponent] = (file, type)
        }
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard task.request.httpMethod == "GET", let url = task.request.url,
              let (file, type) = files[url.absoluteString],
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                  headerFields: [
                      "Content-Type": type, "Content-Security-Policy": type == "text/html" ? Self.policy : "default-src 'none'",
                      "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*"
                  ]),
              let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            task.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        // All mapped resources are served synchronously in start.
    }
}
