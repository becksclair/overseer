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
    // The projected face is 60 x 160 at (30, 80), so its square is 212.8 wide.
    let reticle = try XCTUnwrap(content.layer.sublayers?.first as? CAShapeLayer)
    let drawn = try XCTUnwrap(reticle.path)
    XCTAssertEqual(drawn.boundingBox.width, 212.8, accuracy: 0.01)
    XCTAssertEqual(reticle.frame.midX, 60, accuracy: 0.01)
    XCTAssertEqual(reticle.frame.midY, 160, accuracy: 0.01)
    let label = try XCTUnwrap(content.layer.sublayers?.last)
    XCTAssertEqual(label.sublayers?.count, 2)
    XCTAssertTrue(view.bounds.contains(label.frame))
    mirrored = true
    view.redraw()
    XCTAssertEqual(reticle.frame.midX, 180, accuracy: 0.01)
    XCTAssertTrue(reticle.path === drawn, "a move reuses the drawing")

    view.revoke()
    XCTAssertTrue(content.isHidden)
    view.redraw()
    XCTAssertTrue(content.isHidden)
  }
}
