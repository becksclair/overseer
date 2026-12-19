import AVFoundation
import Capacitor
import UIKit
import WebKit

final class OverseerViewController: CAPBridgeViewController {
  private let audio = CallAudio()
  private let media = VoicePeer()
  private let device = DevicePlugin()
  private let liveCamera = LiveCameraPlugin()

  override func capacitorDidLoad() {
    // Capacitor installs its handler on all frames. Chat artifacts run in child frames.
    if let webView {
      if #available(iOS 26.0, *) {
        webView.scrollView.topEdgeEffect.isHidden = true
      }
      let controller = webView.configuration.userContentController
      controller.removeScriptMessageHandler(forName: "bridge")
      if let handler = webView.navigationDelegate as? WKScriptMessageHandler,
        let origin = bridge?.config.localURL
      {
        controller.add(AppMessages(handler, origin), name: "bridge")
      }
    }
    bridge?.registerPluginInstance(device)
    bridge?.registerPluginInstance(audio)
    bridge?.registerPluginInstance(media)
    bridge?.registerPluginInstance(liveCamera)
    device.audio = audio
    media.audio = audio
    liveCamera.audio = audio
    audio.onCallEnded = { [weak self] in
      Task { @MainActor in self?.liveCamera.stopFromSystem("call_ended") }
    }
  }

  override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration)
    -> WKWebViewConfiguration
  {
    let config = super.webViewConfiguration(for: instanceConfiguration)
    config.setURLSchemeHandler(Assets(), forURLScheme: "overseer-asset")
    return config
  }

  func resignActive() {
    liveCamera.resignActive()
  }

  func background() {
    liveCamera.stopFromSystem("backgrounded")
    device.foreground = false
    device.locality.cancel()
    if audio.id == nil {
      media.closePrewarmedIfIdle()
      device.suspend()
    }
  }

  func foreground() {
    device.foreground = true
    device.notifyListeners("foregroundReady", data: ["resuming": audio.id != nil])
  }
}

private final class AppMessages: NSObject, WKScriptMessageHandler {
  private weak var handler: WKScriptMessageHandler?
  private let origin: URL

  init(_ handler: WKScriptMessageHandler, _ origin: URL) {
    self.handler = handler
    self.origin = origin
  }

  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
      url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port
    else { return }
    handler?.userContentController(controller, didReceive: message)
  }
}

/// Asset URLs are separate from the app origin. No bearer token enters the document.
private final class Assets: NSObject, WKURLSchemeHandler {
  private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let key = ObjectIdentifier(task)
    tasks[key] = Task { @MainActor in
      defer { tasks[key] = nil }
      do {
        guard let device = try Enrollment.load(), let url = task.request.url,
          url.host == "chat", url.pathComponents.count == 3
        else { throw URLError(.badURL) }
        let request = try DeviceAPI.asset(
          device, sessionId: url.pathComponents[1], id: url.pathComponents[2])
        let (data, response) = try await DeviceAPI.perform(request)
        guard !Task.isCancelled else { return }
        guard let type = response.value(forHTTPHeaderField: "Content-Type") else {
          throw URLError(.badServerResponse)
        }
        var headers = [
          "Content-Type": type, "Content-Length": String(data.count),
          "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        ]
        if let policy = response.value(forHTTPHeaderField: "Content-Security-Policy"),
          !policy.isEmpty
        {
          headers["Content-Security-Policy"] = policy
        } else if response.mimeType == "text/html" {
          throw URLError(.badServerResponse)
        }
        guard
          let asset = HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: nil, headerFields: headers)
        else { throw URLError(.badServerResponse) }
        task.didReceive(asset)
        task.didReceive(data)
        task.didFinish()
      } catch {
        if !Task.isCancelled { task.didFailWithError(URLError(.cannotLoadFromNetwork)) }
      }
    }
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
    tasks.removeValue(forKey: ObjectIdentifier(task))?.cancel()
  }
}

func methods(_ names: [String]) -> [CAPPluginMethod] {
  names.map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
}

@objc(DevicePlugin)
final class DevicePlugin: CAPPlugin, CAPBridgedPlugin {
  let identifier = "DevicePlugin"
  let jsName = "SecureCredential"
  let pluginMethods = methods([
    "status", "callLocation", "scanEnrollment", "revoke", "checkPermissions", "requestPermissions",
    "connectControl", "sendControl", "disconnectControl", "saveChatAsset",
    "getSessionCatalogStatus", "getSessionCatalogPage", "getSessionCatalogItem",
    "previewHistoryDeletion", "retryHistoryDeletion", "getOperatorModel", "setOperatorModel",
    "getSessionPlan", "replaceSessionPlan", "patchSessionPlanItem",
    "getSettingsCapabilities", "getDefaultSettings", "patchDefaultSettings",
    "getPhoneLineSettings", "putPhoneLineSettings", "getReminders",
    "ackReminderItem", "resumeReminder", "createOpenAiCall", "endOpenAiCall",
    "warmOpenAiConnection", "activateOpenAiConnection", "revokeOpenAiConnection",
    "reportCallLatency", "getCameraOwnerProfile", "getCameraOwnerModel",
    "createGeminiEphemeralToken", "uploadChatAttachment",
    "listPlugins", "listPluginEvents", "refreshPluginEvents", "updatePluginEventSubscription",
    "unsubscribePluginEvent", "installPlugin", "uninstallPlugin", "setPluginEnabled",
    "setPluginPermission", "startPluginOAuth", "disconnectPluginOAuth", "upsertPluginMarketplace",
    "removePluginMarketplace", "refreshPluginMarketplace", "openExternalUrl", "getUsage",
  ])
  weak var audio: CallAudio?
  @MainActor var foreground = true
  @MainActor let locality = CallLocality()

  @objc func callLocation(_ call: CAPPluginCall) {
    Task { @MainActor in locality.configure(call) }
  }

  @MainActor private var control: Control?
  @MainActor private let scanner = PairingScanner()

  @MainActor func suspend() {
    control?.close()
    control = nil
    notifyListeners("foregroundLost", data: [:])
  }

  @objc func status(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        let device = try Enrollment.load()
        call.resolve(
          device?.status ?? ["enrolled": false, "appVersion": Enrollment.currentAppVersion])
      } catch { call.fail(error) }
    }
  }

  @objc func scanEnrollment(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let parent = bridge?.viewController else { throw DeviceError("Camera unavailable") }
        try await scanner.show(from: parent) { value in
          guard let value else {
            call.reject("Cancelled", "CANCELLED")
            return
          }
          Task {
            do { call.resolve(try await Enrollment.pair(Data(value.utf8)).status) } catch {
              call.fail(error)
            }
          }
        }
      } catch { call.fail(error) }
    }
  }

  @objc func revoke(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        if let device = try Enrollment.load() {
          var request = try device.request("/v1/android/devices/self")
          request.httpMethod = "DELETE"
          do { _ = try await DeviceAPI.perform(request) } catch let error as DeviceError
            where error.code == "HTTP_401"
          {}
          control?.close()
          control = nil
          try Enrollment.remove()
        }
        call.resolve(["revoked": true])
      } catch { call.fail(error) }
    }
  }

  @objc override func checkPermissions(_ call: CAPPluginCall) {
    let permission = AVAudioApplication.shared.recordPermission
    call.resolve([
      "microphone": permission == .granted ? "granted" : permission == .denied ? "denied" : "prompt"
    ])
  }

  @objc override func requestPermissions(_ call: CAPPluginCall) {
    AVAudioApplication.requestRecordPermission { allowed in
      call.resolve(["microphone": allowed ? "granted" : "denied"])
    }
  }

  @objc func connectControl(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let device = try Enrollment.load() else {
          throw DeviceError("Enroll this iPad first")
        }
        let next = try Control(self, device, call)
        control?.close()
        control = next
        try next.start(call.required("mode"))
        call.resolve(["state": "connecting"])
      } catch { call.fail(error) }
    }
  }

  @objc func disconnectControl(_ call: CAPPluginCall) {
    Task { @MainActor in
      if call.getBool("afterVoice") == true, foreground, control?.releaseVoice() == true {
        call.resolve(["closed": false])
        return
      }
      control?.close()
      control = nil
      call.resolve(["closed": true])
    }
  }

  @objc func sendControl(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let control else { throw DeviceError("No control session") }
        try await control.send(call.required("message"))
        call.resolve(["sent": true])
      } catch { call.fail(error) }
    }
  }

  @objc func saveChatAsset(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let device = try Enrollment.load(), let parent = bridge?.viewController else {
          throw DeviceError("No enrolled device")
        }
        let request = try DeviceAPI.asset(
          device, sessionId: call.required("sessionId"), id: call.required("assetId"))
        let (data, _) = try await DeviceAPI.perform(request)
        let name = (try call.required("filename") as NSString).lastPathComponent
        guard !["", "/", ".", ".."].contains(name) else { throw DeviceError("Invalid filename") }
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let file = folder.appending(path: name)
        try data.write(to: file)
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = parent.view
        sheet.popoverPresentationController?.sourceRect = CGRect(
          origin: parent.view.center, size: .zero)
        sheet.completionWithItemsHandler = { _, _, _, _ in
          try? FileManager.default.removeItem(at: folder)
        }
        parent.present(sheet, animated: true)
        call.resolve()
      } catch { call.fail(error) }
    }
  }

  private func execute(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let device = try Enrollment.load() else {
          throw DeviceError("Enroll this iPad first")
        }
        if call.methodName == "warmOpenAiConnection", !foreground {
          throw DeviceError("Open Overseer to prepare voice")
        }
        if [
          "createOpenAiCall", "activateOpenAiConnection", "createGeminiEphemeralToken",
          "uploadChatAttachment",
        ].contains(call.methodName),
          control?.owns(call) != true
        {
          throw DeviceError("Control session changed")
        }
        if ["createOpenAiCall", "activateOpenAiConnection"].contains(call.methodName),
          audio?.id != call.getString("voiceCallId")
        {
          throw DeviceError("Voice call ended")
        }
        let request = try DeviceAPI.request(device, call)
        let (data, _) = try await DeviceAPI.perform(request, operation: call.methodName)
        if data.isEmpty {
          call.resolve()
          return
        }
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
          throw DeviceError("Unexpected response from Overseer")
        }
        call.resolve(value)
      } catch { call.fail(error) }
    }
  }

  @objc func getSessionCatalogStatus(_ call: CAPPluginCall) { execute(call) }
  @objc func getSessionCatalogPage(_ call: CAPPluginCall) { execute(call) }
  @objc func getSessionCatalogItem(_ call: CAPPluginCall) { execute(call) }
  @objc func previewHistoryDeletion(_ call: CAPPluginCall) { execute(call) }
  @objc func retryHistoryDeletion(_ call: CAPPluginCall) { execute(call) }
  @objc func getOperatorModel(_ call: CAPPluginCall) { execute(call) }
  @objc func setOperatorModel(_ call: CAPPluginCall) { execute(call) }
  @objc func getSessionPlan(_ call: CAPPluginCall) { execute(call) }
  @objc func replaceSessionPlan(_ call: CAPPluginCall) { execute(call) }
  @objc func patchSessionPlanItem(_ call: CAPPluginCall) { execute(call) }
  @objc func getSettingsCapabilities(_ call: CAPPluginCall) { execute(call) }
  @objc func getDefaultSettings(_ call: CAPPluginCall) { execute(call) }
  @objc func patchDefaultSettings(_ call: CAPPluginCall) { execute(call) }
  @objc func getPhoneLineSettings(_ call: CAPPluginCall) { execute(call) }
  @objc func putPhoneLineSettings(_ call: CAPPluginCall) { execute(call) }
  @objc func getReminders(_ call: CAPPluginCall) { execute(call) }
  @objc func ackReminderItem(_ call: CAPPluginCall) { execute(call) }
  @objc func resumeReminder(_ call: CAPPluginCall) { execute(call) }
  @objc func createOpenAiCall(_ call: CAPPluginCall) { execute(call) }
  @objc func endOpenAiCall(_ call: CAPPluginCall) { execute(call) }
  @objc func warmOpenAiConnection(_ call: CAPPluginCall) { execute(call) }
  @objc func activateOpenAiConnection(_ call: CAPPluginCall) { execute(call) }
  @objc func revokeOpenAiConnection(_ call: CAPPluginCall) { execute(call) }
  @objc func reportCallLatency(_ call: CAPPluginCall) { execute(call) }

  @objc func getCameraOwnerProfile(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let device = try Enrollment.load() else {
          call.resolve([
            "status": 401,
            "enrolled": false,
            "profile": NSNull(),
            "revision": NSNull(),
            "revoked": true,
          ])
          return
        }
        var request = try device.request("/v1/camera/owner-profile")
        request.httpMethod = "GET"
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (data, response) = try await DeviceAPI.session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
          throw DeviceError("Invalid service response")
        }
        let code = http.statusCode
        if code == 401 || code == 403 {
          call.resolve([
            "status": code,
            "enrolled": false,
            "profile": NSNull(),
            "revision": NSNull(),
            "revoked": true,
          ])
          return
        }
        if code == 404 || code == 501 {
          call.resolve([
            "status": code,
            "enrolled": false,
            "profile": NSNull(),
            "revision": NSNull(),
          ])
          return
        }
        guard (200..<300).contains(code) else {
          throw DeviceError("Overseer returned HTTP \(code)", "HTTP_\(code)")
        }
        guard data.count <= 256 * 1024 else {
          throw DeviceError("Response too large")
        }
        var parsed: [String: Any] =
          data.isEmpty
          ? [:]
          : ((try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
        parsed["status"] = code
        call.resolve(parsed)
      } catch { call.fail(error) }
    }
  }

  @objc func getCameraOwnerModel(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        guard let device = try Enrollment.load() else {
          call.resolve([
            "status": 401,
            "available": false,
            "revoked": true,
          ])
          return
        }
        var request = try device.request("/v1/camera/owner-model")
        request.httpMethod = "GET"
        request.timeoutInterval = 120
        var sentEtag: String?
        if let rawEtag = call.getString("etag") {
          let trimmed = rawEtag.trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty, trimmed.count <= 256,
            trimmed.unicodeScalars.allSatisfy({ $0.value > 0x1f && $0.value != 0x7f })
          {
            request.setValue(trimmed, forHTTPHeaderField: "If-None-Match")
            sentEtag = trimmed
          }
        }
        let (data, response) = try await DeviceAPI.session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
          throw DeviceError("Invalid service response")
        }
        let code = http.statusCode
        let etag = http.value(forHTTPHeaderField: "ETag")
        let modelName = http.value(forHTTPHeaderField: "X-Overseer-Model-Name")
        if code == 304 {
          var out: [String: Any] = ["status": 304, "notModified": true]
          if let etag, !etag.isEmpty {
            out["etag"] = etag
          } else if let sentEtag {
            out["etag"] = sentEtag
          }
          if let modelName, !modelName.isEmpty { out["modelName"] = modelName }
          call.resolve(out)
          return
        }
        if code == 401 || code == 403 {
          call.resolve([
            "status": code,
            "available": false,
            "revoked": true,
          ])
          return
        }
        if code == 404 || code == 501 {
          call.resolve([
            "status": code,
            "available": false,
            "reason": "owner_model_missing",
          ])
          return
        }
        guard (200..<300).contains(code) else {
          throw DeviceError("Overseer returned HTTP \(code)", "HTTP_\(code)")
        }
        guard data.count <= 64 * 1024 * 1024 else {
          throw DeviceError("Owner model response too large")
        }
        var out: [String: Any] = [
          "status": code,
          "available": true,
          "base64": await Task.detached(priority: .utility) { data.base64EncodedString() }.value,
        ]
        if let etag, !etag.isEmpty { out["etag"] = etag }
        if let modelName, !modelName.isEmpty { out["modelName"] = modelName }
        call.resolve(out)
      } catch { call.fail(error) }
    }
  }
  @objc func createGeminiEphemeralToken(_ call: CAPPluginCall) { execute(call) }
  @objc func uploadChatAttachment(_ call: CAPPluginCall) { execute(call) }
  @objc func listPlugins(_ call: CAPPluginCall) { execute(call) }
  @objc func listPluginEvents(_ call: CAPPluginCall) { execute(call) }
  @objc func refreshPluginEvents(_ call: CAPPluginCall) { execute(call) }
  @objc func updatePluginEventSubscription(_ call: CAPPluginCall) { execute(call) }
  @objc func unsubscribePluginEvent(_ call: CAPPluginCall) { execute(call) }
  @objc func installPlugin(_ call: CAPPluginCall) { execute(call) }
  @objc func uninstallPlugin(_ call: CAPPluginCall) { execute(call) }
  @objc func setPluginEnabled(_ call: CAPPluginCall) { execute(call) }
  @objc func setPluginPermission(_ call: CAPPluginCall) { execute(call) }
  @objc func startPluginOAuth(_ call: CAPPluginCall) { execute(call) }
  @objc func disconnectPluginOAuth(_ call: CAPPluginCall) { execute(call) }
  @objc func upsertPluginMarketplace(_ call: CAPPluginCall) { execute(call) }
  @objc func removePluginMarketplace(_ call: CAPPluginCall) { execute(call) }
  @objc func refreshPluginMarketplace(_ call: CAPPluginCall) { execute(call) }
  @objc func getUsage(_ call: CAPPluginCall) { execute(call) }

  @objc func openExternalUrl(_ call: CAPPluginCall) {
    Task { @MainActor in
      do {
        let rawUrl = try call.required("url")
        guard rawUrl.count <= 4096,
          rawUrl.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value != 0x7f }),
          let components = URLComponents(string: rawUrl),
          components.scheme?.lowercased() == "https",
          let host = components.host, !host.isEmpty,
          components.percentEncodedUser == nil, components.percentEncodedPassword == nil,
          let url = components.url
        else {
          throw DeviceError("Refused unsafe OAuth authorization URL.", "INVALID_ARGUMENT")
        }
        let opened = await UIApplication.shared.open(url)
        guard opened else {
          throw DeviceError("Could not open sign-in URL in browser.", "UNAVAILABLE")
        }
        call.resolve()
      } catch { call.fail(error) }
    }
  }
}
