import Foundation

private var failures = 0
private var passed = 0

private func check(_ condition: Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
  if condition {
    passed += 1
  } else {
    failures += 1
    fputs("FAIL \(file):\(line): \(message)\n", stderr)
  }
}

private func checkClose(
  _ actual: Double?,
  _ expected: Double,
  eps: Double = 1e-4,
  _ label: String,
  file: StaticString = #file,
  line: UInt = #line
) {
  guard let actual else {
    check(false, "\(label): expected \(expected), got nil", file: file, line: line)
    return
  }
  check(
    abs(actual - expected) <= eps,
    "\(label): expected \(expected) (±\(eps)), got \(actual)",
    file: file,
    line: line
  )
}

/// Builds a CoreMotion rotation matrix (device -> reference where +X=North, +Y=West, +Z=Up)
/// from device axes expressed in ENU `[E, N, U]`.
private func cmMatrixFromEnu(_ xDev: [Double], _ yDev: [Double], _ zDev: [Double])
  -> CameraPoseMath.RotationMatrix3x3
{
  // In CoreMotion ref: X_ref = North = enu[1], Y_ref = West = -enu[0], Z_ref = Up = enu[2].
  return CameraPoseMath.RotationMatrix3x3(
    m11: xDev[1], m12: yDev[1], m13: zDev[1],
    m21: -xDev[0], m22: -yDev[0], m23: -zDev[0],
    m31: xDev[2], m32: yDev[2], m33: zDev[2]
  )
}

private func testPoseMath() {
  // 1. Portrait upright, rear facing North, front facing South.
  let uprightNorth = cmMatrixFromEnu([1, 0, 0], [0, 0, 1], [0, -1, 0])
  let rear = CameraPoseMath.fromCoreMotionMatrix(
    uprightNorth, displayRotationDeg: 0, facing: "environment", northReferenced: true
  )
  checkClose(rear?.headingDeg, 0.0, "portrait rear heading North")
  checkClose(rear?.pitchDeg, 0.0, "portrait rear pitch")
  checkClose(rear?.rollDeg, 0.0, "portrait rear roll")

  let front = CameraPoseMath.fromCoreMotionMatrix(
    uprightNorth, displayRotationDeg: 0, facing: "user", northReferenced: true
  )
  checkClose(front?.headingDeg, 180.0, "portrait front heading South")
  checkClose(front?.pitchDeg, 0.0, "portrait front pitch")
  checkClose(front?.rollDeg, 0.0, "portrait front roll")

  // 2. iPad Mini 8 on tilted desk stand (+25 deg upward front camera).
  let lean = 25.0 * .pi / 180.0
  let stand = cmMatrixFromEnu(
    [1, 0, 0],
    [0, sin(lean), cos(lean)],
    [0, -cos(lean), sin(lean)]
  )
  let standFront = CameraPoseMath.fromCoreMotionMatrix(
    stand, displayRotationDeg: 0, facing: "user", northReferenced: true
  )
  checkClose(standFront?.headingDeg, 180.0, "desk stand front heading")
  checkClose(standFront?.pitchDeg, 25.0, "desk stand front pitch +25")
  checkClose(standFront?.rollDeg, 0.0, "desk stand front roll 0")

  let standRear = CameraPoseMath.fromCoreMotionMatrix(
    stand, displayRotationDeg: 0, facing: "environment", northReferenced: true
  )
  checkClose(standRear?.headingDeg, 0.0, "desk stand rear heading")
  checkClose(standRear?.pitchDeg, -25.0, "desk stand rear pitch -25")
  checkClose(standRear?.rollDeg, 0.0, "desk stand rear roll 0")

  // 3. Gravity fallback matches matrix pitch/roll for tilted desk stand.
  let gravFront = CameraPoseMath.fromGravity(
    gx: 0.0, gy: -cos(lean), gz: -sin(lean), displayRotationDeg: 0, facing: "user"
  )
  check(gravFront?.headingDeg == nil, "gravity-only heading is nil")
  checkClose(gravFront?.pitchDeg, 25.0, "gravity fallback front pitch +25")
  checkClose(gravFront?.rollDeg, 0.0, "gravity fallback front roll 0")

  // 4. Clockwise tilt (+20 deg): rear reports +20 deg, unmirrored front reports -20 deg
  //    (matching right-handed camera-to-world alignment Rx(pitch) * Rz(-roll)).
  let tilt = 20.0 * .pi / 180.0
  let tilted = cmMatrixFromEnu(
    [cos(tilt), 0, -sin(tilt)],
    [sin(tilt), 0, cos(tilt)],
    [0, -1, 0]
  )
  let tiltedRear = CameraPoseMath.fromCoreMotionMatrix(
    tilted, displayRotationDeg: 0, facing: "environment", northReferenced: true
  )
  let tiltedFront = CameraPoseMath.fromCoreMotionMatrix(
    tilted, displayRotationDeg: 0, facing: "user", northReferenced: true
  )
  checkClose(tiltedRear?.rollDeg, 20.0, "CW tilt rear roll +20")
  checkClose(tiltedFront?.rollDeg, -20.0, "CW tilt front roll -20")

  // 5. Level landscapeRight (90 deg CCW) and landscapeLeft (270 deg CCW) report 0 roll.
  let rot90 = cmMatrixFromEnu([0, 0, 1], [-1, 0, 0], [0, -1, 0])
  let landRightFront = CameraPoseMath.fromCoreMotionMatrix(
    rot90, displayRotationDeg: 90, facing: "user", northReferenced: true
  )
  checkClose(landRightFront?.headingDeg, 180.0, "landscapeRight front heading")
  checkClose(landRightFront?.pitchDeg, 0.0, "landscapeRight front pitch")
  checkClose(landRightFront?.rollDeg, 0.0, "landscapeRight front roll")

  let rot270 = cmMatrixFromEnu([0, 0, -1], [1, 0, 0], [0, -1, 0])
  let landLeftRear = CameraPoseMath.fromCoreMotionMatrix(
    rot270, displayRotationDeg: 270, facing: "environment", northReferenced: true
  )
  checkClose(landLeftRear?.headingDeg, 0.0, "landscapeLeft rear heading")
  checkClose(landLeftRear?.pitchDeg, 0.0, "landscapeLeft rear pitch")
  checkClose(landLeftRear?.rollDeg, 0.0, "landscapeLeft rear roll")

  // 6. Arbitrary (non-north-referenced) frame omits headingDeg while keeping pitch/roll.
  let arb = CameraPoseMath.fromCoreMotionMatrix(
    stand, displayRotationDeg: 0, facing: "user", northReferenced: false
  )
  check(arb?.headingDeg == nil, "non-north-referenced omits headingDeg")
  checkClose(arb?.pitchDeg, 25.0, "non-north-referenced keeps pitchDeg")

  // 7. Wire JSON schema bounds clamping and stale location rejection.
  let stale = CameraPoseMath.FramePoseSnapshot(
    facing: "user",
    headingDeg: 359.996,
    pitchDeg: 120.0,
    rollDeg: -220.0,
    angularVelDegPerSec: 4_500.0,
    location: CameraPoseMath.LocationFix(
      latitude: 41.4,
      longitude: -2.1,
      accuracyM: 8.0,
      altitudeM: 50.0,
      headingAccuracyDeg: 10.0,
      source: "gps",
      ageMs: 86_400_001
    )
  )
  let dict = CameraPoseMath.toPoseDictionary(stale)
  check(dict["facing"] as? String == "user", "facing serialized")
  checkClose(dict["headingDeg"] as? Double, 0.0, "359.996 wraps to 0.0")
  checkClose(dict["pitchDeg"] as? Double, 90.0, "pitch clamped to 90")
  checkClose(dict["rollDeg"] as? Double, -180.0, "roll clamped to -180")
  checkClose(dict["angularVelDegPerSec"] as? Double, 3_600.0, "angularVel clamped to 3600")
  check(dict["location"] == nil, "stale >24h location dropped")

  let valid = CameraPoseMath.FramePoseSnapshot(
    facing: "environment",
    headingDeg: 90.125,
    pitchDeg: -4.5,
    rollDeg: 1.25,
    angularVelDegPerSec: 12.34,
    location: CameraPoseMath.LocationFix(
      latitude: 41.387,
      longitude: 2.170,
      accuracyM: 6.5,
      altitudeM: 22.0,
      headingAccuracyDeg: 8.0,
      source: "gps",
      ageMs: 500
    )
  )
  let line = CameraPoseMath.toPoseTrackJsonLine(atMs: 1250, pose: valid)
  check(line != nil && !(line!.contains("\n")), "pose track JSONL is single-line")

  // 8. Optional AR fields are omitted when nil (100% backward-compatible wire JSON).
  let validDict = CameraPoseMath.toPoseDictionary(valid)
  check(validDict["world"] == nil, "world omitted when nil")
  check(validDict["planes"] == nil, "planes omitted when nil")
  check(validDict["anchors"] == nil, "anchors omitted when nil")
  check(validDict["depth"] == nil, "depth omitted when nil")

  // 9. AR-ready fields (world, planes, anchors, depth) match `packages/camera-vision/src/pose.ts`.
  let arPose = CameraPoseMath.FramePoseSnapshot(
    facing: "environment",
    headingDeg: 45.0,
    pitchDeg: -10.0,
    rollDeg: 2.0,
    angularVelDegPerSec: 3.5,
    location: nil,
    world: CameraPoseMath.WorldPose(
      frame: "world",
      positionM: CameraPoseMath.Vector3(x: 1.23456, y: -0.5, z: 2.0),
      rotation: CameraPoseMath.Quaternion(x: 0.0, y: 0.0, z: 0.0, w: 2.0),
      tracking: "normal",
      source: "arkit-world",
      timestampMs: 42_000,
      confidence: 0.95
    ),
    planes: [
      CameraPoseMath.SpatialPlane(
        id: "  plane-1\u{202E}\t\n  ",
        type: "horizontal",
        positionM: CameraPoseMath.Vector3(x: 0.5, y: -0.75, z: -1.2),
        rotation: CameraPoseMath.Quaternion(x: 0.0, y: 0.0, z: 0.0, w: 1.0),
        halfExtentsM: CameraPoseMath.HalfExtents2D(x: 0.7, z: 0.4),
        tracking: "normal",
        updatedAtMs: 42_100
      ),
    ],
    anchors: [
      CameraPoseMath.SpatialAnchor(
        id: "anchor-1",
        label: "coffee\u{0007}\nmug  ",
        positionM: CameraPoseMath.Vector3(x: 0.25, y: -0.7, z: -1.0),
        rotation: CameraPoseMath.Quaternion(x: 0.0, y: 1.0, z: 0.0, w: 0.0),
        tracking: "normal",
        updatedAtMs: 42_200
      ),
    ],
    depth: CameraPoseMath.DepthSummary(
      available: true,
      nearM: 0.45,
      farM: 4.8,
      confidence: 0.9
    )
  )

  let arJson = CameraPoseMath.toPoseJsonString(arPose)
  check(arJson != nil, "AR pose serializes to JSON")
  if let arJson,
    let data = arJson.data(using: .utf8),
    let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  {
    let world = parsed["world"] as? [String: Any]
    check(world?["frame"] as? String == "world", "world.frame round-trips")
    check(world?["tracking"] as? String == "normal", "world.tracking round-trips")
    check(world?["source"] as? String == "arkit-world", "world.source round-trips")
    check((world?["timestampMs"] as? NSNumber)?.int64Value == 42_000, "world.timestampMs round-trips")
    checkClose(world?["confidence"] as? Double, 0.95, "world.confidence round-trips")
    let worldPos = world?["positionM"] as? [String: Any]
    checkClose(worldPos?["x"] as? Double, 1.2346, "world.positionM.x rounded to 4 decimals")
    checkClose(worldPos?["y"] as? Double, -0.5, "world.positionM.y round-trips")
    checkClose(worldPos?["z"] as? Double, 2.0, "world.positionM.z round-trips")
    let worldRot = world?["rotation"] as? [String: Any]
    checkClose(worldRot?["w"] as? Double, 1.0, "world.rotation normalized to unit quaternion")

    let planes = parsed["planes"] as? [[String: Any]]
    check(planes?.count == 1, "planes array count == 1")
    check(planes?.first?["id"] as? String == "plane-1", "plane.id strips bidi/control chars")
    check(planes?.first?["type"] as? String == "horizontal", "plane.type round-trips")
    check(planes?.first?["tracking"] as? String == "normal", "plane.tracking round-trips")
    check((planes?.first?["updatedAtMs"] as? NSNumber)?.int64Value == 42_100, "plane.updatedAtMs round-trips")
    let planePos = planes?.first?["positionM"] as? [String: Any]
    checkClose(planePos?["x"] as? Double, 0.5, "plane.positionM.x round-trips")
    let halfExtents = planes?.first?["halfExtentsM"] as? [String: Any]
    checkClose(halfExtents?["x"] as? Double, 0.7, "plane.halfExtentsM.x round-trips")
    checkClose(halfExtents?["z"] as? Double, 0.4, "plane.halfExtentsM.z round-trips")

    let anchors = parsed["anchors"] as? [[String: Any]]
    check(anchors?.count == 1, "anchors array count == 1")
    check(anchors?.first?["id"] as? String == "anchor-1", "anchor.id round-trips")
    check(anchors?.first?["label"] as? String == "coffee mug", "anchor.label sanitizes control chars")
    check(anchors?.first?["tracking"] as? String == "normal", "anchor.tracking round-trips")
    check((anchors?.first?["updatedAtMs"] as? NSNumber)?.int64Value == 42_200, "anchor.updatedAtMs round-trips")
    let anchorRot = anchors?.first?["rotation"] as? [String: Any]
    checkClose(anchorRot?["y"] as? Double, 1.0, "anchor.rotation round-trips")

    let depth = parsed["depth"] as? [String: Any]
    check(depth?["available"] as? Bool == true, "depth.available round-trips")
    checkClose(depth?["nearM"] as? Double, 0.45, "depth.nearM round-trips")
    checkClose(depth?["farM"] as? Double, 4.8, "depth.farM round-trips")
    checkClose(depth?["confidence"] as? Double, 0.9, "depth.confidence round-trips")
  } else {
    check(false, "AR pose JSON failed to parse")
  }

  // 10. Unavailable depth `{ available: false }` serializes cleanly; planes/anchors cap at 32 items.
  let cappedPose = CameraPoseMath.FramePoseSnapshot(
    facing: "environment",
    headingDeg: 0.0,
    pitchDeg: 0.0,
    rollDeg: 0.0,
    angularVelDegPerSec: 0.0,
    location: nil,
    planes: (0..<40).map { i in
      CameraPoseMath.SpatialPlane(
        id: "plane-\(i)-\(String(repeating: "x", count: 80))",
        type: "vertical",
        positionM: CameraPoseMath.Vector3(x: Double(i), y: 0, z: 0),
        tracking: "limited"
      )
    },
    anchors: (0..<40).map { i in
      CameraPoseMath.SpatialAnchor(
        id: "anchor-\(i)",
        label: String(repeating: "a", count: 80),
        positionM: CameraPoseMath.Vector3(x: 0, y: Double(i), z: 0),
        tracking: "normal"
      )
    },
    depth: CameraPoseMath.DepthSummary(available: false)
  )
  let cappedDict = CameraPoseMath.toPoseDictionary(cappedPose)
  let cappedPlanes = cappedDict["planes"] as? [[String: Any]]
  let cappedAnchors = cappedDict["anchors"] as? [[String: Any]]
  check(cappedPlanes?.count == 32, "planes capped at MAX_SPATIAL_PLANES (32)")
  check((cappedPlanes?.first?["id"] as? String)?.count == 64, "plane.id bounded to 64 chars")
  check(cappedAnchors?.count == 32, "anchors capped at MAX_SPATIAL_ANCHORS (32)")
  check((cappedAnchors?.first?["label"] as? String)?.count == 64, "anchor.label bounded to 64 chars")
  let unavailableDepth = cappedDict["depth"] as? [String: Any]
  check(unavailableDepth?["available"] as? Bool == false, "depth { available: false } serializes")
  check(unavailableDepth?["nearM"] == nil, "depth.nearM omitted when nil")

  // 11. Invalid AR fields are rejected cleanly without breaking the base pose.
  let invalidArPose = CameraPoseMath.FramePoseSnapshot(
    facing: "environment",
    headingDeg: 10.0,
    pitchDeg: 0.0,
    rollDeg: 0.0,
    angularVelDegPerSec: 1.0,
    location: nil,
    world: CameraPoseMath.WorldPose(
      frame: "arkit_local", // invalid frame enum
      positionM: CameraPoseMath.Vector3(x: 0, y: 0, z: 0),
      rotation: CameraPoseMath.Quaternion(x: 0, y: 0, z: 0, w: 0), // zero quat invalid
      tracking: "normal",
      source: "arkit-world"
    ),
    planes: [
      CameraPoseMath.SpatialPlane(
        id: "",
        type: "horizontal",
        positionM: CameraPoseMath.Vector3(x: 0, y: 0, z: 0),
        tracking: "normal"
      ),
    ],
    anchors: [
      CameraPoseMath.SpatialAnchor(
        id: "anchor-bad-tracking",
        positionM: CameraPoseMath.Vector3(x: 0, y: 0, z: 0),
        tracking: "unknown"
      ),
    ],
    depth: CameraPoseMath.DepthSummary(
      available: true,
      nearM: 3.0,
      farM: 1.0 // inverted range invalid
    )
  )
  let invalidArDict = CameraPoseMath.toPoseDictionary(invalidArPose)
  check(invalidArDict["facing"] as? String == "environment", "base pose preserved when AR fields invalid")
  check(invalidArDict["world"] == nil, "invalid world pose dropped")
  check(invalidArDict["planes"] == nil, "empty-id planes list dropped")
  check(invalidArDict["anchors"] == nil, "invalid-tracking anchor dropped")
  check(invalidArDict["depth"] == nil, "inverted nearM > farM depth dropped")
}

private func makePlane(width: Int, height: Int, fill: UInt8, stripeX: Int? = nil)
  -> CameraFrameFilter<String>.LumaPlane
{
  var bytes = [UInt8](repeating: fill, count: width * height)
  if let sx = stripeX {
    for y in 0..<height {
      for x in sx..<min(width, sx + 12) {
        bytes[y * width + x] = 240
      }
    }
  }
  return CameraFrameFilter<String>.LumaPlane(width: width, height: height, data: Data(bytes))
}

private func testFrameFilter() {
  // 1. Luma downsampling with row stride padding.
  let srcW = 40
  let srcH = 20
  let stride = 48
  var raw = [UInt8](repeating: 0, count: srcH * stride)
  for y in 0..<srcH {
    for x in 0..<srcW {
      raw[y * stride + x] = x < 20 ? 40 : 200
    }
  }
  let down = raw.withUnsafeBufferPointer { buf in
    CameraFrameFilter<String>.downsampleLuma(
      yBytes: buf.baseAddress!,
      length: buf.count,
      srcWidth: srcW,
      srcHeight: srcH,
      bytesPerRow: stride,
      targetWidth: 20
    )
  }
  check(down?.width == 20 && down?.height == 10, "downsampled dimensions 20x10")
  check(down?.data[0] == 40 && down?.data[19] == 200, "downsampled halves match 40 and 200")

  // 2. Motion stability gate & change detection.
  check(CameraFrameFilter<String>.isMotionStable(nil), "nil angularVel is stable")
  check(CameraFrameFilter<String>.isMotionStable(45.0), "45 deg/s is stable")
  check(!CameraFrameFilter<String>.isMotionStable(45.1), "45.1 deg/s is rejected")

  let filter = CameraFrameFilter<String>()
  let p1 = makePlane(width: 40, height: 30, fill: 30, stripeX: 4)
  let p1Same = makePlane(width: 40, height: 30, fill: 30, stripeX: 4)
  let p2Changed = makePlane(width: 40, height: 30, fill: 30, stripeX: 24)

  let first = filter.offer(payload: "f0", luma: p1, atMs: 0, angularVelDegPerSec: 2.0)
  check(first?.payload == "f0", "first stable frame kept")

  let blurred = filter.offer(payload: "blur", luma: p2Changed, atMs: 100, angularVelDegPerSec: 90.0)
  check(blurred == nil && filter.blurDropCount == 1, "fast motion frame dropped")

  let dup1 = filter.offer(payload: "dup1", luma: p1Same, atMs: 200, angularVelDegPerSec: 1.0)
  let dup2 = filter.offer(payload: "dup2", luma: p1Same, atMs: 500, angularVelDegPerSec: 1.0)
  check(dup1 == nil && dup2 == nil, "static duplicates suppressed")

  let ch1 = filter.offer(payload: "ch1", luma: p2Changed, atMs: 600, angularVelDegPerSec: 3.0)
  check(ch1 == nil, "changed frame buffers in window")
  let emitted = filter.offer(payload: "ch2", luma: p2Changed, atMs: 900, angularVelDegPerSec: 3.0)
  check(emitted?.payload == "ch1" && filter.keptCount == 2, "window closes and emits changed frame")

  // 3. Threshold parity (0.04) and partial right/bottom edge block coverage (non-multiple-of-10).
  checkClose(CameraFrameFilter<String>.defaultThreshold, 0.04, "default threshold matches 0.04")
  let edgeA = makePlane(width: 25, height: 25, fill: 40)
  var edgeBytes = [UInt8](edgeA.data)
  for y in 20..<25 {
    for x in 20..<25 {
      edgeBytes[y * 25 + x] = 220
    }
  }
  let edgeB = CameraFrameFilter<String>.LumaPlane(width: 25, height: 25, data: Data(edgeBytes))
  let edgeChange = CameraFrameFilter<String>.changeBetween(edgeA, edgeB, maxShift: 0)
  check(edgeChange > 0.3, "partial edge block change detected (\(edgeChange))")

  // 4. Lazy payload builder skips static frames and uses post-window-close lastKept on A -> B -> A.
  let lazyFilter = CameraFrameFilter<String>()
  var buildCount = 0
  let f0 = lazyFilter.offer(luma: p1, atMs: 0, angularVelDegPerSec: 1.0) {
    buildCount += 1
    return "scene-A-0"
  }
  check(f0?.payload == "scene-A-0" && buildCount == 1, "first frame builds payload once")
  let staticDrop = lazyFilter.offer(luma: p1Same, atMs: 100, angularVelDegPerSec: 1.0) {
    buildCount += 1
    return "static"
  }
  check(staticDrop == nil && buildCount == 1, "static frame skips lazy payload builder")
  let f1Pending = lazyFilter.offer(luma: p2Changed, atMs: 250, angularVelDegPerSec: 1.0) {
    buildCount += 1
    return "scene-B"
  }
  check(f1Pending == nil && buildCount == 2, "changed frame B enters pending window")
  let f1Emitted = lazyFilter.offer(luma: p1Same, atMs: 550, angularVelDegPerSec: 1.0) {
    buildCount += 1
    return "scene-A-return"
  }
  check(f1Emitted?.payload == "scene-B", "window closes and promotes scene-B to lastKept")
  check(buildCount == 3, "returning to scene-A builds payload against updated lastKept (scene-B)")
  let f2Emitted = lazyFilter.flush()
  check(f2Emitted?.payload == "scene-A-return", "scene-A return emits cleanly with non-empty payload")
}

func testGeospatialPoseMath() {
  // 1. EUS identity quaternion: camera -Z points North (+N = -S), heading=0, pitch=0, roll=0.
  let north = GeospatialPoseMath.fromEastUpSouthQuaternion(qx: 0, qy: 0, qz: 0, qw: 1)
  check(north != nil, "identity EUS quaternion valid")
  if let north {
    checkClose(north.headingDeg ?? -1, 0.0, eps: 0.01, "EUS identity heading is North (0)")
    checkClose(north.pitchDeg, 0.0, eps: 0.01, "EUS identity pitch is 0")
    checkClose(north.rollDeg, 0.0, eps: 0.01, "EUS identity roll is 0")
  }

  // Rotate -90 deg about +Y (Up) in EUS: camera -Z points East (+X), heading=90.
  let s45 = sin(-.pi / 4.0)
  let c45 = cos(-.pi / 4.0)
  let east = GeospatialPoseMath.fromEastUpSouthQuaternion(qx: 0, qy: s45, qz: 0, qw: c45)
  checkClose(east?.headingDeg ?? -1, 90.0, eps: 0.01, "EUS -90° yaw heading is East (90)")

  // Rotate 180 deg about +Y: camera -Z points South, heading=180.
  let south = GeospatialPoseMath.fromEastUpSouthQuaternion(qx: 0, qy: 1, qz: 0, qw: 0)
  checkClose(south?.headingDeg ?? -1, 180.0, eps: 0.01, "EUS 180° yaw heading is South (180)")

  // Rotate +90 deg about +Y: camera -Z points West, heading=270.
  let west = GeospatialPoseMath.fromEastUpSouthQuaternion(qx: 0, qy: sin(.pi / 4.0), qz: 0, qw: cos(.pi / 4.0))
  checkClose(west?.headingDeg ?? -1, 270.0, eps: 0.01, "EUS +90° yaw heading is West (270)")

  // Pitch +30° upward (rotate +30° around +X East): optical -Z tilts upward (+30°).
  let pitchUp = GeospatialPoseMath.fromEastUpSouthQuaternion(
    qx: sin(.pi / 12.0), qy: 0, qz: 0, qw: cos(.pi / 12.0)
  )
  checkClose(pitchUp?.pitchDeg ?? -99, 30.0, eps: 0.05, "EUS +30° X rotation gives +30° pitch")

  // Invalid quaternions return nil.
  check(GeospatialPoseMath.fromEastUpSouthQuaternion(qx: 0, qy: 0, qz: 0, qw: 0) == nil, "zero quat rejected")
  check(GeospatialPoseMath.fromEastUpSouthQuaternion(qx: .nan, qy: 0, qz: 0, qw: 1) == nil, "NaN quat rejected")

  // 2. Lock acceptance thresholds.
  check(GeospatialPoseMath.isLockAcceptable(horizontalAccuracyM: 5.0, orientationYawAccuracyDeg: 15.0), "boundary lock accepted")
  check(!GeospatialPoseMath.isLockAcceptable(horizontalAccuracyM: 5.1, orientationYawAccuracyDeg: 10.0), "coarse horizontal rejected")
  check(!GeospatialPoseMath.isLockAcceptable(horizontalAccuracyM: 2.0, orientationYawAccuracyDeg: 15.1), "coarse yaw rejected")
  check(!GeospatialPoseMath.isLockAcceptable(horizontalAccuracyM: -1.0, orientationYawAccuracyDeg: 5.0), "negative accuracy rejected")

  // 3. IMU bias fusion + wrap-around + urban-canyon GPS baseline drift.
  let lock = GeospatialPoseMath.VpsLock(
    latitude: 39.5750,
    longitude: -0.3260,
    altitudeM: 12.4,
    horizontalAccuracyM: 1.2,
    headingDeg: 10.0,
    headingAccuracyDeg: 3.5,
    imuHeadingAtLockDeg: 350.0, // +20° compass bias
    gpsLatAtLock: 39.5754,      // ~44m static urban-canyon GPS multipath offset from VPS
    gpsLonAtLock: -0.3260,
    lockedAtMs: 1_000
  )

  // Static GPS still at 39.5754 must NOT expire the lock even though it is 44m from VPS lat.
  let fused = GeospatialPoseMath.fuseWithImu(
    lock: lock,
    liveImuHeadingDeg: 355.0,
    liveGpsLat: 39.5754,
    liveGpsLon: -0.3260,
    nowMs: 11_000
  )
  check(fused != nil, "urban-canyon static GPS baseline preserves VPS lock")
  if let fused {
    checkClose(fused.headingDeg, 15.0, eps: 0.01, "IMU bias (+20°) fused across 360° wrap (355 -> 15)")
    check(fused.location.source == "vps", "fused source is vps")
    check(fused.location.ageMs == 10_000, "fused ageMs computed cleanly")
    checkClose(fused.location.accuracyM ?? -1, 1.2, eps: 0.01, "fused preserves VPS accuracy")
    checkClose(fused.location.headingAccuracyDeg ?? -1, 3.5, eps: 0.01, "fused preserves yaw accuracy")
  }

  // Walking ~33m north from lock GPS baseline (39.5754 -> 39.5757) expires the lock.
  let drifted = GeospatialPoseMath.fuseWithImu(
    lock: lock,
    liveImuHeadingDeg: 355.0,
    liveGpsLat: 39.5757,
    liveGpsLon: -0.3260,
    nowMs: 12_000
  )
  check(drifted == nil, "walking >25m from lock GPS baseline expires VPS lock")

  // The lock is usable up to 30s.
  for (nowMs, usable) in [(Int64(30_999), true), (31_000, true), (31_001, false)] {
    let aged = GeospatialPoseMath.fuseWithImu(
      lock: lock,
      liveImuHeadingDeg: 355.0,
      liveGpsLat: 39.5754,
      liveGpsLon: -0.3260,
      nowMs: nowMs
    )
    check((aged != nil) == usable, "lock aged \(nowMs - 1_000) ms is \(usable ? "usable" : "expired")")
  }

  // Roll invariance: rotating around optical Z by ±90° (portrait vs landscape iPad) preserves
  // optical-axis headingDeg and pitchDeg for non-vertical poses.
  let yawEast = (qx: 0.0, qy: -sin(Double.pi / 4.0), qz: 0.0, qw: cos(Double.pi / 4.0))
  let roll90 = (qx: 0.0, qy: 0.0, qz: sin(Double.pi / 4.0), qw: cos(Double.pi / 4.0))
  let rollNeg90 = (qx: 0.0, qy: 0.0, qz: -sin(Double.pi / 4.0), qw: cos(Double.pi / 4.0))
  func quatMul(
    _ a: (qx: Double, qy: Double, qz: Double, qw: Double),
    _ b: (qx: Double, qy: Double, qz: Double, qw: Double)
  ) -> (qx: Double, qy: Double, qz: Double, qw: Double) {
    (
      qx: a.qw * b.qx + a.qx * b.qw + a.qy * b.qz - a.qz * b.qy,
      qy: a.qw * b.qy - a.qx * b.qz + a.qy * b.qw + a.qz * b.qx,
      qz: a.qw * b.qz + a.qx * b.qy - a.qy * b.qx + a.qz * b.qw,
      qw: a.qw * b.qw - a.qx * b.qx - a.qy * b.qy - a.qz * b.qz
    )
  }
  let eastRollPos = quatMul(yawEast, roll90)
  let eastRollNeg = quatMul(yawEast, rollNeg90)
  let eastRollPosPose = GeospatialPoseMath.fromEastUpSouthQuaternion(
    qx: eastRollPos.qx, qy: eastRollPos.qy, qz: eastRollPos.qz, qw: eastRollPos.qw
  )
  let eastRollNegPose = GeospatialPoseMath.fromEastUpSouthQuaternion(
    qx: eastRollNeg.qx, qy: eastRollNeg.qy, qz: eastRollNeg.qz, qw: eastRollNeg.qw
  )
  checkClose(eastRollPosPose?.headingDeg ?? -1, 90.0, eps: 1e-4, "roll +90 preserves East heading")
  checkClose(eastRollPosPose?.pitchDeg ?? -99, 0.0, eps: 1e-4, "roll +90 preserves level pitch")
  checkClose(eastRollNegPose?.headingDeg ?? -1, 90.0, eps: 1e-4, "roll -90 preserves East heading")
  checkClose(eastRollNegPose?.pitchDeg ?? -99, 0.0, eps: 1e-4, "roll -90 preserves level pitch")

  // Near-vertical pose (pointing straight up: +90° around X) reports pitchDeg ~ +90° so
  // GeospatialBurstLocalizer's |pitch| <= 85° gate rejects it cleanly.
  let straightUp = GeospatialPoseMath.fromEastUpSouthQuaternion(
    qx: sin(Double.pi / 4.0), qy: 0, qz: 0, qw: cos(Double.pi / 4.0)
  )
  checkClose(straightUp?.pitchDeg ?? 0, 90.0, eps: 1e-4, "straight-up pose reports +90 deg pitch")
  check(straightUp?.headingDeg != nil, "near-vertical fallback still yields finite heading")

  // 3. IMU bias fusion + GPS baseline drift + expiry + nil fallbacks.
  let noLiveImu = GeospatialPoseMath.fuseWithImu(
    lock: lock,
    liveImuHeadingDeg: nil,
    liveGpsLat: 39.57540,
    liveGpsLon: -0.3260,
    nowMs: 5_000
  )
  checkClose(noLiveImu?.headingDeg ?? -1, 10.0, eps: 1e-6, "nil live IMU falls back to lock heading")

  let lockWithoutImuOrGpsBaseline = GeospatialPoseMath.VpsLock(
    latitude: 39.5750,
    longitude: -0.3260,
    altitudeM: nil,
    horizontalAccuracyM: 1.5,
    headingDeg: 45.0,
    headingAccuracyDeg: 5.0,
    imuHeadingAtLockDeg: nil,
    gpsLatAtLock: nil,
    gpsLonAtLock: nil,
    lockedAtMs: 1_000
  )
  let noLockImu = GeospatialPoseMath.fuseWithImu(
    lock: lockWithoutImuOrGpsBaseline,
    liveImuHeadingDeg: 120.0,
    liveGpsLat: 39.57505,
    liveGpsLon: -0.3260,
    nowMs: 5_000
  )
  checkClose(
    noLockImu?.headingDeg ?? -1, 45.0, eps: 1e-6,
    "nil imuHeadingAtLock falls back to lock heading"
  )
  let vpsFallbackDrift = GeospatialPoseMath.fuseWithImu(
    lock: lockWithoutImuOrGpsBaseline,
    liveImuHeadingDeg: 120.0,
    liveGpsLat: 39.57535, // ~39m from VPS lat/lon when gpsLatAtLock is nil
    liveGpsLon: -0.3260,
    nowMs: 5_000
  )
  check(vpsFallbackDrift == nil, "nil gpsLatAtLock falls back to VPS coordinate for >25m drift")

  // 4. BurstPolicy gates, cooldowns, age expiry, cancel, drift re-burst, and permanent disable.
  let policy = GeospatialPoseMath.BurstPolicy()
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: false, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 500, nowMs: 1_000
    ),
    "unconfigured ARCore never triggers VPS burst"
  )
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 150, gpsAgeMs: 500, nowMs: 1_000
    ),
    "coarse GPS (>100m) never triggers VPS burst"
  )
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 31_000, nowMs: 1_000
    ),
    "stale GPS (>30s) never triggers VPS burst"
  )
  check(
    !policy.shouldStartBurst(
      facing: "user", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 500, nowMs: 1_000
    ),
    "front camera never triggers VPS burst"
  )
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: false,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 500, nowMs: 1_000
    ),
    "reduced location accuracy never triggers VPS burst"
  )
  check(
    policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 500, nowMs: 1_000
    ),
    "rear camera with full accuracy outdoor GPS triggers initial VPS burst"
  )
  check(policy.tryBeginBurst(), "tryBeginBurst succeeds once")
  check(!policy.tryBeginBurst(), "tryBeginBurst blocks concurrent burst")
  policy.recordBurstCancelled()
  check(
    policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.575, gpsLon: -0.326, gpsAccuracyM: 12, gpsAgeMs: 500, nowMs: 1_500
    ),
    "cancelled burst clears in-progress flag without starting 30s failure cooldown"
  )
  check(policy.tryBeginBurst(), "tryBeginBurst succeeds again after cancellation")
  policy.recordBurstSucceeded(lock)

  // Within 12s success cooldown, even 35m drift does not immediately re-burst.
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.5758, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 10_000
    ),
    "12s success re-burst cooldown prevents multipath thrashing"
  )
  // Each burst pauses the camera, so a stationary lock is refreshed after 60s, not when it expires.
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.57540, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 55_000
    ),
    "stationary lock (<60s) does not re-burst"
  )
  check(
    policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.57540, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 62_000
    ),
    "lock older than 60s triggers age-based re-burst even when stationary"
  )
  // An expired lock gives nothing. A new one at the same place is used again.
  func fusedAge(_ policy: GeospatialPoseMath.BurstPolicy, _ nowMs: Int64) -> Int64? {
    policy.fuse(
      liveImuHeadingDeg: 355.0, liveGpsLat: 39.5754, liveGpsLon: -0.3260, nowMs: nowMs
    )?.location.ageMs
  }
  check(fusedAge(policy, 62_000) == nil, "expired lock no longer positions a frame")
  let recovery = GeospatialPoseMath.BurstPolicy()
  recovery.recordBurstSucceeded(lock)
  check(fusedAge(recovery, 31_001) == nil, "lock expires in the policy too")
  recovery.recordBurstSucceeded(
    GeospatialPoseMath.VpsLock(
      latitude: 39.5750, longitude: -0.3260, altitudeM: 12.4, horizontalAccuracyM: 1.2,
      headingDeg: 10.0, headingAccuracyDeg: 3.5, imuHeadingAtLockDeg: 350.0,
      gpsLatAtLock: 39.5754, gpsLonAtLock: -0.3260, lockedAtMs: 63_000
    )
  )
  check(fusedAge(recovery, 63_500) == 500, "a fresh lock is used again")
  // After 12s cooldown with >25m drift from lock GPS baseline, re-burst triggers.
  check(
    policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.5758, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 15_000
    ),
    "drift >25m after 12s cooldown triggers re-burst"
  )

  // Transient failure sets 30s cooldown; permanent failure disables permanently.
  check(policy.tryBeginBurst(), "begin second burst")
  policy.recordBurstFailed(permanent: false, nowMs: 15_000)
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.5758, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 40_000
    ),
    "transient failure enforces 30s cooldown"
  )
  check(
    policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.5758, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 46_000
    ),
    "retry allowed after 30s failure cooldown"
  )
  check(policy.tryBeginBurst(), "begin third burst")
  policy.recordBurstFailed(permanent: true, nowMs: 46_000)
  check(
    !policy.shouldStartBurst(
      facing: "environment", arCoreConfigured: true, fineLocationGranted: true,
      gpsLat: 39.5758, gpsLon: -0.3260, gpsAccuracyM: 10, gpsAgeMs: 500, nowMs: 200_000
    ),
    "permanent failure disables future VPS bursts"
  )
}

@main
enum CameraSpatialTestsMain {
  static func main() {
    testPoseMath()
    testFrameFilter()
    testGeospatialPoseMath()

    if failures > 0 {
      fputs("CameraSpatialTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("CameraSpatialTests: \(passed) passed, 0 failed")
  }
}
