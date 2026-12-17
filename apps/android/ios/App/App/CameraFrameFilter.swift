import Foundation

/// Pure-Swift on-device camera frame filter matching `packages/camera-vision/src/change-filter.ts`
/// and `apps/android/android/app/src/main/java/com/heliasar/overseer/CameraFrameFilter.java`.
///
/// Combines luma box-averaging downsampling, 3x3 blurred brightness-invariant global-shift change
/// scoring (worst 10x10 block), Laplacian sharpness selection over a 250 ms window, and IMU
/// angular-velocity motion-blur rejection.
public final class CameraFrameFilter<Payload> {
  public static var defaultThreshold: Double { 0.04 }
  public static var defaultMaxShift: Int { 2 }
  public static var defaultWindowMs: Int64 { 250 }
  public static var defaultMaxAngularVelDegPerSec: Double { 45.0 }
  private static var blockSize: Int { 10 }

  public struct LumaPlane: Equatable, Sendable {
    public let width: Int
    public let height: Int
    public let data: Data

    public init(width: Int, height: Int, data: Data) {
      precondition(width > 0 && height > 0, "Luma dimensions must be positive")
      precondition(data.count == width * height, "Luma data length must equal width * height")
      self.width = width
      self.height = height
      self.data = data
    }
  }

  public struct Kept {
    public let payload: Payload
    public let luma: LumaPlane
    public let atMs: Int64
    public let change: Double
    public let sharpness: Double
  }

  private let threshold: Double
  private let maxShift: Int
  private let windowMs: Int64
  private let maxAngularVelDegPerSec: Double
  private var lastKept: Kept?
  private var windowStartMs: Int64?
  private var pending: [Kept] = []
  private var lastOfferedAtMs: Int64?
  public private(set) var blurDropCount: Int64 = 0
  public private(set) var keptCount: Int64 = 0

  public init(
    threshold: Double = 0.04,
    maxShift: Int = 2,
    windowMs: Int64 = 250,
    maxAngularVelDegPerSec: Double = 45.0
  ) {
    self.threshold = threshold
    self.maxShift = max(0, maxShift)
    self.windowMs = max(1, windowMs)
    self.maxAngularVelDegPerSec = maxAngularVelDegPerSec
  }

  /// Downsamples an already-upright planar Y (luma) buffer to `targetWidth` via box averaging.
  public static func downsampleLuma(
    yBytes: UnsafePointer<UInt8>,
    length: Int,
    srcWidth: Int,
    srcHeight: Int,
    bytesPerRow: Int,
    targetWidth: Int
  ) -> LumaPlane? {
    guard srcWidth > 0, srcHeight > 0, targetWidth > 0, bytesPerRow >= srcWidth else { return nil }
    let minRequired = (srcHeight - 1) * bytesPerRow + srcWidth
    guard length >= minRequired else { return nil }

    let targetHeight = max(1, Int((Double(targetWidth) * Double(srcHeight) / Double(srcWidth)).rounded()))
    var out = [UInt8](repeating: 0, count: targetWidth * targetHeight)

    for ty in 0..<targetHeight {
      let sy0 = ty * srcHeight / targetHeight
      var sy1 = (ty + 1) * srcHeight / targetHeight
      if sy1 <= sy0 { sy1 = min(srcHeight, sy0 + 1) }

      for tx in 0..<targetWidth {
        let sx0 = tx * srcWidth / targetWidth
        var sx1 = (tx + 1) * srcWidth / targetWidth
        if sx1 <= sx0 { sx1 = min(srcWidth, sx0 + 1) }

        var sum = 0
        var count = 0
        for sy in sy0..<sy1 {
          let rowOffset = sy * bytesPerRow
          for sx in sx0..<sx1 {
            sum += Int(yBytes[rowOffset + sx])
            count += 1
          }
        }
        let value = Int((Double(sum) / Double(max(1, count))).rounded())
        out[ty * targetWidth + tx] = UInt8(max(0, min(255, value)))
      }
    }
    return LumaPlane(width: targetWidth, height: targetHeight, data: Data(out))
  }

  public static func isMotionStable(
    _ angularVelDegPerSec: Double?,
    maxAngularVelDegPerSec: Double = 45.0
  ) -> Bool {
    guard let vel = angularVelDegPerSec else { return true }
    guard vel.isFinite, vel >= 0.0 else { return false }
    return vel <= maxAngularVelDegPerSec
  }

  public static func sharpness(_ luma: LumaPlane) -> Double {
    let w = luma.width
    let h = luma.height
    if w < 3 || h < 3 { return 0.0 }
    return luma.data.withUnsafeBytes { raw in
      let bytes = raw.bindMemory(to: UInt8.self)
      var count = 0
      var mean = 0.0
      var m2 = 0.0
      for y in 1..<(h - 1) {
        let row = y * w
        let above = (y - 1) * w
        let below = (y + 1) * w
        for x in 1..<(w - 1) {
          let lap = Double(
            Int(bytes[above + x]) + Int(bytes[below + x]) + Int(bytes[row + x - 1])
              + Int(bytes[row + x + 1]) - 4 * Int(bytes[row + x])
          )
          count += 1
          let delta = lap - mean
          mean += delta / Double(count)
          m2 += delta * (lap - mean)
        }
      }
      return count > 0 ? m2 / Double(count) : 0.0
    }
  }

  public static func changeBetween(_ a: LumaPlane, _ b: LumaPlane, maxShift: Int = 2) -> Double {
    guard a.width == b.width, a.height == b.height else { return 1.0 }
    let w = a.width
    let h = a.height
    let centeredA = center(boxBlur(a))
    let centeredB = center(boxBlur(b))

    var bestDx = 0
    var bestDy = 0
    var bestMean = Double.infinity
    for (dx, dy) in shiftsByDistance(max(0, maxShift)) {
      let x0 = max(0, -dx)
      let x1 = min(w, w - dx)
      let y0 = max(0, -dy)
      let y1 = min(h, h - dy)
      if x0 >= x1 || y0 >= y1 { continue }

      var sum = 0.0
      let count = (x1 - x0) * (y1 - y0)
      for y in y0..<y1 {
        let rowA = y * w
        let rowB = (y + dy) * w + dx
        for x in x0..<x1 {
          sum += Double(abs(centeredA[rowA + x] - centeredB[rowB + x]))
        }
      }
      let mean = sum / Double(count)
      if mean < bestMean {
        bestMean = mean
        bestDx = dx
        bestDy = dy
      }
    }

    let x0 = max(0, -bestDx)
    let x1 = min(w, w - bestDx)
    let y0 = max(0, -bestDy)
    let y1 = min(h, h - bestDy)
    if x0 >= x1 || y0 >= y1 { return 0.0 }

    let overlapW = x1 - x0
    let overlapH = y1 - y0
    let blocksX = (overlapW + blockSize - 1) / blockSize
    let blocksY = (overlapH + blockSize - 1) / blockSize
    var blockSums = [Double](repeating: 0.0, count: blocksX * blocksY)
    var blockCounts = [Int](repeating: 0, count: blocksX * blocksY)

    for y in y0..<y1 {
      let rowA = y * w
      let rowB = (y + bestDy) * w + bestDx
      let blockRow = ((y - y0) / blockSize) * blocksX
      for x in x0..<x1 {
        let blockIdx = blockRow + (x - x0) / blockSize
        blockSums[blockIdx] += Double(abs(centeredA[rowA + x] - centeredB[rowB + x]))
        blockCounts[blockIdx] += 1
      }
    }

    var worstBlock = 0.0
    for i in 0..<blockSums.count where blockCounts[i] > 0 {
      let blockMean = blockSums[i] / Double(blockCounts[i])
      if blockMean > worstBlock { worstBlock = blockMean }
    }
    return min(1.0, worstBlock / 255.0)
  }

  public func offer(
    payload: Payload,
    luma: LumaPlane,
    atMs: Int64,
    angularVelDegPerSec: Double?
  ) -> Kept? {
    offer(luma: luma, atMs: atMs, angularVelDegPerSec: angularVelDegPerSec) { payload }
  }

  /// Evaluates motion stability, closes any elapsed window first so `lastKept` is current, and
  /// invokes `makePayload` lazily only when the incoming frame qualifies (first frame or
  /// `change >= threshold`). Never appends empty/nil payloads into `pending` or `lastKept`.
  public func offer(
    luma: LumaPlane,
    atMs: Int64,
    angularVelDegPerSec: Double?,
    makePayload: () -> Payload?
  ) -> Kept? {
    if !Self.isMotionStable(angularVelDegPerSec, maxAngularVelDegPerSec: maxAngularVelDegPerSec) {
      blurDropCount += 1
      return nil
    }
    if let last = lastOfferedAtMs, atMs < last {
      return nil
    }
    lastOfferedAtMs = atMs

    if lastKept == nil {
      guard let payload = makePayload() else { return nil }
      let first = Kept(
        payload: payload,
        luma: luma,
        atMs: atMs,
        change: 1.0,
        sharpness: Self.sharpness(luma)
      )
      lastKept = first
      keptCount += 1
      return first
    }

    var closed: Kept?
    if let start = windowStartMs, atMs >= start + windowMs {
      closed = closeWindow()
      windowStartMs = atMs
    }
    if windowStartMs == nil { windowStartMs = atMs }

    let change = Self.changeBetween(luma, lastKept!.luma, maxShift: maxShift)
    if change >= threshold, let payload = makePayload() {
      pending.append(
        Kept(
          payload: payload,
          luma: luma,
          atMs: atMs,
          change: change,
          sharpness: Self.sharpness(luma)
        )
      )
    }
    return closed
  }

  public func flush() -> Kept? {
    let result = closeWindow()
    windowStartMs = nil
    return result
  }

  public func reset() {
    lastKept = nil
    windowStartMs = nil
    pending.removeAll()
    lastOfferedAtMs = nil
    blurDropCount = 0
    keptCount = 0
  }

  private func closeWindow() -> Kept? {
    guard !pending.isEmpty else { return nil }
    let candidates = pending
    pending.removeAll()
    var best: Kept?
    for entry in candidates where entry.change >= threshold {
      if best == nil || entry.sharpness > best!.sharpness {
        best = entry
      }
    }
    if let best {
      lastKept = best
      keptCount += 1
      return best
    }
    return nil
  }

  private static func boxBlur(_ luma: LumaPlane) -> [Float] {
    let w = luma.width
    let h = luma.height
    var horizontal = [Float](repeating: 0, count: w * h)
    luma.data.withUnsafeBytes { raw in
      let bytes = raw.bindMemory(to: UInt8.self)
      for y in 0..<h {
        let row = y * w
        for x in 0..<w {
          let left = Float(bytes[row + (x > 0 ? x - 1 : 0)])
          let mid = Float(bytes[row + x])
          let right = Float(bytes[row + (x + 1 < w ? x + 1 : w - 1)])
          horizontal[row + x] = (left + mid + right) / 3.0
        }
      }
    }
    var blurred = [Float](repeating: 0, count: w * h)
    for y in 0..<h {
      let above = (y > 0 ? y - 1 : 0) * w
      let row = y * w
      let below = (y + 1 < h ? y + 1 : h - 1) * w
      for x in 0..<w {
        blurred[row + x] = (horizontal[above + x] + horizontal[row + x] + horizontal[below + x]) / 3.0
      }
    }
    return blurred
  }

  private static func center(_ plane: [Float]) -> [Float] {
    guard !plane.isEmpty else { return plane }
    var total = 0.0
    for value in plane { total += Double(value) }
    let mean = Float(total / Double(plane.count))
    return plane.map { $0 - mean }
  }

  private static func shiftsByDistance(_ maxShift: Int) -> [(Int, Int)] {
    var shifts: [(Int, Int)] = []
    for dy in (-maxShift)...maxShift {
      for dx in (-maxShift)...maxShift {
        shifts.append((dx, dy))
      }
    }
    shifts.sort { ($0.0 * $0.0 + $0.1 * $0.1) < ($1.0 * $1.0 + $1.1 * $1.1) }
    return shifts
  }
}
