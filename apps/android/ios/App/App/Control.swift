import Capacitor
import Foundation

/// A control connection belongs to exactly one selected thread.
@MainActor final class Control {
  private static let commands: Set<String> = [
    "ClientAck", "TaskSteer", "TaskCancel", "ApprovalRespond", "DraftRespond", "DraftEdit",
    "QuestionRespond",
    "SessionRelease", "SessionReset", "HistoryDeleteSession", "HistoryDeleteAll",
    "analysis-mode.set", "analysis-mode.select", "analysis-mode.action",
    "btw.ask", "btw.cancel", "approval.file.request", "session.call.brief",
    "conversation.seen", "conversation.answer", "conversation.attention", "scene.here",
    "client.delivery.read", "client.delivery.ack", "client.late_outcome.retrieve",
    "client.command.lookup",
    "client.live_video.stats", "phone_inbox.request",
    "phone_line.active_call.get", "phone_line.active_call.whisper",
    "phone_line.active_call.hangup", "phone_line.active_call.take_over",
  ]

  private weak var plugin: DevicePlugin?
  private var socket: URLSessionWebSocketTask?
  private var runner: Task<Void, Never>?
  private let request: URLRequest
  private let sessionId: String
  private let provider: String
  private var callId: String?
  private let name: String
  /// Only looks after something in this thread, so that it does not become the one to go on with.
  private let isVisit: Bool
  private var cursor: Int
  private var epoch = 0
  private var established = false
  private var ready = false
  private var receivedSession = false
  private var calendarRequested = false
  private var calendar: CallCalendarWatch?
  private var calendarSelection: NSObjectProtocol?
  private var refused = false

  init(_ plugin: DevicePlugin, _ device: Enrollment, _ call: CAPPluginCall) throws {
    self.plugin = plugin
    sessionId = try call.required("sessionId")
    provider = try call.required("provider")
    callId = call.getString("voiceCallId")
    name = device.displayName
    isVisit = call.getBool("visit") ?? false
    cursor = call.getInt("afterSequence") ?? 0
    guard provider == "openai", cursor >= 0 else {
      throw DeviceError("Invalid control session")
    }
    var request = try device.request("/v1/control", socket: true)
    if provider == "openai" { request.setValue("4", forHTTPHeaderField: "X-Overseer-OpenAI-Dcid") }
    self.request = request
  }

  func owns(_ call: CAPPluginCall) -> Bool {
    let requiresVoiceCall = call.methodName == "createOpenAiCall"
    return ready && call.getString("sessionId") == sessionId
      && call.getInt("connectionEpoch") == epoch
      && (!requiresVoiceCall || (callId != nil && call.getString("voiceCallId") == callId))
  }

  // Keep the thread (including reconnects) but never resume an ended voice call.
  func releaseVoice() -> Bool {
    guard established, runner != nil else { return false }
    callId = nil
    stopCalendar()
    plugin?.locality.cancel()
    return true
  }

  func close() {
    runner?.cancel()
    runner = nil
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    stopCalendar()
    plugin?.locality.cancel()
    ready = false
  }

  func start(_ mode: String) throws {
    guard mode == "start" || mode == "resume" else { throw DeviceError("Invalid session mode") }
    runner = Task {
      var delay = 1
      while !Task.isCancelled {
        let current = DeviceAPI.session.webSocketTask(with: request)
        current.maximumMessageSize = 4 * 1024 * 1024
        socket = current
        ready = false
        receivedSession = false
        if established {
          plugin?.notifyListeners(
            "controlStatus",
            data: [
              "state": "reconnecting", "sessionId": sessionId,
              "provider": provider, "afterSequence": cursor,
            ])
        }
        current.resume()
        let watchdog = Task {
          try await Task.sleep(for: .seconds(7))
          if !ready {
            current.cancel()
            return
          }
          while !Task.isCancelled {
            try await Task.sleep(for: .seconds(10))
            current.sendPing { error in if error != nil { current.cancel() } }
          }
        }
        do {
          var first: [String: Any] = [
            "type": established ? "resume" : mode,
            "owner": "android", "sessionId": sessionId, "provider": provider,
            "afterSequence": cursor,
            "actionApprovalCards": 1, "pluginApprovalCards": 1, "messageApprovalCards": 1,
            "chatApprovalCards": 1, "chatRepeatWarnings": 1, "messageApprovalReasons": 1, "longApprovalCards": 1, "approvalCardLanguage": 1, "approvalFilePreviews": 2,
            "draftCards": 1, "conversationCards": 1,
            "callDevice": ["kind": "ipad", "name": name, "timeZone": TimeZone.current.identifier],
          ]
          if isVisit { first["visit"] = true }
          if let callId {
            first["voiceCallId"] = callId
            if provider == "openai" {
              first["callLocality"] = 1
              first["callCalendar"] = 1
            }
          }
          let data = try JSONSerialization.data(withJSONObject: first)
          try await current.send(.string(String(decoding: data, as: UTF8.self)))
          try Task.checkCancellation()
          plugin?.notifyListeners("controlStatus", data: ["state": "connected"])
          while !Task.isCancelled {
            let frame = try await current.receive()
            try Task.checkCancellation()
            guard case .string(let text) = frame else {
              throw DeviceError("Unexpected control frame")
            }
            try receive(text)
          }
        } catch {
          current.cancel()
        }
        watchdog.cancel()
        guard !Task.isCancelled else { return }
        socket = nil
        stopCalendar()
        plugin?.locality.cancel()
        let status = (current.response as? HTTPURLResponse)?.statusCode ?? 0
        let code = status >= 400 ? status : current.closeCode.rawValue
        let terminal = refused || [4003, 1008, 1009, 401, 403].contains(code)
        plugin?.notifyListeners(
          "controlStatus", data: ["state": "closed", "terminal": terminal, "code": code])
        guard established && !terminal else {
          established = false
          return
        }
        if ready { delay = 1 }
        ready = false
        try? await Task.sleep(for: .seconds(delay))
        delay = min(16, 2 * delay)
      }
    }
  }

  private func receive(_ text: String) throws {
    guard let value = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
      let type = value["type"] as? String
    else { throw DeviceError("Invalid message") }
    if type == "phone.action" {
      guard let socket, receivedSession, callId != nil, provider == "openai",
        value["sessionId"] as? String == sessionId, value["connectionEpoch"] as? Int == epoch,
        let requestId = value["requestId"] as? String,
        let action = value["action"] as? [String: Any], action["kind"] as? String == "local_context"
      else { return }
      plugin?.locality.request { [weak self, epoch] result in
        guard let self, self.socket === socket, self.epoch == epoch, self.callId != nil else {
          return
        }
        let response: [String: Any] = [
          "type": "phone.result", "sessionId": self.sessionId, "connectionEpoch": epoch,
          "requestId": requestId, "result": result,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: response) {
          socket.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
        }
      }
      return
    }
    if type == "session" {
      guard value["sessionId"] as? String == sessionId, value["owner"] as? String == "android",
        value["provider"] as? String == provider, let next = value["connectionEpoch"] as? Int,
        next > epoch
      else {
        refused = true
        throw DeviceError("Session changed")
      }
      calendarRequested = provider == "openai" && callId != nil && value["callCalendar"] as? Int == 1
        && value["recipientId"] as? String == request.value(forHTTPHeaderField: "X-Client-Id")
      stopCalendar()
      epoch = next
      receivedSession = true
    } else if type == "event", let event = value["event"] as? [String: Any],
      event["type"] as? String == "SessionReady", receivedSession, value["replay"] as? Bool != true,
      event["sessionId"] as? String == sessionId, event["connectionEpoch"] as? Int == epoch
    {
      ready = true
      sendLocationSharing()
      established = true
      if calendarRequested {
        calendarRequested = false
        watchCalendar()
      }
    } else if type == "error" && !ready {
      refused = true
    }
    plugin?.notifyListeners("controlMessage", data: ["message": text])
    if refused { throw DeviceError("Session refused") }
  }

  func sendLocationSharing() {
    guard ready, callId != nil, provider == "openai", let socket else { return }
    let frame: [String: Any] = [
      "type": "call.location", "sessionId": sessionId, "connectionEpoch": epoch,
      "enabled": CallLocality.sharingEnabled,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: frame) {
      socket.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }
  }

  private func watchCalendar() {
    guard let socket, let callId, !callId.isEmpty else { return }
    let watch = CallCalendarWatch(CallCalendar.device(sessionId: sessionId, epoch: epoch)) {
      [weak self, epoch] frame in
      guard let self, self.socket === socket, self.ready, self.epoch == epoch,
        self.callId == callId
      else { return }
      socket.send(.string(frame)) { _ in }
    }
    calendar = watch
    calendarSelection = NotificationCenter.default.addObserver(
      forName: CallCalendar.selectionChanged, object: nil, queue: .main
    ) { [weak watch] _ in MainActor.assumeIsolated { watch?.update() } }
    watch.update()
  }

  private func stopCalendar() {
    calendar?.stop()
    calendar = nil
    calendarSelection.map(NotificationCenter.default.removeObserver)
    calendarSelection = nil
  }

  func send(_ text: String) async throws {
    guard let socket, receivedSession, text.utf8.count <= 4 * 1024 * 1024,
      let value = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
      let type = value["type"] as? String, Self.commands.contains(type)
    else {
      throw DeviceError("Control is unavailable")
    }
    try await socket.send(.string(text))
    guard socket === self.socket else { throw DeviceError("Control session changed") }
    // Only advance after the renderer acknowledges applying an event.
    if type == "ClientAck", value["sessionId"] as? String == sessionId,
      value["connectionEpoch"] as? Int == epoch, let payload = value["payload"] as? [String: Any],
      let sequence = payload["throughSequence"] as? Int
    {
      cursor = max(cursor, sequence)
    }
  }
}
