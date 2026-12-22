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
/// paused and `GARSession` is released BEFORE `onComplete` is invoked so normal CoreMotion IMU
/// fusion carries pose forward with zero continuous ARKit drain.
final class GeospatialBurstLocalizer: NSObject, @unchecked Sendable {
  struct Outcome: Sendable {
    let lock: GeospatialPoseMath.VpsLock?
    let permanentFailure: Bool
    let cancelled: Bool
    let reason: String
  }

  /// Kept below server `FROZEN_AFTER_MS` (3s) to match Android (`2.2s`), so an unsuccessful burst
  /// never freezes camera answers or approaches `LOST_AFTER_MS` (10s).
  private static let burstTimeoutSeconds: TimeInterval = 2.2
  /// Reject near-vertical poses where `ARCamera` `+Y` (landscape-right) diverges from the display's
  /// screen-up fallback in `CameraPoseMath`, which would otherwise corrupt the 60s IMU heading bias.
  private static let maxLockPitchDeg: Double = 85.0
  private static let apiKeyPlistKey = "OverseerARCoreAPIKey"

  private let lock = NSLock()
  private var finished = false
  private var cancelled = false
  private var arSession: ARSession?
  #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
  private var garSession: GARSession?
  private var vpsFuture: GARVPSAvailabilityFuture?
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
    lock.lock()
    cancelled = true
    gpsLatAtStart = nil
    gpsLonAtStart = nil
    lock.unlock()

    workQueue.async { [weak self] in
      self?.finish(
        Outcome(lock: nil, permanentFailure: false, cancelled: true, reason: "cancelled")
      )
    }
  }

  #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
  private func startSessions(apiKey: String) {
    lock.lock()
    let alreadyDone = finished || cancelled
    let startLat = gpsLatAtStart
    let startLon = gpsLonAtStart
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
      self?.finish(
        Outcome(lock: nil, permanentFailure: false, cancelled: false, reason: "timeout")
      )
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

    if let lat = startLat, let lon = startLon, !lock.withLock({ cancelled }) {
      let coord = CLLocationCoordinate2D(latitude: lat, longitude: lon)
      if CLLocationCoordinate2DIsValid(coord) {
        let future = gar.checkVPSAvailability(coordinate: coord) { [weak self] availability in
          guard let self else { return }
          self.workQueue.async { [weak self] in
            guard let self else { return }
            switch availability {
            case .unavailable:
              self.finish(
                Outcome(
                  lock: nil,
                  permanentFailure: false,
                  cancelled: false,
                  reason: "vps_unavailable"
                )
              )
            case .errorNotAuthorized:
              self.finish(
                Outcome(
                  lock: nil,
                  permanentFailure: true,
                  cancelled: false,
                  reason: "vps_not_authorized"
                )
              )
            case .errorResourceExhausted:
              self.finish(
                Outcome(
                  lock: nil,
                  permanentFailure: true,
                  cancelled: false,
                  reason: "vps_resource_exhausted"
                )
              )
            default:
              break
            }
          }
        }
        lock.lock()
        if finished || cancelled {
          lock.unlock()
          future.cancel()
          return
        }
        vpsFuture = future
        lock.unlock()
      }
    }

    workQueue.asyncAfter(deadline: .now() + Self.burstTimeoutSeconds, execute: timeout)
    if !lock.withLock({ cancelled }) {
      ar.run(arConfig, options: [.resetTracking, .removeExistingAnchors])
    }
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
    let cb: ((Outcome) -> Void)? = autoreleasepool {
      lock.lock()
      if finished {
        lock.unlock()
        return nil
      }
      finished = true
      let timeout = timeoutWorkItem
      timeoutWorkItem = nil
      let ar = arSession
      arSession = nil
      #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
      let gar = garSession
      garSession = nil
      let future = vpsFuture
      vpsFuture = nil
      #endif
      let callback = completion
      completion = nil
      imuHeadingProvider = nil
      lock.unlock()

      timeout?.cancel()
      #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
      future?.cancel()
      #endif
      ar?.delegate = nil
      ar?.pause()
      #if canImport(ARCoreGARSession) && canImport(ARCoreGeospatial)
      withExtendedLifetime(gar) {}
      #endif
      return callback
    }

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
          permanentFailure: true,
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

    let coord = transform.coordinate
    guard CLLocationCoordinate2DIsValid(coord),
      coord.latitude.isFinite,
      coord.longitude.isFinite
    else { return }

    let q = transform.eastUpSouthQTarget
    guard let orientation = GeospatialPoseMath.fromEastUpSouthQuaternion(
      qx: Double(q.imag.x),
      qy: Double(q.imag.y),
      qz: Double(q.imag.z),
      qw: Double(q.real)
    ), let headingDeg = orientation.headingDeg else { return }

    guard abs(orientation.pitchDeg) <= Self.maxLockPitchDeg else { return }

    let hAcc = transform.horizontalAccuracy
    let yawAcc = transform.orientationYawAccuracy
    guard GeospatialPoseMath.isLockAcceptable(
      horizontalAccuracyM: hAcc,
      orientationYawAccuracyDeg: yawAcc
    ) else { return }

    let nowMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
    let imuHeadingAtLock = imuProvider?()
    let altitude = transform.altitude.isFinite ? transform.altitude : nil

    let candidate = GeospatialPoseMath.VpsLock(
      latitude: coord.latitude,
      longitude: coord.longitude,
      altitudeM: altitude,
      horizontalAccuracyM: hAcc,
      headingDeg: headingDeg,
      headingAccuracyDeg: yawAcc,
      imuHeadingAtLockDeg: imuHeadingAtLock,
      gpsLatAtLock: gpsLat,
      gpsLonAtLock: gpsLon,
      lockedAtMs: nowMs
    )
    finish(Outcome(lock: candidate, permanentFailure: false, cancelled: false, reason: "locked"))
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
