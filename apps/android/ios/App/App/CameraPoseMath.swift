import Foundation

/// Pure-Swift IMU device pose math and JSON serialization matching the camera pose contract in
/// `packages/camera-vision/src/pose.ts` and
/// `apps/android/android/app/src/main/java/com/heliasar/overseer/CameraPoseMath.java`.
///
/// Free of UIKit/CoreMotion imports so it compiles and unit-tests directly on macOS and iPadOS.
public enum CameraPoseMath {
  private static let minHeadingHorizontal = 0.05
  private static let minRollProjection = 1e-4
  private static let maxLocationAgeMs: Int64 = 86_400_000
  private static let maxSpatialPlanes = 32
  private static let maxSpatialAnchors = 32
  private static let maxBoundedTextLength = 64
  private static let maxDepthMeters = 10_000.0
  private static let validPoseFrames: Set<String> = ["enu", "ecef", "world", "anchor"]
  private static let validPoseSources: Set<String> = [
    "gps", "vps", "arcore-geospatial", "arkit-world", "imu",
  ]
  private static let validPlaneTypes: Set<String> = ["horizontal", "vertical", "other"]

  public struct RotationMatrix3x3: Sendable {
    public let m11, m12, m13: Double
    public let m21, m22, m23: Double
    public let m31, m32, m33: Double

    public init(
      m11: Double, m12: Double, m13: Double,
      m21: Double, m22: Double, m23: Double,
      m31: Double, m32: Double, m33: Double
    ) {
      self.m11 = m11
      self.m12 = m12
      self.m13 = m13
      self.m21 = m21
      self.m22 = m22
      self.m23 = m23
      self.m31 = m31
      self.m32 = m32
      self.m33 = m33
    }
  }

  public struct Orientation: Equatable, Sendable {
    public let headingDeg: Double?
    public let pitchDeg: Double
    public let rollDeg: Double

    public init(headingDeg: Double?, pitchDeg: Double, rollDeg: Double) {
      self.headingDeg = headingDeg
      self.pitchDeg = pitchDeg
      self.rollDeg = rollDeg
    }
  }

  public struct LocationFix: Equatable, Sendable {
    public let latitude: Double
    public let longitude: Double
    public let accuracyM: Double?
    public let altitudeM: Double?
    public let headingAccuracyDeg: Double?
    public let source: String
    public let ageMs: Int64?

    public init(
      latitude: Double,
      longitude: Double,
      accuracyM: Double? = nil,
      altitudeM: Double? = nil,
      headingAccuracyDeg: Double? = nil,
      source: String = "gps",
      ageMs: Int64? = nil
    ) {
      self.latitude = latitude
      self.longitude = longitude
      self.accuracyM = accuracyM
      self.altitudeM = altitudeM
      self.headingAccuracyDeg = headingAccuracyDeg
      self.source = source
      self.ageMs = ageMs
    }
  }

  public struct Vector3: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let z: Double

    public init(x: Double, y: Double, z: Double) {
      self.x = x
      self.y = y
      self.z = z
    }
  }

  public struct Quaternion: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let z: Double
    public let w: Double

    public init(x: Double, y: Double, z: Double, w: Double) {
      self.x = x
      self.y = y
      self.z = z
      self.w = w
    }
  }

  /// Optional 6DoF AR world-tracking pose (e.g., ARKit / ARCore VIO or VPS) matching `FrameWorldPoseSchema`.
  public struct WorldPose: Equatable, Sendable {
    public let frame: String
    public let positionM: Vector3
    public let rotation: Quaternion?
    public let tracking: String
    public let source: String
    public let timestampMs: Int64?
    public let confidence: Double?

    public init(
      frame: String,
      positionM: Vector3,
      rotation: Quaternion? = nil,
      tracking: String,
      source: String,
      timestampMs: Int64? = nil,
      confidence: Double? = nil
    ) {
      self.frame = frame
      self.positionM = positionM
      self.rotation = rotation
      self.tracking = tracking
      self.source = source
      self.timestampMs = timestampMs
      self.confidence = confidence
    }
  }

  /// Half-extents along a detected plane's local X and Z axes (meters), matching `SpatialPlaneSchema.halfExtentsM`.
  public struct HalfExtents2D: Equatable, Sendable {
    public let x: Double
    public let z: Double

    public init(x: Double, z: Double) {
      self.x = x
      self.z = z
    }
  }

  /// Optional detected AR surface plane summary matching `SpatialPlaneSchema`.
  public struct SpatialPlane: Equatable, Sendable {
    public let id: String
    public let type: String
    public let positionM: Vector3
    public let rotation: Quaternion?
    public let halfExtentsM: HalfExtents2D?
    public let tracking: String
    public let updatedAtMs: Int64?

    public init(
      id: String,
      type: String,
      positionM: Vector3,
      rotation: Quaternion? = nil,
      halfExtentsM: HalfExtents2D? = nil,
      tracking: String,
      updatedAtMs: Int64? = nil
    ) {
      self.id = id
      self.type = type
      self.positionM = positionM
      self.rotation = rotation
      self.halfExtentsM = halfExtentsM
      self.tracking = tracking
      self.updatedAtMs = updatedAtMs
    }
  }

  /// Optional persistent or session-scoped AR spatial anchor summary matching `SpatialAnchorSchema`.
  public struct SpatialAnchor: Equatable, Sendable {
    public let id: String
    public let label: String?
    public let positionM: Vector3
    public let rotation: Quaternion?
    public let tracking: String
    public let updatedAtMs: Int64?

    public init(
      id: String,
      label: String? = nil,
      positionM: Vector3,
      rotation: Quaternion? = nil,
      tracking: String,
      updatedAtMs: Int64? = nil
    ) {
      self.id = id
      self.label = label
      self.positionM = positionM
      self.rotation = rotation
      self.tracking = tracking
      self.updatedAtMs = updatedAtMs
    }
  }

  /// Optional lightweight AR depth sensor summary matching `FrameDepthSummarySchema`.
  public struct DepthSummary: Equatable, Sendable {
    public let available: Bool
    public let nearM: Double?
    public let farM: Double?
    public let confidence: Double?

    public init(
      available: Bool,
      nearM: Double? = nil,
      farM: Double? = nil,
      confidence: Double? = nil
    ) {
      self.available = available
      self.nearM = nearM
      self.farM = farM
      self.confidence = confidence
    }
  }

  public struct FramePoseSnapshot: Equatable, Sendable {
    public let facing: String?
    public let headingDeg: Double?
    public let pitchDeg: Double?
    public let rollDeg: Double?
    public let angularVelDegPerSec: Double?
    public let location: LocationFix?
    public let world: WorldPose?
    public let planes: [SpatialPlane]?
    public let anchors: [SpatialAnchor]?
    public let depth: DepthSummary?

    public init(
      facing: String?,
      headingDeg: Double?,
      pitchDeg: Double?,
      rollDeg: Double?,
      angularVelDegPerSec: Double?,
      location: LocationFix?,
      world: WorldPose? = nil,
      planes: [SpatialPlane]? = nil,
      anchors: [SpatialAnchor]? = nil,
      depth: DepthSummary? = nil
    ) {
      self.facing = facing
      self.headingDeg = headingDeg
      self.pitchDeg = pitchDeg
      self.rollDeg = rollDeg
      self.angularVelDegPerSec = angularVelDegPerSec
      self.location = location
      self.world = world
      self.planes = planes
      self.anchors = anchors
      self.depth = depth
    }
  }

  /// Computes camera orientation from CoreMotion's `CMAttitude.rotationMatrix` (device -> reference).
  ///
  /// Under `.xTrueNorthZVertical` or `.xMagneticNorthZVertical`, the reference frame is
  /// (+X = North, +Y = West, +Z = Up). Converting to ENU (+E = -Y_ref, +N = +X_ref, +U = +Z_ref)
  /// gives row-major ENU matrix R with:
  ///   row 0 (East)  = (-m21, -m22, -m23)
  ///   row 1 (North) = ( m11,  m12,  m13)
  ///   row 2 (Up)    = ( m31,  m32,  m33)
  ///
  /// When `northReferenced` is false (e.g., `.xArbitraryCorrectedZVertical`), `headingDeg` is nil
  /// while gravity-referenced `pitchDeg` and `rollDeg` remain exact.
  ///
  /// `displayRotationDeg` uses the same physical CCW rotation quadrants as Android:
  ///   0   = portrait (home/bottom edge at bottom)
  ///   90  = landscapeRight (rotated 90° CCW, top edge on the left)
  ///   180 = portraitUpsideDown
  ///   270 = landscapeLeft (rotated 90° CW, top edge on the right)
  public static func fromCoreMotionMatrix(
    _ m: RotationMatrix3x3,
    displayRotationDeg: Int,
    facing: String,
    northReferenced: Bool
  ) -> Orientation? {
    let entries = [m.m11, m.m12, m.m13, m.m21, m.m22, m.m23, m.m31, m.m32, m.m33]
    guard entries.allSatisfy(\.isFinite) else { return nil }

    let r00 = -m.m21
    let r01 = -m.m22
    let r02 = -m.m23
    let r10 = m.m11
    let r11 = m.m12
    let r12 = m.m13
    let r20 = m.m31
    let r21 = m.m32
    let r22 = m.m33

    let (upX, upY, rightX, rightY) = screenAxes(displayRotationDeg)
    let frontCamera = facing == "user"
    let optZ = frontCamera ? 1.0 : -1.0

    var headingDeg: Double? = nil
    if northReferenced {
      var optEast = r02 * optZ
      var optNorth = r12 * optZ
      let horizontal = hypot(optEast, optNorth)
      if horizontal < minHeadingHorizontal {
        let sign = frontCamera ? -1.0 : 1.0
        let fallbackEast = sign * (r00 * upX + r01 * upY)
        let fallbackNorth = sign * (r10 * upX + r11 * upY)
        if hypot(fallbackEast, fallbackNorth) < 1e-9 {
          optEast = 0.0
          optNorth = 0.0
        } else {
          optEast = fallbackEast
          optNorth = fallbackNorth
        }
      }
      headingDeg = normalizeHeadingDeg(atan2(optEast, optNorth) * 180.0 / .pi)
    }

    let optUp = r22 * optZ
    let pitchDeg = asin(clamp(optUp, min: -1.0, max: 1.0)) * 180.0 / .pi

    // Right-handed camera frame (-Z_cam = optical axis, +Y_cam = image up, +X_cam = +Y_cam x +Z_cam):
    // +X_cam is +right for rear camera and -right for unmirrored front camera, so camera-to-world
    // gravity alignment follows `Rx(pitchDeg) * Rz(-rollDeg)`.
    let upDotRight = (r20 * rightX + r21 * rightY) * (frontCamera ? -1.0 : 1.0)
    let upDotUp = r20 * upX + r21 * upY
    var rollDeg = 0.0
    if hypot(upDotRight, upDotUp) >= minRollProjection {
      rollDeg = atan2(-upDotRight, upDotUp) * 180.0 / .pi
      if rollDeg == 0.0 { rollDeg = 0.0 }
    }

    return Orientation(headingDeg: headingDeg, pitchDeg: pitchDeg, rollDeg: rollDeg)
  }

  /// Gravity-only pitch and roll fallback (`CMDeviceMotion.gravity` points downward in device coords).
  public static func fromGravity(
    gx: Double,
    gy: Double,
    gz: Double,
    displayRotationDeg: Int,
    facing: String
  ) -> Orientation? {
    guard gx.isFinite, gy.isFinite, gz.isFinite else { return nil }
    let norm = sqrt(gx * gx + gy * gy + gz * gz)
    guard norm >= 1e-6 else { return nil }

    let r20 = -gx / norm
    let r21 = -gy / norm
    let r22 = -gz / norm

    let (upX, upY, rightX, rightY) = screenAxes(displayRotationDeg)
    let frontCamera = facing == "user"
    let optZ = frontCamera ? 1.0 : -1.0

    let pitchDeg = asin(clamp(r22 * optZ, min: -1.0, max: 1.0)) * 180.0 / .pi
    let upDotRight = (r20 * rightX + r21 * rightY) * (frontCamera ? -1.0 : 1.0)
    let upDotUp = r20 * upX + r21 * upY
    var rollDeg = 0.0
    if hypot(upDotRight, upDotUp) >= minRollProjection {
      rollDeg = atan2(-upDotRight, upDotUp) * 180.0 / .pi
      if rollDeg == 0.0 { rollDeg = 0.0 }
    }

    return Orientation(headingDeg: nil, pitchDeg: pitchDeg, rollDeg: rollDeg)
  }

  /// Rotational speed magnitude in degrees per second from rad/s; returns 0 for non-finite input.
  public static func angularVelocityDegPerSec(wx: Double, wy: Double, wz: Double) -> Double {
    guard wx.isFinite, wy.isFinite, wz.isFinite else { return 0.0 }
    return sqrt(wx * wx + wy * wy + wz * wz) * 180.0 / .pi
  }

  /// Wraps any finite angle in degrees into `[0, 360)`.
  public static func normalizeHeadingDeg(_ deg: Double) -> Double? {
    guard deg.isFinite else { return nil }
    if deg == 0.0 { return 0.0 }
    if deg > 0.0 && deg < 360.0 { return deg }
    var wrapped = deg.truncatingRemainder(dividingBy: 360.0)
    if wrapped < 0.0 { wrapped += 360.0 }
    if wrapped >= 360.0 || wrapped == 0.0 { return 0.0 }
    return wrapped
  }

  /// Serializes a pose snapshot into a schema-bounded dictionary matching `FramePoseSchema`.
  public static func toPoseDictionary(_ pose: FramePoseSnapshot?) -> [String: Any] {
    guard let pose else { return [:] }
    var dict: [String: Any] = [:]

    if pose.facing == "user" || pose.facing == "environment", let facing = pose.facing {
      dict["facing"] = facing
    }
    if let heading = pose.headingDeg, heading.isFinite,
      let normalized = normalizeHeadingDeg(round2(heading))
    {
      dict["headingDeg"] = normalized
    }
    if let pitch = pose.pitchDeg, pitch.isFinite {
      dict["pitchDeg"] = round2(clamp(pitch, min: -90.0, max: 90.0))
    }
    if let roll = pose.rollDeg, roll.isFinite {
      dict["rollDeg"] = round2(clamp(roll, min: -180.0, max: 180.0))
    }
    if let angularVel = pose.angularVelDegPerSec, angularVel.isFinite, angularVel >= 0.0 {
      dict["angularVelDegPerSec"] = round2(clamp(angularVel, min: 0.0, max: 3_600.0))
    }
    if let location = pose.location, let locDict = locationToDictionary(location) {
      dict["location"] = locDict
    }
    if let world = pose.world, let worldDict = worldPoseToDictionary(world) {
      dict["world"] = worldDict
    }
    if let planes = pose.planes {
      let serialized = Array(planes.compactMap(planeToDictionary).prefix(maxSpatialPlanes))
      if !serialized.isEmpty {
        dict["planes"] = serialized
      }
    }
    if let anchors = pose.anchors {
      let serialized = Array(anchors.compactMap(anchorToDictionary).prefix(maxSpatialAnchors))
      if !serialized.isEmpty {
        dict["anchors"] = serialized
      }
    }
    if let depth = pose.depth, let depthDict = depthToDictionary(depth) {
      dict["depth"] = depthDict
    }
    return dict
  }

  public static func toPoseJsonString(_ pose: FramePoseSnapshot?) -> String? {
    let dict = toPoseDictionary(pose)
    guard !dict.isEmpty else { return nil }
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]) else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }

  public static func toPoseTrackJsonLine(atMs: Int64, pose: FramePoseSnapshot?) -> String? {
    let record: [String: Any] = [
      "atMs": max(Int64(0), atMs),
      "pose": toPoseDictionary(pose),
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private static func locationToDictionary(_ loc: LocationFix) -> [String: Any]? {
    guard loc.latitude.isFinite, loc.longitude.isFinite,
      loc.latitude >= -90.0, loc.latitude <= 90.0,
      loc.longitude >= -180.0, loc.longitude <= 180.0,
      loc.source == "gps" || loc.source == "vps"
    else { return nil }

    if let age = loc.ageMs, age < 0 || age > maxLocationAgeMs {
      return nil
    }

    var dict: [String: Any] = [
      "latitude": loc.latitude,
      "longitude": loc.longitude,
      "source": loc.source,
    ]
    if let accuracy = loc.accuracyM, accuracy.isFinite, accuracy >= 0.0, accuracy <= 100_000.0 {
      dict["accuracyM"] = round2(accuracy)
    }
    if let altitude = loc.altitudeM, altitude.isFinite, altitude >= -1_000.0, altitude <= 100_000.0 {
      dict["altitudeM"] = round2(altitude)
    }
    if let headingAcc = loc.headingAccuracyDeg, headingAcc.isFinite,
      headingAcc >= 0.0, headingAcc <= 180.0
    {
      dict["headingAccuracyDeg"] = round2(headingAcc)
    }
    if let age = loc.ageMs {
      dict["ageMs"] = age
    }
    return dict
  }

  private static func isValidTrackingState(_ tracking: String) -> Bool {
    tracking == "normal" || tracking == "limited" || tracking == "none"
  }

  private static func vector3ToDictionary(_ vec: Vector3) -> [String: Double]? {
    guard vec.x.isFinite, vec.y.isFinite, vec.z.isFinite else { return nil }
    return [
      "x": round4(vec.x),
      "y": round4(vec.y),
      "z": round4(vec.z),
    ]
  }

  private static func sanitizeBoundedText(_ raw: String, maxLength: Int = maxBoundedTextLength)
    -> String?
  {
    var result = ""
    result.reserveCapacity(min(raw.count, maxLength))
    var pendingSpace = false
    for scalar in raw.unicodeScalars {
      let cat = scalar.properties.generalCategory
      let isIgnoredOrSpace =
        cat == .control || cat == .format || scalar.properties.isWhitespace
      if isIgnoredOrSpace {
        if !result.isEmpty {
          pendingSpace = true
        }
        continue
      }
      if pendingSpace {
        if result.count + 1 >= maxLength { break }
        result.append(" ")
        pendingSpace = false
      }
      if result.count >= maxLength { break }
      result.unicodeScalars.append(scalar)
    }
    let trimmed = result.trimmingCharacters(in: .whitespaces)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func quaternionToDictionary(_ quat: Quaternion) -> [String: Double]? {
    guard quat.x.isFinite, quat.y.isFinite, quat.z.isFinite, quat.w.isFinite else { return nil }
    let norm = sqrt(quat.x * quat.x + quat.y * quat.y + quat.z * quat.z + quat.w * quat.w)
    guard norm > 1e-6 else { return nil }
    return [
      "x": round4(quat.x / norm),
      "y": round4(quat.y / norm),
      "z": round4(quat.z / norm),
      "w": round4(quat.w / norm),
    ]
  }

  private static func worldPoseToDictionary(_ world: WorldPose) -> [String: Any]? {
    guard validPoseFrames.contains(world.frame),
      validPoseSources.contains(world.source),
      isValidTrackingState(world.tracking),
      let pos = vector3ToDictionary(world.positionM)
    else { return nil }

    var dict: [String: Any] = [
      "frame": world.frame,
      "positionM": pos,
      "tracking": world.tracking,
      "source": world.source,
    ]
    if let rot = world.rotation {
      guard let rotDict = quaternionToDictionary(rot) else { return nil }
      dict["rotation"] = rotDict
    }
    if let ts = world.timestampMs, ts >= 0 {
      dict["timestampMs"] = ts
    }
    if let conf = world.confidence, conf.isFinite, conf >= 0.0, conf <= 1.0 {
      dict["confidence"] = round4(conf)
    }
    return dict
  }

  private static func planeToDictionary(_ plane: SpatialPlane) -> [String: Any]? {
    guard let id = sanitizeBoundedText(plane.id),
      validPlaneTypes.contains(plane.type),
      isValidTrackingState(plane.tracking),
      let pos = vector3ToDictionary(plane.positionM)
    else { return nil }

    var dict: [String: Any] = [
      "id": id,
      "type": plane.type,
      "positionM": pos,
      "tracking": plane.tracking,
    ]
    if let rot = plane.rotation {
      guard let rotDict = quaternionToDictionary(rot) else { return nil }
      dict["rotation"] = rotDict
    }
    if let halfExtents = plane.halfExtentsM {
      guard halfExtents.x.isFinite, halfExtents.z.isFinite,
        halfExtents.x >= 0.0, halfExtents.z >= 0.0
      else { return nil }
      dict["halfExtentsM"] = [
        "x": round4(halfExtents.x),
        "z": round4(halfExtents.z),
      ]
    }
    if let updatedAtMs = plane.updatedAtMs, updatedAtMs >= 0 {
      dict["updatedAtMs"] = updatedAtMs
    }
    return dict
  }

  private static func anchorToDictionary(_ anchor: SpatialAnchor) -> [String: Any]? {
    guard let id = sanitizeBoundedText(anchor.id),
      isValidTrackingState(anchor.tracking),
      let pos = vector3ToDictionary(anchor.positionM)
    else { return nil }

    var dict: [String: Any] = [
      "id": id,
      "positionM": pos,
      "tracking": anchor.tracking,
    ]
    if let rawLabel = anchor.label, let label = sanitizeBoundedText(rawLabel) {
      dict["label"] = label
    }
    if let rot = anchor.rotation {
      guard let rotDict = quaternionToDictionary(rot) else { return nil }
      dict["rotation"] = rotDict
    }
    if let updatedAtMs = anchor.updatedAtMs, updatedAtMs >= 0 {
      dict["updatedAtMs"] = updatedAtMs
    }
    return dict
  }

  private static func depthToDictionary(_ depth: DepthSummary) -> [String: Any]? {
    if let near = depth.nearM {
      guard near.isFinite, near >= 0.0, near <= maxDepthMeters else { return nil }
    }
    if let far = depth.farM {
      guard far.isFinite, far >= 0.0, far <= maxDepthMeters else { return nil }
    }
    if let near = depth.nearM, let far = depth.farM, near > far {
      return nil
    }
    if let conf = depth.confidence {
      guard conf.isFinite, conf >= 0.0, conf <= 1.0 else { return nil }
    }

    var dict: [String: Any] = ["available": depth.available]
    if let near = depth.nearM { dict["nearM"] = round4(near) }
    if let far = depth.farM { dict["farM"] = round4(far) }
    if let conf = depth.confidence { dict["confidence"] = round4(conf) }
    return dict
  }

  private static func screenAxes(_ displayRotationDeg: Int) -> (Double, Double, Double, Double) {
    let mod = ((displayRotationDeg % 360) + 360) % 360
    switch mod {
    case 90:
      return (1.0, 0.0, 0.0, -1.0)
    case 180:
      return (0.0, -1.0, -1.0, 0.0)
    case 270:
      return (-1.0, 0.0, 0.0, 1.0)
    default:
      return (0.0, 1.0, 1.0, 0.0)
    }
  }

  private static func round2(_ value: Double) -> Double {
    let rounded = (value * 100.0).rounded() / 100.0
    return rounded == 0.0 ? 0.0 : rounded
  }

  private static func round4(_ value: Double) -> Double {
    let rounded = (value * 10_000.0).rounded() / 10_000.0
    return rounded == 0.0 ? 0.0 : rounded
  }

  private static func clamp(_ value: Double, min low: Double, max high: Double) -> Double {
    Swift.max(low, Swift.min(high, value))
  }
}
