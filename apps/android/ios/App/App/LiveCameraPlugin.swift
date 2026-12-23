import AVFoundation
import Capacitor
import CoreLocation
import UIKit

/// Explicit opt-in live camera plugin for iPadOS voice calls (designed for iPad Mini 8:
/// AVFoundation front Center Stage + rear camera, CoreMotion IMU, CoreLocation — no LiDAR/TrueDepth).
///
/// Mirrors the Android `LiveCamera` Capacitor contract (`availability`, `start`, `switchFacing`,
/// `stop`, `"state"` event) and strict auto-off privacy invariants.
@objc(LiveCameraPlugin)
final class LiveCameraPlugin: CAPPlugin, CAPBridgedPlugin {
  let identifier = "LiveCameraPlugin"
  let jsName = "LiveCamera"
  let pluginMethods = methods([
    "availability", "start", "switchFacing", "stop", "loadOwnerProfile", "postIdentityHint",
    "showOwnerTrack",
  ])

  weak var audio: CallAudio?

  @MainActor private var activeSession: LiveCameraSession?
  @MainActor private var activeOverlay: LiveCameraOverlay?
  @MainActor private var pendingStartCall: CAPPluginCall?
  @MainActor private var awaitingCameraPermission = false
  @MainActor private var awaitingLocationAccuracyPrompt = false
  @MainActor private var requestedTempFullAccuracy = false
  @MainActor private var tempAccuracyManager: CLLocationManager?
  @MainActor private var startToken: Int = 0
  private var lockObserver: NSObjectProtocol?

  override func load() {
    lockObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        self?.stopFromSystem("screen_locked")
      }
    }
  }

  deinit {
    if let obs = lockObserver {
      NotificationCenter.default.removeObserver(obs)
    }
  }

  /// Called on `sceneWillResignActive`. Immediately stops any live capture, while letting an
  /// active OS camera-permission or temporary precise-location prompt finish without cancelling.
  /// Genuine backgrounding still stops unconditionally via `sceneDidEnterBackground` -> `stopFromSystem`.
  @MainActor
  func resignActive() {
    if awaitingLocationAccuracyPrompt {
      return
    }
    if activeSession != nil {
      _ = stopInternal(reason: "backgrounded", notifyServer: true, errorMessage: nil)
      return
    }
    if !awaitingCameraPermission {
      _ = stopInternal(reason: "backgrounded", notifyServer: true, errorMessage: nil)
    }
  }

  @MainActor
  func stopFromSystem(_ reason: String) {
    _ = stopInternal(reason: reason, notifyServer: true, errorMessage: nil)
  }

  @objc func availability(_ call: CAPPluginCall) {
    Task {
      do {
        guard let device = try Enrollment.load() else {
          call.resolve(["available": false, "reason": "not_enrolled"])
          return
        }
        var request = try device.request("/v1/camera")
        request.timeoutInterval = 5
        let (data, response) = try await DeviceAPI.session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
          let code = (response as? HTTPURLResponse)?.statusCode ?? 0
          call.resolve(["available": false, "reason": "HTTP_\(code)"])
          return
        }
        let body = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        call.resolve(["available": body["available"] as? Bool ?? false])
      } catch {
        call.resolve(["available": false, "reason": "offline"])
      }
    }
  }

  @objc func start(_ call: CAPPluginCall) {
    Task { @MainActor [weak self] in
      guard let self else {
        call.reject("Camera unavailable", "UNAVAILABLE")
        return
      }
      guard self.isForegroundActive() else {
        call.reject("Open Overseer to start the camera", "NOT_FOREGROUND")
        return
      }
      guard self.audio?.id != nil else {
        call.reject("Start a voice call before turning on the camera", "NO_VOICE_CALL")
        return
      }
      guard let sessionId = call.getString("sessionId"), !sessionId.isEmpty,
        let epoch = call.getInt("connectionEpoch"), epoch >= 1
      else {
        call.reject("Active voice session is required", "INVALID_ARGUMENT")
        return
      }

      if let existingPending = self.pendingStartCall {
        self.pendingStartCall = nil
        existingPending.reject("Superseded by another camera start request", "CANCELLED")
      }
      self.startToken += 1
      let token = self.startToken
      self.pendingStartCall = call

      let status = AVCaptureDevice.authorizationStatus(for: .video)
      let granted: Bool
      if status == .authorized {
        granted = true
      } else if status == .notDetermined {
        self.awaitingCameraPermission = true
        defer { self.awaitingCameraPermission = false }
        granted = await AVCaptureDevice.requestAccess(for: .video)
      } else {
        granted = false
      }

      guard token == self.startToken, self.pendingStartCall === call else { return }
      guard granted else {
        self.pendingStartCall = nil
        call.reject("Camera permission is required", "PERMISSION_DENIED")
        return
      }

      // Immediately after tapping "Allow" on the OS permission alert, applicationState can briefly
      // remain `.inactive` while the alert dismisses. Wait briefly for `.active` before gating.
      if UIApplication.shared.applicationState == .inactive {
        await self.waitForApplicationActive(timeoutMs: 1_000)
        guard token == self.startToken, self.pendingStartCall === call else { return }
      }

      let requestedFacing = call.getString("facing") == "user" ? "user" : "environment"
      if requestedFacing == "environment" {
        await self.requestTemporaryFullAccuracyIfNeeded()
        guard token == self.startToken, self.pendingStartCall === call else { return }
      }

      guard self.isForegroundActive(), self.audio?.id != nil else {
        self.pendingStartCall = nil
        call.reject("Return to the active voice call to start the camera", "NOT_FOREGROUND")
        return
      }
      guard let device = try? Enrollment.load() else {
        self.pendingStartCall = nil
        call.reject("Enroll this iPad first", "NOT_ENROLLED")
        return
      }
      guard let hostView = self.bridge?.viewController?.view else {
        self.pendingStartCall = nil
        call.reject("Unable to display live camera indicator", "INDICATOR_UNAVAILABLE")
        return
      }

      _ = self.stopInternal(
        reason: "restarting", notifyServer: true, errorMessage: nil, cancelPending: false
      )

      let recordTrace = call.getBool("recordTrace") ?? false
      let cameraId = UUID().uuidString.lowercased()

      guard let overlay = LiveCameraOverlay.attach(
        to: hostView,
        cameraId: cameraId,
        facing: requestedFacing,
        recordingTrace: recordTrace,
        callbacks: LiveCameraOverlay.Callbacks(
          onFlipRequested: { [weak self] in
            Task { @MainActor in self?.flipActive() }
          },
          onStopRequested: { [weak self] in
            Task { @MainActor in
              _ = self?.stopInternal(reason: "user", notifyServer: true, errorMessage: nil)
            }
          },
          onDetached: { [weak self] in
            Task { @MainActor in
              _ = self?.stopInternal(
                reason: "indicator_unavailable", notifyServer: true, errorMessage: nil
              )
            }
          }
        )
      ) else {
        self.pendingStartCall = nil
        call.reject("Unable to display live camera indicator", "INDICATOR_UNAVAILABLE")
        return
      }

      let session = LiveCameraSession(
        device: device,
        sessionId: sessionId,
        connectionEpoch: epoch,
        cameraId: cameraId,
        initialFacing: requestedFacing,
        recordTrace: recordTrace,
        previewLayer: overlay.previewLayer,
        initialDisplayRotationDeg: LiveCameraSession.currentPhysicalRotationDeg(),
        callbacks: LiveCameraSession.Callbacks(
          onStoppedByServer: { [weak self] reason in
            Task { @MainActor in
              guard let self, self.activeSession?.cameraId == cameraId else { return }
              _ = self.stopInternal(
                reason: reason,
                notifyServer: reason == "camera_interrupted",
                errorMessage: nil
              )
            }
          },
          onError: { [weak self] message in
            Task { @MainActor in
              guard let self, self.activeSession?.cameraId == cameraId else { return }
              if let pending = self.pendingStartCall {
                self.pendingStartCall = nil
                pending.reject(message, "CAMERA_ERROR")
              }
              _ = self.stopInternal(reason: "error", notifyServer: true, errorMessage: message)
            }
          },
          onIdentityHint: { [weak self] event, frame, faceCount in
            DispatchQueue.main.async {
              guard let self, self.activeSession?.cameraId == cameraId,
                self.activeOverlay?.ownerTrack.report(frame, faceCount: faceCount) == true
              else { return }
              self.notifyListeners("identityHint", data: event)
            }
          },
          onSourceChanged: { [weak self] generation in
            DispatchQueue.main.async {
              guard let self, self.activeSession?.cameraId == cameraId else { return }
              self.activeOverlay?.ownerTrack.begin(generation: generation)
            }
          },
          onPreviewRotated: { [weak self] in
            guard let self, self.activeSession?.cameraId == cameraId else { return }
            self.activeOverlay?.ownerTrack.redraw()
          }
        )
      )

      self.activeOverlay = overlay
      self.activeSession = session
      session.start { [weak self] in
        guard let self, self.activeSession === session else { return }
        let pending = self.pendingStartCall
        self.pendingStartCall = nil
        self.activeOverlay?.setFacing(session.facing, recordingTrace: session.isRecordingTrace)
        let payload = Self.statePayload(active: true, session: session, reason: nil)
        self.notifyListeners("state", data: payload)
        pending?.resolve(payload)
      }
    }
  }

  @objc func switchFacing(_ call: CAPPluginCall) {
    Task { @MainActor [weak self] in
      guard let self, let session = self.activeSession else {
        call.reject("Camera is not active", "NOT_ACTIVE")
        return
      }
      let nextFacing = call.getString("facing") == "user" ? "user" : "environment"
      if nextFacing == "environment" {
        let shouldContinue = await self.prepareFullAccuracyForActiveSession(session)
        guard shouldContinue else {
          call.reject("Camera stopped during switch", "CANCELLED")
          return
        }
      }
      self.activeOverlay?.ownerTrack.revoke()
      session.switchFacing(nextFacing) { [weak self] result in
        guard let self, self.activeSession === session else {
          call.reject("Camera stopped during switch", "CANCELLED")
          return
        }
        switch result {
        case .success(let resolvedFacing):
          self.activeOverlay?.setFacing(resolvedFacing, recordingTrace: session.isRecordingTrace)
          let payload = Self.statePayload(active: true, session: session, reason: nil)
          self.notifyListeners("state", data: payload)
          call.resolve(payload)
        case .failure(let error):
          let message = (error as? DeviceError)?.message ?? error.localizedDescription
          call.reject(message, "CAMERA_ERROR")
        }
      }
    }
  }

  @objc func stop(_ call: CAPPluginCall) {
    Task { @MainActor [weak self] in
      guard let self else {
        call.resolve(["stopped": true])
        return
      }
      let reason = call.getString("reason") ?? "user"
      let traceDir = self.stopInternal(reason: reason, notifyServer: true, errorMessage: nil)
      var result: [String: Any] = ["stopped": true]
      if let traceDir { result["traceDir"] = traceDir }
      call.resolve(result)
    }
  }

  @objc func loadOwnerProfile(_ call: CAPPluginCall) {
    Task { @MainActor [weak self] in
      guard let self, let session = self.activeSession,
        session.cameraId == call.getString("cameraId")
      else {
        call.resolve(["profile": NSNull()])
        return
      }
      let data = await session.loadOwnerProfile()
      guard self.activeSession === session else {
        call.resolve(["profile": NSNull()])
        return
      }
      guard let data, data.count <= 256 * 1024,
        let response = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let profile = response["profile"], profile is NSNull || profile is [String: Any]
      else {
        self.activeOverlay?.ownerTrack.revoke()
        call.reject("Owner profile unavailable", "UNAVAILABLE")
        return
      }
      guard let revision = response["revision"] as? String, !revision.isEmpty, !(profile is NSNull) else {
        self.activeOverlay?.ownerTrack.revoke()
        call.resolve(["profile": NSNull()])
        return
      }
      call.resolve(["profile": profile, "revision": revision])
    }
  }

  @objc func postIdentityHint(_ call: CAPPluginCall) {
    Task { @MainActor [weak self] in
      guard let self,
        let cameraId = call.getString("cameraId"),
        let session = self.activeSession,
        session.cameraId == cameraId,
        let hint = call.getObject("hint"),
        let wire = OwnerFaceCounter.sanitizeIdentityHintWirePayload(
          hint, revision: call.getString("revision")
        ),
        JSONSerialization.isValidJSONObject(wire),
        let body = try? JSONSerialization.data(withJSONObject: wire)
      else {
        call.resolve(["accepted": false])
        return
      }
      let receipt = await session.postIdentityHint(hintData: body, revision: call.getString("revision"))
      if receipt.denied, self.activeSession === session {
        self.activeOverlay?.ownerTrack.revoke()
      }
      call.resolve(["accepted": receipt.accepted, "denied": receipt.denied])
    }
  }

  /// Shows, moves or clears the matched owner's frame on the local preview.
  @objc func showOwnerTrack(_ call: CAPPluginCall) {
    let update = OwnerTrackUpdate.parse(call.jsObjectRepresentation)
    DispatchQueue.main.async { [weak self] in
      guard let self, let update, let overlay = self.activeOverlay else {
        call.resolve(["accepted": false])
        return
      }
      call.resolve(["accepted": overlay.ownerTrack.apply(update)])
    }
  }

  @MainActor
  private func flipActive() {
    guard let session = activeSession else { return }
    let nextFacing = session.facing == "user" ? "environment" : "user"
    Task { @MainActor [weak self] in
      guard let self, self.activeSession === session else { return }
      if nextFacing == "environment" {
        let shouldContinue = await self.prepareFullAccuracyForActiveSession(session)
        guard shouldContinue else { return }
      }
      self.activeOverlay?.ownerTrack.revoke()
      session.switchFacing(nextFacing) { [weak self] result in
        guard let self, self.activeSession === session else { return }
        if case .success(let resolvedFacing) = result {
          self.activeOverlay?.setFacing(resolvedFacing, recordingTrace: session.isRecordingTrace)
          self.notifyListeners("state", data: Self.statePayload(active: true, session: session, reason: nil))
        }
      }
    }
  }

  /// Coordinates an on-demand temporary precise-location prompt when flipping an already-active
  /// session to the rear lens, suppressing `resignActive()` / `camera_interrupted` teardown while
  /// the OS system sheet is visible while still tearing down if the app is backgrounded or remains
  /// inactive afterward.
  @MainActor
  private func prepareFullAccuracyForActiveSession(_ session: LiveCameraSession) async -> Bool {
    guard needsTemporaryFullAccuracyPrompt() else { return activeSession === session }
    session.setPermissionPromptActive(true)
    await requestTemporaryFullAccuracyIfNeeded()
    session.setPermissionPromptActive(false)
    guard activeSession === session else { return false }
    if !isForegroundActive() {
      _ = stopInternal(reason: "backgrounded", notifyServer: true, errorMessage: nil)
      return false
    }
    session.refreshLocationAccuracy()
    return true
  }

  @MainActor
  private func needsTemporaryFullAccuracyPrompt() -> Bool {
    guard CallLocality.sharingEnabled, GeospatialBurstLocalizer.isConfigured,
      !requestedTempFullAccuracy,
      !awaitingLocationAccuracyPrompt
    else { return false }
    let manager = CLLocationManager()
    let auth = manager.authorizationStatus
    return (auth == .authorizedWhenInUse || auth == .authorizedAlways)
      && manager.accuracyAuthorization == .reducedAccuracy
  }

  @MainActor
  private func requestTemporaryFullAccuracyIfNeeded() async {
    guard needsTemporaryFullAccuracyPrompt() else { return }
    let manager = CLLocationManager()
    requestedTempFullAccuracy = true
    awaitingLocationAccuracyPrompt = true
    tempAccuracyManager = manager
    defer {
      tempAccuracyManager = nil
      awaitingLocationAccuracyPrompt = false
    }

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      var resumed = false
      manager.requestTemporaryFullAccuracyAuthorization(
        withPurposeKey: "OverseerGeospatialVPS"
      ) { _ in
        DispatchQueue.main.async {
          guard !resumed else { return }
          resumed = true
          continuation.resume()
        }
      }
    }

    if UIApplication.shared.applicationState == .inactive {
      await waitForApplicationActive(timeoutMs: 1_000)
    }
  }

  @MainActor
  private func stopInternal(
    reason: String,
    notifyServer: Bool,
    errorMessage: String?,
    cancelPending: Bool = true
  ) -> String? {
    if cancelPending {
      startToken += 1
      if let pending = pendingStartCall {
        pendingStartCall = nil
        pending.reject("Camera stopped before starting (\(reason))", "CANCELLED")
      }
    }
    let ending = activeSession
    let overlay = activeOverlay
    activeSession = nil
    activeOverlay = nil

    let traceDir = ending?.stop(notifyServer: notifyServer)
    overlay?.detach()

    guard let ending else { return nil }
    if reason != "restarting" {
      var event: [String: Any] = [
        "active": false,
        "facing": ending.facing,
        "reason": reason,
      ]
      if let errorMessage { event["error"] = errorMessage }
      notifyListeners("state", data: event)
    }
    return traceDir
  }

  @MainActor
  private func isForegroundActive() -> Bool {
    UIApplication.shared.applicationState == .active && UIApplication.shared.isProtectedDataAvailable
  }

  @MainActor
  private func waitForApplicationActive(timeoutMs: UInt64) async {
    if UIApplication.shared.applicationState == .active { return }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      var resumed = false
      var observer: NSObjectProtocol?
      let finish: @MainActor () -> Void = {
        guard !resumed else { return }
        resumed = true
        if let obs = observer {
          NotificationCenter.default.removeObserver(obs)
          observer = nil
        }
        continuation.resume()
      }
      observer = NotificationCenter.default.addObserver(
        forName: UIApplication.didBecomeActiveNotification,
        object: nil,
        queue: .main
      ) { _ in
        Task { @MainActor in finish() }
      }
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: timeoutMs * 1_000_000)
        finish()
      }
    }
  }

  private static func statePayload(
    active: Bool,
    session: LiveCameraSession,
    reason: String?
  ) -> [String: Any] {
    var payload: [String: Any] = [
      "active": active,
      "cameraId": session.cameraId,
      "facing": session.facing,
      "recordingTrace": session.isRecordingTrace,
    ]
    if let reason { payload["reason"] = reason }
    return payload
  }
}
