import UIKit
import XCTest
@testable import AdminPreview

final class OwnerTrackViewTests: XCTestCase {
  @MainActor func testReticleFollowsPreviewAndClears() throws {
    var mirrored = false
    let view = OwnerTrackOverlayView(cameraId: "cam") { size in
      .init(size: size, rotationDeg: 90, mirrored: mirrored)
    }
    view.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
    view.begin(generation: 1)
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    XCTAssertTrue(view.report(.init(generation: 1, sequence: 1, capturedAtMs: now,
      source: .init(width: 480, height: 640, rotationDeg: 90)), faceCount: 2))
    XCTAssertTrue(view.apply(.init(cameraId: "cam", generation: 1, sequence: 1,
      capturedAtMs: now, trackId: 1, box: .init(xMin: 0.125, yMin: 0.25, xMax: 0.375, yMax: 0.75))))
    let content = try XCTUnwrap(view.subviews.first)
    XCTAssertFalse(content.isHidden)
    XCTAssertEqual(content.subviews.compactMap { ($0 as? UILabel)?.text }, ["ADMIN"])
    let shapes = try XCTUnwrap(content.layer.sublayers?.compactMap { $0 as? CAShapeLayer })
    XCTAssertEqual(shapes.count, 2)
    let border = try XCTUnwrap(shapes.first)
    XCTAssertEqual(border.path?.boundingBox, CGRect(x: 30, y: 80, width: 60, height: 160))
    XCTAssertEqual(shapes.last?.path?.boundingBox.midX, 60)
    mirrored = true
    view.redraw()
    XCTAssertEqual(border.path?.boundingBox.minX, 150)
    XCTAssertEqual(shapes.last?.path?.boundingBox.midX, 180)
    view.revoke()
    XCTAssertTrue(content.isHidden)
    view.redraw()
    XCTAssertTrue(content.isHidden)
  }
}
