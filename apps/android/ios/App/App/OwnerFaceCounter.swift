import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif
#if canImport(CoreGraphics)
import CoreGraphics
#endif
#if canImport(CoreVideo)
import CoreVideo
#endif
#if canImport(Vision)
import Vision
#endif

/// Detects faces with Apple Vision and aligns each to the 112x112 ArcFace/SFace template.
/// Crops stay in transient memory for on-device owner matching.
public enum OwnerFaceCounter {
  public static let faceCropSize = 112
  public static let faceCropPixels = faceCropSize * faceCropSize
  public static let faceCropRgbBytes = faceCropPixels * 3
  public static let maxWireFaceCount = 32

  public struct Point2: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
      self.x = x
      self.y = y
    }
  }

  public struct Affine2D: Equatable, Sendable {
    public let a: Double
    public let b: Double
    public let tx: Double
    public let c: Double
    public let d: Double
    public let ty: Double

    public init(a: Double, b: Double, tx: Double, c: Double, d: Double, ty: Double) {
      self.a = a
      self.b = b
      self.tx = tx
      self.c = c
      self.d = d
      self.ty = ty
    }
  }

  /// Standard ArcFace/SFace 112x112 five-point template (viewer-left eye first), matching
  /// `@overseer/camera-vision`'s `ARCFACE_112_TEMPLATE` and Android `OwnerFaceIdentityDetector`.
  public static let arcFace112Template: [Point2] = [
    Point2(x: 38.2946, y: 51.6963),
    Point2(x: 73.5318, y: 51.5014),
    Point2(x: 56.0252, y: 71.7366),
    Point2(x: 41.5493, y: 92.3655),
    Point2(x: 70.7299, y: 92.2041),
  ]

  /// Canonical normalized face bounding box in `[0, 1]` top-left coordinates matching
  /// `@overseer/camera-vision`'s `OwnerFaceBox` (`{ xMin, yMin, xMax, yMax }`).
  public struct NormalizedBox: Equatable, Sendable {
    public let xMin: Double
    public let yMin: Double
    public let xMax: Double
    public let yMax: Double

    public var x: Double { xMin }
    public var y: Double { yMin }
    public var width: Double { xMax - xMin }
    public var height: Double { yMax - yMin }
    public var area: Double { max(0.0, width) * max(0.0, height) }

    public init(xMin: Double, yMin: Double, xMax: Double, yMax: Double) {
      self.xMin = xMin
      self.yMin = yMin
      self.xMax = xMax
      self.yMax = yMax
    }

    public init(x: Double, y: Double, width: Double, height: Double) {
      self.xMin = x
      self.yMin = y
      self.xMax = x + width
      self.yMax = y + height
    }

    public func toDictionary() -> [String: Double] {
      [
        "xMin": OwnerFaceCounter.round4(xMin),
        "yMin": OwnerFaceCounter.round4(yMin),
        "xMax": OwnerFaceCounter.round4(xMax),
        "yMax": OwnerFaceCounter.round4(yMax),
      ]
    }
  }

  /// Identifies the camera frame behind a local event so late results can be rejected.
  public struct FrameStamp: Equatable, Sendable {
    /// Changes with the lens or capture source.
    public let generation: Int64
    /// Increases with every event from one camera.
    public let sequence: Int64
    /// Unix epoch milliseconds when the sensor captured the frame.
    public let capturedAtMs: Int64

    public init(generation: Int64, sequence: Int64, capturedAtMs: Int64) {
      self.generation = generation
      self.sequence = sequence
      self.capturedAtMs = capturedAtMs
    }
  }

  /// Local bridge event. An empty one says nobody is in view. Only a coarse match or an unknown group may go on the wire.
  public struct IdentityHint: Equatable, Sendable {
    public let faceCount: Int
    public let boxes: [NormalizedBox]
    public let cropsRgb112: [String]
    public let atMs: Int64

    public init(
      faceCount: Int,
      boxes: [NormalizedBox],
      cropsRgb112: [String] = [],
      atMs: Int64
    ) {
      self.faceCount = faceCount
      self.boxes = boxes
      self.cropsRgb112 = cropsRgb112
      self.atMs = atMs
    }

    public func toDictionary(cameraId: String? = nil, frame: FrameStamp? = nil) -> [String: Any] {
      var dict: [String: Any] = [
        "faceCount": faceCount,
        "boxes": boxes.map { $0.toDictionary() },
        "atMs": max(Int64(0), atMs),
      ]
      if !cropsRgb112.isEmpty {
        dict["cropsRgb112"] = cropsRgb112
      }
      if let cameraId {
        dict["cameraId"] = cameraId
      }
      if let frame {
        dict["generation"] = frame.generation
        dict["sequence"] = frame.sequence
        dict["capturedAtMs"] = frame.capturedAtMs
      }
      return dict
    }
  }

  /// Reports face locations without crops. Every face is kept, since dropping one could hide the
  /// owner or make a group look unambiguous.
  public static func evaluate(boxes: [NormalizedBox], atMs: Int64) -> IdentityHint {
    let valid = clampAndSortBoxes(boxes)
    return IdentityHint(faceCount: valid.count, boxes: valid, atMs: max(Int64(0), atMs))
  }

  /// Allowlists and validates the coarse daemon identity-hint wire payload, natively stripping
  /// `cropsRgb112`, `boxes`, embeddings, or any extra keys before forwarding to `LiveCameraSession`.
  /// Returns `nil` if the base hint is invalid, and omits only a malformed `ownerBox` without
  /// dropping an otherwise valid hint. A `lost` hint withdraws an earlier match, so it carries only
  /// its time and must not claim an owner or a profile revision.
  public static func sanitizeIdentityHintWirePayload(
    _ hint: [String: Any],
    revision: String? = nil
  ) -> [String: Any]? {
    var kind: String?
    if let rawKind = hint["kind"], !(rawKind is NSNull) {
      guard let parsed = rawKind as? String, parsed == "match" || parsed == "lost" else { return nil }
      kind = parsed
    }
    if kind == "lost" {
      guard parseExactInt(hint["faceCount"]) == 0,
        let atMs = parseNonNegativeInt64(hint["atMs"]),
        revision == nil,
        ["ownerFaceIndex", "ownerBox"].allSatisfy({ hint[$0] == nil || hint[$0] is NSNull })
      else { return nil }
      return ["kind": "lost", "faceCount": 0, "atMs": atMs]
    }

    guard let faceCount = parseExactInt(hint["faceCount"]),
      faceCount >= 1,
      faceCount <= maxWireFaceCount
    else {
      return nil
    }

    var atMs: Int64 = 0
    if let rawAtMs = hint["atMs"], !(rawAtMs is NSNull) {
      guard let parsedAtMs = parseNonNegativeInt64(rawAtMs) else {
        return nil
      }
      atMs = parsedAtMs
    }

    var wire: [String: Any] = [
      "faceCount": faceCount,
      "atMs": atMs,
    ]

    if let rawOwnerIndex = hint["ownerFaceIndex"], !(rawOwnerIndex is NSNull) {
      if let ownerFaceIndex = parseExactInt(rawOwnerIndex),
        ownerFaceIndex >= 0,
        ownerFaceIndex < faceCount
      {
        wire["ownerFaceIndex"] = ownerFaceIndex
        if let rawOwnerBox = hint["ownerBox"] as? [String: Any],
          let cleanBox = sanitizeWireOwnerBox(rawOwnerBox)
        {
          wire["ownerBox"] = cleanBox
        }
      }
    }

    guard wire["ownerFaceIndex"] != nil || (faceCount > 1 && kind == nil) else { return nil }
    if let kind { wire["kind"] = kind }
    return wire
  }

  /// Reconciles Stage 1 face-rectangle observations with Stage 2 landmark observations so Stage 1's
  /// `faceCount` and boxes are always preserved even when Stage 2 omits a face.
  public static func mergeStage2Observations<T>(
    stage1: [(box: NormalizedBox, value: T)],
    stage2: [(box: NormalizedBox, value: T)]
  ) -> [(box: NormalizedBox, value: T)] {
    guard !stage2.isEmpty else { return stage1 }
    var used = [Bool](repeating: false, count: stage2.count)
    var merged: [(box: NormalizedBox, value: T)] = []
    merged.reserveCapacity(stage1.count)

    for entry in stage1 {
      var bestIdx: Int?
      var bestIou = 0.5
      for idx in stage2.indices where !used[idx] {
        let iou = boxIoU(entry.box, stage2[idx].box)
        if iou >= bestIou {
          bestIou = iou
          bestIdx = idx
        }
      }
      if let matchedIdx = bestIdx {
        used[matchedIdx] = true
        merged.append(stage2[matchedIdx])
      } else {
        merged.append(entry)
      }
    }
    return merged
  }

  /// Sorts valid faces largest-area-first and aligns each face independently, emitting `""` as a
  /// crop placeholder when a single face's alignment/warp fails so valid faces are never discarded.
  public static func buildAlignedIdentityHint(
    faces: [(box: NormalizedBox, keypoints: [Point2])],
    atMs: Int64,
    warp: (Affine2D) -> Data?
  ) -> IdentityHint? {
    let valid: [(box: NormalizedBox, keypoints: [Point2])] = faces.compactMap { entry in
      guard let clamped = clampBox(entry.box) else { return nil }
      return (box: clamped, keypoints: entry.keypoints)
    }
    guard !valid.isEmpty else { return nil }

    let sorted = valid.sorted { lhs, rhs in
      if lhs.box.area != rhs.box.area { return lhs.box.area > rhs.box.area }
      if lhs.box.xMin != rhs.box.xMin { return lhs.box.xMin < rhs.box.xMin }
      return lhs.box.yMin < rhs.box.yMin
    }

    var sortedBoxes: [NormalizedBox] = []
    var crops: [String] = []
    sortedBoxes.reserveCapacity(sorted.count)
    crops.reserveCapacity(sorted.count)

    for entry in sorted {
      sortedBoxes.append(entry.box)
      if let affine = computeSimilarityTransform112(keypoints: entry.keypoints),
        let cropData = warp(affine)
      {
        crops.append(cropData.base64EncodedString())
      } else {
        crops.append("")
      }
    }

    let hasAnyCrop = crops.contains { !$0.isEmpty }
    return IdentityHint(
      faceCount: sortedBoxes.count,
      boxes: sortedBoxes,
      cropsRgb112: hasAnyCrop ? crops : [],
      atMs: max(Int64(0), atMs)
    )
  }

  /// Resolves the 5 ArcFace alignment keypoints in top-left pixel coordinates (viewer-left eye
  /// first), falling back to bounding-box proportions when any landmark is missing/occluded.
  public static func resolveFiveKeypoints(
    boxPx: (xMin: Double, yMin: Double, xMax: Double, yMax: Double),
    eyeA: Point2?,
    eyeB: Point2?,
    noseTip: Point2?,
    outerLipsPoints: [Point2]? = nil
  ) -> [Point2] {
    let minX = min(boxPx.xMin, boxPx.xMax)
    let maxX = max(boxPx.xMin, boxPx.xMax)
    let minY = min(boxPx.yMin, boxPx.yMax)
    let maxY = max(boxPx.yMin, boxPx.yMax)
    let bw = max(1.0, maxX - minX)
    let bh = max(1.0, maxY - minY)

    var leftEye = isFinitePoint(eyeA) ? eyeA! : Point2(x: minX + 0.32 * bw, y: minY + 0.38 * bh)
    var rightEye = isFinitePoint(eyeB) ? eyeB! : Point2(x: minX + 0.68 * bw, y: minY + 0.38 * bh)
    let nose = isFinitePoint(noseTip) ? noseTip! : Point2(x: minX + 0.50 * bw, y: minY + 0.56 * bh)

    // Enforce right-handed ArcFace template orientation: (rightEye - leftEye) x (nose - eyeMid) >= 0.
    var ex = rightEye.x - leftEye.x
    var ey = rightEye.y - leftEye.y
    let eyeMidX = (leftEye.x + rightEye.x) * 0.5
    let eyeMidY = (leftEye.y + rightEye.y) * 0.5
    let cross = ex * (nose.y - eyeMidY) - ey * (nose.x - eyeMidX)
    if cross < 0.0 || (cross == 0.0 && leftEye.x > rightEye.x) {
      swap(&leftEye, &rightEye)
      ex = rightEye.x - leftEye.x
      ey = rightEye.y - leftEye.y
    }

    var mouthLeft = Point2(x: minX + 0.35 * bw, y: minY + 0.76 * bh)
    var mouthRight = Point2(x: minX + 0.65 * bw, y: minY + 0.76 * bh)
    if let lips = outerLipsPoints {
      let finiteLips = lips.filter { isFinitePoint($0) }
      if finiteLips.count >= 2 {
        let eyeLen = hypot(ex, ey)
        let ux = eyeLen > 1e-6 ? ex / eyeLen : 1.0
        let uy = eyeLen > 1e-6 ? ey / eyeLen : 0.0
        var minProj = Double.infinity
        var maxProj = -Double.infinity
        var minPoint = finiteLips[0]
        var maxPoint = finiteLips[0]
        for pt in finiteLips {
          let proj = pt.x * ux + pt.y * uy
          if proj < minProj {
            minProj = proj
            minPoint = pt
          }
          if proj > maxProj {
            maxProj = proj
            maxPoint = pt
          }
        }
        mouthLeft = minPoint
        mouthRight = maxPoint
      }
    }

    let mouthDot = (mouthRight.x - mouthLeft.x) * ex + (mouthRight.y - mouthLeft.y) * ey
    if mouthDot < 0.0 {
      swap(&mouthLeft, &mouthRight)
    }
    return [leftEye, rightEye, nose, mouthLeft, mouthRight]
  }

  /// Least-squares 2D similarity transform aligning 5 keypoints to `arcFace112Template`.
  public static func computeSimilarityTransform112(keypoints: [Point2]) -> Affine2D? {
    let count = min(keypoints.count, arcFace112Template.count)
    guard count >= 2 else { return nil }

    var sourceMeanX = 0.0
    var sourceMeanY = 0.0
    var targetMeanX = 0.0
    var targetMeanY = 0.0
    for index in 0..<count {
      let src = keypoints[index]
      let dst = arcFace112Template[index]
      guard isFinitePoint(src) else { return nil }
      sourceMeanX += src.x
      sourceMeanY += src.y
      targetMeanX += dst.x
      targetMeanY += dst.y
    }
    let countD = Double(count)
    sourceMeanX /= countD
    sourceMeanY /= countD
    targetMeanX /= countD
    targetMeanY /= countD

    var denominator = 0.0
    var uNumerator = 0.0
    var vNumerator = 0.0
    for index in 0..<count {
      let src = keypoints[index]
      let dst = arcFace112Template[index]
      let px = src.x - sourceMeanX
      let py = src.y - sourceMeanY
      let qx = dst.x - targetMeanX
      let qy = dst.y - targetMeanY
      denominator += px * px + py * py
      uNumerator += px * qx + py * qy
      vNumerator += px * qy - py * qx
    }
    guard denominator > 1e-9 else { return nil }

    let u = uNumerator / denominator
    let v = vNumerator / denominator
    return Affine2D(
      a: u,
      b: -v,
      tx: targetMeanX - (u * sourceMeanX - v * sourceMeanY),
      c: v,
      d: u,
      ty: targetMeanY - (v * sourceMeanX + u * sourceMeanY)
    )
  }

  public static func applyAffine(_ matrix: Affine2D, x: Double, y: Double) -> Point2 {
    Point2(
      x: matrix.a * x + matrix.b * y + matrix.tx,
      y: matrix.c * x + matrix.d * y + matrix.ty
    )
  }

  public static func invertAffine(_ matrix: Affine2D) -> Affine2D? {
    let det = matrix.a * matrix.d - matrix.b * matrix.c
    guard abs(det) >= 1e-12 else { return nil }
    return Affine2D(
      a: matrix.d / det,
      b: -matrix.b / det,
      tx: (matrix.b * matrix.ty - matrix.d * matrix.tx) / det,
      c: -matrix.c / det,
      d: matrix.a / det,
      ty: (matrix.c * matrix.tx - matrix.a * matrix.ty) / det
    )
  }

  /// Bilinear-warps a planar 4:2:0 bi-planar NV12 (Y + interleaved CbCr) buffer into a 112x112x3
  /// interleaved RGB `Data` buffer (37,632 bytes). Out-of-bounds pixels sample as 0.
  public static func warpNv12ToRgb112(
    yBase: UnsafePointer<UInt8>,
    yBytesPerRow: Int,
    uvBase: UnsafePointer<UInt8>,
    uvBytesPerRow: Int,
    width: Int,
    height: Int,
    videoRange: Bool,
    matrix: Affine2D
  ) -> Data? {
    let requiredUvBytesPerRow = (width + 1) & ~1
    guard width > 0, height > 0, yBytesPerRow >= width, uvBytesPerRow >= requiredUvBytesPerRow else {
      return nil
    }
    guard let inverse = invertAffine(matrix) else { return nil }
    return warpWithSampler(width: width, height: height, inverse: inverse) { x, y in
      guard x >= 0, y >= 0, x < width, y < height else { return (0.0, 0.0, 0.0) }
      let yVal = Double(yBase[y * yBytesPerRow + x])
      let uvOffset = (y >> 1) * uvBytesPerRow + ((x >> 1) << 1)
      let u = Double(uvBase[uvOffset]) - 128.0
      let v = Double(uvBase[uvOffset + 1]) - 128.0
      if videoRange {
        let yAdj = 1.164383 * (yVal - 16.0)
        return (
          clamp255(yAdj + 1.596027 * v),
          clamp255(yAdj - 0.391762 * u - 0.812968 * v),
          clamp255(yAdj + 2.017232 * u)
        )
      }
      return (
        clamp255(yVal + 1.402 * v),
        clamp255(yVal - 0.344136 * u - 0.714136 * v),
        clamp255(yVal + 1.772 * u)
      )
    }
  }

  /// Bilinear-warps a 32-bit BGRA buffer into a 112x112x3 interleaved RGB `Data` buffer.
  public static func warpBgraToRgb112(
    base: UnsafePointer<UInt8>,
    bytesPerRow: Int,
    width: Int,
    height: Int,
    matrix: Affine2D
  ) -> Data? {
    guard width > 0, height > 0, bytesPerRow >= width * 4 else { return nil }
    guard let inverse = invertAffine(matrix) else { return nil }
    return warpWithSampler(width: width, height: height, inverse: inverse) { x, y in
      guard x >= 0, y >= 0, x < width, y < height else { return (0.0, 0.0, 0.0) }
      let offset = y * bytesPerRow + x * 4
      return (
        Double(base[offset + 2]),
        Double(base[offset + 1]),
        Double(base[offset])
      )
    }
  }

  /// Bilinear-warps an interleaved 24-bit RGB buffer into a 112x112x3 RGB `Data` buffer.
  public static func warpRgbToRgb112(
    base: UnsafePointer<UInt8>,
    bytesPerRow: Int,
    width: Int,
    height: Int,
    matrix: Affine2D
  ) -> Data? {
    guard width > 0, height > 0, bytesPerRow >= width * 3 else { return nil }
    guard let inverse = invertAffine(matrix) else { return nil }
    return warpWithSampler(width: width, height: height, inverse: inverse) { x, y in
      guard x >= 0, y >= 0, x < width, y < height else { return (0.0, 0.0, 0.0) }
      let offset = y * bytesPerRow + x * 3
      return (
        Double(base[offset]),
        Double(base[offset + 1]),
        Double(base[offset + 2])
      )
    }
  }

  private static func warpWithSampler(
    width: Int,
    height: Int,
    inverse: Affine2D,
    sample: (Int, Int) -> (Double, Double, Double)
  ) -> Data {
    var out = Data(count: faceCropRgbBytes)
    let maxX = Double(width)
    let maxY = Double(height)
    out.withUnsafeMutableBytes { rawBuffer in
      guard let dst = rawBuffer.bindMemory(to: UInt8.self).baseAddress else { return }
      for dy in 0..<faceCropSize {
        let dyD = Double(dy)
        for dx in 0..<faceCropSize {
          let dxD = Double(dx)
          let sx = inverse.a * dxD + inverse.b * dyD + inverse.tx
          let sy = inverse.c * dxD + inverse.d * dyD + inverse.ty
          let offset = (dy * faceCropSize + dx) * 3
          guard sx.isFinite, sy.isFinite, sx >= -1.0, sy >= -1.0, sx <= maxX, sy <= maxY else {
            dst[offset] = 0
            dst[offset + 1] = 0
            dst[offset + 2] = 0
            continue
          }
          let x0 = Int(floor(sx))
          let y0 = Int(floor(sy))
          let fx = sx - Double(x0)
          let fy = sy - Double(y0)
          let w00 = (1.0 - fx) * (1.0 - fy)
          let w01 = fx * (1.0 - fy)
          let w10 = (1.0 - fx) * fy
          let w11 = fx * fy

          let c00 = sample(x0, y0)
          let c01 = sample(x0 + 1, y0)
          let c10 = sample(x0, y0 + 1)
          let c11 = sample(x0 + 1, y0 + 1)

          let r = w00 * c00.0 + w01 * c01.0 + w10 * c10.0 + w11 * c11.0
          let g = w00 * c00.1 + w01 * c01.1 + w10 * c10.1 + w11 * c11.1
          let b = w00 * c00.2 + w01 * c01.2 + w10 * c10.2 + w11 * c11.2

          dst[offset] = clampByte(r)
          dst[offset + 1] = clampByte(g)
          dst[offset + 2] = clampByte(b)
        }
      }
    }
    return out
  }

  #if canImport(Vision) && canImport(CoreVideo)
  /// AVFoundation delivers upright, unmirrored buffers. Locates every face afresh, then runs
  /// landmarks and pixel reads only when `needsCrops` asks for them. Returns `nil` when Vision
  /// fails, which is not evidence that nobody is in view.
  public static func detect(
    in pixelBuffer: CVPixelBuffer,
    atMs: Int64,
    needsCrops: ([NormalizedBox]) -> Bool
  ) -> IdentityHint? {
    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    guard width > 0, height > 0 else { return nil }

    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
    let rectRequest = VNDetectFaceRectanglesRequest()
    rectRequest.revision = VNDetectFaceRectanglesRequestRevision3
    do {
      try handler.perform([rectRequest])
    } catch {
      return nil
    }
    guard let rectResults = rectRequest.results else { return nil }

    let stage1Candidates: [(box: NormalizedBox, value: VNFaceObservation)] = rectResults.compactMap {
      observation in
      let rect = observation.boundingBox
      let raw = NormalizedBox(
        x: Double(rect.origin.x),
        y: 1.0 - Double(rect.origin.y) - Double(rect.size.height),
        width: Double(rect.size.width),
        height: Double(rect.size.height)
      )
      guard let clamped = clampBox(raw) else { return nil }
      return (box: clamped, value: observation)
    }
    let located = evaluate(boxes: stage1Candidates.map { $0.box }, atMs: atMs)
    guard located.faceCount > 0, needsCrops(located.boxes) else { return located }

    // Stage 2: run landmarks ONLY on the detected faces from Stage 1, preserving every Stage 1
    // face even if Stage 2 omits one or fails.
    let landmarksRequest = VNDetectFaceLandmarksRequest()
    landmarksRequest.revision = VNDetectFaceLandmarksRequestRevision3
    landmarksRequest.inputFaceObservations = rectResults
    let mergedCandidates: [(box: NormalizedBox, value: VNFaceObservation)]
    do {
      try handler.perform([landmarksRequest])
      if let landmarkResults = landmarksRequest.results, !landmarkResults.isEmpty {
        let stage2Candidates: [(box: NormalizedBox, value: VNFaceObservation)] =
          landmarkResults.compactMap { observation in
            let rect = observation.boundingBox
            let raw = NormalizedBox(
              x: Double(rect.origin.x),
              y: 1.0 - Double(rect.origin.y) - Double(rect.size.height),
              width: Double(rect.size.width),
              height: Double(rect.size.height)
            )
            guard let clamped = clampBox(raw) else { return nil }
            return (box: clamped, value: observation)
          }
        mergedCandidates = mergeStage2Observations(
          stage1: stage1Candidates,
          stage2: stage2Candidates
        )
      } else {
        mergedCandidates = stage1Candidates
      }
    } catch {
      mergedCandidates = stage1Candidates
    }

    let lockStatus = CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    guard lockStatus == kCVReturnSuccess else {
      return evaluate(boxes: mergedCandidates.map { $0.box }, atMs: atMs)
    }
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let widthD = Double(width)
    let heightD = Double(height)
    let facesToAlign: [(box: NormalizedBox, keypoints: [Point2])] = mergedCandidates.map { entry in
      let bbox = entry.value.boundingBox
      let boxPx = (
        xMin: Double(bbox.origin.x) * widthD,
        yMin: (1.0 - Double(bbox.origin.y) - Double(bbox.size.height)) * heightD,
        xMax: Double(bbox.origin.x + bbox.size.width) * widthD,
        yMax: (1.0 - Double(bbox.origin.y)) * heightD
      )
      let lm = entry.value.landmarks
      let eyeA = visionRegionCentroid(
        lm?.leftPupil ?? lm?.leftEye,
        boundingBox: bbox,
        imageWidth: widthD,
        imageHeight: heightD
      )
      let eyeB = visionRegionCentroid(
        lm?.rightPupil ?? lm?.rightEye,
        boundingBox: bbox,
        imageWidth: widthD,
        imageHeight: heightD
      )
      let nose = visionRegionCentroid(
        lm?.nose,
        boundingBox: bbox,
        imageWidth: widthD,
        imageHeight: heightD
      )
      let outerLips = visionRegionPoints(
        lm?.outerLips,
        boundingBox: bbox,
        imageWidth: widthD,
        imageHeight: heightD
      )
      let keypoints = resolveFiveKeypoints(
        boxPx: boxPx,
        eyeA: eyeA,
        eyeB: eyeB,
        noseTip: nose,
        outerLipsPoints: outerLips
      )
      return (box: entry.box, keypoints: keypoints)
    }

    return buildAlignedIdentityHint(faces: facesToAlign, atMs: atMs) { affine in
      warpPixelBufferToRgb112(pixelBuffer, width: width, height: height, matrix: affine)
    }
  }

  private static func visionRegionPoints(
    _ region: VNFaceLandmarkRegion2D?,
    boundingBox: CGRect,
    imageWidth: Double,
    imageHeight: Double
  ) -> [Point2]? {
    guard let region, region.pointCount > 0 else { return nil }
    return region.normalizedPoints.map { pt in
      let normX = Double(boundingBox.origin.x) + Double(pt.x) * Double(boundingBox.size.width)
      let normYBottomLeft = Double(boundingBox.origin.y) + Double(pt.y) * Double(boundingBox.size.height)
      return Point2(x: normX * imageWidth, y: (1.0 - normYBottomLeft) * imageHeight)
    }
  }

  private static func visionRegionCentroid(
    _ region: VNFaceLandmarkRegion2D?,
    boundingBox: CGRect,
    imageWidth: Double,
    imageHeight: Double
  ) -> Point2? {
    guard let points = visionRegionPoints(
      region,
      boundingBox: boundingBox,
      imageWidth: imageWidth,
      imageHeight: imageHeight
    ), !points.isEmpty
    else { return nil }
    var sumX = 0.0
    var sumY = 0.0
    for pt in points {
      sumX += pt.x
      sumY += pt.y
    }
    let countD = Double(points.count)
    return Point2(x: sumX / countD, y: sumY / countD)
  }

  private static func warpPixelBufferToRgb112(
    _ pixelBuffer: CVPixelBuffer,
    width: Int,
    height: Int,
    matrix: Affine2D
  ) -> Data? {
    let pixelFormat = CVPixelBufferGetPixelFormatType(pixelBuffer)
    if pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
      || pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    {
      guard CVPixelBufferIsPlanar(pixelBuffer),
        CVPixelBufferGetPlaneCount(pixelBuffer) >= 2,
        CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) >= width,
        CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) >= height,
        CVPixelBufferGetWidthOfPlane(pixelBuffer, 1) >= (width + 1) / 2,
        CVPixelBufferGetHeightOfPlane(pixelBuffer, 1) >= (height + 1) / 2,
        let yRaw = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0),
        let uvRaw = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1)
      else { return nil }
      let yStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      let uvStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 1)
      return warpNv12ToRgb112(
        yBase: yRaw.assumingMemoryBound(to: UInt8.self),
        yBytesPerRow: yStride,
        uvBase: uvRaw.assumingMemoryBound(to: UInt8.self),
        uvBytesPerRow: uvStride,
        width: width,
        height: height,
        videoRange: pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        matrix: matrix
      )
    }
    if pixelFormat == kCVPixelFormatType_32BGRA,
      let base = CVPixelBufferGetBaseAddress(pixelBuffer)
    {
      let stride = CVPixelBufferGetBytesPerRow(pixelBuffer)
      return warpBgraToRgb112(
        base: base.assumingMemoryBound(to: UInt8.self),
        bytesPerRow: stride,
        width: width,
        height: height,
        matrix: matrix
      )
    }
    return nil
  }
  #endif

  static func sanitizeWireOwnerBox(_ raw: [String: Any]) -> [String: Double]? {
    guard let xMin = parseFiniteDouble(raw["xMin"]),
      let yMin = parseFiniteDouble(raw["yMin"]),
      let xMax = parseFiniteDouble(raw["xMax"]),
      let yMax = parseFiniteDouble(raw["yMax"]),
      xMin >= 0.0,
      yMin >= 0.0,
      xMax <= 1.0,
      yMax <= 1.0,
      xMax > xMin,
      yMax > yMin
    else {
      return nil
    }
    return [
      "xMin": xMin,
      "yMin": yMin,
      "xMax": xMax,
      "yMax": yMax,
    ]
  }

  private static func isBooleanValue(_ value: Any) -> Bool {
    // Check exact Swift Bool type before NSNumber bridging (SE-0170): `value is Bool` returns
    // `true` for bridged `NSNumber(0)` and `NSNumber(1)` from Capacitor/JSONSerialization.
    if type(of: value) == Bool.self { return true }
    #if canImport(CoreFoundation)
    if let number = value as? NSNumber {
      return CFGetTypeID(number) == CFBooleanGetTypeID()
    }
    #endif
    return false
  }

  private static func parseFiniteDouble(_ value: Any?) -> Double? {
    guard let value, !(value is NSNull), !isBooleanValue(value) else { return nil }
    if let d = value as? Double { return d.isFinite ? d : nil }
    if let f = value as? Float {
      let d = Double(f)
      return d.isFinite ? d : nil
    }
    if let i = value as? Int { return Double(i) }
    if let i64 = value as? Int64 { return Double(i64) }
    if let n = value as? NSNumber {
      let d = n.doubleValue
      return d.isFinite ? d : nil
    }
    return nil
  }

  static func parseExactInt(_ value: Any?) -> Int? {
    guard let value, !(value is NSNull), !isBooleanValue(value) else { return nil }
    if let i = value as? Int { return i }
    if let i64 = value as? Int64 { return Int(exactly: i64) }
    if let d = parseFiniteDouble(value), d.rounded(.towardZero) == d {
      return Int(exactly: d)
    }
    return nil
  }

  static func parseNonNegativeInt64(_ value: Any?) -> Int64? {
    guard let value, !(value is NSNull), !isBooleanValue(value) else { return nil }
    if let i64 = value as? Int64 { return i64 >= 0 ? i64 : nil }
    if let i = value as? Int { return i >= 0 ? Int64(i) : nil }
    // `Double(Int64.max)` rounds up to 2^63 in IEEE-754 binary64, so require strict `<`
    // to prevent `Int64(d)` from trapping at runtime on `d == Double(Int64.max)`.
    if let d = parseFiniteDouble(value), d >= 0.0, d < Double(Int64.max) {
      return Int64(d)
    }
    return nil
  }

  static func boxIoU(_ a: NormalizedBox, _ b: NormalizedBox) -> Double {
    let ixMin = Swift.max(a.xMin, b.xMin)
    let iyMin = Swift.max(a.yMin, b.yMin)
    let ixMax = Swift.min(a.xMax, b.xMax)
    let iyMax = Swift.min(a.yMax, b.yMax)
    let inter = Swift.max(0.0, ixMax - ixMin) * Swift.max(0.0, iyMax - iyMin)
    let union = a.area + b.area - inter
    return union > 0.0 ? inter / union : 0.0
  }

  private static func clampBox(_ box: NormalizedBox) -> NormalizedBox? {
    guard box.xMin.isFinite, box.yMin.isFinite, box.xMax.isFinite, box.yMax.isFinite else {
      return nil
    }
    let xMin = clamp01(min(box.xMin, box.xMax))
    let yMin = clamp01(min(box.yMin, box.yMax))
    let xMax = clamp01(max(box.xMin, box.xMax))
    let yMax = clamp01(max(box.yMin, box.yMax))
    guard xMax > xMin, yMax > yMin else { return nil }
    return NormalizedBox(xMin: xMin, yMin: yMin, xMax: xMax, yMax: yMax)
  }

  private static func clampAndSortBoxes(_ boxes: [NormalizedBox]) -> [NormalizedBox] {
    let valid = boxes.compactMap { clampBox($0) }
    return valid.sorted { lhs, rhs in
      if lhs.area != rhs.area { return lhs.area > rhs.area }
      if lhs.xMin != rhs.xMin { return lhs.xMin < rhs.xMin }
      return lhs.yMin < rhs.yMin
    }
  }

  private static func isFinitePoint(_ point: Point2?) -> Bool {
    guard let point else { return false }
    return point.x.isFinite && point.y.isFinite
  }

  private static func clamp01(_ value: Double) -> Double {
    Swift.max(0.0, Swift.min(1.0, value))
  }

  private static func clamp255(_ value: Double) -> Double {
    Swift.max(0.0, Swift.min(255.0, value))
  }

  private static func clampByte(_ value: Double) -> UInt8 {
    let clamped = Swift.max(0.0, Swift.min(255.0, value.rounded()))
    return UInt8(clamped)
  }

  private static func round4(_ value: Double) -> Double {
    let rounded = (value * 10_000.0).rounded() / 10_000.0
    return rounded == 0.0 ? 0.0 : rounded
  }
}
