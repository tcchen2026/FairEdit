import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "FairEdit", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }

    func application(_ application: UIApplication, didDiscardSceneSessions sessions: Set<UISceneSession>) {
        for session in sessions { SceneDelegate.discard(session.persistentIdentifier) }
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    // A temporary scene disconnection can be reversed in the same process.
    // Keep the in-memory editor only for its original scene session.
    private static var suspended: (id: String, page: WorkspaceViewController)?

    static func discard(_ id: String) {
        if let previous = suspended, previous.id == id {
            previous.page.close()
            suspended = nil
        }
    }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = .dark
        window.tintColor = LoginViewController.accent
        self.window = window
        if let previous = Self.suspended, previous.id == session.persistentIdentifier {
            Self.suspended = nil
            show(previous.page)
        } else {
            Self.suspended?.page.close()
            Self.suspended = nil
            login()
        }
        window.makeKeyAndVisible()
    }

    private func login() {
        let form = LoginViewController()
        form.connect = { [weak self] host, password in
            guard let self else { return }
            self.show(try WorkspaceViewController(host: host, password: password))
        }
        window?.rootViewController = form
    }

    private func show(_ page: WorkspaceViewController) {
        page.leave = { [weak self] in self?.login() }
        window?.rootViewController = page
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        (window?.rootViewController as? WorkspaceViewController)?.background(true)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        (window?.rootViewController as? WorkspaceViewController)?.background(false)
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        if let page = window?.rootViewController as? WorkspaceViewController {
            page.background(true)
            Self.suspended = (scene.session.persistentIdentifier, page)
        }
        window?.rootViewController = nil
        window = nil
    }
}
