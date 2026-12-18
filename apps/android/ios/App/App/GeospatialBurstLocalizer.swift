import ARKit
import CoreLocation
import Foundation
#if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
import ARCoreGARSession
import ARCoreGeospatial
#endif

/// Short-lived ARKit + ARCore Geospatial VPS burst localizer for iPadOS.
///
/// Because `ARSession` and `AVCaptureSession` cannot hold the rear camera simultaneously, the
/// caller pauses `AVCaptureSession` before calling `runBurst(...)` and resumes it in `onComplete`.
/// Once an acceptable VPS lock is obtained (or the burst times out / is cancelled), `ARSession` is
/// paused and `GARSession` is released immediately so normal CoreMotion IMU fusion carries pose
/// forward with zero continuous ARKit drain.
final class GeospatialBurstLocalizer: NSObject, @unchecked Sendable {
  struct Outcome: Sendable {
    let lock: GeospatialPoseMath.VpsLock?
    let permanentFailure: Bool
    let cancelled: Bool
    let reason: String
  }

  /// Kept strictly below server `LOST_AFTER_MS` (10s) so even a full burst timeout + AVFoundation
  /// resume never drops the active camera session on the daemon.
  private static let burstTimeoutSeconds: TimeInterval = 5.0
  private static let apiKeyPlistKey = "OverseerARCoreAPIKey"

  private let lock = NSLock()
  private var finished = false
  private var cancelled = false
  private var bestLock: GeospatialPoseMath.VpsLock?
  private var arSession: ARSession?
  #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
  private var garSession: GARSession?
  #endif
  private var timeoutWorkItem: DispatchWorkItem?
  private var imuHeadingProvider: (() -> Double?)?
  private var gpsLatAtStart: Double?
  private var gpsLonAtStart: Double?
  private var completion: ((Outcome) -> Void)?
  private let workQueue = DispatchQueue(label: "com.heliasar.overseer.camera.vps")

  static func configuredApiKey(bundle: Bundle = .main) -> String? {
    guard let raw = bundle.object(forInfoDictionaryKey: apiKeyPlistKey) as? String else {
      return nil
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !trimmed.hasPrefix("$(") else { return nil }
    return trimmed
  }

  static var isConfigured: Bool {
    #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
    return configuredApiKey() != nil && ARWorldTrackingConfiguration.isSupported
    #else
    return false
    #endif
  }

  /// Starts a single bounded VPS localization burst. Guarantees `onComplete` is called exactly once
  /// after `ARSession` has been paused and `GARSession` released.
  func runBurst(
    imuHeadingProvider: @escaping () -> Double?,
    gpsLatAtStart: Double?,
    gpsLonAtStart: Double?,
    onComplete: @escaping (Outcome) -> Void
  ) {
    #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
    guard let apiKey = Self.configuredApiKey() else {
      onComplete(
        Outcome(lock: nil, permanentFailure: true, cancelled: false, reason: "api_key_missing")
      )
      return
    }
    guard ARWorldTrackingConfiguration.isSupported else {
      onComplete(
        Outcome(lock: nil, permanentFailure: true, cancelled: false, reason: "arkit_unsupported")
      )
      return
    }

    lock.lock()
    if finished || cancelled {
      lock.unlock()
      onComplete(Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "cancelled"))
      return
    }
    self.imuHeadingProvider = imuHeadingProvider
    self.gpsLatAtStart = gpsLatAtStart
    self.gpsLonAtStart = gpsLonAtStart
    self.completion = onComplete
    lock.unlock()

    workQueue.async { [weak self] in
      self?.startSessions(apiKey: apiKey)
    }
    #else
    onComplete(
      Outcome(lock: nil, permanentFailure: true, cancelled: false, reason: "sdk_not_linked")
    )
    #endif
  }

  func cancel() {
    workQueue.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.cancelled = true
      self.lock.unlock()
      self.finish(
        Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "cancelled")
      )
    }
  }

  #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
  private func startSessions(apiKey: String) {
    lock.lock()
    let alreadyDone = finished || cancelled
    lock.unlock()
    if alreadyDone {
      finish(Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "cancelled"))
      return
    }

    let gar: GARSession
    do {
      gar = try GARSession(apiKey: apiKey, bundleIdentifier: nil)
    } catch let error as NSError {
      let permanent = Self.isPermanentGarError(error)
      finish(
        Outcome(
          lock: nil,
          permanentFailure: permanent,
          cancelled: false,
          reason: "gar_session_init_failed_\(error.code)"
        )
      )
      return
    }

    guard gar.isGeospatialModeSupported(.enabled) else {
      finish(
        Outcome(
          lock: nil,
          permanentFailure: true,
          cancelled: false,
          reason: "geospatial_unsupported"
        )
      )
      return
    }

    let garConfig = GARSessionConfiguration()
    garConfig.geospatialMode = .enabled
    var configError: NSError?
    gar.setConfiguration(garConfig, error: &configError)
    if let error = configError {
      let permanent = Self.isPermanentGarError(error)
      finish(
        Outcome(
          lock: nil,
          permanentFailure: permanent,
          cancelled: false,
          reason: "gar_config_failed_\(error.code)"
        )
      )
      return
    }

    let ar = ARSession()
    ar.delegate = self
    ar.delegateQueue = workQueue

    let arConfig = ARWorldTrackingConfiguration()
    arConfig.worldAlignment = .gravity
    arConfig.planeDetection = []
    arConfig.frameSemantics = []
    arConfig.isAutoFocusEnabled = true

    let timeout = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let candidate = self.bestLock
      self.lock.unlock()
      if let candidate {
        self.finish(
          Outcome(lock: candidate, permanentFailure: false, cancelled: false, reason: "best_on_timeout")
        )
      } else {
        self.finish(
          Outcome(lock: nil, permanentFailure: false, cancelled: false, reason: "timeout")
        )
      }
    }

    lock.lock()
    if finished || cancelled {
      lock.unlock()
      ar.delegate = nil
      finish(Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "cancelled"))
      return
    }
    garSession = gar
    arSession = ar
    timeoutWorkItem = timeout
    lock.unlock()

    workQueue.asyncAfter(deadline: .now() + Self.burstTimeoutSeconds, execute: timeout)
    ar.run(arConfig, options: [.resetTracking, .removeExistingAnchors])
  }

  private static func isPermanentGarError(_ error: NSError) -> Bool {
    guard error.domain == GARSessionErrorDomain else { return false }
    switch error.code {
    case GARSessionError.deviceNotCompatible.rawValue,
      GARSessionError.invalidArgument.rawValue,
      GARSessionError.configurationNotSupported.rawValue:
      return true
    default:
      return false
    }
  }
  #endif

  private func finish(_ outcome: Outcome) {
    lock.lock()
    if finished {
      lock.unlock()
      return
    }
    finished = true
    let timeout = timeoutWorkItem
    timeoutWorkItem = nil
    let ar = arSession
    arSession = nil
    #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
    let gar = garSession
    garSession = nil
    #endif
    let cb = completion
    completion = nil
    imuHeadingProvider = nil
    bestLock = nil
    lock.unlock()

    timeout?.cancel()
    ar?.delegate = nil
    ar?.pause()
    #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
    _ = gar
    #endif

    cb?(outcome)
  }
}

#if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
extension GeospatialBurstLocalizer: ARSessionDelegate {
  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    lock.lock()
    if finished || cancelled {
      lock.unlock()
      return
    }
    guard let gar = garSession else {
      lock.unlock()
      return
    }
    let imuProvider = imuHeadingProvider
    let gpsLat = gpsLatAtStart
    let gpsLon = gpsLonAtStart
    lock.unlock()

    let garFrame: GARFrame
    do {
      garFrame = try gar.update(frame)
    } catch {
      return
    }

    guard let earth = garFrame.earth else { return }
    switch earth.earthState {
    case .enabled:
      break
    case .errorNotAuthorized:
      finish(
        Outcome(lock: nil, permanentFailure: true, cancelled: false, reason: "earth_not_authorized")
      )
      return
    case .errorResourceExhausted:
      finish(
        Outcome(
          lock: nil,
          permanentFailure: false,
          cancelled: false,
          reason: "earth_resource_exhausted"
        )
      )
      return
    default:
      finish(
        Outcome(lock: nil, permanentFailure: false, cancelled: false, reason: "earth_error_internal")
      )
      return
    }

    guard earth.trackingState == .tracking,
      let transform = earth.cameraGeospatialTransform
    else { return }

    let q = transform.eastUpSouthQTarget
    guard let orientation = GeospatialPoseMath.fromEastUpSouthQuaternion(
      qx: Double(q.imag.x),
      qy: Double(q.imag.y),
      qz: Double(q.imag.z),
      qw: Double(q.real)
    ), let headingDeg = orientation.headingDeg else { return }

    let hAcc = transform.horizontalAccuracy
    let yawAcc = transform.orientationYawAccuracy
    guard hAcc.isFinite, hAcc >= 0.0, yawAcc.isFinite, yawAcc >= 0.0 else { return }

    let nowMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
    let imuHeadingAtLock = imuProvider?()
    let altitude = transform.altitude.isFinite ? transform.altitude : nil

    let candidate = GeospatialPoseMath.VpsLock(
      latitude: transform.coordinate.latitude,
      longitude: transform.coordinate.longitude,
      altitudeM: altitude,
      horizontalAccuracyM: hAcc,
      headingDeg: headingDeg,
      headingAccuracyDeg: yawAcc,
      imuHeadingAtLockDeg: imuHeadingAtLock,
      gpsLatAtLock: gpsLat,
      gpsLonAtLock: gpsLon,
      lockedAtMs: nowMs
    )

    if GeospatialPoseMath.isLockAcceptable(
      horizontalAccuracyM: hAcc,
      orientationYawAccuracyDeg: yawAcc
    ) {
      finish(Outcome(lock: candidate, permanentFailure: false, cancelled: false, reason: "locked"))
      return
    }

    // Keep the tightest tracking transform seen during the burst if we fall just shy of the ideal
    // threshold before the 5s timeout, provided it still meaningfully beats raw GPS.
    if hAcc <= 15.0 && yawAcc <= 25.0 {
      lock.lock()
      if let existing = bestLock {
        if hAcc < existing.horizontalAccuracyM
          || (hAcc == existing.horizontalAccuracyM && yawAcc < existing.headingAccuracyDeg)
        {
          bestLock = candidate
        }
      } else {
        bestLock = candidate
      }
      lock.unlock()
    }
  }

  func session(_ session: ARSession, didFailWithError error: Error) {
    finish(
      Outcome(
        lock: nil,
        permanentFailure: false,
        cancelled: false,
        reason: "ar_session_failed"
      )
    )
  }

  func sessionWasInterrupted(_ session: ARSession) {
    finish(
      Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "ar_interrupted")
    )
  }
}
#endif
