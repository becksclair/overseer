import CoreGraphics
import CoreVideo
import Foundation
import Vision

/// On-device Apple Vision Layer 1 visual affect extractor for iPadOS.
///
/// Runs `VNDetectFaceRectanglesRequest` (Revision 3, continuous pitch/yaw/roll) followed by
/// `VNDetectFaceLandmarksRequest` (Revision 3, 76-point constellation) directly on unmirrored,
/// horizon-level front-camera pixel buffers. Converts roll-corrected, inter-ocular-normalized
/// landmark geometry into the canonical `@overseer/camera-affect` `VisualSample` schema.
///
/// Privacy: operates strictly in memory on transient buffers; never logs or persists frames,
/// landmarks, or facial cues.
final class CameraAffectVisual {
  struct Blendshapes: Equatable {
    var browDownLeft: Double = 0
    var browDownRight: Double = 0
    var browInnerUp: Double = 0
    var browOuterUpLeft: Double = 0
    var browOuterUpRight: Double = 0
    var eyeBlinkLeft: Double = 0
    var eyeBlinkRight: Double = 0
    var eyeSquintLeft: Double = 0
    var eyeSquintRight: Double = 0
    var jawOpen: Double = 0
    var mouthFrownLeft: Double = 0
    var mouthFrownRight: Double = 0
    var mouthPressLeft: Double = 0
    var mouthPressRight: Double = 0
    var mouthShrugLower: Double = 0
    var mouthShrugUpper: Double = 0
    var mouthSmileLeft: Double = 0
    var mouthSmileRight: Double = 0
    var mouthStretchLeft: Double = 0
    var mouthStretchRight: Double = 0
    var noseSneerLeft: Double = 0
    var noseSneerRight: Double = 0

    func toDictionary() -> [String: Double] {
      [
        "browDownLeft": Self.round4(browDownLeft),
        "browDownRight": Self.round4(browDownRight),
        "browInnerUp": Self.round4(browInnerUp),
        "browOuterUpLeft": Self.round4(browOuterUpLeft),
        "browOuterUpRight": Self.round4(browOuterUpRight),
        "eyeBlinkLeft": Self.round4(eyeBlinkLeft),
        "eyeBlinkRight": Self.round4(eyeBlinkRight),
        "eyeSquintLeft": Self.round4(eyeSquintLeft),
        "eyeSquintRight": Self.round4(eyeSquintRight),
        "jawOpen": Self.round4(jawOpen),
        "mouthFrownLeft": Self.round4(mouthFrownLeft),
        "mouthFrownRight": Self.round4(mouthFrownRight),
        "mouthPressLeft": Self.round4(mouthPressLeft),
        "mouthPressRight": Self.round4(mouthPressRight),
        "mouthShrugLower": Self.round4(mouthShrugLower),
        "mouthShrugUpper": Self.round4(mouthShrugUpper),
        "mouthSmileLeft": Self.round4(mouthSmileLeft),
        "mouthSmileRight": Self.round4(mouthSmileRight),
        "mouthStretchLeft": Self.round4(mouthStretchLeft),
        "mouthStretchRight": Self.round4(mouthStretchRight),
        "noseSneerLeft": Self.round4(noseSneerLeft),
        "noseSneerRight": Self.round4(noseSneerRight),
      ]
    }

    private static func round4(_ value: Double) -> Double {
      (value * 10_000.0).rounded() / 10_000.0
    }
  }

  struct HeadPose: Equatable {
    let pitchDeg: Double
    let yawDeg: Double
    let rollDeg: Double

    func toDictionary() -> [String: Double] {
      [
        "pitchDeg": (pitchDeg * 100.0).rounded() / 100.0,
        "yawDeg": (yawDeg * 100.0).rounded() / 100.0,
        "rollDeg": (rollDeg * 100.0).rounded() / 100.0,
      ]
    }
  }

  struct Gaze: Equatable {
    let x: Double
    let y: Double
    let onScreen: Bool

    func toDictionary() -> [String: Any] {
      [
        "x": (x * 1_000.0).rounded() / 1_000.0,
        "y": (y * 1_000.0).rounded() / 1_000.0,
        "onScreen": onScreen,
      ]
    }
  }

  struct HandFaceCue: Equatable {
    let handNearFace: Bool
    let handCoveringEyes: Bool
    let handCoveringMouth: Bool
    let headInHands: Bool
    let confidence: Double

    func toDictionary() -> [String: Any] {
      [
        "handNearFace": handNearFace,
        "handCoveringEyes": handCoveringEyes,
        "handCoveringMouth": handCoveringMouth,
        "headInHands": headInHands,
        "confidence": (confidence * 1_000.0).rounded() / 1_000.0,
      ]
    }
  }

  /// Minimal landmark geometry input for pure-math unit testing without Vision hardware.
  struct FaceGeometryInput {
    let boundingBox: CGRect
    let imageSize: CGSize
    let confidence: Double
    /// Vision Revision 3 angles in radians (Vision sign convention).
    let visionPitchRad: Double?
    let visionYawRad: Double?
    let visionRollRad: Double?
    /// Normalized points in Vision bounding-box space (`[0, 1]`, origin bottom-left).
    let leftEyebrow: [CGPoint]
    let rightEyebrow: [CGPoint]
    let leftEye: [CGPoint]
    let rightEye: [CGPoint]
    let leftPupil: [CGPoint]
    let rightPupil: [CGPoint]
    let outerLips: [CGPoint]
    let innerLips: [CGPoint]
    let nose: [CGPoint]
    let noseCrest: [CGPoint]
    let faceContour: [CGPoint]
  }

  struct VisualSamplePayload {
    let atMs: Int64
    let facePresent: Bool
    let faceCount: Int
    let confidence: Double
    let blendshapes: Blendshapes?
    let headPose: HeadPose?
    let gaze: Gaze?
    let handFace: HandFaceCue?
    let eyeOpenness: Double?

    func toDictionary() -> [String: Any] {
      var out: [String: Any] = [
        "atMs": atMs,
        "ownerGate": [
          "status": "disabled",
          "faceCount": faceCount,
        ],
        "facePresent": facePresent,
        "confidence": (confidence * 1_000.0).rounded() / 1_000.0,
      ]
      if let blendshapes { out["blendshapes"] = blendshapes.toDictionary() }
      if let headPose { out["headPose"] = headPose.toDictionary() }
      if let gaze { out["gaze"] = gaze.toDictionary() }
      if let handFace { out["handFace"] = handFace.toDictionary() }
      if let eyeOpenness { out["eyeOpenness"] = (eyeOpenness * 10_000.0).rounded() / 10_000.0 }
      return out
    }
  }

  private var baselineFaceArea: Double?
  private var lastFaceAtMs: Int64 = -1

  func reset() {
    baselineFaceArea = nil
    lastFaceAtMs = -1
  }

  /// Extracts a canonical `VisualSamplePayload` from a horizon-level, unmirrored front-camera
  /// `CVPixelBuffer`. Always returns a valid sample (`facePresent: false` when no face is found).
  func extract(from pixelBuffer: CVPixelBuffer, atMs: Int64) -> VisualSamplePayload {
    let width = CGFloat(CVPixelBufferGetWidth(pixelBuffer))
    let height = CGFloat(CVPixelBufferGetHeight(pixelBuffer))
    guard width > 0, height > 0 else {
      return noFaceSample(atMs: atMs, faceCount: 0)
    }

    let rectRequest = VNDetectFaceRectanglesRequest()
    rectRequest.revision = VNDetectFaceRectanglesRequestRevision3
    let landmarkRequest = VNDetectFaceLandmarksRequest()
    landmarkRequest.revision = VNDetectFaceLandmarksRequestRevision3
    landmarkRequest.constellation = .constellation76Points

    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
    return runRequests(
      handler: handler,
      rectRequest: rectRequest,
      landmarkRequest: landmarkRequest,
      imageSize: CGSize(width: width, height: height),
      atMs: atMs
    )
  }

  /// Convenience entry point for `CGImage` fixtures (used by offline calibration and tests).
  func extract(from cgImage: CGImage, atMs: Int64) -> VisualSamplePayload {
    let width = CGFloat(cgImage.width)
    let height = CGFloat(cgImage.height)
    guard width > 0, height > 0 else {
      return noFaceSample(atMs: atMs, faceCount: 0)
    }

    let rectRequest = VNDetectFaceRectanglesRequest()
    rectRequest.revision = VNDetectFaceRectanglesRequestRevision3
    let landmarkRequest = VNDetectFaceLandmarksRequest()
    landmarkRequest.revision = VNDetectFaceLandmarksRequestRevision3
    landmarkRequest.constellation = .constellation76Points

    let handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    return runRequests(
      handler: handler,
      rectRequest: rectRequest,
      landmarkRequest: landmarkRequest,
      imageSize: CGSize(width: width, height: height),
      atMs: atMs
    )
  }

  private func runRequests(
    handler: VNImageRequestHandler,
    rectRequest: VNDetectFaceRectanglesRequest,
    landmarkRequest: VNDetectFaceLandmarksRequest,
    imageSize: CGSize,
    atMs: Int64
  ) -> VisualSamplePayload {
    do {
      try handler.perform([rectRequest])
    } catch {
      return noFaceSample(atMs: atMs, faceCount: 0)
    }
    guard let rectFaces = rectRequest.results, !rectFaces.isEmpty else {
      return noFaceSample(atMs: atMs, faceCount: 0)
    }

    // Select the largest face (closest to the camera), matching desktop's primary-face selection.
    let sortedRects = rectFaces.sorted { lhs, rhs in
      let a = lhs.boundingBox.width * lhs.boundingBox.height
      let b = rhs.boundingBox.width * rhs.boundingBox.height
      return a > b
    }
    guard let primaryRect = sortedRects.first else {
      return noFaceSample(atMs: atMs, faceCount: 0)
    }

    landmarkRequest.inputFaceObservations = [primaryRect]
    do {
      try handler.perform([landmarkRequest])
    } catch {
      return noFaceSample(atMs: atMs, faceCount: rectFaces.count)
    }
    guard let landmarkFace = landmarkRequest.results?.first,
      let landmarks = landmarkFace.landmarks
    else {
      return noFaceSample(atMs: atMs, faceCount: rectFaces.count)
    }

    let input = FaceGeometryInput(
      boundingBox: landmarkFace.boundingBox,
      imageSize: imageSize,
      confidence: Double(landmarkFace.confidence),
      visionPitchRad: primaryRect.pitch?.doubleValue ?? landmarkFace.pitch?.doubleValue,
      visionYawRad: primaryRect.yaw?.doubleValue ?? landmarkFace.yaw?.doubleValue,
      visionRollRad: primaryRect.roll?.doubleValue ?? landmarkFace.roll?.doubleValue,
      leftEyebrow: landmarks.leftEyebrow?.normalizedPoints ?? [],
      rightEyebrow: landmarks.rightEyebrow?.normalizedPoints ?? [],
      leftEye: landmarks.leftEye?.normalizedPoints ?? [],
      rightEye: landmarks.rightEye?.normalizedPoints ?? [],
      leftPupil: landmarks.leftPupil?.normalizedPoints ?? [],
      rightPupil: landmarks.rightPupil?.normalizedPoints ?? [],
      outerLips: landmarks.outerLips?.normalizedPoints ?? [],
      innerLips: landmarks.innerLips?.normalizedPoints ?? [],
      nose: landmarks.nose?.normalizedPoints ?? [],
      noseCrest: landmarks.noseCrest?.normalizedPoints ?? [],
      faceContour: landmarks.faceContour?.normalizedPoints ?? []
    )
    return extractFromGeometry(input, atMs: atMs, faceCount: rectFaces.count)
  }

  /// Pure geometric extractor converting Vision 76-point normalized landmarks + Revision 3 head
  /// angles into canonical `VisualSamplePayload`. Deterministic and unit-testable without hardware.
  func extractFromGeometry(
    _ input: FaceGeometryInput,
    atMs: Int64,
    faceCount: Int = 1
  ) -> VisualSamplePayload {
    guard input.leftEye.count >= 6, input.rightEye.count >= 6 else {
      return noFaceSample(atMs: atMs, faceCount: faceCount)
    }

    let imgW = max(1.0, Double(input.imageSize.width))
    let imgH = max(1.0, Double(input.imageSize.height))
    let bx = Double(input.boundingBox.origin.x)
    let by = Double(input.boundingBox.origin.y)
    let bw = max(1e-4, Double(input.boundingBox.size.width))
    let bh = max(1e-4, Double(input.boundingBox.size.height))

    func toPixels(_ pt: CGPoint) -> (Double, Double) {
      ((bx + Double(pt.x) * bw) * imgW, (by + Double(pt.y) * bh) * imgH)
    }

    let leftEyePx = input.leftEye.map(toPixels)
    let rightEyePx = input.rightEye.map(toPixels)
    let leftEyeCenter = centroid(leftEyePx)
    let rightEyeCenter = centroid(rightEyePx)
    let eyeMid = ((leftEyeCenter.0 + rightEyeCenter.0) * 0.5, (leftEyeCenter.1 + rightEyeCenter.1) * 0.5)
    let dx = rightEyeCenter.0 - leftEyeCenter.0
    let dy = rightEyeCenter.1 - leftEyeCenter.1
    let iod = hypot(dx, dy)
    guard iod >= 4.0 else {
      return noFaceSample(atMs: atMs, faceCount: faceCount)
    }

    // Roll-invariant, inter-ocular-normalized face frame:
    // +u points viewer-left -> viewer-right; +v points anatomically upward (chin -> forehead).
    let ex = (dx / iod, dy / iod)
    let ey = (-dy / iod, dx / iod)

    func toFaceFrame(_ pt: CGPoint) -> (Double, Double) {
      let p = toPixels(pt)
      let rx = p.0 - eyeMid.0
      let ry = p.1 - eyeMid.1
      return ((rx * ex.0 + ry * ex.1) / iod, (rx * ey.0 + ry * ey.1) / iod)
    }

    let leftEyeF = input.leftEye.map(toFaceFrame)
    let rightEyeF = input.rightEye.map(toFaceFrame)
    let leftBrowF = input.leftEyebrow.map(toFaceFrame)
    let rightBrowF = input.rightEyebrow.map(toFaceFrame)
    let outerLipsF = input.outerLips.map(toFaceFrame)
    let innerLipsF = input.innerLips.map(toFaceFrame)
    let noseF = input.nose.map(toFaceFrame)
    let noseCrestF = input.noseCrest.map(toFaceFrame)
    let contourF = input.faceContour.map(toFaceFrame)
    let leftPupilF = input.leftPupil.map(toFaceFrame)
    let rightPupilF = input.rightPupil.map(toFaceFrame)

    // 1. Head pose (Vision Revision 3 signs verified empirically against pixel ground truth & device-pose.ts):
    //    - pitchDeg > 0: chin down / drooping (same sign as Vision pitch)
    //    - yawDeg > 0: turned to subject's right (opposite sign from Vision yaw)
    //    - rollDeg > 0: tilted CCW in Vision +Y-up image space (forehead toward viewer-left /
    //      subject's right shoulder, matching MediaPipe atan2(r10, r00) & CameraPoseMath deviceRoll)
    let headPose = computeHeadPose(
      visionPitchRad: input.visionPitchRad,
      visionYawRad: input.visionYawRad,
      visionRollRad: input.visionRollRad,
      eyeLineRollRad: atan2(dy, dx),
      noseCrest: noseCrestF,
      contour: contourF
    )

    // 2. Eyes (6-point Eye Aspect Ratio -> openness, blink, squint).
    //    Note: on unmirrored front camera, viewer-left (`leftEye`) is subject's anatomical right eye,
    //    and viewer-right (`rightEye`) is subject's anatomical left eye.
    let earViewerLeft = Self.eyeAspectRatio(leftEyeF)
    let earViewerRight = Self.eyeAspectRatio(rightEyeF)
    let openRight = Self.opennessFromEar(earViewerLeft)
    let openLeft = Self.opennessFromEar(earViewerRight)
    let eyeOpenness = Self.clamp01((openLeft + openRight) * 0.5)

    let squintRight = Self.squintFromEye(leftEyeF, ear: earViewerLeft)
    let squintLeft = Self.squintFromEye(rightEyeF, ear: earViewerRight)

    // 3. Brows (furrow / inner-up / outer-up).
    let (browDownRight, browDownLeft, browInnerUp, browOuterUpRight, browOuterUpLeft) =
      Self.extractBrows(leftBrow: leftBrowF, rightBrow: rightBrowF)

    // 4. Mouth (smile, frown, jawOpen, stretch, press/shrug, noseSneer).
    let mouth = Self.extractMouth(
      outerLips: outerLipsF,
      innerLips: innerLipsF,
      nose: noseF,
      noseCrest: noseCrestF
    )

    var bs = Blendshapes()
    bs.browDownLeft = browDownLeft
    bs.browDownRight = browDownRight
    bs.browInnerUp = browInnerUp
    bs.browOuterUpLeft = browOuterUpLeft
    bs.browOuterUpRight = browOuterUpRight
    bs.eyeBlinkLeft = Self.clamp01(1.0 - openLeft)
    bs.eyeBlinkRight = Self.clamp01(1.0 - openRight)
    bs.eyeSquintLeft = squintLeft
    bs.eyeSquintRight = squintRight
    bs.jawOpen = mouth.jawOpen
    bs.mouthFrownLeft = mouth.frownLeft
    bs.mouthFrownRight = mouth.frownRight
    bs.mouthPressLeft = mouth.press
    bs.mouthPressRight = mouth.press
    bs.mouthShrugLower = mouth.shrug
    bs.mouthShrugUpper = mouth.shrug
    bs.mouthSmileLeft = mouth.smileLeft
    bs.mouthSmileRight = mouth.smileRight
    bs.mouthStretchLeft = mouth.stretch
    bs.mouthStretchRight = mouth.stretch
    bs.noseSneerLeft = mouth.noseSneer
    bs.noseSneerRight = mouth.noseSneer

    // 5. Gaze from pupil offset inside each eye plus head yaw/pitch.
    let gaze = Self.extractGaze(
      leftEye: leftEyeF,
      rightEye: rightEyeF,
      leftPupil: leftPupilF.first,
      rightPupil: rightPupilF.first,
      headPose: headPose
    )

    // 6. Conservative hand-to-face / head-in-hands proxy.
    let faceArea = bw * bh
    let handFace = updateHandFace(faceArea: faceArea, headPose: headPose, atMs: atMs)

    let conf = Self.clamp01(input.confidence > 0 ? input.confidence : 0.85)
    return VisualSamplePayload(
      atMs: atMs,
      facePresent: true,
      faceCount: max(1, faceCount),
      confidence: conf,
      blendshapes: bs,
      headPose: headPose,
      gaze: gaze,
      handFace: handFace,
      eyeOpenness: eyeOpenness
    )
  }

  private func noFaceSample(atMs: Int64, faceCount: Int) -> VisualSamplePayload {
    VisualSamplePayload(
      atMs: atMs,
      facePresent: false,
      faceCount: faceCount,
      confidence: 0,
      blendshapes: nil,
      headPose: nil,
      gaze: nil,
      handFace: nil,
      eyeOpenness: nil
    )
  }

  private func computeHeadPose(
    visionPitchRad: Double?,
    visionYawRad: Double?,
    visionRollRad: Double?,
    eyeLineRollRad: Double,
    noseCrest: [(Double, Double)],
    contour: [(Double, Double)]
  ) -> HeadPose {
    let radToDeg = 180.0 / Double.pi
    let pitchDeg: Double
    if let p = visionPitchRad, p.isFinite {
      pitchDeg = Self.clamp(p * radToDeg, min: -90.0, max: 90.0)
    } else if noseCrest.count >= 4, contour.count >= 9 {
      // Fallback geometric pitch from nose-tip vertical drop relative to eye-to-chin span.
      let chinV = contour[8].1
      let noseTipV = noseCrest[3].1
      let span = max(0.3, abs(chinV))
      let ratio = abs(noseTipV) / span // neutral ~0.46; increases as chin drops
      pitchDeg = Self.clamp((ratio - 0.46) * 90.0, min: -45.0, max: 45.0)
    } else {
      pitchDeg = 0
    }

    let yawDeg: Double
    if let y = visionYawRad, y.isFinite {
      yawDeg = Self.clamp(-y * radToDeg, min: -90.0, max: 90.0)
    } else if noseCrest.count >= 4 {
      yawDeg = Self.clamp(-noseCrest[3].0 * 75.0, min: -60.0, max: 60.0)
    } else {
      yawDeg = 0
    }

    let rollDeg: Double
    if let r = visionRollRad, r.isFinite {
      rollDeg = Self.clamp(r * radToDeg, min: -180.0, max: 180.0)
    } else {
      rollDeg = Self.clamp(eyeLineRollRad * radToDeg, min: -180.0, max: 180.0)
    }

    return HeadPose(pitchDeg: pitchDeg, yawDeg: yawDeg, rollDeg: rollDeg)
  }

  private static func eyeAspectRatio(_ eye: [(Double, Double)]) -> Double {
    guard eye.count >= 6 else { return 0.28 }
    let horiz = dist(eye[0], eye[3])
    guard horiz > 1e-4 else { return 0.28 }
    let v1 = dist(eye[1], eye[5])
    let v2 = dist(eye[2], eye[4])
    return (v1 + v2) / (2.0 * horiz)
  }

  /// Maps 6-point Eye Aspect Ratio into `[0, 1]` openness calibrated for Vision 76-point eyes
  /// (typical open eye EAR ~0.18-0.25, squinted ~0.09-0.12, fully closed <= 0.04).
  private static func opennessFromEar(_ ear: Double) -> Double {
    clamp01((ear - 0.04) / (0.24 - 0.04))
  }

  /// Estimates orbicularis oculi squint from lower-eyelid elevation toward the eye corner line.
  private static func squintFromEye(_ eye: [(Double, Double)], ear: Double) -> Double {
    guard eye.count >= 6 else { return 0 }
    let horiz = max(1e-4, dist(eye[0], eye[3]))
    let cornerMidV = (eye[0].1 + eye[3].1) * 0.5
    let lowerMidV = (eye[4].1 + eye[5].1) * 0.5
    // Neutral lower eyelid sits ~0.11 * eyeWidth below the corner line; squint raises it toward 0.
    let lowerDrop = (cornerMidV - lowerMidV) / horiz
    let lowerLiftScore = clamp01((0.12 - lowerDrop) / 0.10)
    // Suppress squint only during full blinks (ear < 0.06).
    let openGate = clamp01((ear - 0.04) / 0.05)
    return clamp01(lowerLiftScore * openGate)
  }

  private static func extractBrows(
    leftBrow: [(Double, Double)],
    rightBrow: [(Double, Double)]
  ) -> (downRight: Double, downLeft: Double, innerUp: Double, outerUpRight: Double, outerUpLeft: Double) {
    guard leftBrow.count >= 6, rightBrow.count >= 6 else {
      return (0, 0, 0, 0, 0)
    }
    // Vision 76-point brow layout (same outer->inner->outer ordering on both sides):
    // [0]=top-outer, [1]=top-mid, [2]=top-inner, [3]=bot-inner, [4]=bot-mid, [5]=bot-outer.
    let lOuterV = (leftBrow[0].1 + leftBrow[5].1) * 0.5
    let lMidV = (leftBrow[1].1 + leftBrow[4].1) * 0.5
    let lInnerV = (leftBrow[2].1 + leftBrow[3].1) * 0.5
    let lInnerU = (leftBrow[2].0 + leftBrow[3].0) * 0.5

    let rOuterV = (rightBrow[0].1 + rightBrow[5].1) * 0.5
    let rMidV = (rightBrow[1].1 + rightBrow[4].1) * 0.5
    let rInnerV = (rightBrow[2].1 + rightBrow[3].1) * 0.5
    let rInnerU = (rightBrow[2].0 + rightBrow[3].0) * 0.5

    let innerGap = max(0.0, rInnerU - lInnerU) // neutral ~0.52-0.60 IOD; shrinks on furrow

    // Furrow: lower inner+mid brow height AND narrowed inner gap.
    let gapCompress = clamp01((0.58 - innerGap) / 0.22)
    let lLow = clamp01((0.36 - (lInnerV * 0.6 + lMidV * 0.4)) / 0.14)
    let rLow = clamp01((0.36 - (rInnerV * 0.6 + rMidV * 0.4)) / 0.14)
    let downRight = clamp01(lLow * 0.65 + gapCompress * 0.35)
    let downLeft = clamp01(rLow * 0.65 + gapCompress * 0.35)

    // Inner brow up (sadness/concern oblique brow): high inner brow above neutral + oblique tilt.
    let avgInnerV = (lInnerV + rInnerV) * 0.5
    let avgOuterV = (lOuterV + rOuterV) * 0.5
    let obliqueTilt = max(0.0, avgInnerV - avgOuterV - 0.03)
    let innerUp = clamp01((avgInnerV - 0.34) / 0.16 + obliqueTilt * 1.4)

    let outerUpRight = clamp01((lOuterV - 0.32) / 0.16)
    let outerUpLeft = clamp01((rOuterV - 0.32) / 0.16)

    return (downRight, downLeft, innerUp, outerUpRight, outerUpLeft)
  }

  private struct MouthFeatures {
    var smileLeft: Double = 0
    var smileRight: Double = 0
    var frownLeft: Double = 0
    var frownRight: Double = 0
    var jawOpen: Double = 0
    var stretch: Double = 0
    var press: Double = 0
    var shrug: Double = 0
    var noseSneer: Double = 0
  }

  private static func extractMouth(
    outerLips: [(Double, Double)],
    innerLips: [(Double, Double)],
    nose: [(Double, Double)],
    noseCrest: [(Double, Double)]
  ) -> MouthFeatures {
    guard outerLips.count >= 14, innerLips.count >= 6 else {
      return MouthFeatures()
    }
    // outerLips: [13]=viewer-left corner (subject right), [7]=viewer-right corner (subject left),
    //            [3]=top-center, [10]=bottom-center.
    // innerLips: [1]=inner-top-center, [4]=inner-bottom-center.
    let cornerViewerLeft = outerLips[13]
    let cornerViewerRight = outerLips[7]
    let outerTop = outerLips[3]
    let outerBot = outerLips[10]
    let innerTop = innerLips[1]
    let innerBot = innerLips[4]

    let mouthWidth = dist(cornerViewerLeft, cornerViewerRight) // neutral ~0.78-0.90 IOD
    let innerGap = max(0.0, innerTop.1 - innerBot.1)
    let outerHeight = max(0.0, outerTop.1 - outerBot.1)
    let lipMidV = (innerTop.1 + innerBot.1) * 0.5

    let jawOpen = clamp01(innerGap / 0.45)

    // Smile: mouth corners rise above inner-lip midline and mouth widens horizontally.
    let widthBoost = clamp01((mouthWidth - 0.84) / 0.34)
    let rightLift = cornerViewerLeft.1 - lipMidV
    let leftLift = cornerViewerRight.1 - lipMidV
    let smileRight = clamp01(clamp01((rightLift + 0.01) / 0.13) * 0.6 + widthBoost * 0.4)
    let smileLeft = clamp01(clamp01((leftLift + 0.01) / 0.13) * 0.6 + widthBoost * 0.4)

    // Frown: mouth corners droop distinctly below neutral inner-lip midline (without wide smile).
    let frownRight = clamp01((-rightLift - 0.06) / 0.12) * (1.0 - widthBoost * 0.6)
    let frownLeft = clamp01((-leftLift - 0.06) / 0.12) * (1.0 - widthBoost * 0.6)

    // Stretch: mouth widens horizontally while corners remain level/down (tension/wince).
    let avgLift = (leftLift + rightLift) * 0.5
    let stretch = clamp01(widthBoost * clamp01((0.05 - avgLift) / 0.10))

    // Press / shrug: lips compressed vertically with mouth closed.
    let closedGate = clamp01((0.05 - innerGap) / 0.04)
    let press = clamp01((0.26 - outerHeight) / 0.12) * closedGate
    let shrug = press * 0.8

    // Nose sneer: upper lip rises closer to nose base with mouth mostly closed.
    var noseSneer = 0.0
    if nose.count >= 5 {
      let noseBaseV = nose[4].1
      let philtrum = max(0.0, noseBaseV - outerTop.1) // neutral ~0.26-0.34 IOD
      noseSneer = clamp01((0.25 - philtrum) / 0.12) * clamp01((0.15 - innerGap) / 0.12)
    } else if noseCrest.count >= 4 {
      let philtrum = max(0.0, noseCrest[3].1 - outerTop.1)
      noseSneer = clamp01((0.36 - philtrum) / 0.14) * clamp01((0.15 - innerGap) / 0.12)
    }

    return MouthFeatures(
      smileLeft: clamp01(smileLeft),
      smileRight: clamp01(smileRight),
      frownLeft: clamp01(frownLeft),
      frownRight: clamp01(frownRight),
      jawOpen: jawOpen,
      stretch: stretch,
      press: press,
      shrug: shrug,
      noseSneer: noseSneer
    )
  }

  private static func extractGaze(
    leftEye: [(Double, Double)],
    rightEye: [(Double, Double)],
    leftPupil: (Double, Double)?,
    rightPupil: (Double, Double)?,
    headPose: HeadPose
  ) -> Gaze {
    var gxSum = 0.0
    var gySum = 0.0
    var count = 0.0

    func addEye(_ eye: [(Double, Double)], _ pupil: (Double, Double)?) {
      guard eye.count >= 6, let pupil else { return }
      let minU = min(eye[0].0, eye[3].0)
      let maxU = max(eye[0].0, eye[3].0)
      let spanU = max(1e-4, maxU - minU)
      let centerU = (minU + maxU) * 0.5
      let topV = (eye[1].1 + eye[2].1) * 0.5
      let botV = (eye[4].1 + eye[5].1) * 0.5
      let spanV = max(1e-4, topV - botV)
      let centerV = (topV + botV) * 0.5
      // Horizontal: +x = looking toward viewer-right; Vertical: +y = looking down (matching contract).
      gxSum += clamp((pupil.0 - centerU) / (spanU * 0.35), min: -1.0, max: 1.0)
      gySum += clamp((centerV - pupil.1) / (spanV * 0.45), min: -1.0, max: 1.0)
      count += 1.0
    }

    addEye(leftEye, leftPupil)
    addEye(rightEye, rightPupil)

    let pupilX = count > 0 ? gxSum / count : 0.0
    let pupilY = count > 0 ? gySum / count : 0.0
    // Blend pupil gaze with head orientation so turning away from the iPad registers cleanly.
    let headX = clamp(-headPose.yawDeg / 45.0, min: -1.0, max: 1.0)
    let headY = clamp(headPose.pitchDeg / 35.0, min: -1.0, max: 1.0)
    let x = clamp(pupilX * 0.5 + headX * 0.5, min: -1.0, max: 1.0)
    let y = clamp(pupilY * 0.5 + headY * 0.5, min: -1.0, max: 1.0)
    let onScreen = abs(x) < 0.65 && abs(y) < 0.65 && abs(headPose.yawDeg) < 28.0 && abs(headPose.pitchDeg) < 28.0
    return Gaze(x: x, y: y, onScreen: onScreen)
  }

  private func updateHandFace(faceArea: Double, headPose: HeadPose, atMs: Int64) -> HandFaceCue {
    if let base = baselineFaceArea {
      if lastFaceAtMs < 0 || atMs - lastFaceAtMs <= 2_000 {
        baselineFaceArea = base * 0.98 + faceArea * 0.02
      } else {
        baselineFaceArea = faceArea
      }
    } else {
      baselineFaceArea = faceArea
    }
    lastFaceAtMs = atMs
    let base = baselineFaceArea ?? faceArea
    let ratio = base > 1e-6 ? faceArea / base : 1.0
    let steepBow = headPose.pitchDeg >= 22.0
    let suddenShrink = ratio < 0.65
    let headInHands = steepBow && suddenShrink
    return HandFaceCue(
      handNearFace: headInHands,
      handCoveringEyes: false,
      handCoveringMouth: false,
      headInHands: headInHands,
      confidence: headInHands ? 0.55 : 0.0
    )
  }

  private static func dist(_ a: (Double, Double), _ b: (Double, Double)) -> Double {
    hypot(a.0 - b.0, a.1 - b.1)
  }

  private func centroid(_ pts: [(Double, Double)]) -> (Double, Double) {
    guard !pts.isEmpty else { return (0, 0) }
    var sx = 0.0
    var sy = 0.0
    for p in pts {
      sx += p.0
      sy += p.1
    }
    let inv = 1.0 / Double(pts.count)
    return (sx * inv, sy * inv)
  }

  private static func clamp(_ value: Double, min lo: Double, max hi: Double) -> Double {
    guard value.isFinite else { return lo }
    return Swift.min(hi, Swift.max(lo, value))
  }

  private static func clamp01(_ value: Double) -> Double {
    clamp(value, min: 0.0, max: 1.0)
  }
}
