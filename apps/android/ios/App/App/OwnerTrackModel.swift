import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// Places a face box from an upright, unmirrored capture buffer inside the aspect-fill preview.
enum OwnerTrackProjection {
  /// The pixel buffer a box was measured in, including the clockwise rotation already applied to it.
  struct Source: Equatable {
    let width: Int
    let height: Int
    let rotationDeg: Double
  }

  /// The preview connection as it is now. AVFoundation rotates first, then mirrors horizontally.
  struct Preview: Equatable {
    let size: CGSize
    let rotationDeg: Double
    let mirrored: Bool
  }

  /// Returns the unclipped rectangle in preview points, or `nil` when none of it is on screen.
  static func rect(
    for box: OwnerFaceCounter.NormalizedBox,
    from source: Source,
    in preview: Preview
  ) -> CGRect? {
    guard source.width > 0, source.height > 0, preview.size.width > 0, preview.size.height > 0,
      let sourceTurns = quarterTurns(source.rotationDeg),
      let previewTurns = quarterTurns(preview.rotationDeg)
    else { return nil }

    // Capture levels to gravity while the preview levels to the interface. They differ under
    // Rotation Lock, so only the difference between the two still has to be applied.
    let turns = (previewTurns - sourceTurns + 4) % 4
    var x = (box.xMin, box.xMax)
    var y = (box.yMin, box.yMax)
    for _ in 0..<turns { (x, y) = ((1 - y.1, 1 - y.0), x) }
    if preview.mirrored { x = (1 - x.1, 1 - x.0) }

    let width = Double(turns % 2 == 0 ? source.width : source.height)
    let height = Double(turns % 2 == 0 ? source.height : source.width)
    let viewWidth = Double(preview.size.width)
    let viewHeight = Double(preview.size.height)
    let scale = max(viewWidth / width, viewHeight / height)
    let shownWidth = width * scale
    let shownHeight = height * scale
    let rect = CGRect(
      x: (viewWidth - shownWidth) / 2 + x.0 * shownWidth,
      y: (viewHeight - shownHeight) / 2 + y.0 * shownHeight,
      width: (x.1 - x.0) * shownWidth,
      height: (y.1 - y.0) * shownHeight
    )
    let visible = rect.intersection(CGRect(origin: .zero, size: preview.size))
    guard !visible.isNull, visible.width > 0, visible.height > 0 else { return nil }
    return rect
  }

  private static func quarterTurns(_ degrees: Double) -> Int? {
    guard degrees.isFinite, abs(degrees) <= 3_600 else { return nil }
    return ((Int((degrees / 90).rounded()) % 4) + 4) % 4
  }
}

/// Positions the label beside the face frame, clear of the card's badge and buttons.
enum OwnerTrackLayout {
  /// "ADMIN" in strokes 4.6 wide, on a square of 500.
  static let label = CGSize(width: 102.5, height: 23)
  private static let labelMinHeight: CGFloat = 8
  /// Smaller than this, the reticle has no room for its dashes and corners.
  private static let minSide: CGFloat = 20
  /// Extra room a new spot needs, so a face at the limit cannot flip the label back and forth.
  private static let labelSlack: CGFloat = 6

  enum LabelSpot { case right, left, below, above, inside }

  /// The square centered on a face. The preview cuts off what is outside it, because moving the
  /// square inside could put it on someone else. A small change in size keeps the shown one, so the
  /// drawing is reused.
  static func square(around face: CGRect, in size: CGSize, shown: CGFloat) -> CGRect {
    var side = max(minSide, 1.33 * max(face.width, face.height))
    if abs(side - shown) < 0.04 * shown { side = shown }
    side = min(side, size.width, size.height)
    return CGRect(x: face.midX - side / 2, y: face.midY - side / 2, width: side, height: side)
  }

  static func labelScale(side: CGFloat) -> CGFloat {
    max(side / 500, labelMinHeight / label.height)
  }

  /// Beside the square like on screen, or wherever there is room.
  static func labelFrame(
    beside square: CGRect, in size: CGSize, top: CGFloat, bottom: CGFloat, shown: LabelSpot? = nil
  ) -> (frame: CGRect, spot: LabelSpot) {
    let scale = labelScale(side: square.width)
    let (width, height) = (label.width * scale, label.height * scale)
    let gap = max(3, 0.056 * square.width)
    let lowest = size.height - bottom - height
    let within = { (y: CGFloat) in max(top, min(y, lowest)) }
    let place = { (x: CGFloat, y: CGFloat, spot: LabelSpot) in
      (frame: CGRect(x: x, y: y, width: width, height: height), spot: spot)
    }
    let fits = { (spot: LabelSpot, room: CGFloat) in
      room >= (shown == nil || shown == spot ? 0 : labelSlack)
    }
    let y = within(square.minY + 0.356 * square.width - height / 2)
    if fits(.right, size.width - (square.maxX + gap + width)) {
      return place(square.maxX + gap, y, .right)
    }
    if fits(.left, square.minX - gap - width) { return place(square.minX - gap - width, y, .left) }
    let x = max(0, min(square.midX - width / 2, size.width - width))
    for (y, spot) in [
      (square.maxY + gap, LabelSpot.below), (square.minY - gap - height, .above),
    ] where fits(spot, min(y - top, lowest - y)) {
      return place(x, y, spot)
    }
    return place(x, within(square.minY + 0.87 * square.width - height), .inside)
  }
}

/// A decoded `showOwnerTrack` request. A missing or invalid box means clear.
struct OwnerTrackUpdate: Equatable {
  let cameraId: String
  let generation: Int64
  let sequence: Int64
  let capturedAtMs: Int64
  let trackId: Int
  let box: OwnerFaceCounter.NormalizedBox?

  static func parse(_ raw: [String: Any]) -> OwnerTrackUpdate? {
    guard let cameraId = raw["cameraId"] as? String, !cameraId.isEmpty,
      let generation = OwnerFaceCounter.parseNonNegativeInt64(raw["generation"]),
      let sequence = OwnerFaceCounter.parseNonNegativeInt64(raw["sequence"]),
      let capturedAtMs = OwnerFaceCounter.parseNonNegativeInt64(raw["capturedAtMs"]),
      let trackId = OwnerFaceCounter.parseExactInt(raw["trackId"])
    else { return nil }
    let box = (raw["box"] as? [String: Any]).flatMap(OwnerFaceCounter.sanitizeWireOwnerBox)
    return OwnerTrackUpdate(
      cameraId: cameraId,
      generation: generation,
      sequence: sequence,
      capturedAtMs: capturedAtMs,
      trackId: trackId,
      box: box.map {
        OwnerFaceCounter.NormalizedBox(
          xMin: $0["xMin"]!, yMin: $0["yMin"]!, xMax: $0["xMax"]!, yMax: $0["yMax"]!
        )
      }
    )
  }
}

/// Decides which owner frame may be on screen. Only frames this camera recently reported can be
/// shown, so a delayed or repeated bridge call can never revive an old location.
struct OwnerTrackGate {
  static let maxAgeMs: Int64 = 250

  struct Frame: Equatable {
    let generation: Int64
    let sequence: Int64
    let capturedAtMs: Int64
    let source: OwnerTrackProjection.Source
  }

  struct Track: Equatable {
    let trackId: Int
    let box: OwnerFaceCounter.NormalizedBox
    let source: OwnerTrackProjection.Source
  }

  enum Outcome: Equatable {
    case ignored
    case cleared
    /// `continues` is false for a new track, which must appear in place rather than slide there.
    case shown(Track, continues: Bool, remainingMs: Int64)
  }

  let cameraId: String
  private(set) var current: Track?
  private var generation: Int64 = 0
  private var recent: [Frame] = []
  private var lastReported: Int64 = 0
  private var lastApplied: Int64 = 0
  private var clearedTrack: Int?

  init(cameraId: String) {
    self.cameraId = cameraId
  }

  /// Starts a new lens or source. Returns false when it is already current or has been replaced.
  mutating func begin(generation next: Int64) -> Bool {
    guard next > generation else { return false }
    generation = next
    revoke()
    return true
  }

  /// Records a detection before JavaScript sees it. Returns false when the frame is outdated.
  mutating func report(_ frame: Frame, faceCount: Int, nowMs: Int64) -> Bool {
    guard frame.generation == generation, frame.sequence > lastReported else { return false }
    lastReported = frame.sequence
    if faceCount == 0 {
      revoke()
    } else {
      recent.removeAll { !Self.isFresh($0.capturedAtMs, nowMs: nowMs) }
      recent.append(frame)
    }
    return true
  }

  /// Clears the track and rejects every location derived from a frame reported so far.
  mutating func revoke() {
    current = nil
    recent.removeAll()
  }

  mutating func expire() {
    current = nil
  }

  mutating func apply(_ update: OwnerTrackUpdate, nowMs: Int64) -> Outcome {
    guard update.cameraId == cameraId, update.generation == generation,
      update.sequence <= lastReported
    else { return .ignored }

    guard let box = update.box else {
      // A clear may follow a box from the same frame, for example when that frame ages out.
      guard update.sequence >= lastApplied else { return .ignored }
      lastApplied = update.sequence
      clearedTrack = current?.trackId ?? clearedTrack
      current = nil
      return .cleared
    }

    guard update.sequence > lastApplied || (update.sequence == lastApplied && clearedTrack != nil && clearedTrack != update.trackId),
      let frame = recent.first(where: { $0.sequence == update.sequence })
    else { return .ignored }
    let capturedAtMs = min(frame.capturedAtMs, update.capturedAtMs)
    guard Self.isFresh(capturedAtMs, nowMs: nowMs) else { return .ignored }

    lastApplied = update.sequence
    clearedTrack = nil
    let track = Track(trackId: update.trackId, box: box, source: frame.source)
    let continues = current?.trackId == track.trackId
    current = track
    return .shown(
      track, continues: continues, remainingMs: Self.maxAgeMs - (nowMs - capturedAtMs)
    )
  }

  private static func isFresh(_ capturedAtMs: Int64, nowMs: Int64) -> Bool {
    let age = nowMs - capturedAtMs
    return age >= 0 && age < maxAgeMs
  }
}

/// Chooses which localized frames also need identity crops, and when an empty view is worth
/// reporting. Localization runs on every admitted frame; landmarks and pixel reads do not.
struct FaceLocalizationPlan {
  static let verificationIntervalMs: Int64 = 500
  /// Bounds landmark and crop work when faces keep entering, leaving or crossing.
  static let minVerificationGapMs: Int64 = 150
  static let continuityIoU = 0.45

  private var generation: Int64 = 0
  private var previous: [OwnerFaceCounter.NormalizedBox] = []
  private var verificationWanted = true
  private var lastVerifiedAtMs: Int64?
  private var lastEmptyAtMs: Int64?

  mutating func begin(generation next: Int64) {
    guard next != generation else { return }
    self = FaceLocalizationPlan()
    generation = next
  }

  mutating func needsVerification(_ boxes: [OwnerFaceCounter.NormalizedBox], atMs: Int64) -> Bool {
    if !Self.isContinuous(previous, boxes) { verificationWanted = true }
    previous = boxes
    lastEmptyAtMs = nil

    let elapsed = lastVerifiedAtMs.map { atMs - $0 } ?? Int64.max
    guard elapsed >= Self.verificationIntervalMs
      || (verificationWanted && elapsed >= Self.minVerificationGapMs)
    else { return false }
    verificationWanted = false
    lastVerifiedAtMs = atMs
    return true
  }

  /// Reports the first empty frame at once, then repeats slowly while nobody is in view.
  mutating func shouldReportEmpty(atMs: Int64) -> Bool {
    previous = []
    if let lastEmptyAtMs, atMs - lastEmptyAtMs < Self.verificationIntervalMs { return false }
    lastEmptyAtMs = atMs
    return true
  }

  private static func isContinuous(
    _ before: [OwnerFaceCounter.NormalizedBox],
    _ after: [OwnerFaceCounter.NormalizedBox]
  ) -> Bool {
    guard before.count == after.count else { return false }
    return after.allSatisfy { box in
      before.filter { OwnerFaceCounter.boxIoU($0, box) >= continuityIoU }.count == 1
    } && before.allSatisfy { box in
      after.filter { OwnerFaceCounter.boxIoU($0, box) >= continuityIoU }.count == 1
    }
  }
}
