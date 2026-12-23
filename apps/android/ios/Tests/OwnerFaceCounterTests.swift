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
  let empty = OwnerFaceCounter.evaluate(boxes: [], atMs: 100).toDictionary(cameraId: "cam-1")
  check(empty["faceCount"] as? Int == 0, "an empty view is explicit")
  check((empty["boxes"] as? [Any])?.isEmpty == true, "an empty view has no boxes")
  check(empty["cropsRgb112"] == nil, "an empty view has no crops")

  let oneFace = [OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4)]
  check(OwnerFaceCounter.evaluate(boxes: oneFace, atMs: 200).boxes == oneFace, "1 face preserved")

  let oneValidOneBad = [
    OwnerFaceCounter.NormalizedBox(x: 0.2, y: 0.2, width: 0.3, height: 0.4),
    OwnerFaceCounter.NormalizedBox(x: 0.5, y: 0.5, width: 0.0, height: 0.2),
    OwnerFaceCounter.NormalizedBox(x: .nan, y: 0.1, width: 0.2, height: 0.2),
  ]
  check(OwnerFaceCounter.evaluate(boxes: oneValidOneBad, atMs: 250).boxes == oneFace, "invalid boxes ignored")

  // 4. Two faces -> emits IdentityHint sorted largest-area first with canonical {xMin,yMin,xMax,yMax}.
  let smallFace = OwnerFaceCounter.NormalizedBox(x: 0.7, y: 0.3, width: 0.15, height: 0.2)
  let largeFace = OwnerFaceCounter.NormalizedBox(x: 0.1, y: 0.15, width: 0.35, height: 0.45)
  let hint = OwnerFaceCounter.evaluate(boxes: [smallFace, largeFace], atMs: 1_500)
  check(hint.faceCount == 2, "faceCount is 2")
  check(hint.atMs == 1_500, "atMs preserved")
  check(hint.boxes.count == 2, "2 boxes emitted")
  checkClose(hint.boxes.first?.xMin, 0.1, "largest face ordered first (xMin)")
  checkClose(hint.boxes.first?.xMax, 0.45, "largest face ordered first (xMax)")
  checkClose(hint.boxes.last?.xMin, 0.7, "smaller face ordered second (xMin)")
  checkClose(hint.boxes.last?.xMax, 0.85, "smaller face ordered second (xMax)")

  // 5. Out-of-bounds coordinates clip edges cleanly to [0, 1] and serialize canonical {xMin,yMin,xMax,yMax}.
  let clamped = OwnerFaceCounter.evaluate(
    boxes: [
      OwnerFaceCounter.NormalizedBox(x: -0.1, y: 0.05, width: 0.4, height: 0.4),
      OwnerFaceCounter.NormalizedBox(x: 0.8, y: 0.7, width: 0.5, height: 0.5),
      OwnerFaceCounter.NormalizedBox(x: -0.5, y: 0.2, width: 0.2, height: 0.2),
    ],
    atMs: -50
  )
  check(clamped.atMs == 0, "negative atMs clamped to 0")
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

  let stamped = hint.toDictionary(
    cameraId: "cam-1",
    frame: OwnerFaceCounter.FrameStamp(generation: 3, sequence: 41, capturedAtMs: 1_797_900_000_000)
  )
  check(JSONSerialization.isValidJSONObject(stamped), "stamped event is valid JSON")
  check(stamped["generation"] as? Int64 == 3, "generation included")
  check(stamped["sequence"] as? Int64 == 41, "sequence included")
  check(stamped["capturedAtMs"] as? Int64 == 1_797_900_000_000, "capture time included")
  check(stamped["cropsRgb112"] == nil, "geometry-only event omits crops")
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

private func testOddWidthNv12AndExtremeAffineSafety() {
  // Odd-width NV12 (width = 101, height = 101): required uvBytesPerRow is (101 + 1) & ~1 = 102.
  let oddWidth = 101
  let oddHeight = 101
  let yPlane = [UInt8](repeating: 180, count: oddWidth * oddHeight)
  let shortUvPlane = [UInt8](repeating: 128, count: oddWidth * ((oddHeight + 1) / 2))
  let paddedUvStride = (oddWidth + 1) & ~1
  let paddedUvPlane = [UInt8](repeating: 128, count: paddedUvStride * ((oddHeight + 1) / 2))
  let identity = OwnerFaceCounter.Affine2D(a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0)

  // uvBytesPerRow == 101 must be rejected cleanly (avoids 1-byte OOB read on column 100).
  let rejected = yPlane.withUnsafeBufferPointer { yPtr in
    shortUvPlane.withUnsafeBufferPointer { uvPtr in
      OwnerFaceCounter.warpNv12ToRgb112(
        yBase: yPtr.baseAddress!,
        yBytesPerRow: oddWidth,
        uvBase: uvPtr.baseAddress!,
        uvBytesPerRow: oddWidth,
        width: oddWidth,
        height: oddHeight,
        videoRange: false,
        matrix: identity
      )
    }
  }
  check(rejected == nil, "odd-width NV12 rejects uvBytesPerRow < ((width + 1) & ~1)")

  // uvBytesPerRow == 102 succeeds and safely samples the final odd column (x = 100, y = 100).
  let oddCrop = yPlane.withUnsafeBufferPointer { yPtr in
    paddedUvPlane.withUnsafeBufferPointer { uvPtr in
      OwnerFaceCounter.warpNv12ToRgb112(
        yBase: yPtr.baseAddress!,
        yBytesPerRow: oddWidth,
        uvBase: uvPtr.baseAddress!,
        uvBytesPerRow: paddedUvStride,
        width: oddWidth,
        height: oddHeight,
        videoRange: false,
        matrix: identity
      )
    }
  }
  check(oddCrop?.count == OwnerFaceCounter.faceCropRgbBytes, "odd-width NV12 with padded UV stride succeeds")
  if let oddCrop {
    let lastInBoundsOffset = (100 * OwnerFaceCounter.faceCropSize + 100) * 3
    check(oddCrop[lastInBoundsOffset] == 180, "odd-width NV12 last pixel (100,100) sampled cleanly")
    let outOfBoundsOffset = (105 * OwnerFaceCounter.faceCropSize + 105) * 3
    check(oddCrop[outOfBoundsOffset] == 0, "odd-width NV12 out-of-bounds pixel zeroed")
  }

  // Extreme/near-degenerate affine coordinates must NOT trigger Swift Int(floor(sx)) overflow traps.
  let extremeTransforms: [OwnerFaceCounter.Affine2D] = [
    OwnerFaceCounter.Affine2D(a: 1, b: 0, tx: 1e30, c: 0, d: 1, ty: -1e30),
    OwnerFaceCounter.Affine2D(a: 1e-6, b: 0, tx: 1e20, c: 0, d: 1e-6, ty: -1e20),
    OwnerFaceCounter.Affine2D(a: 1, b: 0, tx: .infinity, c: 0, d: 1, ty: .nan),
  ]
  for (idx, extreme) in extremeTransforms.enumerated() {
    let crop = yPlane.withUnsafeBufferPointer { yPtr in
      paddedUvPlane.withUnsafeBufferPointer { uvPtr in
        OwnerFaceCounter.warpNv12ToRgb112(
          yBase: yPtr.baseAddress!,
          yBytesPerRow: oddWidth,
          uvBase: uvPtr.baseAddress!,
          uvBytesPerRow: paddedUvStride,
          width: oddWidth,
          height: oddHeight,
          videoRange: false,
          matrix: extreme
        )
      }
    }
    check(crop?.count == OwnerFaceCounter.faceCropRgbBytes, "extreme affine[\(idx)] safely returns 112x112x3 crop")
    if let crop {
      check(crop.allSatisfy { $0 == 0 }, "extreme affine[\(idx)] out-of-range/non-finite pixels sample as (0,0,0)")
    }
  }
}

private func testPerFaceFaultIsolationAndStage2Preservation() {
  // Stage 2 omitting a face must still preserve Stage 1's full faceCount and boxes.
  let boxA = OwnerFaceCounter.NormalizedBox(xMin: 0.05, yMin: 0.1, xMax: 0.35, yMax: 0.5)
  let boxB = OwnerFaceCounter.NormalizedBox(xMin: 0.40, yMin: 0.1, xMax: 0.65, yMax: 0.45)
  let boxC = OwnerFaceCounter.NormalizedBox(xMin: 0.72, yMin: 0.15, xMax: 0.92, yMax: 0.45)

  let stage1: [(box: OwnerFaceCounter.NormalizedBox, value: String)] = [
    (box: boxA, value: "s1-A"),
    (box: boxB, value: "s1-B"),
    (box: boxC, value: "s1-C"),
  ]
  // Stage 2 only returned landmarks for A and C, omitting B.
  let stage2: [(box: OwnerFaceCounter.NormalizedBox, value: String)] = [
    (box: boxC, value: "s2-C-landmarks"),
    (box: boxA, value: "s2-A-landmarks"),
  ]
  let merged = OwnerFaceCounter.mergeStage2Observations(stage1: stage1, stage2: stage2)
  check(merged.count == 3, "Stage 1 faceCount (3) preserved even when Stage 2 omits a face")
  check(merged[0].value == "s2-A-landmarks", "face A upgraded to Stage 2 landmarks")
  check(merged[1].value == "s1-B", "omitted face B preserved from Stage 1")
  check(merged[2].value == "s2-C-landmarks", "face C upgraded to Stage 2 landmarks")

  // Per-face fault isolation: degenerate face emits "" placeholder without discarding valid faces' crops.
  let collapsed = OwnerFaceCounter.Point2(x: 50, y: 50)
  let degenerateKeypoints = [collapsed, collapsed, collapsed, collapsed, collapsed]
  let validKeypoints = OwnerFaceCounter.arcFace112Template
  let fakeCrop = Data(repeating: 42, count: OwnerFaceCounter.faceCropRgbBytes)

  let hint = OwnerFaceCounter.buildAlignedIdentityHint(
    faces: [
      (box: boxA, keypoints: degenerateKeypoints), // largest area -> index 0 (fails alignment)
      (box: boxC, keypoints: validKeypoints), // smaller area -> index 1 (succeeds)
    ],
    atMs: 750
  ) { _ in fakeCrop }

  check(hint != nil, "multi-face hint emitted when one face fails alignment")
  check(hint?.faceCount == 2, "faceCount stays 2")
  check(hint?.boxes.count == 2, "both boxes preserved")
  check(hint?.cropsRgb112.count == 2, "crops array aligned 1:1 with boxes")
  check(hint?.cropsRgb112[0] == "", "degenerate face emits empty placeholder crop")
  check(hint?.cropsRgb112[1] == fakeCrop.base64EncodedString(), "valid face crop preserved")

  let solo = OwnerFaceCounter.buildAlignedIdentityHint(
    faces: [(box: boxA, keypoints: validKeypoints)],
    atMs: 800
  ) { _ in fakeCrop }
  check(solo?.faceCount == 1 && solo?.boxes == [boxA], "solo face remains at index zero")
  check(solo?.cropsRgb112 == [fakeCrop.base64EncodedString()], "solo crop reaches the matcher")
}

private func testWireIdentityHintPrivacyAllowlist() {
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 0, "ownerFaceIndex": 0]) == nil,
    "rejects empty frame"
  )
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 1, "atMs": 100]) == nil,
    "rejects unknown solo face"
  )
  for invalidIndex in [NSNull(), false, -1, 0.5, 1, "0"] as [Any] {
    check(
      OwnerFaceCounter.sanitizeIdentityHintWirePayload([
        "faceCount": 1, "ownerFaceIndex": invalidIndex, "atMs": 100,
      ]) == nil,
      "rejects invalid solo owner index"
    )
  }
  let soloPayload = try? JSONSerialization.jsonObject(with: Data(
    #"{"faceCount":1,"ownerFaceIndex":0,"atMs":100,"cropsRgb112":["private"],"vector":[1]}"#.utf8
  )) as? [String: Any]
  let solo = OwnerFaceCounter.sanitizeIdentityHintWirePayload(soloPayload ?? [:])
  check(solo?["ownerFaceIndex"] as? Int == 0, "accepts bridged solo owner at index zero")
  check(Set(solo?.keys.map { $0 } ?? []) == ["faceCount", "ownerFaceIndex", "atMs"], "solo posts are coarse")
  let group = OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 2, "atMs": 100])
  check(group?["faceCount"] as? Int == 2 && group?["ownerFaceIndex"] == nil, "unknown group retained")

  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 33, "atMs": 100]) == nil,
    "rejects faceCount > 32"
  )
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": true, "atMs": 100]) == nil,
    "rejects boolean faceCount"
  )
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 2, "atMs": -1]) == nil,
    "rejects negative atMs"
  )

  // Strips cropsRgb112, boxes, embeddings, and extra keys while keeping validated coarse fields.
  let raw: [String: Any] = [
    "faceCount": 32,
    "atMs": 1200,
    "ownerFaceIndex": 31,
    "ownerBox": [
      "xMin": 0.1,
      "yMin": 0.2,
      "xMax": 0.45,
      "yMax": 0.75,
      "extra": "should-be-stripped",
    ],
    "cropsRgb112": ["secret-crop-data"],
    "boxes": [["xMin": 0.1, "yMin": 0.2, "xMax": 0.45, "yMax": 0.75]],
    "embedding": [0.1, 0.2, 0.3],
    "cameraId": "cam-secret",
  ]
  let sanitized = OwnerFaceCounter.sanitizeIdentityHintWirePayload(raw)
  check(sanitized != nil, "valid 32-face payload accepted")
  check(sanitized?["faceCount"] as? Int == 32, "faceCount preserved")
  check((sanitized?["atMs"] as? NSNumber)?.int64Value == 1200, "atMs preserved")
  check(sanitized?["ownerFaceIndex"] as? Int == 31, "ownerFaceIndex preserved")
  check(sanitized?["cropsRgb112"] == nil, "cropsRgb112 stripped")
  check(sanitized?["boxes"] == nil, "boxes stripped")
  check(sanitized?["embedding"] == nil, "embedding stripped")
  check(sanitized?["cameraId"] == nil, "cameraId stripped")
  let cleanBox = sanitized?["ownerBox"] as? [String: Double]
  check(cleanBox?.count == 4, "ownerBox contains only 4 coordinate keys")
  checkClose(cleanBox?["xMin"], 0.1, "ownerBox.xMin preserved")
  checkClose(cleanBox?["xMax"], 0.45, "ownerBox.xMax preserved")

  // Malformed ownerBox omits ONLY ownerBox rather than dropping the hint.
  let badBoxes: [[String: Any]] = [
    ["xMin": -0.1, "yMin": 0.2, "xMax": 0.5, "yMax": 0.6],
    ["xMin": 0.1, "yMin": 0.2, "xMax": 1.1, "yMax": 0.6],
    ["xMin": 0.6, "yMin": 0.2, "xMax": 0.2, "yMax": 0.6],
    ["xMin": Double.nan, "yMin": 0.2, "xMax": 0.5, "yMax": 0.6],
    ["xMin": 0.1, "yMin": 0.2, "xMax": 0.5],
  ]
  for (idx, badBox) in badBoxes.enumerated() {
    let res = OwnerFaceCounter.sanitizeIdentityHintWirePayload([
      "faceCount": 3,
      "atMs": 500,
      "ownerFaceIndex": 1,
      "ownerBox": badBox,
    ])
    check(res != nil, "malformed ownerBox[\(idx)] does not drop valid hint")
    check(res?["ownerFaceIndex"] as? Int == 1, "malformed ownerBox[\(idx)] preserves ownerFaceIndex")
    check(res?["ownerBox"] == nil, "malformed ownerBox[\(idx)] omitted")
  }

  // Real JSONSerialization/NSNumber bridging (Capacitor WKScriptMessage path):
  // numeric 0 and 1 MUST NOT be mistaken for booleans, while true/false MUST be rejected.
  let jsonPayload = """
  {
    "faceCount": 2,
    "atMs": 0,
    "ownerFaceIndex": 0,
    "ownerBox": { "xMin": 0.0, "yMin": 0.0, "xMax": 1.0, "yMax": 1.0 },
    "cropsRgb112": ["strip-me"]
  }
  """
  let parsedZero = (try? JSONSerialization.jsonObject(with: Data(jsonPayload.utf8))) as? [String: Any]
  check(parsedZero != nil, "JSONSerialization parsed zero-edge payload")
  let sanitizedZero = OwnerFaceCounter.sanitizeIdentityHintWirePayload(parsedZero ?? [:])
  check(sanitizedZero != nil, "bridged NSNumber(0) atMs/ownerFaceIndex accepted")
  check((sanitizedZero?["atMs"] as? NSNumber)?.int64Value == 0, "bridged atMs=0 preserved")
  check(sanitizedZero?["ownerFaceIndex"] as? Int == 0, "bridged ownerFaceIndex=0 preserved")
  check(sanitizedZero?["cropsRgb112"] == nil, "bridged cropsRgb112 stripped")
  let zeroBox = sanitizedZero?["ownerBox"] as? [String: Double]
  checkClose(zeroBox?["xMin"], 0.0, "bridged ownerBox.xMin=0.0 preserved")
  checkClose(zeroBox?["yMin"], 0.0, "bridged ownerBox.yMin=0.0 preserved")
  checkClose(zeroBox?["xMax"], 1.0, "bridged ownerBox.xMax=1.0 preserved")
  checkClose(zeroBox?["yMax"], 1.0, "bridged ownerBox.yMax=1.0 preserved")

  let jsonOnePayload = """
  {
    "faceCount": 2,
    "atMs": 1,
    "ownerFaceIndex": 1,
    "ownerBox": { "xMin": 0.0, "yMin": 0.25, "xMax": 0.5, "yMax": 1.0 }
  }
  """
  let parsedOne = (try? JSONSerialization.jsonObject(with: Data(jsonOnePayload.utf8))) as? [String: Any]
  let sanitizedOne = OwnerFaceCounter.sanitizeIdentityHintWirePayload(parsedOne ?? [:])
  check(sanitizedOne != nil, "bridged NSNumber(1) atMs/ownerFaceIndex accepted")
  check((sanitizedOne?["atMs"] as? NSNumber)?.int64Value == 1, "bridged atMs=1 preserved")
  check(sanitizedOne?["ownerFaceIndex"] as? Int == 1, "bridged ownerFaceIndex=1 preserved")
  check((sanitizedOne?["ownerBox"] as? [String: Double]) != nil, "bridged ownerBox with 0/1 preserved")

  let jsonBoolPayload = """
  { "faceCount": true, "atMs": 100 }
  """
  let parsedBoolFaceCount =
    (try? JSONSerialization.jsonObject(with: Data(jsonBoolPayload.utf8))) as? [String: Any]
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(parsedBoolFaceCount ?? [:]) == nil,
    "JSON boolean faceCount=true rejected"
  )

  let jsonBoolAtMsPayload = """
  { "faceCount": 2, "atMs": false }
  """
  let parsedBoolAtMs =
    (try? JSONSerialization.jsonObject(with: Data(jsonBoolAtMsPayload.utf8))) as? [String: Any]
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(parsedBoolAtMs ?? [:]) == nil,
    "JSON boolean atMs=false rejected"
  )

  let jsonBoolOwnerIndexPayload = """
  {
    "faceCount": 2,
    "atMs": 50,
    "ownerFaceIndex": true,
    "ownerBox": { "xMin": false, "yMin": 0.1, "xMax": 0.5, "yMax": 0.6 }
  }
  """
  let parsedBoolOwnerIndex =
    (try? JSONSerialization.jsonObject(with: Data(jsonBoolOwnerIndexPayload.utf8))) as? [String: Any]
  let sanitizedBoolOwnerIndex = OwnerFaceCounter.sanitizeIdentityHintWirePayload(
    parsedBoolOwnerIndex ?? [:]
  )
  check(sanitizedBoolOwnerIndex != nil, "JSON boolean optional fields do not drop valid base hint")
  check(sanitizedBoolOwnerIndex?["ownerFaceIndex"] == nil, "JSON boolean ownerFaceIndex=true stripped")
  check(sanitizedBoolOwnerIndex?["ownerBox"] == nil, "JSON boolean ownerBox.xMin=false stripped")

  // Double(Int64.max) rounds up to 2^63 and must return nil without trapping.
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload([
      "faceCount": 2,
      "atMs": Double(Int64.max),
    ]) == nil,
    "rejects Double(Int64.max) without trapping"
  )

  // Crowded frames keep every face locally. The daemon accepts at most 32, so none are posted.
  var crowdedBoxes: [OwnerFaceCounter.NormalizedBox] = []
  var crowdedFaces: [(box: OwnerFaceCounter.NormalizedBox, keypoints: [OwnerFaceCounter.Point2])] = []
  for i in 0..<40 {
    let size = 0.05 + Double(i) * 0.005
    let box = OwnerFaceCounter.NormalizedBox(xMin: 0.01, yMin: 0.01, xMax: 0.01 + size, yMax: 0.01 + size)
    crowdedBoxes.append(box)
    crowdedFaces.append((
      box: box,
      keypoints: [
        OwnerFaceCounter.Point2(x: 38.0, y: 51.0),
        OwnerFaceCounter.Point2(x: 73.0, y: 51.0),
        OwnerFaceCounter.Point2(x: 56.0, y: 71.0),
        OwnerFaceCounter.Point2(x: 41.0, y: 92.0),
        OwnerFaceCounter.Point2(x: 70.0, y: 92.0),
      ]
    ))
  }
  let crowdedEval = OwnerFaceCounter.evaluate(boxes: crowdedBoxes, atMs: 900)
  check(crowdedEval.faceCount == 40 && crowdedEval.boxes.count == 40, "evaluate keeps every face")
  let crowdedAligned = OwnerFaceCounter.buildAlignedIdentityHint(
    faces: crowdedFaces,
    atMs: 900,
    warp: { _ in Data(repeating: 1, count: 112 * 112 * 3) }
  )
  check(crowdedAligned?.faceCount == 40, "alignment keeps every face")
  check(crowdedAligned?.cropsRgb112.count == 40, "every face keeps a crop slot")
  check(
    OwnerFaceCounter.sanitizeIdentityHintWirePayload(["faceCount": 40, "atMs": 900]) == nil,
    "a crowd beyond the daemon limit is not misreported"
  )
}

private func testWireHintKinds() {
  let sanitize = OwnerFaceCounter.sanitizeIdentityHintWirePayload
  let lost = sanitize(["kind": "lost", "faceCount": 0, "atMs": 700, "boxes": ["private"]], nil)
  check(lost?["kind"] as? String == "lost" && lost?["faceCount"] as? Int == 0, "loss accepted")
  check(lost?["atMs"] as? Int64 == 700 && lost?.count == 3, "loss carries only its time")
  let bridged = try? JSONSerialization.jsonObject(with: Data(
    #"{"kind":"lost","faceCount":0,"atMs":0,"ownerFaceIndex":null}"#.utf8
  )) as? [String: Any]
  check(sanitize(bridged ?? [:], nil) != nil, "bridged zeros accepted")

  check(sanitize(["kind": "lost", "faceCount": 0, "atMs": 700], "rev-1") == nil, "loss refuses a revision")
  for bad: [String: Any] in [
    ["kind": "lost", "faceCount": 1, "atMs": 700],
    ["kind": "lost", "faceCount": false, "atMs": 700],
    ["kind": "lost", "atMs": 700],
    ["kind": "lost", "faceCount": 0],
    ["kind": "lost", "faceCount": 0, "atMs": -1],
    ["kind": "lost", "faceCount": 0, "atMs": 700, "ownerFaceIndex": 0],
    ["kind": "lost", "faceCount": 0, "atMs": 700, "ownerBox": ["xMin": 0.1]],
    ["faceCount": 0, "atMs": 700],
    ["kind": "match", "faceCount": 0, "atMs": 700],
    ["kind": "match", "faceCount": 1, "atMs": 700],
    ["kind": "match", "faceCount": 2, "atMs": 700],
    ["kind": "seen", "faceCount": 1, "ownerFaceIndex": 0, "atMs": 700],
    ["kind": 1, "faceCount": 1, "ownerFaceIndex": 0, "atMs": 700],
  ] {
    check(sanitize(bad, nil) == nil, "rejects \(bad)")
  }

  let match = sanitize(["kind": "match", "faceCount": 2, "ownerFaceIndex": 1, "atMs": 700], "rev-1")
  check(match?["kind"] as? String == "match" && match?["ownerFaceIndex"] as? Int == 1, "match accepted")
  let plain = sanitize(["faceCount": 1, "ownerFaceIndex": 0, "atMs": 700], "rev-1")
  check(plain != nil && plain?["kind"] == nil, "a hint without a kind is unchanged")
}

@main
enum OwnerFaceCounterTestsMain {
  static func main() {
    testOwnerFaceCounterIdleAndCanonicalBoxes()
    testSimilarityTransformAndWarp112()
    testOddWidthNv12AndExtremeAffineSafety()
    testPerFaceFaultIsolationAndStage2Preservation()
    testWireIdentityHintPrivacyAllowlist()
    testWireHintKinds()

    if failures > 0 {
      fputs("OwnerFaceCounterTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("OwnerFaceCounterTests: \(passed) passed, 0 failed")
  }
}
