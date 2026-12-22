import Capacitor
import CoreLocation
import UIKit

/// One foreground fix at the start of a call. Never send a street or precise coordinates.
@MainActor final class CallLocality: NSObject, @MainActor CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private let geocoder = CLGeocoder()
  private var permissionCalls: [CAPPluginCall] = []
  private var reply: (([String: Any]) -> Void)?
  private var timeout: Task<Void, Never>?
  private var lookupID: UUID?
  private static let key = "shareCallLocation"
  static let changed = Notification.Name("OverseerCallLocationChanged")
  static var sharingEnabled: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }
  private var enabled: Bool { Self.sharingEnabled }
  private var allowed: Bool {
    manager.authorizationStatus == .authorizedWhenInUse
      || manager.authorizationStatus == .authorizedAlways
  }

  override init() {
    super.init()
    manager.desiredAccuracy = kCLLocationAccuracyKilometer
    manager.delegate = self
  }

  private var preferences: [String: Any] {
    let permission = manager.accuracyAuthorization == .fullAccuracy ? "precise" : "approximate"
    return ["enabled": enabled, "permission": allowed ? permission : "off"]
  }

  func configure(_ call: CAPPluginCall) {
    if let value = call.getBool("enabled") {
      UserDefaults.standard.set(value, forKey: Self.key)
      if !value { cancel() }
      NotificationCenter.default.post(name: Self.changed, object: nil)
    }
    if call.getBool("settings") == true, let url = URL(string: UIApplication.openSettingsURLString)
    {
      UIApplication.shared.open(url)
    } else if enabled && call.getBool("offer") == true
      && manager.authorizationStatus == .notDetermined
    {
      permissionCalls.append(call)
      if permissionCalls.count == 1 { manager.requestWhenInUseAuthorization() }
      return
    }
    call.resolve(preferences)
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    if !allowed { cancel() }
    NotificationCenter.default.post(name: Self.changed, object: nil)
    guard manager.authorizationStatus != .notDetermined else { return }
    for call in permissionCalls { call.resolve(preferences) }
    permissionCalls.removeAll()
  }

  func request(_ completion: @escaping ([String: Any]) -> Void) {
    cancel()
    reply = completion
    guard enabled, allowed, UIApplication.shared.applicationState == .active else {
      cancel()
      return
    }
    timeout = Task { [weak self] in
      try? await Task.sleep(for: .seconds(22))
      if !Task.isCancelled { self?.cancel() }
    }
    manager.requestLocation()
  }

  func cancel() { finish(["status": "unavailable"]) }

  private func finish(_ result: [String: Any]) {
    guard let completion = reply else { return }
    reply = nil
    lookupID = nil
    timeout?.cancel()
    timeout = nil
    manager.stopUpdatingLocation()
    geocoder.cancelGeocode()
    completion(result)
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) { cancel() }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard reply != nil, lookupID == nil else { return }
    // Core Location can return a reduced-accuracy fix up to 20 minutes old.
    let maxAge: TimeInterval = manager.accuracyAuthorization == .fullAccuracy ? 300 : 1_800
    guard let fix = locations.last, fix.horizontalAccuracy >= 0,
      abs(fix.timestamp.timeIntervalSinceNow) <= maxAge, enabled, allowed
    else {
      cancel()
      return
    }
    let id = UUID()
    lookupID = id
    Task {
      let place = try? await geocoder.reverseGeocodeLocation(fix).first
      guard lookupID == id else { return }
      guard enabled, allowed, UIApplication.shared.applicationState != .background,
        let city = place?.locality ?? place?.subAdministrativeArea, !city.isEmpty
      else {
        cancel()
        return
      }
      let locality = [city, place?.administrativeArea, place?.country].compactMap { $0 }.joined(
        separator: ", ")
      let center = fix.coordinate
      finish([
        "status": "local_context", "locality": locality,
        "observedAt": ISO8601DateFormatter().string(from: fix.timestamp),
        "weatherCenter": [
          "latitude": (center.latitude * 10).rounded() / 10,
          "longitude": (center.longitude * 10).rounded() / 10,
        ],
      ])
    }
  }
}
