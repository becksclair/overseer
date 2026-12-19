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

private func testOwnerFaceCounterIdleAndCanonicalBoxes() {
  // 1. Zero faces -> completely idle (returns nil).
  check(OwnerFaceCounter.evaluate(boxes: [], atMs: 100) == nil, "0 faces emits nothing")

  // 2. One face -> completely idle (returns nil).
  let oneFace = [OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4)]
  check(OwnerFaceCounter.evaluate(boxes: oneFace, atMs: 200) == nil, "1 face emits nothing")

  // 3. One valid face + invalid/zero-area faces -> still idle (returns nil).
  let oneValidOneBad = [
    OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4),
    OwnerFaceCounter.NormalizedBox(x: 0.5, y: 0.5, width: 0.0, height: 0.2),
    OwnerFaceCounter.NormalizedBox(x: .nan, y: 0.1, width: 0.2, height: 0.2),
  ]
  check(OwnerFaceCounter.evaluate(boxes: oneValidOneBad, atMs: 250) == nil, "invalid boxes ignored")

  // 4. Two faces -> emits IdentityHint sorted largest-area first with canonical {xMin,yMin,xMax,yMax}.
  let smallFace = OwnerFaceCounter.NormalizedBox(x: 0.7, y: 0.3, width: 0.15, height: 0.2)
  let largeFace = OwnerFaceCounter.NormalizedBox(x: 0.1, y: 0.15, width: 0.35, height: 0.45)
  let hint = OwnerFaceCounter.evaluate(boxes: [smallFace, largeFace], atMs: 1_500)
  check(hint != nil, "2 faces emits IdentityHint")
  check(hint?.faceCount == 2, "faceCount is 2")
  check(hint?.atMs == 1_500, "atMs preserved")
  check(hint?.boxes.count == 2, "2 boxes emitted")
  checkClose(hint?.boxes.first?.xMin, 0.1, "largest face ordered first (xMin)")
  checkClose(hint?.boxes.first?.xMax, 0.45, "largest face ordered first (xMax)")
  checkClose(hint?.boxes.last?.xMin, 0.7, "smaller face ordered second (xMin)")
  checkClose(hint?.boxes.last?.xMax, 0.85, "smaller face ordered second (xMax)")

  // 5. Out-of-bounds coordinates clip edges cleanly to [0, 1] and serialize canonical {xMin,yMin,xMax,yMax}.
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
    checkClose(boxes?.first?["xMin"], 0.0, "negative x clipped to xMin 0")
    checkClose(boxes?.first?["xMax"], 0.3, "xMax clipped to 0.3")
    checkClose(boxes?.first?["yMin"], 0.05, "yMin preserved")
    checkClose(boxes?.first?["yMax"], 0.45, "yMax preserved")
    check(boxes?.first?["width"] == nil, "legacy width key not emitted")
    check(boxes?.first?["height"] == nil, "legacy height key not emitted")
    checkClose(boxes?.last?["xMin"], 0.8, "second box xMin preserved")
    checkClose(boxes?.last?["xMax"], 1.0, "overflow xMax clipped to 1.0")
    checkClose(boxes?.last?["yMin"], 0.7, "second box yMin preserved")
    checkClose(boxes?.last?["yMax"], 1.0, "overflow yMax clipped to 1.0")
  }
}

private func testSimilarityTransformAndWarp112() {
  // Verify exact least-squares similarity transform recovery against ARCFACE_112_TEMPLATE.
  let scale = 2.2
  let angle = Double.pi / 11.0
  let cosA = cos(angle)
  let sinA = sin(angle)
  let tx = 95.0
  let ty = 40.0
  let source = OwnerFaceCounter.arcFace112Template.map { pt in
    OwnerFaceCounter.Point2(
      x: (pt.x * cosA - pt.y * sinA) * scale + tx,
      y: (pt.x * sinA + pt.y * cosA) * scale + ty
    )
  }

  let affine = OwnerFaceCounter.computeSimilarityTransform112(keypoints: source)
  check(affine != nil, "similarity transform solved")
  if let affine {
    let inverse = OwnerFaceCounter.invertAffine(affine)
    check(inverse != nil, "affine invertible")
    for (idx, expected) in OwnerFaceCounter.arcFace112Template.enumerated() {
      let mapped = OwnerFaceCounter.applyAffine(affine, x: source[idx].x, y: source[idx].y)
      checkClose(mapped.x, expected.x, eps: 1e-4, "template[\(idx)].x aligned")
      checkClose(mapped.y, expected.y, eps: 1e-4, "template[\(idx)].y aligned")
      if let inverse {
        let back = OwnerFaceCounter.applyAffine(inverse, x: mapped.x, y: mapped.y)
        checkClose(back.x, source[idx].x, eps: 1e-4, "inverse[\(idx)].x round-trip")
        checkClose(back.y, source[idx].y, eps: 1e-4, "inverse[\(idx)].y round-trip")
      }
    }
  }

  // Verify resolveFiveKeypoints enforces viewer-left eye first and extracts outerLips corners.
  let resolved = OwnerFaceCounter.resolveFiveKeypoints(
    boxPx: (xMin: 100, yMin: 100, xMax: 220, yMax: 240),
    eyeA: OwnerFaceCounter.Point2(x: 185, y: 150), // intentionally swapped
    eyeB: OwnerFaceCounter.Point2(x: 135, y: 150),
    noseTip: OwnerFaceCounter.Point2(x: 160, y: 175),
    outerLipsPoints: [
      OwnerFaceCounter.Point2(x: 160, y: 198),
      OwnerFaceCounter.Point2(x: 182, y: 200),
      OwnerFaceCounter.Point2(x: 138, y: 200),
    ]
  )
  checkClose(resolved[0].x, 135.0, "viewer-left eye ordered first")
  checkClose(resolved[1].x, 185.0, "viewer-right eye ordered second")
  checkClose(resolved[3].x, 138.0, "mouth-left corner extracted from outerLips")
  checkClose(resolved[4].x, 182.0, "mouth-right corner extracted from outerLips")

  // Verify NV12 full-range 112x112 RGB warp produces exact 37,632-byte RGB crop.
  let width = 160
  let height = 160
  var yPlane = [UInt8](repeating: 0, count: width * height)
  for row in 0..<height {
    for col in 0..<width {
      yPlane[row * width + col] = col < width / 2 ? 210 : 45
    }
  }
  let uvPlane = [UInt8](repeating: 128, count: width * (height / 2))
  let identity = OwnerFaceCounter.Affine2D(a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0)
  let cropData = yPlane.withUnsafeBufferPointer { yPtr in
    uvPlane.withUnsafeBufferPointer { uvPtr in
      OwnerFaceCounter.warpNv12ToRgb112(
        yBase: yPtr.baseAddress!,
        yBytesPerRow: width,
        uvBase: uvPtr.baseAddress!,
        uvBytesPerRow: width,
        width: width,
        height: height,
        videoRange: false,
        matrix: identity
      )
    }
  }
  check(cropData?.count == OwnerFaceCounter.faceCropRgbBytes, "warped NV12 crop is 112x112x3 bytes")
  if let cropData {
    // Pixel (20, 50) lies in left bright region (Y=210 -> RGB ~210); (100, 50) in dark region (Y=45).
    let leftOffset = (50 * OwnerFaceCounter.faceCropSize + 20) * 3
    let rightOffset = (50 * OwnerFaceCounter.faceCropSize + 100) * 3
    check(cropData[leftOffset] == 210 && cropData[leftOffset + 1] == 210 && cropData[leftOffset + 2] == 210, "left RGB matches Y=210")
    check(cropData[rightOffset] == 45 && cropData[rightOffset + 1] == 45 && cropData[rightOffset + 2] == 45, "right RGB matches Y=45")

    // Verify IdentityHint serializes cropsRgb112 when provided.
    let hintWithCrops = OwnerFaceCounter.IdentityHint(
      faceCount: 2,
      boxes: [
        OwnerFaceCounter.NormalizedBox(xMin: 0.1, yMin: 0.1, xMax: 0.4, yMax: 0.5),
        OwnerFaceCounter.NormalizedBox(xMin: 0.6, yMin: 0.1, xMax: 0.9, yMax: 0.5),
      ],
      cropsRgb112: [cropData.base64EncodedString(), cropData.base64EncodedString()],
      atMs: 500
    )
    let dict = hintWithCrops.toDictionary(cameraId: "cam-ios-1")
    check(JSONSerialization.isValidJSONObject(dict), "hint with cropsRgb112 is valid JSON")
    let serializedCrops = dict["cropsRgb112"] as? [String]
    check(serializedCrops?.count == 2, "cropsRgb112 serialized with 2 entries")
  }
}

@main
enum OwnerFaceCounterTestsMain {
  static func main() {
    testOwnerFaceCounterIdleAndCanonicalBoxes()
    testSimilarityTransformAndWarp112()

    if failures > 0 {
      fputs("OwnerFaceCounterTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("OwnerFaceCounterTests: \(passed) passed, 0 failed")
  }
}
