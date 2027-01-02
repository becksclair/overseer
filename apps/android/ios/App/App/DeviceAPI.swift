import Capacitor
import Foundation

struct DeviceError: Error {
  let message: String
  let code: String
  init(_ message: String, _ code: String = "UNAVAILABLE") {
    self.message = message
    self.code = code
  }
}

extension CAPPluginCall {
  func fail(_ error: Error) {
    if let failure = error as? DeviceError {
      reject(failure.message, failure.code)
    } else {
      reject("Could not reach Overseer. Check your connection and Tailscale.")
    }
  }

  func required(_ key: String) throws -> String {
    guard let value = getString(key), !value.isEmpty else { throw DeviceError("Missing " + key) }
    return value
  }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

enum DeviceAPI {
  private static let sceneTimeout: TimeInterval = 180
  static let session = makeSession(timeout: 30)
  private static let sceneSession = makeSession(timeout: sceneTimeout)

  private static func makeSession(timeout: TimeInterval) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.timeoutIntervalForRequest = timeout
    return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  }

  static func perform(_ request: URLRequest, operation: String? = nil) async throws -> (
    Data, HTTPURLResponse
  ) {
    let client = operation == "requestScene" ? sceneSession : session
    let (data, response) = try await client.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw DeviceError("Invalid service response")
    }
    if operation == "memoryCheck", http.statusCode == 502 || http.statusCode == 503 {
      return (data, http)
    }
    if http.statusCode == 409
      && (operation == "replaceSessionPlan" || operation == "patchSessionPlanItem" || operation == "objectives")
    {
      return (data, http)
    }
    guard (200..<300).contains(http.statusCode) else {
      if operation == "resumeReminder", http.statusCode == 400,
        let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let error = body["error"] as? [String: Any],
        let message = error["message"] as? String, message.hasPrefix("dueAt has passed")
      {
        throw DeviceError("This reminder has expired", "REMINDER_EXPIRED")
      }
      throw DeviceError("Overseer returned HTTP \(http.statusCode)", "HTTP_\(http.statusCode)")
    }
    return (data, http)
  }

  static func component(_ value: String) throws -> String {
    guard !value.isEmpty, value != ".", value != "..",
      let encoded = value.addingPercentEncoding(
        withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.~")))
    else { throw DeviceError("Invalid path component") }
    return encoded
  }

  static func asset(_ device: Enrollment, sessionId: String, id: String) throws -> URLRequest {
    try device.request("/v1/sessions/\(component(sessionId))/assets/\(component(id))")
  }

  static func request(_ device: Enrollment, _ call: CAPPluginCall) throws -> URLRequest {
    func key(_ field: String) throws -> String { try component(call.required(field)) }
    func thread() throws -> String { try "/v1/sessions/" + key("sessionId") }
    var method = "GET"
    var body = call.options as? [String: Any] ?? [:]
    let path: String
    switch call.methodName {
    case "requestScene":
      path = "/v1/plugins/apparition/scene"
      method = "POST"
    case "getConversationPage":
      let before = try call.getString("before").map { "&before=" + (try component($0)) } ?? ""
      path = "/v1/conversation?limit=\(call.getInt("limit") ?? 40)" + before
    case "getConversationUpdates":
      path = try "/v1/conversation/updates?after=" + key("after")
    case "getSessionCatalogStatus": path = "/v1/sessions/status"
    case "getSessionCatalogPage":
      let cursor = try call.getString("cursor").map { "&cursor=" + (try component($0)) } ?? ""
      path = "/v1/sessions?view=library&limit=\(call.getInt("limit") ?? 30)" + cursor
    case "getSessionCatalogItem": path = try thread() + "?view=library"
    case "previewHistoryDeletion":
      path = "/v1/history/deletion-previews"
      method = "POST"
    case "retryHistoryDeletion":
      path = try "/v1/history/deletion-operations/" + key("deletionOperationId") + "/retry"
      method = "POST"
      body = [:]
    case "objectives":
      let action = try call.required("action")
      if action == "list" {
        path = "/v1/objectives"
        break
      }
      let id = try call.required("id")
      guard id.range(of: "[^a-zA-Z0-9_-]", options: .regularExpression) == nil,
        ["read", "pause", "end", "update"].contains(action)
      else { throw DeviceError("Invalid objective request") }
      path = "/v1/objectives/" + id + (action == "pause" || action == "end" ? "/" + action : "")
      if action != "read" {
        guard let changes = body["body"] as? [String: Any] else { throw DeviceError("Missing changes") }
        body = changes
        method = action == "update" ? "PATCH" : "POST"
      }
    case "getSessionPlan":
      path = try thread() + "/plan"
    case "replaceSessionPlan":
      path = try thread() + "/plan"
      method = "PUT"
      body.removeValue(forKey: "sessionId")
    case "patchSessionPlanItem":
      path = try thread() + "/plan/items/" + (try component(try call.required("itemId")))
      method = "PATCH"
      body.removeValue(forKey: "sessionId")
      body.removeValue(forKey: "itemId")
    case "getSettingsCapabilities":
      var query: [String] = []
      if let search = call.getString("search"), !search.isEmpty {
        query.append(try "search=" + component(search))
      }
      if call.getBool("includeFavorites") == true { query.append("includeFavorites=1") }
      if call.getBool("includeBrain") == true {
        query.append("includeBrain=1&brainChoices=1&chatChoices=1")
      }
      path = "/v1/settings/capabilities" + (query.isEmpty ? "" : "?" + query.joined(separator: "&"))
    case "getDefaultSettings", "patchDefaultSettings":
      path = "/v1/settings/defaults?chatChoices=1"
      if call.methodName == "patchDefaultSettings" { method = "PATCH" }
    case "transcribeDictation":
      guard let seconds = call.getDouble("seconds"),
        let audio = Data(base64Encoded: try call.required("base64"))
      else { throw DeviceError("Invalid dictation") }
      var request = try device.request("/v1/dictation?seconds=\(seconds)")
      request.setValue(try call.required("type"), forHTTPHeaderField: "Content-Type")
      request.httpMethod = "POST"
      request.httpBody = audio
      request.timeoutInterval = 120
      return request
    case "previewVoice":
      path = "/v1/settings/voice-preview"
      method = "POST"
      body = [
        "provider": try call.required("provider"),
        "personaId": try call.required("personaId"),
        "voice": try call.required("voice"),
      ]
    case "memoryCheck":
      path = "/v1/settings/memory-check"
      if call.getString("requestId") != nil { method = "POST" }
    case "getLearnedSkills", "changeLearnedSkill":
      path = "/v1/settings/learned-skills"
      if call.methodName == "changeLearnedSkill" { method = "PUT" }
    case "getOwnWriting", "putOwnWriting":
      path = "/v1/settings/own-writing"
      if call.methodName == "putOwnWriting" { method = "PUT" }
    case "getStandingInstructions", "changeStandingInstruction":
      path = "/v1/settings/standing-instructions?sources=1"
      if call.methodName == "changeStandingInstruction" { method = "PUT" }
    case "getWorkerProfiles", "putWorkerProfiles":
      path = "/v1/settings/worker-profiles"
      if call.methodName == "putWorkerProfiles" { method = "PUT" }
    case "getPictures", "putPictures":
      path = "/v1/settings/pictures"
      if call.methodName == "putPictures" { method = "PUT" }
    case "getPhoneLineSettings", "putPhoneLineSettings":
      path = "/v1/settings/phone-line"
      if call.methodName == "putPhoneLineSettings" { method = "PUT" }
    case "listPlugins": path = "/v1/plugins"
    case "listPluginEvents": path = "/v1/plugins/events"
    case "refreshPluginEvents":
      path = "/v1/plugins/events/refresh"
      method = "POST"
      body = call.options as? [String: Any] ?? [:]
    case "updatePluginEventSubscription":
      let id = try call.required("id")
      guard id != ".", id != "..",
        id.range(of: "\\A[A-Za-z0-9._-]{1,128}\\z", options: .regularExpression) != nil
      else {
        throw DeviceError("Invalid subscription ID")
      }
      path = "/v1/plugins/events/subscriptions/" + (try component(id))
      method = "PATCH"
      body.removeValue(forKey: "id")
    case "unsubscribePluginEvent":
      let id = try call.required("id")
      guard id != ".", id != "..",
        id.range(of: "\\A[A-Za-z0-9._-]{1,128}\\z", options: .regularExpression) != nil
      else {
        throw DeviceError("Invalid subscription ID")
      }
      path = "/v1/plugins/events/subscriptions/" + (try component(id))
      method = "DELETE"
      body = [:]
    case "getUsage":
      if call.getString("sessionId") != nil || call.getString("callId") != nil {
        path = try thread() + "/usage?callId=" + key("callId")
      } else if let month = call.getString("month"), !month.isEmpty {
        guard month.range(of: "\\A\\d{4}-(0[1-9]|1[0-2])\\z", options: .regularExpression) != nil
        else {
          throw DeviceError("Invalid usage month")
        }
        path = "/v1/usage?month=" + (try component(month))
      } else {
        path = "/v1/usage"
      }
    case "installPlugin":
      path = "/v1/plugins/install"
      method = "POST"
    case "uninstallPlugin":
      path = "/v1/plugins/uninstall"
      method = "POST"
    case "setPluginEnabled":
      path = "/v1/plugins/enable"
      method = "POST"
    case "setPluginPermission":
      path = "/v1/plugins/permission"
      method = "POST"
    case "startPluginOAuth":
      path = "/v1/plugins/oauth/start"
      method = "POST"
    case "disconnectPluginOAuth":
      path = "/v1/plugins/oauth/disconnect"
      method = "POST"
    case "upsertPluginMarketplace":
      path = "/v1/plugins/marketplaces"
      method = "POST"
    case "removePluginMarketplace":
      let id = try call.required("id")
      guard id.range(of: "\\A[a-z0-9]+(?:[._-][a-z0-9]+)*\\z", options: .regularExpression) != nil
      else {
        throw DeviceError("Invalid marketplace ID")
      }
      path = "/v1/plugins/marketplaces/" + (try component(id))
      method = "DELETE"
      body = [:]
    case "refreshPluginMarketplace":
      let id = try call.required("id")
      guard id.range(of: "\\A[a-z0-9]+(?:[._-][a-z0-9]+)*\\z", options: .regularExpression) != nil
      else {
        throw DeviceError("Invalid marketplace ID")
      }
      path = "/v1/plugins/marketplaces/" + (try component(id)) + "/refresh"
      method = "POST"
      body = [:]
    case "getReminders": path = "/v1/reminders"
    case "ackReminderItem":
      path = try "/v1/reminder-items/" + key("itemId") + "/ack"
      method = "POST"
      body = [:]
    case "resumeReminder":
      guard let revision = call.getInt("revision"), revision > 0 else {
        throw DeviceError("Invalid reminder")
      }
      path = try "/v1/reminders/" + key("reminderId")
      method = "PATCH"
      body = ["revision": revision, "enabled": true]
    case "createOpenAiCall", "endOpenAiCall":
      path = "/v1/openai/calls"
      method = call.methodName == "createOpenAiCall" ? "POST" : "DELETE"
    case "reportCallLatency":
      let surface = call.getString("surface") ?? "ios"
      guard surface != "desktop",
        let recordedAt = call.getString("recordedAt"), !recordedAt.isEmpty
      else {
        throw DeviceError("Invalid call connect latency sample", "INVALID_ARGUMENT")
      }
      path = "/v1/telemetry/call-latency"
      method = "POST"
      body["surface"] = surface
    case "uploadChatAttachment":
      var request = try device.request(thread() + "/attachments")
      guard let epoch = call.getInt("connectionEpoch"),
        let data = try Data(base64Encoded: call.required("base64")),
        data.count <= 10 * 1024 * 1024
      else { throw DeviceError("Invalid attachment") }
      request.setValue(try key("filename"), forHTTPHeaderField: "X-Filename-Encoded")
      request.setValue(String(epoch), forHTTPHeaderField: "X-Connection-Epoch")
      request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
      request.httpMethod = "POST"
      request.httpBody = data
      return request
    default: throw DeviceError("Unsupported device operation")
    }
    var request = try device.request(path)
    request.httpMethod = method
    if call.methodName == "requestScene" { request.timeoutInterval = sceneTimeout }
    if call.methodName == "previewVoice" { request.timeoutInterval = 20 }
    if method != "GET" {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    return request
  }
}
