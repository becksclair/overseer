import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

// swiftc -swift-version 5 -parse-as-library App/App/OwnerFaceCounter.swift \
//   App/App/OwnerTrackModel.swift Tests/OwnerTrackModelTests.swift -o /tmp/owner-track-tests

private typealias Box = OwnerFaceCounter.NormalizedBox
private typealias Projection = OwnerTrackProjection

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

private func checkRect(
  _ actual: CGRect?, _ expected: CGRect, _ label: String,
  file: StaticString = #file, line: UInt = #line
) {
  let close = actual.map {
    abs($0.minX - expected.minX) < 1e-6 && abs($0.minY - expected.minY) < 1e-6
      && abs($0.width - expected.width) < 1e-6 && abs($0.height - expected.height) < 1e-6
  }
  check(
    close == true, "\(label): expected \(expected), got \(String(describing: actual))",
    file: file, line: line
  )
}

private let card = CGSize(width: 152, height: 200)


/// Rotates a point about the centre of a `size` image, in pixels, y down.
private func rotated(_ point: CGPoint, in size: CGSize, clockwise degrees: Int) -> (CGPoint, CGSize) {
  let angle = Double(degrees) * .pi / 180
  let dx = Double(point.x - size.width / 2)
  let dy = Double(point.y - size.height / 2)
  let out = degrees % 180 == 0 ? size : CGSize(width: size.height, height: size.width)
  return (
    CGPoint(
      x: Double(out.width) / 2 + dx * cos(angle) - dy * sin(angle),
      y: Double(out.height) / 2 + dx * sin(angle) + dy * cos(angle)
    ), out
  )
}

private func bounding(_ a: CGPoint, _ b: CGPoint) -> CGRect {
  CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(a.x - b.x), height: abs(a.y - b.y))
}

/// Starts from one patch on the sensor and follows the capture and preview paths separately, so
/// the projection is checked against the geometry rather than a copy of itself.
private func testEveryRotationMirrorAndCrop() {
  // Offsets from the sensor centre. The first is always visible, the second is sometimes cropped.
  let patches = [
    (CGPoint(x: -70, y: -50), CGPoint(x: 10, y: 40)),
    (CGPoint(x: -390, y: -170), CGPoint(x: -310, y: -80)),
  ]
  let sensors = [CGSize(width: 640, height: 480), CGSize(width: 1280, height: 720)]
  let views = [card, CGSize(width: 200, height: 152), CGSize(width: 180, height: 180)]
  let angles = [0, 90, 180, 270]
  var hidden = 0

  for (index, offsets) in patches.enumerated() {
    for sensor in sensors where index == 0 || sensor.width == 1280 {
      let corner = { (offset: CGPoint) in
        CGPoint(x: sensor.width / 2 + offset.x, y: sensor.height / 2 + offset.y)
      }
      let patch = (corner(offsets.0), corner(offsets.1))

      for captureDeg in angles {
        let (a, buffer) = rotated(patch.0, in: sensor, clockwise: captureDeg)
        let (b, _) = rotated(patch.1, in: sensor, clockwise: captureDeg)
        let inBuffer = bounding(a, b)
        let box = Box(
          xMin: Double(inBuffer.minX / buffer.width), yMin: Double(inBuffer.minY / buffer.height),
          xMax: Double(inBuffer.maxX / buffer.width), yMax: Double(inBuffer.maxY / buffer.height)
        )
        let source = Projection.Source(
          width: Int(buffer.width), height: Int(buffer.height), rotationDeg: Double(captureDeg)
        )

        for previewDeg in angles {
          for mirrored in [false, true] {
            for view in views {
              let (first, image) = rotated(patch.0, in: sensor, clockwise: previewDeg)
              let (second, _) = rotated(patch.1, in: sensor, clockwise: previewDeg)
              var (p, q) = (first, second)
              if mirrored {
                p.x = image.width - p.x
                q.x = image.width - q.x
              }
              let fill = max(view.width / image.width, view.height / image.height)
              let place = { (point: CGPoint) in
                CGPoint(
                  x: view.width / 2 + (point.x - image.width / 2) * fill,
                  y: view.height / 2 + (point.y - image.height / 2) * fill
                )
              }
              let expected = bounding(place(p), place(q))
              let actual = Projection.rect(
                for: box, from: source,
                in: Projection.Preview(
                  size: view, rotationDeg: Double(previewDeg), mirrored: mirrored
                )
              )
              let label =
                "patch \(index) sensor \(sensor) capture \(captureDeg) preview \(previewDeg) mirrored \(mirrored) view \(view)"
              if expected.maxX <= 0 || expected.maxY <= 0 || expected.minX >= view.width
                || expected.minY >= view.height
              {
                hidden += 1
                check(actual == nil, "\(label): cropped away")
              } else {
                checkRect(actual, expected, label)
              }
            }
          }
        }
      }
    }
  }
  check(hidden > 0, "the fixtures include cropped faces")
}

private func testProjectionEdges() {
  // A 480x640 portrait buffer fills a 152x200 card at 0.3167x, trimming a little off the bottom.
  let portrait = Projection.Source(width: 480, height: 640, rotationDeg: 90)
  let level = Projection.Preview(size: card, rotationDeg: 90, mirrored: false)
  let selfie = Projection.Preview(size: card, rotationDeg: 90, mirrored: true)
  let left = Box(xMin: 0, yMin: 0.25, xMax: 0.25, yMax: 0.5)
  let shownHeight = 640.0 * 152.0 / 480.0
  let top = (200 - shownHeight) / 2
  checkRect(
    Projection.rect(for: left, from: portrait, in: level),
    CGRect(x: 0, y: top + shownHeight / 4, width: 38, height: shownHeight / 4), "rear stays left"
  )
  checkRect(
    Projection.rect(for: left, from: portrait, in: selfie),
    CGRect(x: 114, y: top + shownHeight / 4, width: 38, height: shownHeight / 4), "selfie moves right"
  )

  // A landscape image in the same card loses its sides.
  let wide = Projection.Source(width: 640, height: 480, rotationDeg: 0)
  let wideView = Projection.Preview(size: card, rotationDeg: 0, mirrored: false)
  check(
    Projection.rect(for: Box(xMin: 0, yMin: 0.4, xMax: 0.1, yMax: 0.6), from: wide, in: wideView) == nil,
    "a face in the cropped area is hidden"
  )
  let partial = Projection.rect(
    for: Box(xMin: 0.1, yMin: 0.4, xMax: 0.4, yMax: 0.6), from: wide, in: wideView
  )
  check((partial?.minX ?? 0) < 0 && (partial?.maxX ?? 0) > 0, "a partly cropped face keeps its true edge")

  for bad in [Double.nan, .infinity] {
    let view = Projection.Preview(size: card, rotationDeg: bad, mirrored: false)
    check(Projection.rect(for: left, from: portrait, in: view) == nil, "non-finite rotation is hidden")
  }
  let empty = Projection.Preview(size: .zero, rotationDeg: 90, mirrored: false)
  check(Projection.rect(for: left, from: portrait, in: empty) == nil, "an unlaid-out preview is hidden")
  let noImage = Projection.Source(width: 0, height: 640, rotationDeg: 90)
  check(Projection.rect(for: left, from: noImage, in: level) == nil, "an empty buffer is hidden")
}

private func testReticleStaysInTheCardAndKeepsItsSize() {
  let size = CGSize(width: 132, height: 176)
  let face = CGRect(x: 30, y: 35, width: 40, height: 50)
  check(
    OwnerTrackLayout.square(around: face, in: size, shown: 0)
      == CGRect(x: 16.75, y: 26.75, width: 66.5, height: 66.5), "surrounds the face")
  let wider = CGRect(x: 30, y: 35, width: 40, height: 51)
  check(OwnerTrackLayout.square(around: wider, in: size, shown: 66.5).width == 66.5, "keeps its size")
  let edge = CGRect(x: -30, y: -20, width: 40, height: 40)
  let square = OwnerTrackLayout.square(around: edge, in: size, shown: 0)
  check(square.midX == -10 && square.midY == 0, "a face at the edge keeps its own square")
  let distant = CGRect(x: 80, y: 40, width: 4, height: 6)
  check(
    OwnerTrackLayout.square(around: distant, in: size, shown: 0)
      == CGRect(x: 72, y: 33, width: 20, height: 20), "a distant face still gets a whole reticle")
}

private func testLabelStaysReadable() {
  let place = { (square: CGRect) in
    OwnerTrackLayout.labelFrame(beside: square, in: card, top: 30, bottom: 38).frame
  }
  let clear = CGRect(x: 0, y: 30, width: card.width, height: card.height - 68)
    .insetBy(dx: -0.01, dy: -0.01)
  let beside = CGRect(x: 10, y: 70, width: 50, height: 50)
  check(place(beside).minX == 63, "sits to the right")
  let right = CGRect(x: card.width - 52, y: 70, width: 50, height: 50)
  check(place(right).maxX <= right.minX, "moves to the left when the right is full")
  for side in stride(from: 20.0, through: card.width, by: 14) {
    for x in stride(from: -side / 2, through: card.width - side / 2, by: 11) {
      for y in stride(from: -side / 2, through: card.height - side / 2, by: 11) {
        let square = CGRect(x: x, y: y, width: side, height: side)
        check(clear.contains(place(square)), "label for \(square) avoids the card edges and controls")
      }
    }
  }
}

private func testLabelDoesNotFlipBackAndForth() {
  let spot = { (x: CGFloat, shown: OwnerTrackLayout.LabelSpot?) in
    OwnerTrackLayout.labelFrame(
      beside: CGRect(x: x, y: 70, width: 50, height: 50), in: card, top: 30, bottom: 38,
      shown: shown
    ).spot
  }
  let limit = card.width - 50 - 3 - OwnerTrackLayout.label.width * 8 / 23
  check(spot(limit - 0.5, nil) == .right, "right while it fits")
  check(spot(limit + 0.5, .right) == .left, "left once the right is full")
  check(spot(limit - 0.5, .left) == .left, "a small wobble keeps it on the left")
  check(spot(limit - 7, .left) == .right, "back to the right with clear room")
}

private let source = Projection.Source(width: 480, height: 640, rotationDeg: 90)
private let face = Box(xMin: 0.3, yMin: 0.3, xMax: 0.6, yMax: 0.6)

private func frame(_ sequence: Int64, at capturedAtMs: Int64, generation: Int64 = 1) -> OwnerTrackGate.Frame {
  OwnerTrackGate.Frame(
    generation: generation, sequence: sequence, capturedAtMs: capturedAtMs, source: source
  )
}

private func update(
  _ sequence: Int64, at capturedAtMs: Int64, camera: String = "cam", generation: Int64 = 1,
  track: Int = 1, box: Box? = face
) -> OwnerTrackUpdate {
  OwnerTrackUpdate(
    cameraId: camera, generation: generation, sequence: sequence, capturedAtMs: capturedAtMs,
    trackId: track, box: box
  )
}

private func liveGate() -> OwnerTrackGate {
  var gate = OwnerTrackGate(cameraId: "cam")
  check(gate.begin(generation: 1), "first generation starts")
  check(gate.report(frame(1, at: 1_000), faceCount: 1, nowMs: 1_010), "frame 1 reported")
  check(gate.report(frame(2, at: 1_066), faceCount: 1, nowMs: 1_076), "frame 2 reported")
  return gate
}

private func continues(_ outcome: OwnerTrackGate.Outcome) -> Bool? {
  if case .shown(_, let continues, _) = outcome { return continues }
  return nil
}

private func testGateRejectsWrongOrOldFrames() {
  var gate = liveGate()
  check(gate.apply(update(2, at: 1_066, camera: "other"), nowMs: 1_080) == .ignored, "wrong camera")
  check(gate.apply(update(2, at: 1_066, generation: 2), nowMs: 1_080) == .ignored, "wrong generation")
  check(gate.apply(update(3, at: 1_066), nowMs: 1_080) == .ignored, "a frame never reported")
  check(
    gate.apply(update(2, at: 1_066, camera: "other", box: nil), nowMs: 1_080) == .ignored,
    "wrong camera cannot clear"
  )
  check(gate.current == nil, "nothing shown yet")

  check(continues(gate.apply(update(2, at: 1_066), nowMs: 1_080)) == false, "a new track appears in place")
  check(gate.apply(update(2, at: 1_066), nowMs: 1_081) == .ignored, "repeated sequence")
  check(gate.apply(update(1, at: 1_000), nowMs: 1_081) == .ignored, "older box")
  check(gate.apply(update(1, at: 1_000, box: nil), nowMs: 1_081) == .ignored, "older clear")
  check(gate.current != nil, "old calls leave the current track alone")
  check(gate.apply(update(2, at: 1_066, box: nil), nowMs: 1_082) == .cleared, "clear from the same frame")
  check(gate.current == nil, "cleared")
  check(gate.apply(update(2, at: 1_066), nowMs: 1_083) == .ignored, "a cleared frame cannot return")

  check(continues(gate.apply(update(2, at: 1_066, track: 2), nowMs: 1_084)) == false, "same-frame fresh verification starts a new track")
  check(gate.apply(update(2, at: 1_066, track: 1), nowMs: 1_085) == .ignored, "old track cannot displace the new one")

  check(!gate.report(frame(2, at: 1_100), faceCount: 1, nowMs: 1_110), "reports must advance")
}

private func testTrackContinuity() {
  var gate = liveGate()
  check(continues(gate.apply(update(1, at: 1_000), nowMs: 1_020)) == false, "acquires")
  check(continues(gate.apply(update(2, at: 1_066), nowMs: 1_080)) == true, "same track eases")
  _ = gate.report(frame(3, at: 1_133), faceCount: 1, nowMs: 1_140)
  check(continues(gate.apply(update(3, at: 1_133, track: 2), nowMs: 1_150)) == false, "a new track never eases")
  gate.expire()
  _ = gate.report(frame(4, at: 1_500), faceCount: 1, nowMs: 1_510)
  check(continues(gate.apply(update(4, at: 1_500, track: 2), nowMs: 1_520)) == false, "a lapsed track reacquires")
}

private func testExpiryCountsFromCapture() {
  var gate = liveGate()
  guard case .shown(_, _, let remaining) = gate.apply(update(2, at: 1_066), nowMs: 1_166) else {
    check(false, "fresh frame shown")
    return
  }
  check(remaining == 150, "transit time comes out of the 250 ms")

  var late = liveGate()
  check(late.apply(update(1, at: 1_000), nowMs: 1_250) == .ignored, "expired at exactly 250 ms")
  check(continues(late.apply(update(2, at: 1_066), nowMs: 1_315)) == false, "249 ms still counts")
  check(
    late.apply(update(1, at: 9_000), nowMs: 1_300) == .ignored, "claiming a later capture gains nothing"
  )

  var claimed = liveGate()
  check(claimed.apply(update(2, at: 1_100), nowMs: 1_316) == .ignored, "the native capture time wins")
  var backwards = liveGate()
  check(backwards.apply(update(2, at: 1_066), nowMs: 900) == .ignored, "a clock stepping back hides")
}

private func testLossFlipAndRevocation() {
  var lost = liveGate()
  _ = lost.apply(update(1, at: 1_000), nowMs: 1_020)
  check(lost.report(frame(3, at: 1_133), faceCount: 0, nowMs: 1_140), "loss still reaches JavaScript")
  check(lost.current == nil, "loss clears without waiting for JavaScript")
  check(lost.apply(update(2, at: 1_066), nowMs: 1_141) == .ignored, "a match from before the loss is stale")
  check(lost.apply(update(3, at: 1_133, box: nil), nowMs: 1_142) == .cleared, "the loss clear is accepted")

  var flipped = liveGate()
  _ = flipped.apply(update(1, at: 1_000), nowMs: 1_020)
  check(flipped.begin(generation: 2), "flip starts a generation")
  check(flipped.current == nil, "flip clears")
  check(flipped.apply(update(2, at: 1_066), nowMs: 1_080) == .ignored, "old lens rejected")
  check(flipped.apply(update(2, at: 1_066, generation: 2), nowMs: 1_080) == .ignored, "relabelled old frame rejected")
  check(!flipped.report(frame(3, at: 1_133), faceCount: 1, nowMs: 1_140), "late old-lens detection dropped")
  check(!flipped.begin(generation: 1), "an old generation cannot return")
  check(flipped.report(frame(3, at: 1_133, generation: 2), faceCount: 1, nowMs: 1_140), "new lens reports")
  check(
    continues(flipped.apply(update(3, at: 1_133, generation: 2), nowMs: 1_150)) == false,
    "the new lens acquires afresh"
  )

  var revoked = liveGate()
  _ = revoked.apply(update(1, at: 1_000), nowMs: 1_020)
  revoked.revoke()
  check(revoked.current == nil, "revocation clears")
  check(revoked.apply(update(2, at: 1_066), nowMs: 1_080) == .ignored, "pending matches are revoked too")
}

private func testUpdateParsing() {
  let parse = { (json: String) -> OwnerTrackUpdate? in
    let raw = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
    return OwnerTrackUpdate.parse(raw ?? [:])
  }
  let head = #""cameraId":"cam","generation":1,"sequence":2,"capturedAtMs":1797900000000,"trackId":1"#
  let valid = parse("{\(head),\"box\":{\"xMin\":0,\"yMin\":0.25,\"xMax\":0.5,\"yMax\":1}}")
  check(valid?.box == Box(xMin: 0, yMin: 0.25, xMax: 0.5, yMax: 1), "bridged numbers decode")
  check(valid?.capturedAtMs == 1_797_900_000_000 && valid?.sequence == 2, "epoch time keeps precision")
  for box in ["null", "[]", #"{"xMin":0.5,"yMin":0,"xMax":0.2,"yMax":1}"#, #"{"xMin":0,"yMin":0,"xMax":2,"yMax":1}"#] {
    let update = parse("{\(head),\"box\":\(box)}")
    check(update != nil && update?.box == nil, "box \(box) means clear")
  }
  check(parse("{\(head)}")?.box == nil && parse("{\(head)}") != nil, "missing box means clear")
  check(parse(#"{"cameraId":"cam","generation":1,"sequence":2,"trackId":1}"#) == nil, "capture time is required")
  check(parse(#"{"cameraId":"","generation":1,"sequence":2,"capturedAtMs":1,"trackId":1}"#) == nil, "camera is required")
  check(parse(#"{"cameraId":"c","generation":true,"sequence":2,"capturedAtMs":1,"trackId":1}"#) == nil, "booleans are not numbers")
}


private func testVerificationIsBounded() {
  var plan = FaceLocalizationPlan()
  plan.begin(generation: 1)
  var verified: [Int64] = []
  for step in Int64(0)..<31 where plan.needsVerification([face], atMs: step * 66) { verified.append(step * 66) }
  check(verified == [0, 528, 1_056, 1_584], "a steady face is verified about every 500 ms: \(verified)")

  let moved = Box(xMin: 0.05, yMin: 0.05, xMax: 0.2, yMax: 0.2)
  check(plan.needsVerification([moved], atMs: 2_046), "a jump is verified without waiting")
  check(!plan.needsVerification([face], atMs: 2_112), "another jump waits for the work limit")
  check(!plan.needsVerification([face], atMs: 2_178), "and stays pending")
  check(plan.needsVerification([face], atMs: 2_244), "then runs even though the face has settled")

  var busy = FaceLocalizationPlan()
  var count = 0
  for step in Int64(0)..<150 where busy.needsVerification([step % 2 == 0 ? face : moved], atMs: step * 66) { count += 1 }
  check(count <= 67, "constant discontinuity stays within one verification per 150 ms: \(count)")

  var crossing = FaceLocalizationPlan()
  let apart = [Box(xMin: 0.1, yMin: 0.3, xMax: 0.3, yMax: 0.6), Box(xMin: 0.6, yMin: 0.3, xMax: 0.8, yMax: 0.6)]
  let together = [Box(xMin: 0.4, yMin: 0.3, xMax: 0.6, yMax: 0.6), Box(xMin: 0.41, yMin: 0.3, xMax: 0.61, yMax: 0.6)]
  check(crossing.needsVerification(apart, atMs: 0), "first sighting verified")
  check(!crossing.needsVerification(Array(apart.reversed()), atMs: 200), "detector order does not matter")
  check(crossing.needsVerification(together, atMs: 266), "crossing faces are verified")

  crossing.begin(generation: 2)
  check(crossing.needsVerification(together, atMs: 280), "a new lens starts over")
}

private func testEmptyFrames() {
  var plan = FaceLocalizationPlan()
  check(plan.shouldReportEmpty(atMs: 0), "an empty view is reported")
  let repeats = (Int64(1)...15).filter { plan.shouldReportEmpty(atMs: $0 * 66) }
  check(repeats == [8], "then repeats about every 500 ms: \(repeats)")
  check(plan.needsVerification([face], atMs: 1_056), "a returning face is verified at once")
  check(plan.shouldReportEmpty(atMs: 1_122), "losing it is reported at once")
}

@main
enum OwnerTrackModelTestsMain {
  static func main() {
    testEveryRotationMirrorAndCrop()
    testProjectionEdges()
    testReticleStaysInTheCardAndKeepsItsSize()
  testLabelStaysReadable()
  testLabelDoesNotFlipBackAndForth()
    testGateRejectsWrongOrOldFrames()
    testTrackContinuity()
    testExpiryCountsFromCapture()
    testLossFlipAndRevocation()
    testUpdateParsing()
    testVerificationIsBounded()
    testEmptyFrames()

    if failures > 0 {
      fputs("OwnerTrackModelTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("OwnerTrackModelTests: \(passed) passed, 0 failed")
  }
}
