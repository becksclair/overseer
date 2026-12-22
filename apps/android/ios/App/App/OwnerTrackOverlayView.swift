import AVFoundation
import UIKit

/// Draws the matched owner's frame above the preview. It is never part of the pixel buffers used
/// for outgoing video, scene uploads or detection.
@MainActor final class OwnerTrackOverlayView: UIView {
  private static let amber = UIColor(
    red: 1.0, green: 0xBF / 255.0, blue: 0x47 / 255.0, alpha: 1.0
  )
  /// Slightly longer than one localization interval, so motion joins up between updates.
  private static let trackingDuration: CFTimeInterval = 0.08
  private static let acquisitionDuration: CFTimeInterval = 0.16
  private static let badgeClearance: CGFloat = 30
  private static let controlsClearance: CGFloat = 38

  private let content = UIView()
  private let frameLayer = CAShapeLayer()
  private let crosshairLayer = CAShapeLayer()
  private let tab = UILabel()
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

    for shape in [frameLayer, crosshairLayer] {
      shape.fillColor = nil
      shape.strokeColor = Self.amber.cgColor
      shape.lineWidth = 1
      shape.shadowColor = UIColor.black.cgColor
      shape.shadowOpacity = 0.35
      shape.shadowRadius = 1
      shape.shadowOffset = .zero
      content.layer.addSublayer(shape)
    }
    tab.text = "ADMIN"
    tab.font = .monospacedSystemFont(ofSize: 7, weight: .bold)
    tab.textAlignment = .center
    tab.textColor = UIColor(red: 0x18 / 255.0, green: 0x13 / 255.0, blue: 0x26 / 255.0, alpha: 1.0)
    tab.backgroundColor = Self.amber
    content.addSubview(tab)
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
    for shape in [frameLayer, crosshairLayer] { shape.contentsScale = scale }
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
      let face = OwnerTrackProjection.rect(for: track.box, from: track.source, in: geometry)
    else {
      removeAnimations()
      withoutActions { content.isHidden = true }
      return
    }

    let tracking = continues && !content.isHidden
    let fromFrame = frameLayer.presentation()?.path ?? frameLayer.path
    let fromCrosshair = crosshairLayer.presentation()?.path ?? crosshairLayer.path
    let fromTab = tab.layer.presentation()?.position ?? tab.layer.position
    if !tracking || !animated { removeAnimations() }

    let tabFrame = OwnerTrackLayout.tabFrame(
      for: face, in: bounds.size, top: Self.badgeClearance, bottom: Self.controlsClearance
    )
    withoutActions {
      content.isHidden = false
      frameLayer.path = Self.framePath(face)
      crosshairLayer.path = Self.crosshairPath(face)
      tab.frame = tabFrame
    }
    guard animated else { return }

    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    if tracking {
      guard !reduceMotion else { return }
      animate(frameLayer, "path", from: fromFrame, duration: Self.trackingDuration, timing: .linear)
      animate(
        crosshairLayer, "path", from: fromCrosshair, duration: Self.trackingDuration,
        timing: .linear
      )
      animate(
        tab.layer, "position", from: NSValue(cgPoint: fromTab), duration: Self.trackingDuration,
        timing: .linear
      )
    } else {
      animate(content.layer, "opacity", from: 0, duration: Self.acquisitionDuration, timing: .easeOut)
      guard !reduceMotion else { return }
      let wider = face.insetBy(dx: -face.width * 0.05, dy: -face.height * 0.05)
      animate(
        frameLayer, "path", from: Self.framePath(wider), duration: Self.acquisitionDuration,
        timing: .easeOut
      )
    }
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
    for layer in [content.layer, frameLayer, crosshairLayer, tab.layer] { layer.removeAllAnimations() }
  }

  private func withoutActions(_ changes: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    changes()
    CATransaction.commit()
  }

  private static func framePath(_ face: CGRect) -> CGPath {
    let radius = min(2, face.width / 2, face.height / 2)
    return CGPath(roundedRect: face, cornerWidth: radius, cornerHeight: radius, transform: nil)
  }

  private static func crosshairPath(_ face: CGRect) -> CGPath {
    let arm = min(5, min(face.width, face.height) * 0.12)
    let gap = arm * 0.3
    let path = CGMutablePath()
    let directions: [(CGFloat, CGFloat)] = [(-1, 0), (1, 0), (0, -1), (0, 1)]
    for (dx, dy) in directions {
      path.move(to: CGPoint(x: face.midX + gap * dx, y: face.midY + gap * dy))
      path.addLine(to: CGPoint(x: face.midX + arm * dx, y: face.midY + arm * dy))
    }
    return path
  }

  private static func epochMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000.0)
  }
}
