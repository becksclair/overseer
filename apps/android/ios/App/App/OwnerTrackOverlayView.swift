import AVFoundation
import UIKit

/// Draws the matched owner's frame above the preview. It is never part of the pixel buffers used
/// for outgoing video, scene uploads or detection.
@MainActor final class OwnerTrackOverlayView: UIView {
  private static let yellow = UIColor(
    red: 0xD8 / 255.0, green: 0xD4 / 255.0, blue: 0x4F / 255.0, alpha: 1.0
  )
  /// Slightly longer than one localization interval, so motion joins up between updates.
  private static let trackingDuration: CFTimeInterval = 0.08
  private static let acquisitionDuration: CFTimeInterval = 0.16
  private static let badgeClearance: CGFloat = 30
  private static let controlsClearance: CGFloat = 38

  private let content = UIView()
  /// Following a face only moves these finished drawings. They are drawn again when its size changes.
  private let reticle = CAShapeLayer()
  private let label = CALayer()
  private var side: CGFloat = 0
  private var labelSpot: OwnerTrackLayout.LabelSpot?
  private let preview: (CGSize) -> OwnerTrackProjection.Preview?

  private var gate: OwnerTrackGate
  private var expiresAt = DispatchTime.distantFuture
  private let expiryTimer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)

  convenience init(cameraId: String, previewLayer: AVCaptureVideoPreviewLayer) {
    self.init(cameraId: cameraId) { [weak previewLayer] size in
      guard let connection = previewLayer?.connection else { return nil }
      return OwnerTrackProjection.Preview(
        size: size, rotationDeg: Double(connection.videoRotationAngle),
        mirrored: connection.isVideoMirrored
      )
    }
  }

  init(cameraId: String, preview: @escaping (CGSize) -> OwnerTrackProjection.Preview?) {
    self.gate = OwnerTrackGate(cameraId: cameraId)
    self.preview = preview
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    backgroundColor = .clear
    clipsToBounds = true

    // The dark edge keeps the drawing readable on a bright picture.
    reticle.fillColor = Self.yellow.cgColor
    reticle.shadowColor = UIColor.black.cgColor
    reticle.shadowOpacity = 0.8
    reticle.shadowRadius = 0.6
    reticle.shadowOffset = .zero
    content.layer.addSublayer(reticle)

    let edge = UIColor.black.withAlphaComponent(0.75)
    for (color, width) in [(edge, 7.6), (UIColor(white: 0.96, alpha: 1), 4.6)] {
      let strokes = CAShapeLayer()
      strokes.path = OwnerReticle.label
      strokes.fillColor = nil
      strokes.strokeColor = color.cgColor
      strokes.lineWidth = width
      label.addSublayer(strokes)
    }
    label.anchorPoint = .zero
    label.bounds.size = OwnerTrackLayout.label
    content.layer.addSublayer(label)
    content.isHidden = true
    addSubview(content)

    expiryTimer.setEventHandler { [weak self] in
      MainActor.assumeIsolated {
        guard let self, DispatchTime.now() >= self.expiresAt else { return }
        self.gate.expire()
        self.hide()
      }
    }
    expiryTimer.schedule(deadline: .distantFuture)
    expiryTimer.resume()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard let scale = window?.screen.scale else { return }
    for layer in [reticle, label] + (label.sublayers ?? []) { layer.contentsScale = scale }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    redraw()
  }

  func begin(generation: Int64) {
    if gate.begin(generation: generation) { hide() }
  }

  /// Returns false for a detection from a lens that has since been replaced.
  func report(_ frame: OwnerTrackGate.Frame, faceCount: Int) -> Bool {
    let accepted = gate.report(frame, faceCount: faceCount, nowMs: Self.epochMs())
    if gate.current == nil { hide() }
    return accepted
  }

  func revoke() {
    gate.revoke()
    hide()
  }

  func apply(_ update: OwnerTrackUpdate) -> Bool {
    switch gate.apply(update, nowMs: Self.epochMs()) {
    case .ignored:
      return false
    case .cleared:
      hide()
    case .shown(let track, let continues, let remainingMs):
      expiresAt = .now() + .milliseconds(Int(remainingMs))
      expiryTimer.schedule(deadline: expiresAt, leeway: .nanoseconds(0))
      draw(track, continues: continues, animated: true)
    }
    return true
  }

  /// Follows a preview resize, rotation or mirror change without easing from the old geometry.
  func redraw() {
    guard let track = gate.current else { return }
    draw(track, continues: true, animated: false)
  }

  private func hide() {
    expiresAt = .distantFuture
    expiryTimer.schedule(deadline: .distantFuture)
    guard !content.isHidden else { return }
    removeAnimations()
    withoutActions { content.isHidden = true }
  }

  private func draw(_ track: OwnerTrackGate.Track, continues: Bool, animated: Bool) {
    guard let geometry = preview(bounds.size),
      let face = OwnerTrackProjection.rect(for: track.box, from: track.source, in: geometry),
      bounds.contains(CGPoint(x: face.midX, y: face.midY))
    else {
      removeAnimations()
      withoutActions { content.isHidden = true }
      return
    }

    let tracking = continues && !content.isHidden
    let fromReticle = (reticle.presentation() ?? reticle).position
    let fromLabel = (label.presentation() ?? label).position
    if !tracking || !animated { removeAnimations() }

    let square = OwnerTrackLayout.square(around: face, in: bounds.size, shown: tracking ? side : 0)
    let beside = OwnerTrackLayout.labelFrame(
      beside: square, in: bounds.size, top: Self.badgeClearance, bottom: Self.controlsClearance,
      shown: tracking ? labelSpot : nil
    )
    let labelStays = beside.spot == labelSpot
    labelSpot = beside.spot
    withoutActions {
      content.isHidden = false
      if square.width != side {
        side = square.width
        let path = OwnerReticle.path(side: side)
        reticle.bounds.size = square.size
        reticle.path = path
        reticle.shadowPath = path
        let scale = OwnerTrackLayout.labelScale(side: side)
        label.transform = CATransform3DMakeScale(scale, scale, 1)
      }
      reticle.position = CGPoint(x: square.midX, y: square.midY)
      label.position = beside.frame.origin
    }
    guard animated else { return }

    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    if tracking {
      guard !reduceMotion else { return }
      ease(reticle, from: fromReticle)
      // A label that changes sides must not slide across the face.
      if labelStays { ease(label, from: fromLabel) } else { label.removeAllAnimations() }
    } else {
      animate(content.layer, "opacity", from: 0, duration: Self.acquisitionDuration, timing: .easeOut)
      guard !reduceMotion else { return }
      animate(
        reticle, "transform.scale", from: 1.1, duration: Self.acquisitionDuration, timing: .easeOut
      )
    }
  }

  private func ease(_ layer: CALayer, from: CGPoint) {
    animate(
      layer, "position", from: NSValue(cgPoint: from), duration: Self.trackingDuration,
      timing: .linear
    )
  }

  private func animate(
    _ layer: CALayer, _ keyPath: String, from: Any?, duration: CFTimeInterval,
    timing: CAMediaTimingFunctionName
  ) {
    let animation = CABasicAnimation(keyPath: keyPath)
    animation.fromValue = from
    animation.duration = duration
    animation.timingFunction = CAMediaTimingFunction(name: timing)
    layer.add(animation, forKey: keyPath)
  }

  private func removeAnimations() {
    for layer in [content.layer, reticle, label] { layer.removeAllAnimations() }
  }

  private func withoutActions(_ changes: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    changes()
    CATransaction.commit()
  }

  private static func epochMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000.0)
  }
}

/// The ADMIN reticle from Person of Interest. The desktop and Android draw the same shape.
/// See `apps/desktop/src/owner-overlay.ts` for the measured original.
enum OwnerReticle {
  static let label: CGPath = {
    let strokes: [[(CGFloat, CGFloat)]] = [
      [(2.3, 23), (2.3, 7.5), (7.5, 2.3), (12, 2.3), (17.4, 7.5), (17.4, 23)],
      [(2.3, 13.5), (17.4, 13.5)],
      [(26.2, 2.3), (35.6, 2.3), (41.4, 8), (41.4, 15), (35.6, 20.7), (26.2, 20.7), (26.2, 0)],
      [(49.9, 23), (49.9, 0)], [(67.2, 23), (67.2, 0)], [(49.9, 3), (58.5, 11.2), (67.2, 3)],
      [(76.3, 23), (76.3, 0)],
      [(85.8, 23), (85.8, 0)], [(100.2, 23), (100.2, 0)], [(85.8, 4), (100.2, 15)],
    ]
    let path = CGMutablePath()
    for stroke in strokes { path.addLines(between: stroke.map { CGPoint(x: $0.0, y: $0.1) }) }
    return path
  }()

  /// Small squares get fewer dashes and lines of at least a point.
  static func path(side: CGFloat) -> CGPath {
    let line = max(1, 0.0195 * side)
    let thick = max(2, 0.042 * side)
    let inset = (thick - line) / 2
    let across = max(0.086 * side, 2.1 * thick)
    let down = across + 0.006 * side
    let stub = down + 0.036 * side
    let radius = 0.9 * thick
    let far = side - inset - line
    let middle = (side - line) / 2
    let reach = 0.102 * side - inset

    let path = CGMutablePath()
    path.addRects([
      CGRect(x: middle, y: inset, width: line, height: reach),
      CGRect(x: middle, y: side - inset - reach, width: line, height: reach),
      CGRect(x: inset, y: middle, width: reach, height: line),
      CGRect(x: side - inset - reach, y: middle, width: reach, height: line),
    ])

    let dash: CGFloat = 1.307
    let count = side >= 45 ? 8 : side >= 33 ? 6 : 4
    let gapAcross = (side - 2 * across) / (CGFloat(count) * (dash + 1) + 0.53)
    for i in 0..<count {
      let x = across + gapAcross * (0.765 + CGFloat(i) * (dash + 1))
      for y in [inset, far] {
        path.addRect(CGRect(x: x, y: y, width: gapAcross * dash, height: line))
      }
    }
    let gapDown = (side - 2 * stub) / (CGFloat(count - 1) * dash + CGFloat(count))
    for i in 0..<(count - 1) {
      let y = stub + gapDown * (1 + CGFloat(i) * (dash + 1))
      for x in [inset, far] {
        path.addRect(CGRect(x: x, y: y, width: line, height: gapDown * dash))
      }
    }

    for right in [false, true] {
      for bottom in [false, true] {
        let at = { (x: CGFloat, y: CGFloat) in
          CGPoint(x: right ? side - x : x, y: bottom ? side - y : y)
        }
        path.move(to: at(0, radius))
        path.addQuadCurve(to: at(radius, 0), control: at(0, 0))
        for point in [
          at(across, 0), at(across, thick), at(thick, thick), at(thick, down),
          at(inset + line, down), at(inset + line, stub), at(inset, stub), at(inset, down),
          at(0, down),
        ] { path.addLine(to: point) }
        path.closeSubpath()
      }
    }
    return path
  }
}
