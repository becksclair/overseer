import BackgroundTasks
import UIKit
@preconcurrency import UserNotifications

/// Shows due reminders, results and decisions as notifications on this iPad, and takes them down
/// once they are handled on any device.
///
/// Nothing can wake a closed app here: Apple offers push only to paid developer accounts. So the
/// iPad asks the daemon while it runs, and hands the next reminders to iPadOS, which shows them on
/// time without the app. Between two reads iPadOS shows what the last one said, even if the
/// reminder was moved or done elsewhere since.
@MainActor final class OwnerAlerts: NSObject, UNUserNotificationCenterDelegate {
  static let shared = OwnerAlerts()
  nonisolated static let refreshTask = "com.heliasar.overseer.alerts"

  private static let announcedKey = "ownerAlertsAnnounced"
  private static let category = "owner"
  private static let interval: Duration = .seconds(5)
  /// iPadOS shows an armed reminder a moment late. Until then it is not posted as well.
  private static let grace: TimeInterval = 10

  var onOpen: (() -> Void)?
  private let center = UNUserNotificationCenter.current()
  private var poll: Task<Void, Never>?
  private var running: Task<Bool, Never>?
  private var opened: [String: Any]?

  /// Call before the app finishes launching, which iPadOS requires for both registrations.
  /// `handleApplicationNotifications` in capacitor.config.json stops Capacitor from replacing the
  /// delegate with its own, which shows nothing while the app is open.
  func start() {
    center.delegate = self
    center.setNotificationCategories([
      UNNotificationCategory(
        identifier: Self.category, actions: [], intentIdentifiers: [],
        hiddenPreviewsBodyPlaceholder: "Open Overseer to review this update.")
    ])
    BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshTask, using: .main) { task in
      MainActor.assumeIsolated {
        self.scheduleRefresh()
        let sync = Task { task.setTaskCompleted(success: await self.sync()) }
        task.expirationHandler = { sync.cancel() }
      }
    }
    poll = Task {
      while !Task.isCancelled {
        await sync()
        try? await Task.sleep(for: Self.interval)
      }
    }
  }

  func offer() async {
    let settings = await center.notificationSettings()
    if settings.authorizationStatus == .notDetermined {
      _ = try? await center.requestAuthorization(options: [.alert, .sound])
    }
    await sync()
  }

  /// Leaves iPadOS with the latest reminders before it suspends the app.
  func background() {
    scheduleRefresh()
    var assertion = UIBackgroundTaskIdentifier.invalid
    let end: @MainActor @Sendable () -> Void = {
      UIApplication.shared.endBackgroundTask(assertion)
      assertion = .invalid
    }
    assertion = UIApplication.shared.beginBackgroundTask(expirationHandler: end)
    Task {
      await sync()
      end()
    }
  }

  /// What the owner tapped, once.
  func consume() -> [String: Any]? {
    defer { opened = nil }
    return opened
  }

  /// For an iPad that is no longer enrolled.
  func clear() {
    opened = nil
    center.removeAllPendingNotificationRequests()
    center.removeAllDeliveredNotifications()
    UserDefaults.standard.removeObject(forKey: Self.announcedKey)
  }

  private func scheduleRefresh() {
    let request = BGAppRefreshTaskRequest(identifier: Self.refreshTask)
    request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
    try? BGTaskScheduler.shared.submit(request)
  }

  @discardableResult func sync() async -> Bool {
    if let running { return await running.value }
    let task = Task { () -> Bool in
      do {
        guard let device = try Enrollment.load() else {
          clear()
          return true
        }
        try await sync(device)
        return true
      } catch let error as DeviceError where error.code == "HTTP_401" {
        // Revoked elsewhere. What iPadOS holds would otherwise still show.
        clear()
        return true
      } catch { return false }
    }
    running = task
    defer { running = nil }
    return await withTaskCancellationHandler {
      await task.value
    } onCancel: {
      task.cancel()
    }
  }

  private func sync(_ device: Enrollment) async throws {
    let status = await center.notificationSettings().authorizationStatus
    guard status == .authorized || status == .provisional else { return }
    let (data, _) = try await DeviceAPI.perform(device.request("/v1/alerts?cards=1"))
    let alerts = try JSONDecoder().decode(OwnerAlertList.self, from: data)
    let plan = OwnerAlertPlan(
      alerts, delivered: Set(await center.deliveredNotifications().map(\.request.identifier)),
      pending: Dictionary(
        await center.pendingNotificationRequests().map { ($0.identifier, $0.content.body) },
        uniquingKeysWith: { first, _ in first }),
      announced: Set(UserDefaults.standard.stringArray(forKey: Self.announcedKey) ?? []),
      now: Date(), grace: Self.grace)

    center.removeDeliveredNotifications(withIdentifiers: plan.takeDown)
    center.removePendingNotificationRequests(withIdentifiers: plan.disarm)
    var announced = plan.announced
    defer { UserDefaults.standard.set(announced.sorted(), forKey: Self.announcedKey) }
    for alert in plan.arm + plan.post {
      try await center.add(request(alert))
      announced.insert(alert.id)
    }
    var shown = plan.shown
    for alert in plan.post { shown.append(alert.receipt) }
    while !shown.isEmpty {
      var receipt = try device.request("/v1/alerts/ack")
      receipt.httpMethod = "POST"
      receipt.setValue("application/json", forHTTPHeaderField: "Content-Type")
      receipt.httpBody = try JSONEncoder().encode(["keys": Array(shown.prefix(250))])
      _ = try await DeviceAPI.perform(receipt)
      shown.removeFirst(min(250, shown.count))
    }
  }

  private func request(_ alert: OwnerAlert) -> UNNotificationRequest {
    let content = UNMutableNotificationContent()
    content.title = alert.title
    content.body = alert.body
    content.sound = .default
    content.categoryIdentifier = Self.category
    content.userInfo = alert.target
    let trigger = alert.at.map {
      UNTimeIntervalNotificationTrigger(timeInterval: max(1, $0.timeIntervalSinceNow), repeats: false)
    }
    return UNNotificationRequest(identifier: alert.id, content: content, trigger: trigger)
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions { [.banner, .list, .sound] }

  /// The async form of this method finishes off the main thread, where UIKit then stops the app.
  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    DispatchQueue.main.async {
      if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
        self.open(response.notification.request.content.userInfo)
      }
      completionHandler()
    }
  }

  private func open(_ target: [AnyHashable: Any]) {
    var opened: [String: Any] = ["action": "open"]
    if let itemId = target["itemId"] as? String { opened["itemId"] = itemId }
    if let cardId = target["cardId"] as? String, let revision = target["revision"] as? Int {
      opened["cardId"] = cardId
      opened["revision"] = revision
    }
    if let reminderId = target["reminderId"] as? String { opened["reminderId"] = reminderId }
    self.opened = opened
    onOpen?()
  }
}
