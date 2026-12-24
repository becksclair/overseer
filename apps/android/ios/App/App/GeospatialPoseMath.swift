import Foundation

/// Pure-Swift ARCore Geospatial (EUS quaternion) math, VPS-to-IMU pose fusion, and adaptive burst
/// localization policy matching `GeospatialPoseMath.java` on Android.
///
/// Free of ARKit/ARCore/UIKit imports so all math and state transitions compile and unit-test
/// directly on macOS and iPadOS.
public enum GeospatialPoseMath {
  private static let minHeadingHorizontal = 0.05
  private static let minRollProjection = 1e-4
  private static let earthRadiusM = 6_371_000.0

  public static let maxAcceptableHorizontalAccuracyM = 5.0
  public static let maxAcceptableYawAccuracyDeg = 15.0
  /// The daemon refuses an older position (`DEFAULT_MAX_LOCATION_AGE_MS` in look-ray.ts).
  public static let maxVpsLockAgeMs: Int64 = 30_000
  /// Each refresh pauses the camera, so an expired lock gives way to GPS until then.
  public static let vpsRefreshIntervalMs: Int64 = 60_000
  public static let maxVpsDriftMeters = 25.0
  public static let minSuccessReburstCooldownMs: Int64 = 12_000
  public static let failureCooldownMs: Int64 = 30_000
  public static let maxOutdoorGpsAccuracyM = 100.0
  public static let maxOutdoorGpsAgeMs: Int64 = 30_000

  /// Captured ARCore VPS lock alongside the live IMU heading and GPS baseline observed at lock
  /// time so urban-canyon GPS multipath offsets do not prematurely expire the VPS lock.
  public struct VpsLock: Equatable, Sendable {
    public let latitude: Double
    public let longitude: Double
    public let altitudeM: Double?
    public let horizontalAccuracyM: Double
    public let headingDeg: Double
    public let headingAccuracyDeg: Double
    public let imuHeadingAtLockDeg: Double?
    public let gpsLatAtLock: Double?
    public let gpsLonAtLock: Double?
    public let lockedAtMs: Int64

    public init(
      latitude: Double,
      longitude: Double,
      altitudeM: Double?,
      horizontalAccuracyM: Double,
      headingDeg: Double,
      headingAccuracyDeg: Double,
      imuHeadingAtLockDeg: Double?,
      gpsLatAtLock: Double?,
      gpsLonAtLock: Double?,
      lockedAtMs: Int64
    ) {
      self.latitude = latitude
      self.longitude = longitude
      self.altitudeM = altitudeM
      self.horizontalAccuracyM = horizontalAccuracyM
      self.headingDeg = headingDeg
      self.headingAccuracyDeg = headingAccuracyDeg
      self.imuHeadingAtLockDeg = imuHeadingAtLockDeg
      self.gpsLatAtLock = gpsLatAtLock
      self.gpsLonAtLock = gpsLonAtLock
      self.lockedAtMs = lockedAtMs
    }
  }

  public struct FusedPose: Equatable, Sendable {
    public let headingDeg: Double
    public let location: CameraPoseMath.LocationFix

    public init(headingDeg: Double, location: CameraPoseMath.LocationFix) {
      self.headingDeg = headingDeg
      self.location = location
    }
  }

  /// Converts ARCore `GARGeospatialTransform.eastUpSouthQTarget` `(x, y, z, w)` into compass
  /// heading, pitch, and roll matching `CameraPoseMath`.
  ///
  /// The EUS quaternion maps OpenGL/ARKit camera coordinates (`+X` right, `+Y` up, `-Z` forward
  /// optical axis) into East-Up-South (`+X` East, `+Y` Up, `+Z` South).
  public static func fromEastUpSouthQuaternion(
    qx: Double,
    qy: Double,
    qz: Double,
    qw: Double
  ) -> CameraPoseMath.Orientation? {
    guard qx.isFinite, qy.isFinite, qz.isFinite, qw.isFinite else { return nil }
    let norm = sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    guard norm >= 1e-9 else { return nil }

    let x = qx / norm
    let y = qy / norm
    let z = qz / norm
    let w = qw / norm

    // Forward optical axis in EUS is R(q) * (0, 0, -1) = (-R02, -R12, -R22).
    var optEast = -2.0 * (x * z + w * y)
    let optUp = 2.0 * (w * x - y * z)
    var optNorth = 1.0 - 2.0 * (x * x + y * y) // -optSouth = +R22

    if hypot(optEast, optNorth) < minHeadingHorizontal {
      // Nearly vertical optical axis: fall back to horizontal projection of camera +Y (image up).
      // R(q) * (0, 1, 0) = (R01, R11, R21), with North = -South = -R21.
      let fallbackEast = 2.0 * (x * y - w * z)
      let fallbackNorth = -2.0 * (y * z + w * x)
      if hypot(fallbackEast, fallbackNorth) >= 1e-9 {
        optEast = fallbackEast
        optNorth = fallbackNorth
      } else {
        optEast = 0.0
        optNorth = 0.0
      }
    }

    guard let headingDeg = CameraPoseMath.normalizeHeadingDeg(atan2(optEast, optNorth) * 180.0 / .pi)
    else { return nil }
    let pitchDeg = asin(clamp(optUp, min: -1.0, max: 1.0)) * 180.0 / .pi

    // World Up in EUS is (0, 1, 0). Dot with camera +X_cam (col 0) and +Y_cam (col 1):
    let upDotRight = 2.0 * (x * y + w * z) // R10
    let upDotUp = 1.0 - 2.0 * (x * x + z * z) // R11
    var rollDeg = 0.0
    if hypot(upDotRight, upDotUp) >= minRollProjection {
      rollDeg = atan2(-upDotRight, upDotUp) * 180.0 / .pi
      if rollDeg == 0.0 { rollDeg = 0.0 }
    }
    return CameraPoseMath.Orientation(headingDeg: headingDeg, pitchDeg: pitchDeg, rollDeg: rollDeg)
  }

  /// Returns true when a Geospatial transform is tight enough to end a VPS localization burst early.
  public static func isLockAcceptable(
    horizontalAccuracyM: Double,
    orientationYawAccuracyDeg: Double
  ) -> Bool {
    horizontalAccuracyM.isFinite
      && orientationYawAccuracyDeg.isFinite
      && horizontalAccuracyM >= 0.0
      && horizontalAccuracyM <= maxAcceptableHorizontalAccuracyM
      && orientationYawAccuracyDeg >= 0.0
      && orientationYawAccuracyDeg <= maxAcceptableYawAccuracyDeg
  }

  /// Wraps an angle difference in degrees into `(-180, 180]`.
  public static func wrapSignedDeg(_ deg: Double) -> Double {
    guard deg.isFinite else { return 0.0 }
    var wrapped = (deg + 180.0).truncatingRemainder(dividingBy: 360.0)
    if wrapped < 0.0 { wrapped += 360.0 }
    wrapped -= 180.0
    if wrapped == -180.0 { return 180.0 }
    return wrapped == 0.0 ? 0.0 : wrapped
  }

  /// Great-circle distance in meters between two WGS84 points.
  public static func distanceMeters(
    lat1: Double,
    lon1: Double,
    lat2: Double,
    lon2: Double
  ) -> Double {
    let dLat = (lat2 - lat1) * .pi / 180.0
    let dLon = (lon2 - lon1) * .pi / 180.0
    let sinLat = sin(dLat / 2.0)
    let sinLon = sin(dLon / 2.0)
    let a = sinLat * sinLat
      + cos(lat1 * .pi / 180.0) * cos(lat2 * .pi / 180.0) * sinLon * sinLon
    return 2.0 * earthRadiusM * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
  }

  /// Measures user displacement from the lock's GPS baseline (falling back to the VPS coordinates
  /// when no GPS baseline was recorded) so static urban-canyon GPS multipath does not trigger
  /// false drift.
  static func driftFromLockMeters(
    _ lock: VpsLock,
    liveGpsLat: Double,
    liveGpsLon: Double
  ) -> Double {
    let refLat = (lock.gpsLatAtLock?.isFinite == true) ? lock.gpsLatAtLock! : lock.latitude
    let refLon = (lock.gpsLonAtLock?.isFinite == true) ? lock.gpsLonAtLock! : lock.longitude
    return distanceMeters(lat1: refLat, lon1: refLon, lat2: liveGpsLat, lon2: liveGpsLon)
  }

  /// Fuses a cached VPS lock with live CoreMotion IMU heading so subsequent AVFoundation frames
  /// retain VPS-calibrated heading and sub-meter position without continuous ARKit/ARCore drain.
  /// Returns `nil` when the lock has expired or the user moved beyond `maxVpsDriftMeters`.
  public static func fuseWithImu(
    lock: VpsLock?,
    liveImuHeadingDeg: Double?,
    liveGpsLat: Double?,
    liveGpsLon: Double?,
    nowMs: Int64
  ) -> FusedPose? {
    guard let lock else { return nil }
    let ageMs = nowMs - lock.lockedAtMs
    guard ageMs >= 0, ageMs <= maxVpsLockAgeMs else { return nil }

    if let liveGpsLat, let liveGpsLon, liveGpsLat.isFinite, liveGpsLon.isFinite {
      let movedM = driftFromLockMeters(lock, liveGpsLat: liveGpsLat, liveGpsLon: liveGpsLon)
      if movedM > maxVpsDriftMeters { return nil }
    }

    let headingDeg: Double
    if let liveImuHeadingDeg, liveImuHeadingDeg.isFinite,
      let imuAtLock = lock.imuHeadingAtLockDeg, imuAtLock.isFinite,
      let normalized = CameraPoseMath.normalizeHeadingDeg(
        liveImuHeadingDeg + wrapSignedDeg(lock.headingDeg - imuAtLock)
      )
    {
      headingDeg = normalized
    } else if let normalized = CameraPoseMath.normalizeHeadingDeg(lock.headingDeg) {
      headingDeg = normalized
    } else {
      return nil
    }

    let fix = CameraPoseMath.LocationFix(
      latitude: lock.latitude,
      longitude: lock.longitude,
      accuracyM: lock.horizontalAccuracyM,
      altitudeM: lock.altitudeM,
      headingAccuracyDeg: lock.headingAccuracyDeg,
      source: "vps",
      ageMs: ageMs
    )
    return FusedPose(headingDeg: headingDeg, location: fix)
  }

  /// Thread-safe adaptive burst controller governing when to trigger ARCore VPS localization.
  public final class BurstPolicy: @unchecked Sendable {
    private let lock = NSLock()
    private var activeLock: VpsLock?
    private var burstInProgress = false
    private var permanentlyUnavailable = false
    private var lastFailureAtMs: Int64?

    public init() {}

    public func shouldStartBurst(
      facing: String,
      arCoreConfigured: Bool,
      fineLocationGranted: Bool,
      gpsLat: Double?,
      gpsLon: Double?,
      gpsAccuracyM: Double?,
      gpsAgeMs: Int64?,
      nowMs: Int64
    ) -> Bool {
      lock.lock()
      defer { lock.unlock() }

      guard facing == "environment",
        arCoreConfigured,
        fineLocationGranted,
        !burstInProgress,
        !permanentlyUnavailable
      else { return false }

      if let lastFail = lastFailureAtMs, nowMs - lastFail < failureCooldownMs {
        return false
      }

      // Require a fresh, reasonably accurate outdoor GPS fix before pausing AVFoundation.
      guard let gpsLat, let gpsLon, gpsLat.isFinite, gpsLon.isFinite else { return false }
      guard let gpsAccuracyM, gpsAccuracyM.isFinite,
        gpsAccuracyM >= 0.0, gpsAccuracyM <= maxOutdoorGpsAccuracyM
      else { return false }
      guard let gpsAgeMs, gpsAgeMs >= 0, gpsAgeMs <= maxOutdoorGpsAgeMs else { return false }

      guard let active = activeLock else { return true }
      let ageMs = nowMs - active.lockedAtMs
      if ageMs < minSuccessReburstCooldownMs { return false }
      if ageMs >= vpsRefreshIntervalMs { return true }
      let movedM = driftFromLockMeters(active, liveGpsLat: gpsLat, liveGpsLon: gpsLon)
      return movedM >= maxVpsDriftMeters
    }

    public func tryBeginBurst() -> Bool {
      lock.lock()
      defer { lock.unlock() }
      if burstInProgress || permanentlyUnavailable { return false }
      burstInProgress = true
      return true
    }

    public func recordBurstSucceeded(_ vpsLock: VpsLock) {
      lock.lock()
      defer { lock.unlock() }
      burstInProgress = false
      activeLock = vpsLock
      lastFailureAtMs = nil
    }

    public func recordBurstFailed(permanent: Bool, nowMs: Int64) {
      lock.lock()
      defer { lock.unlock() }
      burstInProgress = false
      if permanent {
        permanentlyUnavailable = true
      } else {
        lastFailureAtMs = nowMs
      }
    }

    public func recordBurstCancelled() {
      lock.lock()
      defer { lock.unlock() }
      burstInProgress = false
    }

    public func clearLock() {
      lock.lock()
      defer { lock.unlock() }
      activeLock = nil
    }

    public var isBurstInProgress: Bool {
      lock.lock()
      defer { lock.unlock() }
      return burstInProgress
    }

    public func fuse(
      liveImuHeadingDeg: Double?,
      liveGpsLat: Double?,
      liveGpsLon: Double?,
      nowMs: Int64
    ) -> FusedPose? {
      lock.lock()
      let current = activeLock
      lock.unlock()
      return fuseWithImu(
        lock: current,
        liveImuHeadingDeg: liveImuHeadingDeg,
        liveGpsLat: liveGpsLat,
        liveGpsLon: liveGpsLon,
        nowMs: nowMs
      )
    }
  }

  private static func clamp(_ value: Double, min low: Double, max high: Double) -> Double {
    Swift.max(low, Swift.min(high, value))
  }
}
