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

/// Minimal Apple Vision multi-face counter for future owner-identity matching and multi-person
/// presence hints.
///
/// Runs `VNDetectFaceRectanglesRequest` strictly in memory on transient pixel buffers. Completely
/// idle for 0–1 faces: returns `nil` unless 2 or more faces are present in frame.
public enum OwnerFaceCounter {
  /// Normalized face bounding box in `[0, 1]` image coordinates (top-left origin).
  public struct NormalizedBox: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
      self.x = x
      self.y = y
      self.width = width
      self.height = height
    }

    public func toDictionary() -> [String: Double] {
      [
        "x": OwnerFaceCounter.round4(x),
        "y": OwnerFaceCounter.round4(y),
        "width": OwnerFaceCounter.round4(width),
        "height": OwnerFaceCounter.round4(height),
      ]
    }
  }

  /// Lightweight multi-face hint emitted only when `faceCount >= 2`.
  public struct IdentityHint: Equatable, Sendable {
    public let faceCount: Int
    public let boxes: [NormalizedBox]
    public let atMs: Int64

    public init(faceCount: Int, boxes: [NormalizedBox], atMs: Int64) {
      self.faceCount = faceCount
      self.boxes = boxes
      self.atMs = atMs
    }

    public func toDictionary(cameraId: String? = nil) -> [String: Any] {
      var dict: [String: Any] = [
        "faceCount": faceCount,
        "boxes": boxes.map { $0.toDictionary() },
        "atMs": max(Int64(0), atMs),
      ]
      if let cameraId {
        dict["cameraId"] = cameraId
      }
      return dict
    }
  }

  /// Evaluates normalized face boxes and returns an `IdentityHint` only when 2 or more valid faces
  /// are present. Returns `nil` for 0 or 1 faces so single-person / empty frames emit nothing.
  public static func evaluate(boxes: [NormalizedBox], atMs: Int64) -> IdentityHint? {
    let valid: [NormalizedBox] = boxes.compactMap { box in
      guard box.x.isFinite, box.y.isFinite, box.width.isFinite, box.height.isFinite,
        box.width > 0.0, box.height > 0.0
      else { return nil }
      let xMin = clamp01(box.x)
      let yMin = clamp01(box.y)
      let xMax = clamp01(box.x + box.width)
      let yMax = clamp01(box.y + box.height)
      let width = xMax - xMin
      let height = yMax - yMin
      guard width > 0.0, height > 0.0 else { return nil }
      return NormalizedBox(x: xMin, y: yMin, width: width, height: height)
    }
    guard valid.count >= 2 else { return nil }

    // Order largest-area face first for deterministic consumer indexing.
    let sorted = valid.sorted { lhs, rhs in
      let areaA = lhs.width * lhs.height
      let areaB = rhs.width * rhs.height
      if areaA != areaB { return areaA > areaB }
      if lhs.x != rhs.x { return lhs.x < rhs.x }
      return lhs.y < rhs.y
    }
    return IdentityHint(faceCount: sorted.count, boxes: sorted, atMs: max(Int64(0), atMs))
  }

  #if canImport(Vision) && canImport(CoreVideo)
  /// Counts faces in an upright `CVPixelBuffer` using `VNDetectFaceRectanglesRequest` (Revision 3).
  /// Returns `nil` for 0–1 faces or Vision errors.
  public static func detect(in pixelBuffer: CVPixelBuffer, atMs: Int64) -> IdentityHint? {
    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    guard width > 0, height > 0 else { return nil }

    let request = VNDetectFaceRectanglesRequest()
    request.revision = VNDetectFaceRectanglesRequestRevision3
    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
    do {
      try handler.perform([request])
    } catch {
      return nil
    }
    guard let results = request.results, results.count >= 2 else {
      return nil
    }

    let boxes = results.map { observation -> NormalizedBox in
      let rect = observation.boundingBox
      return NormalizedBox(
        x: Double(rect.origin.x),
        y: 1.0 - Double(rect.origin.y) - Double(rect.size.height),
        width: Double(rect.size.width),
        height: Double(rect.size.height)
      )
    }
    return evaluate(boxes: boxes, atMs: atMs)
  }
  #endif

  private static func clamp01(_ value: Double) -> Double {
    Swift.max(0.0, Swift.min(1.0, value))
  }

  private static func round4(_ value: Double) -> Double {
    let rounded = (value * 10_000.0).rounded() / 10_000.0
    return rounded == 0.0 ? 0.0 : rounded
  }
}
