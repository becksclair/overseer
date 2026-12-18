import CoreGraphics
import Foundation

private var failures = 0
private var passed = 0

private func check(
  _ condition: Bool,
  _ message: String,
  file: StaticString = #file,
  line: UInt = #line
) {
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
  eps: Double = 1e-2,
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

/// Builds a synthetic 76-point Vision face in a square 400x400 bounding box centered in 640x480
/// so normalized bbox coords map 1:1 to face space without aspect distortion.
private func makeSyntheticFace(
  eyeHeight: Double = 0.036, // EAR ~ 0.22 (neutral open)
  browShiftV: Double = 0.0,
  browInnerShiftV: Double = 0.0,
  browInnerGapShift: Double = 0.0,
  cornerLiftV: Double = -0.01,
  mouthHalfWidth: Double = 0.145, // ~0.80 IOD
  innerLipGap: Double = 0.002,
  pupilShiftX: Double = 0.0,
  visionPitchRad: Double? = 0.0,
  visionYawRad: Double? = 0.0,
  visionRollRad: Double? = 0.0,
  rotateDeg: Double = 0.0
) -> CameraAffectVisual.FaceGeometryInput {
  let center = CGPoint(x: 0.5, y: 0.5)
  let rad = rotateDeg * Double.pi / 180.0
  let c = cos(rad)
  let s = sin(rad)

  func pt(_ x: Double, _ y: Double) -> CGPoint {
    let dx = x - center.x
    let dy = y - center.y
    return CGPoint(x: center.x + dx * c - dy * s, y: center.y + dx * s + dy * c)
  }

  // Eyes centered at x=0.32 and x=0.68 (IOD = 0.36 in bbox units), y=0.72.
  let eyeY = 0.72
  let halfEyeW = 0.075
  let leftEye = [
    pt(0.32 - halfEyeW, eyeY),
    pt(0.32 - 0.03, eyeY + eyeHeight * 0.55),
    pt(0.32 + 0.03, eyeY + eyeHeight * 0.55),
    pt(0.32 + halfEyeW, eyeY),
    pt(0.32 + 0.03, eyeY - eyeHeight * 0.45),
    pt(0.32 - 0.03, eyeY - eyeHeight * 0.45),
  ]
  let rightEye = [
    pt(0.68 + halfEyeW, eyeY),
    pt(0.68 + 0.03, eyeY + eyeHeight * 0.55),
    pt(0.68 - 0.03, eyeY + eyeHeight * 0.55),
    pt(0.68 - halfEyeW, eyeY),
    pt(0.68 - 0.03, eyeY - eyeHeight * 0.45),
    pt(0.68 + 0.03, eyeY - eyeHeight * 0.45),
  ]

  let leftPupil = [pt(0.32 + pupilShiftX, eyeY)]
  let rightPupil = [pt(0.68 + pupilShiftX, eyeY)]

  // Brows ~0.29 IOD (= 0.104 bbox units) above eyes; inner gap ~0.58 IOD (= 0.21 bbox units).
  let browBaseY = eyeY + 0.105 + browShiftV
  let innerY = browBaseY + browInnerShiftV
  let lInnerX = 0.395 + browInnerGapShift * 0.5
  let rInnerX = 0.605 - browInnerGapShift * 0.5
  let leftEyebrow = [
    pt(0.20, browBaseY + 0.01),
    pt(0.30, browBaseY + 0.02),
    pt(lInnerX, innerY + 0.01),
    pt(lInnerX, innerY - 0.01),
    pt(0.30, browBaseY),
    pt(0.20, browBaseY - 0.01),
  ]
  let rightEyebrow = [
    pt(0.80, browBaseY + 0.01),
    pt(0.70, browBaseY + 0.02),
    pt(rInnerX, innerY + 0.01),
    pt(rInnerX, innerY - 0.01),
    pt(0.70, browBaseY),
    pt(0.80, browBaseY - 0.01),
  ]

  // Mouth centered at x=0.50, y=0.31.
  let mY = 0.31
  let cY = mY + cornerLiftV
  let halfGap = innerLipGap * 0.5
  let outerTopY = mY + halfGap + 0.045
  let outerBotY = mY - halfGap - 0.045
  let outerLips = [
    pt(0.50 - mouthHalfWidth * 0.75, cY + 0.02),
    pt(0.50 - mouthHalfWidth * 0.5, outerTopY - 0.005),
    pt(0.50 - mouthHalfWidth * 0.25, outerTopY),
    pt(0.50, outerTopY), // [3] top center
    pt(0.50 + mouthHalfWidth * 0.25, outerTopY),
    pt(0.50 + mouthHalfWidth * 0.5, outerTopY - 0.005),
    pt(0.50 + mouthHalfWidth * 0.75, cY + 0.02),
    pt(0.50 + mouthHalfWidth, cY), // [7] viewer-right corner
    pt(0.50 + mouthHalfWidth * 0.7, outerBotY + 0.015),
    pt(0.50 + mouthHalfWidth * 0.35, outerBotY + 0.004),
    pt(0.50, outerBotY), // [10] bottom center
    pt(0.50 - mouthHalfWidth * 0.35, outerBotY + 0.004),
    pt(0.50 - mouthHalfWidth * 0.7, outerBotY + 0.015),
    pt(0.50 - mouthHalfWidth, cY), // [13] viewer-left corner
  ]
  let innerLips = [
    pt(0.50 - mouthHalfWidth * 0.5, mY),
    pt(0.50, mY + halfGap), // [1] inner top
    pt(0.50 + mouthHalfWidth * 0.5, mY),
    pt(0.50 + mouthHalfWidth * 0.5, mY),
    pt(0.50, mY - halfGap), // [4] inner bottom
    pt(0.50 - mouthHalfWidth * 0.5, mY),
  ]

  let nose = [
    pt(0.50, 0.65), pt(0.43, 0.52), pt(0.44, 0.44), pt(0.47, 0.44),
    pt(0.50, 0.44), pt(0.53, 0.44), pt(0.56, 0.44), pt(0.57, 0.52),
  ]
  let noseCrest = [
    pt(0.50, 0.72), pt(0.50, 0.64), pt(0.50, 0.56), pt(0.50, 0.49),
    pt(0.45, 0.47), pt(0.55, 0.47),
  ]
  let contour = (0..<17).map { i -> CGPoint in
    let angle = Double(i) * Double.pi / 16.0
    return pt(0.50 + 0.40 * cos(angle), 0.70 - 0.64 * sin(angle))
  }

  return CameraAffectVisual.FaceGeometryInput(
    boundingBox: CGRect(x: 0.25, y: 0.15, width: 0.5, height: 0.5),
    imageSize: CGSize(width: 800, height: 800),
    confidence: 0.98,
    visionPitchRad: visionPitchRad,
    visionYawRad: visionYawRad,
    visionRollRad: visionRollRad,
    leftEyebrow: leftEyebrow,
    rightEyebrow: rightEyebrow,
    leftEye: leftEye,
    rightEye: rightEye,
    leftPupil: leftPupil,
    rightPupil: rightPupil,
    outerLips: outerLips,
    innerLips: innerLips,
    nose: nose,
    noseCrest: noseCrest,
    faceContour: contour
  )
}

private func testNeutralAndExpressions() {
  let extractor = CameraAffectVisual()

  let neutral = extractor.extractFromGeometry(makeSyntheticFace(), atMs: 0)
  check(neutral.facePresent, "neutral face present")
  check((neutral.eyeOpenness ?? 0) > 0.75, "neutral eye openness > 0.75")
  check((neutral.blendshapes?.mouthSmileLeft ?? 1) < 0.2, "neutral smile low")
  check((neutral.blendshapes?.mouthFrownLeft ?? 1) < 0.1, "neutral frown low")
  check((neutral.blendshapes?.jawOpen ?? 1) < 0.05, "neutral jaw closed")
  check(neutral.gaze?.onScreen == true, "neutral gaze on screen")

  // Smile: raised corners + wider mouth.
  let smile = extractor.extractFromGeometry(
    makeSyntheticFace(cornerLiftV: 0.045, mouthHalfWidth: 0.20),
    atMs: 66
  )
  check(
    (smile.blendshapes?.mouthSmileLeft ?? 0) > (neutral.blendshapes?.mouthSmileLeft ?? 0) + 0.45,
    "smile strongly increases mouthSmile"
  )
  check((smile.blendshapes?.mouthFrownLeft ?? 1) < 0.05, "smile keeps frown near zero")

  // Frown: downturned mouth corners.
  let frown = extractor.extractFromGeometry(makeSyntheticFace(cornerLiftV: -0.055), atMs: 132)
  check(
    (frown.blendshapes?.mouthFrownLeft ?? 0) > (neutral.blendshapes?.mouthFrownLeft ?? 0) + 0.45,
    "frown strongly increases mouthFrown"
  )

  // Brow furrow: lowered brows + narrowed inner gap.
  let furrow = extractor.extractFromGeometry(
    makeSyntheticFace(browShiftV: -0.035, browInnerGapShift: 0.05),
    atMs: 198
  )
  check(
    (furrow.blendshapes?.browDownLeft ?? 0) > (neutral.blendshapes?.browDownLeft ?? 0) + 0.35,
    "furrow increases browDown"
  )

  // Inner brow up (sadness / distress).
  let innerUp = extractor.extractFromGeometry(makeSyntheticFace(browInnerShiftV: 0.045), atMs: 264)
  check(
    (innerUp.blendshapes?.browInnerUp ?? 0) > (neutral.blendshapes?.browInnerUp ?? 0) + 0.45,
    "raised inner brow increases browInnerUp"
  )

  // Closed eyes (blink / fatigue).
  let closed = extractor.extractFromGeometry(makeSyntheticFace(eyeHeight: 0.005), atMs: 330)
  check((closed.eyeOpenness ?? 1) < 0.05, "closed eyes drop eyeOpenness near 0")
  check((closed.blendshapes?.eyeBlinkLeft ?? 0) > 0.95, "closed eyes set eyeBlink near 1")

  // Yawn / jaw open.
  let yawn = extractor.extractFromGeometry(makeSyntheticFace(innerLipGap: 0.14), atMs: 396)
  check((yawn.blendshapes?.jawOpen ?? 0) > 0.75, "wide inner lip gap sets high jawOpen")
}

private func testHeadPoseSignsAndRollInvariance() {
  let extractor = CameraAffectVisual()
  let rad = Double.pi / 180.0

  // Vision pitch=+12°, yaw=-15°, roll=+20° -> HeadPose pitch=+12°, yaw=+15°, roll=+20°.
  let posed = extractor.extractFromGeometry(
    makeSyntheticFace(
      visionPitchRad: 12.0 * rad,
      visionYawRad: -15.0 * rad,
      visionRollRad: 20.0 * rad
    ),
    atMs: 0
  )
  checkClose(posed.headPose?.pitchDeg, 12.0, "pitch preserves Vision +down sign")
  checkClose(posed.headPose?.yawDeg, 15.0, "yaw negates Vision sign to +subjectRight")
  checkClose(posed.headPose?.rollDeg, 20.0, "roll preserves Vision +CCW sign for device-pose.ts")

  // Fallback geometric roll from eye line matches +CCW sign when visionRollRad is nil.
  let fallbackRoll = extractor.extractFromGeometry(
    makeSyntheticFace(visionRollRad: nil, rotateDeg: 25),
    atMs: 50
  )
  checkClose(fallbackRoll.headPose?.rollDeg, 25.0, eps: 0.5, "fallback eye-line roll is +25°")

  // Roll invariance: rotating all 76 landmarks by 25° keeps mouth/eye/brow features identical.
  let upright = extractor.extractFromGeometry(makeSyntheticFace(rotateDeg: 0), atMs: 100)
  let tilted = extractor.extractFromGeometry(makeSyntheticFace(rotateDeg: 25), atMs: 166)
  checkClose(tilted.eyeOpenness, upright.eyeOpenness ?? 0, eps: 1e-3, "roll-invariant eyeOpenness")
  checkClose(
    tilted.blendshapes?.mouthSmileLeft,
    upright.blendshapes?.mouthSmileLeft ?? 0,
    eps: 1e-3,
    "roll-invariant smile"
  )
  checkClose(
    tilted.blendshapes?.browDownLeft,
    upright.blendshapes?.browDownLeft ?? 0,
    eps: 1e-3,
    "roll-invariant browDown"
  )

  // Looking away (large yaw + off-center pupils) -> onScreen = false.
  let away = extractor.extractFromGeometry(
    makeSyntheticFace(pupilShiftX: 0.04, visionYawRad: -35.0 * rad),
    atMs: 232
  )
  check(away.gaze?.onScreen == false, "turned head + shifted pupils marks gaze off-screen")

  // Missing landmarks -> facePresent = false, no crash.
  let empty = CameraAffectVisual.FaceGeometryInput(
    boundingBox: CGRect(x: 0.2, y: 0.2, width: 0.4, height: 0.4),
    imageSize: CGSize(width: 640, height: 480),
    confidence: 0.5,
    visionPitchRad: nil,
    visionYawRad: nil,
    visionRollRad: nil,
    leftEyebrow: [], rightEyebrow: [], leftEye: [], rightEye: [],
    leftPupil: [], rightPupil: [], outerLips: [], innerLips: [],
    nose: [], noseCrest: [], faceContour: []
  )
  let noFace = extractor.extractFromGeometry(empty, atMs: 300, faceCount: 0)
  check(!noFace.facePresent, "missing eye landmarks yield facePresent=false")
  check(noFace.blendshapes == nil, "no-face sample omits blendshapes")
}

@main
enum CameraAffectVisualTestsMain {
  static func main() {
    testNeutralAndExpressions()
    testHeadPoseSignsAndRollInvariance()
    if failures > 0 {
      fputs("CameraAffectVisualTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("CameraAffectVisualTests: \(passed) passed, 0 failed")
  }
}
