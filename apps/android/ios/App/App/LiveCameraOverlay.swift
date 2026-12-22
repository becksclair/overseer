import AVFoundation
import UIKit

/// Visible on-screen live camera preview card with active indicator, lens toggle, stop control,
/// soft drop shadow, and drag-to-reposition with magnetic corner snapping.
/// If this view leaves its window/superview unexpectedly, capture stops immediately.
@MainActor final class LiveCameraOverlay: UIView, UIGestureRecognizerDelegate {
  struct Callbacks {
    let onFlipRequested: () -> Void
    let onStopRequested: () -> Void
    let onDetached: () -> Void
  }

  private final class PreviewHostView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
  }

  private static let cardWidth: CGFloat = 152
  private static let cardHeight: CGFloat = 200
  private static let cornerRadius: CGFloat = 18

  private static let restingShadowOpacity: Float = 0.28
  private static let restingShadowRadius: CGFloat = 18
  private static let restingShadowOffset = CGSize(width: 0, height: 10)

  private static let liftedShadowOpacity: Float = 0.36
  private static let liftedShadowRadius: CGFloat = 26
  private static let liftedShadowOffset = CGSize(width: 0, height: 16)

  private let cardView = UIView()
  private let previewHost = PreviewHostView()
  let ownerTrack: OwnerTrackOverlayView
  private let badge = UILabel()
  private let callbacks: Callbacks
  private var detachedNotified = false

  private var snappedCorner: LiveCameraCorner = .topRight
  private var activePositionConstraints: [NSLayoutConstraint] = []
  private var dragLeftConstraint: NSLayoutConstraint?
  private var dragTopConstraint: NSLayoutConstraint?
  private var dragStartOrigin: CGPoint = .zero
  private var isDragging = false

  var previewLayer: AVCaptureVideoPreviewLayer { previewHost.previewLayer }

  private init(cameraId: String, facing: String, recordingTrace: Bool, callbacks: Callbacks) {
    self.callbacks = callbacks
    ownerTrack = OwnerTrackOverlayView(
      cameraId: cameraId, previewLayer: previewHost.previewLayer
    )
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    accessibilityLabel = "Live camera preview"
    accessibilityHint = "Drag to move to another corner"
    backgroundColor = .clear
    clipsToBounds = false
    layer.shadowColor = UIColor.black.cgColor
    applyShadow(lifted: false)

    cardView.translatesAutoresizingMaskIntoConstraints = false
    cardView.backgroundColor = UIColor(
      red: 0x18 / 255.0,
      green: 0x13 / 255.0,
      blue: 0x26 / 255.0,
      alpha: 1.0
    )
    cardView.layer.cornerRadius = Self.cornerRadius
    cardView.layer.cornerCurve = .continuous
    cardView.layer.masksToBounds = true
    cardView.layer.borderWidth = 1.5
    cardView.layer.borderColor = UIColor(
      red: 1.0,
      green: 0x6B / 255.0,
      blue: 0xA9 / 255.0,
      alpha: 0.8
    ).cgColor
    addSubview(cardView)

    previewHost.translatesAutoresizingMaskIntoConstraints = false
    previewHost.previewLayer.videoGravity = .resizeAspectFill
    cardView.addSubview(previewHost)

    ownerTrack.translatesAutoresizingMaskIntoConstraints = false
    cardView.addSubview(ownerTrack)

    badge.translatesAutoresizingMaskIntoConstraints = false
    badge.font = .systemFont(ofSize: 11, weight: .semibold)
    badge.textColor = .white
    badge.backgroundColor = UIColor(
      red: 0x1F / 255.0,
      green: 0x12 / 255.0,
      blue: 0x2B / 255.0,
      alpha: 0.78
    )
    badge.layer.cornerRadius = 10
    badge.layer.masksToBounds = true
    badge.textAlignment = .center
    cardView.addSubview(badge)

    let flipBtn = makePillButton(
      title: "Flip",
      accessibilityLabel: "Switch camera",
      background: UIColor(red: 0x2A / 255.0, green: 0x20 / 255.0, blue: 0x40 / 255.0, alpha: 0.82),
      action: UIAction { [weak self] _ in self?.callbacks.onFlipRequested() }
    )
    let stopBtn = makePillButton(
      title: "Off",
      accessibilityLabel: "Turn off camera",
      background: UIColor(red: 0x9E / 255.0, green: 0x20 / 255.0, blue: 0x4C / 255.0, alpha: 0.85),
      action: UIAction { [weak self] _ in self?.callbacks.onStopRequested() }
    )

    let stack = UIStackView(arrangedSubviews: [flipBtn, stopBtn])
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.axis = .horizontal
    stack.distribution = .fillEqually
    stack.spacing = 6
    cardView.addSubview(stack)

    NSLayoutConstraint.activate([
      cardView.topAnchor.constraint(equalTo: topAnchor),
      cardView.leadingAnchor.constraint(equalTo: leadingAnchor),
      cardView.trailingAnchor.constraint(equalTo: trailingAnchor),
      cardView.bottomAnchor.constraint(equalTo: bottomAnchor),

      previewHost.topAnchor.constraint(equalTo: cardView.topAnchor),
      previewHost.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
      previewHost.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
      previewHost.bottomAnchor.constraint(equalTo: cardView.bottomAnchor),

      ownerTrack.topAnchor.constraint(equalTo: previewHost.topAnchor),
      ownerTrack.leadingAnchor.constraint(equalTo: previewHost.leadingAnchor),
      ownerTrack.trailingAnchor.constraint(equalTo: previewHost.trailingAnchor),
      ownerTrack.bottomAnchor.constraint(equalTo: previewHost.bottomAnchor),

      badge.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 8),
      badge.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 8),
      badge.heightAnchor.constraint(equalToConstant: 20),

      stack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 8),
      stack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -8),
      stack.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -8),
      stack.heightAnchor.constraint(equalToConstant: 28),
    ])

    let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
    pan.maximumNumberOfTouches = 1
    pan.delegate = self
    addGestureRecognizer(pan)

    setFacing(facing, recordingTrace: recordingTrace)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func layoutSubviews() {
    super.layoutSubviews()
    layer.shadowPath = UIBezierPath(
      roundedRect: bounds,
      cornerRadius: Self.cornerRadius
    ).cgPath
  }

  static func attach(
    to host: UIView,
    cameraId: String,
    facing: String,
    recordingTrace: Bool,
    callbacks: Callbacks
  ) -> LiveCameraOverlay? {
    guard host.window != nil else { return nil }
    let overlay = LiveCameraOverlay(
      cameraId: cameraId,
      facing: facing,
      recordingTrace: recordingTrace,
      callbacks: callbacks
    )
    host.addSubview(overlay)
    NSLayoutConstraint.activate([
      overlay.widthAnchor.constraint(equalToConstant: Self.cardWidth),
      overlay.heightAnchor.constraint(equalToConstant: Self.cardHeight),
    ])
    overlay.applyCornerConstraints(overlay.snappedCorner, in: host)
    host.layoutIfNeeded()
    return overlay
  }

  func setFacing(_ facing: String, recordingTrace: Bool) {
    let side = facing == "user" ? "Front" : "Rear"
    let label = recordingTrace ? "  ● LIVE · \(side) · Rec  " : "  ● LIVE · \(side)  "
    badge.text = label
  }

  func detach() {
    detachedNotified = true
    isDragging = false
    ownerTrack.revoke()
    layer.removeAllAnimations()
    previewHost.previewLayer.session = nil
    removeFromSuperview()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil && !detachedNotified {
      detachedNotified = true
      callbacks.onDetached()
    }
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch)
    -> Bool
  {
    var candidate = touch.view
    while let view = candidate, view !== self {
      if view is UIControl { return false }
      candidate = view.superview
    }
    return true
  }

  @objc private func handlePan(_ gesture: UIPanGestureRecognizer) {
    guard let host = superview else { return }
    switch gesture.state {
    case .began:
      let liveCenter = layer.presentation()?.position ?? center
      let currentOrigin = CGPoint(
        x: liveCenter.x - bounds.width * 0.5,
        y: liveCenter.y - bounds.height * 0.5
      )
      layer.removeAllAnimations()
      NSLayoutConstraint.deactivate(activePositionConstraints)
      let left = leftAnchor.constraint(equalTo: host.leftAnchor, constant: currentOrigin.x)
      let top = topAnchor.constraint(equalTo: host.topAnchor, constant: currentOrigin.y)
      activePositionConstraints = [left, top]
      dragLeftConstraint = left
      dragTopConstraint = top
      NSLayoutConstraint.activate(activePositionConstraints)
      dragStartOrigin = currentOrigin
      isDragging = true
      host.layoutIfNeeded()

      let liftDuration = UIAccessibility.isReduceMotionEnabled ? 0.1 : 0.16
      UIView.animate(
        withDuration: liftDuration,
        delay: 0,
        options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]
      ) {
        if !UIAccessibility.isReduceMotionEnabled {
          self.transform = CGAffineTransform(scaleX: 1.03, y: 1.03)
        }
        self.applyShadow(lifted: true)
      }

    case .changed:
      guard isDragging else { return }
      let translation = gesture.translation(in: host)
      let proposed = CGPoint(
        x: dragStartOrigin.x + translation.x,
        y: dragStartOrigin.y + translation.y
      )
      let clamped = LiveCameraOverlaySnap.clampedDragOrigin(
        proposed: proposed,
        hostSize: host.bounds.size,
        cardSize: bounds.size,
        safeInsets: Self.safeInsets(of: host)
      )
      dragLeftConstraint?.constant = clamped.x
      dragTopConstraint?.constant = clamped.y

    case .ended, .cancelled, .failed:
      guard isDragging else { return }
      isDragging = false
      let currentOrigin = CGPoint(
        x: dragLeftConstraint?.constant ?? frame.origin.x,
        y: dragTopConstraint?.constant ?? frame.origin.y
      )
      let velocity = gesture.state == .ended ? gesture.velocity(in: host) : .zero
      let insets = Self.safeInsets(of: host)
      let nextCorner = LiveCameraOverlaySnap.targetCorner(
        currentOrigin: currentOrigin,
        velocity: velocity,
        hostSize: host.bounds.size,
        cardSize: bounds.size,
        safeInsets: insets
      )
      let boundsRect = LiveCameraOverlaySnap.snapBounds(
        hostSize: host.bounds.size,
        cardSize: bounds.size,
        safeInsets: insets
      )
      let targetOrigin = LiveCameraOverlaySnap.origin(for: nextCorner, in: boundsRect)
      let springVelocity = LiveCameraOverlaySnap.initialSpringVelocity(
        from: currentOrigin,
        to: targetOrigin,
        panVelocity: velocity
      )
      let cornerChanged = nextCorner != snappedCorner
      snappedCorner = nextCorner

      host.layoutIfNeeded()
      applyCornerConstraints(nextCorner, in: host)

      let animations: () -> Void = {
        self.transform = .identity
        self.applyShadow(lifted: false)
        host.layoutIfNeeded()
      }
      if UIAccessibility.isReduceMotionEnabled {
        UIView.animate(
          withDuration: 0.18,
          delay: 0,
          options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction],
          animations: animations
        )
      } else {
        UIView.animate(
          withDuration: 0.48,
          delay: 0,
          usingSpringWithDamping: 0.78,
          initialSpringVelocity: springVelocity,
          options: [.beginFromCurrentState, .allowUserInteraction],
          animations: animations
        )
      }
      if cornerChanged {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
      }

    default:
      break
    }
  }

  private func applyCornerConstraints(_ corner: LiveCameraCorner, in host: UIView) {
    NSLayoutConstraint.deactivate(activePositionConstraints)
    dragLeftConstraint = nil
    dragTopConstraint = nil
    let guide = host.safeAreaLayoutGuide
    let isLeft = corner == .topLeft || corner == .bottomLeft
    let isTop = corner == .topLeft || corner == .topRight
    let horizontal = isLeft
      ? leftAnchor.constraint(
          equalTo: guide.leftAnchor, constant: LiveCameraOverlaySnap.horizontalMargin)
      : rightAnchor.constraint(
          equalTo: guide.rightAnchor, constant: -LiveCameraOverlaySnap.horizontalMargin)
    let vertical = isTop
      ? topAnchor.constraint(equalTo: guide.topAnchor, constant: LiveCameraOverlaySnap.topMargin)
      : bottomAnchor.constraint(
          equalTo: guide.bottomAnchor, constant: -LiveCameraOverlaySnap.bottomMargin)
    activePositionConstraints = [horizontal, vertical]
    NSLayoutConstraint.activate(activePositionConstraints)
  }

  private func applyShadow(lifted: Bool) {
    layer.shadowOpacity = lifted ? Self.liftedShadowOpacity : Self.restingShadowOpacity
    layer.shadowRadius = lifted ? Self.liftedShadowRadius : Self.restingShadowRadius
    layer.shadowOffset = lifted ? Self.liftedShadowOffset : Self.restingShadowOffset
  }

  private static func safeInsets(of host: UIView) -> LiveCameraOverlaySnap.SafeInsets {
    let insets = host.safeAreaInsets
    return LiveCameraOverlaySnap.SafeInsets(
      top: insets.top,
      left: insets.left,
      bottom: insets.bottom,
      right: insets.right
    )
  }

  private func makePillButton(
    title: String,
    accessibilityLabel: String,
    background: UIColor,
    action: UIAction
  ) -> UIButton {
    let button = UIButton(type: .system, primaryAction: action)
    button.setTitle(title, for: .normal)
    button.setTitleColor(.white, for: .normal)
    button.titleLabel?.font = .systemFont(ofSize: 12, weight: .semibold)
    button.backgroundColor = background
    button.layer.cornerRadius = 14
    button.layer.masksToBounds = true
    button.accessibilityLabel = accessibilityLabel
    return button
  }
}
