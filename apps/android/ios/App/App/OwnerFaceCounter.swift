import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif
#if canImport(CoreVideo)
import CoreVideo
#endif
#if canImport(Vision)
import Vision
#endif

/// Two-stage Apple Vision multi-face detector and 112x112 ArcFace/SFace similarity aligner for
/// on-device owner-identity matching.
///
/// Strict 0–1 face idle invariant:
/// - Stage 1 runs fast `VNDetectFaceRectanglesRequest` (Revision 3). If fewer than 2 faces are
///   detected, returns `nil` immediately (zero landmark detection, zero pixel buffer lock, zero
///   112x112 crops, zero JS bridge events).
/// - Stage 2 runs ONLY when 2 or more faces are present: executes `VNDetectFaceLandmarksRequest`
///   (Revision 3) on those face observations, aligns each face to the shared 112x112 ArcFace/SFace
///   5-keypoint template, and returns canonical `{ xMin, yMin, xMax, yMax }` boxes plus base64
///   112x112x3 RGB crops strictly in transient memory.
public enum OwnerFaceCounter {
  public static let faceCropSize = 112
  public static let faceCropPixels = faceCropSize * faceCropSize
  public static let faceCropRgbBytes = faceCropPixels * 3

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

  /// Lightweight multi-face hint emitted only when `faceCount >= 2`.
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

    public func toDictionary(cameraId: String? = nil) -> [String: Any] {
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
      return dict
    }
  }

  /// Evaluates normalized face boxes and returns an `IdentityHint` only when 2 or more valid faces
  /// are present. Returns `nil` for 0 or 1 faces so single-person / empty frames emit nothing.
  public static func evaluate(boxes: [NormalizedBox], atMs: Int64) -> IdentityHint? {
    let valid = clampAndSortBoxes(boxes)
    guard valid.count >= 2 else { return nil }
    return IdentityHint(faceCount: valid.count, boxes: valid, atMs: max(Int64(0), atMs))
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
    guard width > 0, height > 0, yBytesPerRow >= width, uvBytesPerRow >= width else { return nil }
    guard let inverse = invertAffine(matrix) else { return nil }
    return warpWithSampler(inverse: inverse) { x, y in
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
    return warpWithSampler(inverse: inverse) { x, y in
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
    return warpWithSampler(inverse: inverse) { x, y in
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
    inverse: Affine2D,
    sample: (Int, Int) -> (Double, Double, Double)
  ) -> Data {
    var out = Data(count: faceCropRgbBytes)
    out.withUnsafeMutableBytes { rawBuffer in
      guard let dst = rawBuffer.bindMemory(to: UInt8.self).baseAddress else { return }
      for dy in 0..<faceCropSize {
        let dyD = Double(dy)
        for dx in 0..<faceCropSize {
          let dxD = Double(dx)
          let sx = inverse.a * dxD + inverse.b * dyD + inverse.tx
          let sy = inverse.c * dxD + inverse.d * dyD + inverse.ty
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

          let offset = (dy * faceCropSize + dx) * 3
          dst[offset] = clampByte(r)
          dst[offset + 1] = clampByte(g)
          dst[offset + 2] = clampByte(b)
        }
      }
    }
    return out
  }

  #if canImport(Vision) && canImport(CoreVideo)
  /// Two-stage multi-face detection + 112x112 RGB alignment on an upright `CVPixelBuffer`.
  ///
  /// Stage 1 runs fast `VNDetectFaceRectanglesRequest` (Revision 3). Returns `nil` immediately for
  /// 0–1 faces (zero landmark detection, zero pixel buffer lock, zero crops).
  /// Stage 2 runs `VNDetectFaceLandmarksRequest` (Revision 3) ONLY when `>= 2` faces are present,
  /// aligns each face to `arcFace112Template`, and returns canonical boxes + base64 112x112 RGB
  /// crops.
  public static func detect(in pixelBuffer: CVPixelBuffer, atMs: Int64) -> IdentityHint? {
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
    // Strict 0–1 face idle invariant: return immediately with zero landmark work or pixel reads.
    guard let rectResults = rectRequest.results, rectResults.count >= 2 else {
      return nil
    }

    // Stage 2: run landmarks ONLY on the detected faces from Stage 1.
    let landmarksRequest = VNDetectFaceLandmarksRequest()
    landmarksRequest.revision = VNDetectFaceLandmarksRequestRevision3
    landmarksRequest.inputFaceObservations = rectResults
    let observations: [VNFaceObservation]
    do {
      try handler.perform([landmarksRequest])
      if let landmarkResults = landmarksRequest.results, landmarkResults.count >= 2 {
        observations = landmarkResults
      } else {
        observations = rectResults
      }
    } catch {
      observations = rectResults
    }

    struct Candidate {
      let box: NormalizedBox
      let observation: VNFaceObservation
    }

    let valid: [Candidate] = observations.compactMap { observation in
      let rect = observation.boundingBox
      let raw = NormalizedBox(
        x: Double(rect.origin.x),
        y: 1.0 - Double(rect.origin.y) - Double(rect.size.height),
        width: Double(rect.size.width),
        height: Double(rect.size.height)
      )
      guard let clamped = clampBox(raw) else { return nil }
      return Candidate(box: clamped, observation: observation)
    }
    guard valid.count >= 2 else { return nil }

    let sorted = valid.sorted { lhs, rhs in
      if lhs.box.area != rhs.box.area { return lhs.box.area > rhs.box.area }
      if lhs.box.xMin != rhs.box.xMin { return lhs.box.xMin < rhs.box.xMin }
      return lhs.box.yMin < rhs.box.yMin
    }

    let lockStatus = CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    guard lockStatus == kCVReturnSuccess else {
      return IdentityHint(
        faceCount: sorted.count,
        boxes: sorted.map { $0.box },
        atMs: max(Int64(0), atMs)
      )
    }
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let widthD = Double(width)
    let heightD = Double(height)
    var sortedBoxes: [NormalizedBox] = []
    var crops: [String] = []
    sortedBoxes.reserveCapacity(sorted.count)
    crops.reserveCapacity(sorted.count)

    for entry in sorted {
      let bbox = entry.observation.boundingBox
      let boxPx = (
        xMin: Double(bbox.origin.x) * widthD,
        yMin: (1.0 - Double(bbox.origin.y) - Double(bbox.size.height)) * heightD,
        xMax: Double(bbox.origin.x + bbox.size.width) * widthD,
        yMax: (1.0 - Double(bbox.origin.y)) * heightD
      )
      let lm = entry.observation.landmarks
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
      sortedBoxes.append(entry.box)
      if let affine = computeSimilarityTransform112(keypoints: keypoints),
        let cropData = warpPixelBufferToRgb112(pixelBuffer, width: width, height: height, matrix: affine)
      {
        crops.append(cropData.base64EncodedString())
      }
    }

    return IdentityHint(
      faceCount: sortedBoxes.count,
      boxes: sortedBoxes,
      cropsRgb112: crops.count == sortedBoxes.count ? crops : [],
      atMs: max(Int64(0), atMs)
    )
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
