import CoreGraphics
import Foundation

/// Corner anchor for the floating live camera preview card (physical screen corners).
enum LiveCameraCorner: String, CaseIterable, Equatable {
  case topLeft
  case topRight
  case bottomLeft
  case bottomRight
}

/// Pure corner-snapping and boundary math for the draggable live camera preview card.
enum LiveCameraOverlaySnap {
  static let horizontalMargin: CGFloat = 16
  static let topMargin: CGFloat = 64
  static let bottomMargin: CGFloat = 92
  /// Forward projection horizon (seconds) so gentle flicks carry magnetically across the midline.
  static let velocityProjectionSeconds: CGFloat = 0.14
  /// Maximum rubber-band excursion beyond the safe snap rect while dragging.
  static let rubberBandLimit: CGFloat = 28

  struct SafeInsets: Equatable {
    let top: CGFloat
    let left: CGFloat
    let bottom: CGFloat
    let right: CGFloat
  }

  /// Usable origin rect (minX..maxX, minY..maxY) for the card's top-left corner inside the host.
  static func snapBounds(
    hostSize: CGSize,
    cardSize: CGSize,
    safeInsets: SafeInsets
  ) -> CGRect {
    let minX = safeInsets.left + horizontalMargin
    let maxX = max(minX, hostSize.width - safeInsets.right - horizontalMargin - cardSize.width)
    let minY = safeInsets.top + topMargin
    let maxY = max(minY, hostSize.height - safeInsets.bottom - bottomMargin - cardSize.height)
    return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
  }

  static func origin(for corner: LiveCameraCorner, in bounds: CGRect) -> CGPoint {
    switch corner {
    case .topLeft: return CGPoint(x: bounds.minX, y: bounds.minY)
    case .topRight: return CGPoint(x: bounds.maxX, y: bounds.minY)
    case .bottomLeft: return CGPoint(x: bounds.minX, y: bounds.maxY)
    case .bottomRight: return CGPoint(x: bounds.maxX, y: bounds.maxY)
    }
  }

  /// Applies gentle rubber-banding past the safe snap rect during an active drag so the preview
  /// feels physically bounded without hard-stopping against an invisible wall.
  static func rubberBand(_ value: CGFloat, min minValue: CGFloat, max maxValue: CGFloat) -> CGFloat {
    if value < minValue {
      let delta = minValue - value
      let dampened = rubberBandLimit * (1 - exp(-delta / (rubberBandLimit * 2.5)))
      return minValue - dampened
    }
    if value > maxValue {
      let delta = value - maxValue
      let dampened = rubberBandLimit * (1 - exp(-delta / (rubberBandLimit * 2.5)))
      return maxValue + dampened
    }
    return value
  }

  static func clampedDragOrigin(
    proposed: CGPoint,
    hostSize: CGSize,
    cardSize: CGSize,
    safeInsets: SafeInsets
  ) -> CGPoint {
    let bounds = snapBounds(hostSize: hostSize, cardSize: cardSize, safeInsets: safeInsets)
    let x = rubberBand(proposed.x, min: bounds.minX, max: bounds.maxX)
    let y = rubberBand(proposed.y, min: bounds.minY, max: bounds.maxY)
    let hardMaxX = max(0, hostSize.width - cardSize.width)
    let hardMaxY = max(0, hostSize.height - cardSize.height)
    return CGPoint(
      x: Swift.min(Swift.max(0, x), hardMaxX),
      y: Swift.min(Swift.max(0, y), hardMaxY)
    )
  }

  /// Picks the nearest corner to the velocity-projected release origin.
  static func targetCorner(
    currentOrigin: CGPoint,
    velocity: CGPoint,
    hostSize: CGSize,
    cardSize: CGSize,
    safeInsets: SafeInsets
  ) -> LiveCameraCorner {
    let bounds = snapBounds(hostSize: hostSize, cardSize: cardSize, safeInsets: safeInsets)
    let projected = CGPoint(
      x: currentOrigin.x + velocity.x * velocityProjectionSeconds,
      y: currentOrigin.y + velocity.y * velocityProjectionSeconds
    )
    var bestCorner: LiveCameraCorner = .topRight
    var bestDistSq = CGFloat.greatestFiniteMagnitude
    for corner in LiveCameraCorner.allCases {
      let pt = origin(for: corner, in: bounds)
      let dx = projected.x - pt.x
      let dy = projected.y - pt.y
      let distSq = dx * dx + dy * dy
      if distSq < bestDistSq {
        bestDistSq = distSq
        bestCorner = corner
      }
    }
    return bestCorner
  }

  /// Normalized UIKit initialSpringVelocity projected along the path to the target corner.
  static func initialSpringVelocity(
    from currentOrigin: CGPoint,
    to targetOrigin: CGPoint,
    panVelocity: CGPoint
  ) -> CGFloat {
    let dx = targetOrigin.x - currentOrigin.x
    let dy = targetOrigin.y - currentOrigin.y
    let dist = hypot(dx, dy)
    guard dist > 1 else { return 0 }
    let along = (panVelocity.x * dx + panVelocity.y * dy) / dist
    return Swift.min(Swift.max(along / dist, -6), 6)
  }
}
