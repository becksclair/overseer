import AVFoundation
import Capacitor

@objc(CallAudio)
final class CallAudio: CAPPlugin, CAPBridgedPlugin {
  let identifier = "CallAudio"
  let jsName = "CallAudio"
  let pluginMethods = methods([
    "start", "selectRoute", "stop", "offerNotifications", "setOutputMenuOpen",
  ])
  private let session = AVAudioSession.sharedInstance()
  private(set) var id: String?
  var onCallEnded: (() -> Void)?
  private var interrupted = false
  private var speaker = false

  override func load() {
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification,
      object: session)
    center.addObserver(
      self, selector: #selector(interruption), name: AVAudioSession.interruptionNotification,
      object: session)
  }

  private func state() -> [String: Any] {
    let inputs = session.availableInputs ?? []
    let routes = inputs.filter { $0.portType != .builtInMic }
      .map { ["id": $0.uid, "label": $0.portName] }
    let current = session.currentRoute.inputs.first
    let selection = speaker ? "speaker" : routes.first { $0["id"] == current?.uid }?["id"] ?? "auto"
    return [
      "id": id ?? "", "interrupted": interrupted, "selection": selection,
      "routes": [
        ["id": "auto", "label": "Automatic"], ["id": "speaker", "label": "iPad speaker"],
      ] + routes,
    ]
  }

  @objc private func routeChanged(_ note: Notification) {
    DispatchQueue.main.async {
      if self.id != nil { self.notifyListeners("state", data: self.state()) }
    }
  }

  @objc private func interruption(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
    DispatchQueue.main.async {
      guard let id = self.id else { return }
      self.interrupted = raw == AVAudioSession.InterruptionType.began.rawValue
      if !self.interrupted {
        let options = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        guard AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume),
          (try? self.session.setActive(true)) != nil
        else {
          self.onCallEnded?()
          self.notifyListeners("ended", data: ["id": id])
          return
        }
      }
      self.notifyListeners("state", data: self.state())
    }
  }

  @objc func start(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      do {
        guard id == nil else { throw DeviceError("Another call is active") }
        let next = try call.required("id")
        try session.setCategory(
          .playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .defaultToSpeaker])
        try session.setActive(true)
        id = next
        interrupted = false
        speaker = false
        call.resolve(state())
      } catch { call.reject("Could not start call audio") }
    }
  }

  @objc func selectRoute(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      do {
        guard id != nil, id == call.getString("id") else { throw DeviceError("Call ended") }
        let route = try call.required("route")
        let input = session.availableInputs?.first { $0.uid == route }
        guard input != nil || ["auto", "speaker"].contains(route) else {
          throw DeviceError("Route disconnected")
        }
        try session.overrideOutputAudioPort(.none)
        try session.setPreferredInput(input)
        if route == "speaker" { try session.overrideOutputAudioPort(.speaker) }
        speaker = route == "speaker"
        call.resolve(state())
      } catch { call.reject("Could not change the audio route") }
    }
  }

  @objc func stop(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      if id != nil && call.getString("id") == id {
        id = nil
        onCallEnded?()
        try? session.setPreferredInput(nil)
        try? session.overrideOutputAudioPort(.none)
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
      }
      call.resolve()
    }
  }

  @objc func offerNotifications(_ call: CAPPluginCall) {
    Task { @MainActor in
      await OwnerAlerts.shared.offer()
      call.resolve()
    }
  }
  @objc func setOutputMenuOpen(_ call: CAPPluginCall) { call.resolve() }
}
