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

private func testOwnerFaceCounter() {
  // 1. Zero faces -> completely idle (returns nil).
  check(OwnerFaceCounter.evaluate(boxes: [], atMs: 100) == nil, "0 faces emits nothing")

  // 2. One face -> completely idle (returns nil).
  let oneFace = [OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4)]
  check(OwnerFaceCounter.evaluate(boxes: oneFace, atMs: 200) == nil, "1 face emits nothing")

  // 3. One valid face + one invalid/zero-area face -> still idle (returns nil).
  let oneValidOneBad = [
    OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4),
    OwnerFaceCounter.NormalizedBox(x: 0.5, y: 0.5, width: 0.0, height: 0.2),
    OwnerFaceCounter.NormalizedBox(x: .nan, y: 0.1, width: 0.2, height: 0.2),
  ]
  check(OwnerFaceCounter.evaluate(boxes: oneValidOneBad, atMs: 250) == nil, "invalid boxes ignored")

  // 4. Two faces -> emits lightweight IdentityHint sorted largest-area first.
  let smallFace = OwnerFaceCounter.NormalizedBox(x: 0.7, y: 0.3, width: 0.15, height: 0.2)
  let largeFace = OwnerFaceCounter.NormalizedBox(x: 0.1, y: 0.15, width: 0.35, height: 0.45)
  let hint = OwnerFaceCounter.evaluate(boxes: [smallFace, largeFace], atMs: 1_500)
  check(hint != nil, "2 faces emits IdentityHint")
  check(hint?.faceCount == 2, "faceCount is 2")
  check(hint?.atMs == 1_500, "atMs preserved")
  check(hint?.boxes.count == 2, "2 boxes emitted")
  checkClose(hint?.boxes.first?.width, 0.35, "largest face ordered first")
  checkClose(hint?.boxes.last?.width, 0.15, "smaller face ordered second")

  // 5. Out-of-bounds coordinates clip edges cleanly to [0, 1] and discard fully off-screen boxes.
  let clamped = OwnerFaceCounter.evaluate(
    boxes: [
      OwnerFaceCounter.NormalizedBox(x: -0.1, y: 0.05, width: 0.4, height: 0.4),
      OwnerFaceCounter.NormalizedBox(x: 0.8, y: 0.7, width: 0.5, height: 0.5),
      OwnerFaceCounter.NormalizedBox(x: -0.5, y: 0.2, width: 0.2, height: 0.2),
    ],
    atMs: -50
  )
  check(clamped != nil, "clamped 2-face hint emitted")
  check(clamped?.atMs == 0, "negative atMs clamped to 0")
  if let clamped {
    let dict = clamped.toDictionary(cameraId: "cam-1")
    check(JSONSerialization.isValidJSONObject(dict), "identityHint dictionary is valid JSON")
    check(dict["cameraId"] as? String == "cam-1", "cameraId included")
    check(dict["faceCount"] as? Int == 2, "fully off-screen box discarded, faceCount == 2")
    check((dict["atMs"] as? NSNumber)?.int64Value == 0, "atMs serialized")
    let boxes = dict["boxes"] as? [[String: Double]]
    check(boxes?.count == 2, "boxes array serialized")
    checkClose(boxes?.first?["x"], 0.0, "negative x clipped to 0")
    checkClose(boxes?.first?["width"], 0.3, "negative-origin width clipped to right edge (0.3)")
    checkClose(boxes?.last?["width"], 0.2, "overflow width clipped to 1 - x")
    checkClose(boxes?.last?["height"], 0.3, "overflow height clipped to 1 - y")
  }
}

@main
enum OwnerFaceCounterTestsMain {
  static func main() {
    testOwnerFaceCounter()

    if failures > 0 {
      fputs("OwnerFaceCounterTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("OwnerFaceCounterTests: \(passed) passed, 0 failed")
  }
}
