import Capacitor
import UIKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  private let client = OverseerViewController()

  func sceneWillResignActive(_ scene: UIScene) { client.resignActive() }
  func sceneDidEnterBackground(_ scene: UIScene) { client.background() }
  func sceneWillEnterForeground(_ scene: UIScene) { client.foreground() }

  func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let container = UIViewController()
    container.addChild(client)
    let view = container.view!
    view.addSubview(client.view)
    // Keep the composer above a docked keyboard while allowing floating keyboards.
    client.view.translatesAutoresizingMaskIntoConstraints = false
    view.keyboardLayoutGuide.usesBottomSafeArea = false
    NSLayoutConstraint.activate([
      client.view.topAnchor.constraint(equalTo: view.topAnchor),
      client.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      client.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      client.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
    client.didMove(toParent: container)
    window = UIWindow(windowScene: windowScene)
    window?.rootViewController = container
    window?.makeKeyAndVisible()

    SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    SceneDelegateProxy.shared.scene(scene, continue: userActivity)
  }
}
