import AVFoundation
import UIKit

/// Visible on-screen live camera preview card with active indicator, lens toggle, and stop control.
/// If this view leaves its window/superview unexpectedly, capture stops immediately.
@MainActor final class LiveCameraOverlay: UIView {
  struct Callbacks {
    let onFlipRequested: () -> Void
    let onStopRequested: () -> Void
    let onDetached: () -> Void
  }

  private final class PreviewHostView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
  }

  private let previewHost = PreviewHostView()
  private let badge = UILabel()
  private let callbacks: Callbacks
  private var detachedNotified = false

  var previewLayer: AVCaptureVideoPreviewLayer { previewHost.previewLayer }

  private init(facing: String, recordingTrace: Bool, callbacks: Callbacks) {
    self.callbacks = callbacks
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    accessibilityLabel = "Live camera preview"
    backgroundColor = UIColor(red: 0x18 / 255.0, green: 0x13 / 255.0, blue: 0x26 / 255.0, alpha: 1.0)
    layer.cornerRadius = 18
    layer.masksToBounds = true
    layer.borderWidth = 1.5
    layer.borderColor = UIColor(red: 1.0, green: 0x6B / 255.0, blue: 0xA9 / 255.0, alpha: 0.8).cgColor

    previewHost.translatesAutoresizingMaskIntoConstraints = false
    previewHost.previewLayer.videoGravity = .resizeAspectFill
    addSubview(previewHost)

    badge.translatesAutoresizingMaskIntoConstraints = false
    badge.font = .systemFont(ofSize: 11, weight: .semibold)
    badge.textColor = .white
    badge.backgroundColor = UIColor(red: 0x1F / 255.0, green: 0x12 / 255.0, blue: 0x2B / 255.0, alpha: 0.78)
    badge.layer.cornerRadius = 10
    badge.layer.masksToBounds = true
    badge.textAlignment = .center
    addSubview(badge)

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
    addSubview(stack)

    NSLayoutConstraint.activate([
      previewHost.topAnchor.constraint(equalTo: topAnchor),
      previewHost.leadingAnchor.constraint(equalTo: leadingAnchor),
      previewHost.trailingAnchor.constraint(equalTo: trailingAnchor),
      previewHost.bottomAnchor.constraint(equalTo: bottomAnchor),

      badge.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      badge.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
      badge.heightAnchor.constraint(equalToConstant: 20),

      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: 8),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
      stack.heightAnchor.constraint(equalToConstant: 28),
    ])

    setFacing(facing, recordingTrace: recordingTrace)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  static func attach(
    to host: UIView,
    facing: String,
    recordingTrace: Bool,
    callbacks: Callbacks
  ) -> LiveCameraOverlay? {
    guard host.window != nil else { return nil }
    let overlay = LiveCameraOverlay(
      facing: facing,
      recordingTrace: recordingTrace,
      callbacks: callbacks
    )
    host.addSubview(overlay)
    NSLayoutConstraint.activate([
      overlay.widthAnchor.constraint(equalToConstant: 152),
      overlay.heightAnchor.constraint(equalToConstant: 200),
      overlay.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor, constant: 64),
      overlay.trailingAnchor.constraint(
        equalTo: host.safeAreaLayoutGuide.trailingAnchor,
        constant: -16
      ),
    ])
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
