import AVFoundation
import Capacitor
import Security
import UIKit
import VisionKit

struct Enrollment: Codable {
  let origin: URL
  let displayName: String
  let deviceId: String
  private let credential: String

  private static let key: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "com.heliasar.overseer",
    kSecAttrAccount as String: "device",
  ]

  static var currentAppVersion: String {
    if let raw = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { return trimmed }
    }
    return "dev"
  }

  var status: [String: Any] {
    [
      "enrolled": true,
      "deviceId": deviceId,
      "displayName": displayName,
      "origin": origin.absoluteString,
      "appVersion": Self.currentAppVersion,
    ]
  }

  static func load() throws -> Enrollment? {
    var query = key
    query[kSecReturnData as String] = true
    var item: CFTypeRef?
    let result = SecItemCopyMatching(query as CFDictionary, &item)
    if result == errSecItemNotFound { return nil }
    guard result == errSecSuccess, let data = item as? Data else {
      throw DeviceError("Keychain unavailable")
    }
    return try JSONDecoder().decode(Self.self, from: data)
  }

  static func remove() throws {
    let result = SecItemDelete(key as CFDictionary)
    guard result == errSecSuccess || result == errSecItemNotFound else {
      throw DeviceError("Could not remove enrollment")
    }
  }

  func request(_ path: String, socket: Bool = false) throws -> URLRequest {
    guard path.hasPrefix("/v1/"), let resolved = URL(string: path, relativeTo: origin)?.absoluteURL,
      var endpoint = URLComponents(url: resolved, resolvingAgainstBaseURL: true),
      endpoint.host == origin.host
    else { throw DeviceError("Invalid service address") }
    if socket { endpoint.scheme = "wss" }
    guard let url = endpoint.url else { throw DeviceError("Invalid service address") }
    var request = URLRequest(url: url)
    request.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
    // The daemon scopes every enrolled mobile device under this existing wire identifier.
    request.setValue("android:" + deviceId, forHTTPHeaderField: "X-Client-Id")
    return request
  }

  private struct Code: Decodable {
    let version: Int
    let origin, displayName, ticket, expiresAt: String
  }

  @MainActor static func pair(_ data: Data) async throws -> Enrollment {
    let code = try JSONDecoder().decode(Code.self, from: data)
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard code.version == 1, (32...256).contains(code.ticket.count),
      (1...80).contains(code.displayName.count),
      let expiry = formatter.date(from: code.expiresAt)
        ?? ISO8601DateFormatter().date(from: code.expiresAt),
      expiry > Date(), let url = URL(string: code.origin), url.scheme == "https",
      url.host?.isEmpty == false, url.user == nil, url.password == nil, url.path == "/",
      url.query == nil, url.fragment == nil, try load() == nil
    else { throw DeviceError("Scan a fresh Overseer enrollment code") }

    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
      throw DeviceError("Could not create device key")
    }
    let secret = Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    let device = Self(
      origin: url, displayName: code.displayName, deviceId: UUID().uuidString.lowercased(),
      credential: secret)
    var record = key
    record[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    record[kSecValueData as String] = try JSONEncoder().encode(device)
    UserDefaults.standard.removeObject(forKey: CallCalendar.key)
    guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else {
      throw DeviceError("Could not store enrollment")
    }
    do {
      var request = URLRequest(url: url.appending(path: "v1/android/enroll"))
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "ticket": code.ticket, "deviceId": device.deviceId, "displayName": device.displayName,
        "credential": secret, "canCall": false,
      ])
      _ = try await DeviceAPI.perform(request)
    } catch {
      // A dropped response can follow a successful single-use exchange.
      do { _ = try await DeviceAPI.perform(device.request("/v1/android/devices/self")) } catch {
        try remove()
        throw DeviceError("Enrollment failed. Check Tailscale and scan a fresh code.")
      }
    }
    return device
  }
}

@MainActor final class PairingScanner: NSObject, DataScannerViewControllerDelegate {
  private var completion: ((String?) -> Void)?
  private weak var scanner: DataScannerViewController?

  func show(from parent: UIViewController, completion: @escaping (String?) -> Void) async throws {
    guard await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isSupported,
      DataScannerViewController.isAvailable, parent.presentedViewController == nil
    else { throw DeviceError("Allow camera access to scan the enrollment code") }
    let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
    scanner.delegate = self
    scanner.navigationItem.title = "Scan Overseer code"
    scanner.navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.finish(nil) })
    let navigation = UINavigationController(rootViewController: scanner)
    navigation.isModalInPresentation = true
    self.completion = completion
    self.scanner = scanner
    parent.present(navigation, animated: true) {
      do { try scanner.startScanning() } catch { self.finish(nil) }
    }
  }

  private func finish(_ value: String?) {
    guard let completion else { return }
    self.completion = nil
    scanner?.stopScanning()
    scanner?.navigationController?.dismiss(animated: true)
    completion(value)
  }

  func dataScanner(
    _ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
    allItems: [RecognizedItem]
  ) {
    for case .barcode(let barcode) in addedItems {
      if let text = barcode.payloadStringValue {
        finish(text)
        return
      }
    }
  }

  func dataScanner(
    _ dataScanner: DataScannerViewController,
    becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable
  ) {
    finish(nil)
  }
}
