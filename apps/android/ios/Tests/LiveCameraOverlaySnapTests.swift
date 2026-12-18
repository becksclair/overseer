import CoreGraphics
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
  _ actual: CGFloat,
  _ expected: CGFloat,
  eps: CGFloat = 0.01,
  _ label: String,
  file: StaticString = #file,
  line: UInt = #line
) {
  check(
    abs(actual - expected) <= eps,
    "\(label): expected \(expected) (±\(eps)), got \(actual)",
    file: file,
    line: line
  )
}

@main
enum LiveCameraOverlaySnapTestsMain {
  static func main() {
    let ipadLandscape = CGSize(width: 1133, height: 744)
    let card = CGSize(width: 152, height: 200)
    let insets = LiveCameraOverlaySnap.SafeInsets(top: 24, left: 0, bottom: 20, right: 0)

    let bounds = LiveCameraOverlaySnap.snapBounds(
      hostSize: ipadLandscape,
      cardSize: card,
      safeInsets: insets
    )
    checkClose(bounds.minX, 16, "minX")
    checkClose(bounds.maxX, 1133 - 16 - 152, "maxX")
    checkClose(bounds.minY, 24 + 64, "minY")
    checkClose(bounds.maxY, 744 - 20 - 92 - 200, "maxY")

    check(
      LiveCameraOverlaySnap.targetCorner(
        currentOrigin: CGPoint(x: 120, y: 120),
        velocity: .zero,
        hostSize: ipadLandscape,
        cardSize: card,
        safeInsets: insets
      ) == .topLeft,
      "near top-left snaps to topLeft"
    )
    check(
      LiveCameraOverlaySnap.targetCorner(
        currentOrigin: CGPoint(x: 820, y: 120),
        velocity: .zero,
        hostSize: ipadLandscape,
        cardSize: card,
        safeInsets: insets
      ) == .topRight,
      "near top-right snaps to topRight"
    )
    check(
      LiveCameraOverlaySnap.targetCorner(
        currentOrigin: CGPoint(x: 120, y: 400),
        velocity: .zero,
        hostSize: ipadLandscape,
        cardSize: card,
        safeInsets: insets
      ) == .bottomLeft,
      "near bottom-left snaps to bottomLeft"
    )
    check(
      LiveCameraOverlaySnap.targetCorner(
        currentOrigin: CGPoint(x: 820, y: 400),
        velocity: .zero,
        hostSize: ipadLandscape,
        cardSize: card,
        safeInsets: insets
      ) == .bottomRight,
      "near bottom-right snaps to bottomRight"
    )

    let flickedLeft = LiveCameraOverlaySnap.targetCorner(
      currentOrigin: CGPoint(x: 540, y: 120),
      velocity: CGPoint(x: -1400, y: 0),
      hostSize: ipadLandscape,
      cardSize: card,
      safeInsets: insets
    )
    check(flickedLeft == .topLeft, "leftward flick crosses midline into topLeft")

    let flickedDown = LiveCameraOverlaySnap.targetCorner(
      currentOrigin: CGPoint(x: 820, y: 200),
      velocity: CGPoint(x: 0, y: 1200),
      hostSize: ipadLandscape,
      cardSize: card,
      safeInsets: insets
    )
    check(flickedDown == .bottomRight, "downward flick crosses midline into bottomRight")

    let draggedOffLeft = LiveCameraOverlaySnap.clampedDragOrigin(
      proposed: CGPoint(x: -500, y: -500),
      hostSize: ipadLandscape,
      cardSize: card,
      safeInsets: insets
    )
    check(draggedOffLeft.x >= 0 && draggedOffLeft.x < bounds.minX, "rubber-bands left inside viewport")
    check(draggedOffLeft.y >= 0 && draggedOffLeft.y < bounds.minY, "rubber-bands top inside viewport")

    let draggedOffRight = LiveCameraOverlaySnap.clampedDragOrigin(
      proposed: CGPoint(x: 3000, y: 3000),
      hostSize: ipadLandscape,
      cardSize: card,
      safeInsets: insets
    )
    check(
      draggedOffRight.x <= ipadLandscape.width - card.width && draggedOffRight.x > bounds.maxX,
      "rubber-bands right inside viewport"
    )
    check(
      draggedOffRight.y <= ipadLandscape.height - card.height && draggedOffRight.y > bounds.maxY,
      "rubber-bands bottom inside viewport"
    )

    let clampedVel = LiveCameraOverlaySnap.initialSpringVelocity(
      from: CGPoint(x: 100, y: 100),
      to: CGPoint(x: 110, y: 100),
      panVelocity: CGPoint(x: 5000, y: 0)
    )
    checkClose(clampedVel, 6.0, "huge velocity clamps to 6")

    let zeroDistVel = LiveCameraOverlaySnap.initialSpringVelocity(
      from: CGPoint(x: 100, y: 100),
      to: CGPoint(x: 100, y: 100),
      panVelocity: CGPoint(x: 500, y: 500)
    )
    checkClose(zeroDistVel, 0.0, "zero distance yields 0 velocity")

    if failures > 0 {
      fputs("LiveCameraOverlaySnapTests: \(passed) passed, \(failures) failed\n", stderr)
      exit(1)
    }
    print("LiveCameraOverlaySnapTests: \(passed) passed, 0 failed")
  }
}
