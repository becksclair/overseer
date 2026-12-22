import AVFoundation
import CoreImage
import CoreLocation
import CoreMotion
import Foundation
import UIKit
import WebRTC

/// Owns iPadOS `AVCaptureSession` (~15 fps WebRTC H.264 stream + ~4 fps luma-gated scene upload,
/// front Center Stage / rear wide — no LiDAR/TrueDepth), `CMMotionManager` attitude/gravity/gyroscope,
/// optional foreground `CLLocationManager`, on-device `CameraFrameFilter`, ~15 Hz face localization with
/// `OwnerFaceCounter`, optional local dev trace recording, and single-flight uploads to
/// `/v1/sessions/:id/camera` with `X-Camera-Pose`.
final class LiveCameraSession: NSObject, CLLocationManagerDelegate, @unchecked Sendable {
  struct Callbacks {
    let onStoppedByServer: (String) -> Void
    let onError: (String) -> Void
    let onIdentityHint: (([String: Any], OwnerTrackGate.Frame, _ faceCount: Int) -> Void)?
    /// Earlier face locations stop applying as soon as the lens or source changes.
    var onSourceChanged: ((_ generation: Int64) -> Void)? = nil
    var onPreviewRotated: (@MainActor () -> Void)? = nil
  }

  /// Immutable per-bind sample forwarder so stale buffers from an older camera configuration can
  /// never be mislabeled with a newer lens's `facing`.
  private final class SampleForwarder: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    weak var session: LiveCameraSession?
    let boundFacing: String
    let generation: Int64

    init(session: LiveCameraSession, boundFacing: String, generation: Int64) {
      self.session = session
      self.boundFacing = boundFacing
      self.generation = generation
    }

    func captureOutput(
      _ output: AVCaptureOutput,
      didOutput sampleBuffer: CMSampleBuffer,
      from connection: AVCaptureConnection
    ) {
      session?.handleSampleBuffer(
        sampleBuffer,
        connection: connection,
        boundFacing: boundFacing,
        generation: generation
      )
    }
  }

  private struct EncodedFrame {
    let jpeg: Data
    let width: Int
    let height: Int
  }

  private struct FramePayload {
    let jpeg: Data
    let width: Int
    let height: Int
    let pose: CameraPoseMath.FramePoseSnapshot
  }

  private struct PendingUpload {
    let locationGeneration: Int
    let atMs: Int64
    let payload: FramePayload
    let luma: CameraFrameFilter<FramePayload>.LumaPlane
  }

  private static let minFrameIntervalMs: Int64 = 230 // ~4 fps scene upload target
  private static let videoFrameIntervalMs: Int64 = 66 // ~15 fps WebRTC H.264 stream target
  private static let faceLocalizationIntervalMs: Int64 = 60
  private static let keepaliveIntervalMs: Int64 = 2_000 // Stay below server FROZEN_AFTER_MS (3s)
  private static let maxCachedLocationAgeSec: TimeInterval = 15 * 60
  private static let lumaTargetWidth = 160
  private static let jpegMaxWidth: CGFloat = 640
  private static let jpegQuality: CGFloat = 0.78
  private static let maxConsecutiveUploadRejections = 3

  private let device: Enrollment
  private let sessionId: String
  private let connectionEpoch: Int
  let cameraId: String
  private let videoSessionToken = UUID()
  private let callbacks: Callbacks
  private weak var previewLayer: AVCaptureVideoPreviewLayer?
  private let traceRecorder: CameraTraceRecorder?

  private let captureSession = AVCaptureSession()
  private let sessionQueue = DispatchQueue(label: "com.heliasar.overseer.camera.session")
  private let sampleQueue = DispatchQueue(label: "com.heliasar.overseer.camera.sample")
  private let faceCountQueue = DispatchQueue(
    label: "com.heliasar.overseer.camera.faces",
    qos: .userInitiated
  )
  private let motionQueue: OperationQueue = {
    let q = OperationQueue()
    q.name = "com.heliasar.overseer.camera.motion"
    q.maxConcurrentOperationCount = 1
    return q
  }()
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private let videoOutput = AVCaptureVideoDataOutput()
  private var frameFilter = CameraFrameFilter<FramePayload>()
  private let geospatialPolicy = GeospatialPoseMath.BurstPolicy()
  private var activeForwarder: SampleForwarder?
  private var facePlan = FaceLocalizationPlan() // faceCountQueue only

  private let stateLock = NSLock()
  private var closed = false
  private var currentFacing: String
  private var bindGeneration: Int64 = 0
  private var displayRotationDeg: Int = 0
  private var firstFrameMonotonicMs: Int64 = -1
  private var lastSampleMonotonicMs: Int64 = 0
  private var lastVideoMonotonicMs: Int64 = 0
  private var lastFaceCountMonotonicMs: Int64 = 0
  private var faceCountInFlight = false
  private var identitySequence: Int64 = 0
  private var lastUploadEnqueuedMs: Int64 = -1
  private var pendingUpload: PendingUpload?
  private var uploaderRunning = false
  private var consecutiveUploadRejections = 0
  private var terminalCallbackSent = false
  private var cameraPausedForBurst = false
  private var suppressInterruptionDepth = 0
  private var desiredFacingDuringBurst: String?
  private var pendingSwitchCompletions: [@MainActor (Result<String, Error>) -> Void] = []
  private var activeBurst: GeospatialBurstLocalizer?
  private var locationGeneration = 0
  private var locationUpload: Task<(Data, URLResponse), Error>?
  private var identityTasks: [IdentityEndpoint: Task<IdentityResponse?, Never>] = [:]

  // CoreMotion + CoreLocation state protected by `sensorLock`.
  private let sensorLock = NSLock()
  private let motionManager = CMMotionManager()
  private var motionReferenceChain: [(CMAttitudeReferenceFrame, Bool)] = []
  private var motionChainIndex = 0
  private var northReferencedMotion = false
  private var lastMotionMatrix: CameraPoseMath.RotationMatrix3x3?
  private var lastGravity: (Double, Double, Double)?
  private var peakAngularVelDegPerSec: Double = 0
  private var hasGyro = false
  private var locationManager: CLLocationManager?
  private var lastLocation: CLLocation?
  private var hasFullLocationAccuracy = false

  // Main-thread UI/Notification resources cleaned up synchronously or via captured references.
  private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
  private var previewAngleObservation: NSKeyValueObservation?
  private var captureAngleObservation: NSKeyValueObservation?
  private var interruptionObserver: NSObjectProtocol?
  private var runtimeErrorObserver: NSObjectProtocol?
  private var orientationObserver: NSObjectProtocol?
  private var didBeginDeviceOrientation = false

  var facing: String {
    stateLock.lock()
    defer { stateLock.unlock() }
    return currentFacing
  }

  var isRecordingTrace: Bool { traceRecorder != nil }

  init(
    device: Enrollment,
    sessionId: String,
    connectionEpoch: Int,
    cameraId: String,
    initialFacing: String,
    recordTrace: Bool,
    previewLayer: AVCaptureVideoPreviewLayer,
    initialDisplayRotationDeg: Int,
    callbacks: Callbacks
  ) {
    let normalized = initialFacing == "user" ? "user" : "environment"
    self.device = device
    self.sessionId = sessionId
    self.connectionEpoch = connectionEpoch
    self.cameraId = cameraId
    self.currentFacing = normalized
    self.displayRotationDeg = initialDisplayRotationDeg
    self.previewLayer = previewLayer
    self.callbacks = callbacks
    self.traceRecorder = recordTrace ? (try? CameraTraceRecorder.create()) : nil
    super.init()
  }

  deinit {
    VoicePeerVideoBridge.shared.detachCamera(token: videoSessionToken)
    motionManager.stopDeviceMotionUpdates()
    let obs1 = interruptionObserver
    let obs2 = runtimeErrorObserver
    let obs3 = orientationObserver
    let kvo1 = previewAngleObservation
    let kvo2 = captureAngleObservation
    let loc = locationManager
    let endOrient = didBeginDeviceOrientation
    let cleanup = {
      kvo1?.invalidate()
      kvo2?.invalidate()
      if let obs1 { NotificationCenter.default.removeObserver(obs1) }
      if let obs2 { NotificationCenter.default.removeObserver(obs2) }
      if let obs3 { NotificationCenter.default.removeObserver(obs3) }
      loc?.stopUpdatingLocation()
      loc?.delegate = nil
      if endOrient { UIDevice.current.endGeneratingDeviceOrientationNotifications() }
    }
    if Thread.isMainThread {
      cleanup()
    } else {
      DispatchQueue.main.async(execute: cleanup)
    }
  }

  func start(onReady: @escaping @MainActor () -> Void) {
    startSensorsAndObservers()
    sessionQueue.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      do {
        try self.configureSession(requestedFacing: self.facing)
        guard !self.isClosed() else { return }
        self.captureSession.startRunning()
        self.stateLock.withLock {
          guard !self.closed && !self.terminalCallbackSent else { return }
          VoicePeerVideoBridge.shared.attachCamera(token: self.videoSessionToken)
        }
        DispatchQueue.main.async {
          if !self.isClosed() { onReady() }
        }
      } catch {
        if !self.captureSession.isRunning {
          self.stateLock.withLock {
            VoicePeerVideoBridge.shared.detachCamera(token: self.videoSessionToken)
          }
        }
        let message = (error as? DeviceError)?.message ?? error.localizedDescription
        DispatchQueue.main.async {
          self.callbacks.onError("Unable to open camera: \(message)")
        }
      }
    }
  }

  func switchFacing(
    _ nextFacing: String,
    completion: (@MainActor (Result<String, Error>) -> Void)? = nil
  ) {
    let normalized = nextFacing == "user" ? "user" : "environment"
    stateLock.lock()
    if closed {
      stateLock.unlock()
      if let completion {
        DispatchQueue.main.async { completion(.failure(DeviceError("Camera is closed", "CANCELLED"))) }
      }
      return
    }
    if cameraPausedForBurst {
      desiredFacingDuringBurst = normalized
      if let completion { pendingSwitchCompletions.append(completion) }
      let burstToCancel = normalized == "user" ? activeBurst : nil
      pendingUpload = nil
      stateLock.unlock()
      burstToCancel?.cancel()
      return
    }
    if currentFacing == normalized {
      let active = currentFacing
      stateLock.unlock()
      if let completion { DispatchQueue.main.async { completion(.success(active)) } }
      return
    }
    pendingUpload = nil
    bindGeneration += 1
    let retired = bindGeneration
    stateLock.unlock()
    callbacks.onSourceChanged?(retired)

    sessionQueue.async { [weak self] in
      guard let self else {
        if let completion {
          DispatchQueue.main.async { completion(.failure(DeviceError("Camera is closed", "CANCELLED"))) }
        }
        return
      }
      enum SwitchAction {
        case closed
        case deferred(GeospatialBurstLocalizer?)
        case configure
      }
      let action = self.stateLock.withLock { () -> SwitchAction in
        if self.closed || self.terminalCallbackSent {
          return .closed
        }
        if self.cameraPausedForBurst {
          self.desiredFacingDuringBurst = normalized
          if let completion { self.pendingSwitchCompletions.append(completion) }
          self.pendingUpload = nil
          return .deferred(normalized == "user" ? self.activeBurst : nil)
        }
        return .configure
      }
      switch action {
      case .closed:
        if let completion {
          DispatchQueue.main.async { completion(.failure(DeviceError("Camera is closed", "CANCELLED"))) }
        }
        return
      case .deferred(let burstToCancel):
        burstToCancel?.cancel()
        return
      case .configure:
        break
      }
      do {
        try self.configureSession(requestedFacing: normalized)
        guard !self.isClosed() else { return }
        if !self.captureSession.isRunning {
          self.captureSession.startRunning()
        }
        let resolvedFacing = self.facing
        if let completion {
          DispatchQueue.main.async { completion(.success(resolvedFacing)) }
        }
      } catch {
        if !self.captureSession.isRunning {
          self.stateLock.withLock {
            VoicePeerVideoBridge.shared.detachCamera(token: self.videoSessionToken)
          }
        }
        let message = (error as? DeviceError)?.message ?? error.localizedDescription
        if let completion {
          DispatchQueue.main.async { completion(.failure(error)) }
        }
        DispatchQueue.main.async {
          self.callbacks.onError("Unable to switch camera: \(message)")
        }
      }
    }
  }

  func updateDisplayRotation(_ rotationDeg: Int) {
    stateLock.lock()
    displayRotationDeg = rotationDeg
    stateLock.unlock()
  }

  func stop(notifyServer: Bool) -> String? {
    stateLock.lock()
    if closed {
      stateLock.unlock()
      return nil
    }
    closed = true
    bindGeneration += 1
    pendingUpload = nil
    let burstToCancel = activeBurst
    let identityToCancel = identityTasks.values
    let pendingSwitches = pendingSwitchCompletions
    activeBurst = nil
    identityTasks.removeAll()
    pendingSwitchCompletions.removeAll()
    desiredFacingDuringBurst = nil
    VoicePeerVideoBridge.shared.detachCamera(token: videoSessionToken)
    stateLock.unlock()

    burstToCancel?.cancel()
    for task in identityToCancel { task.cancel() }
    if !pendingSwitches.isEmpty {
      DispatchQueue.main.async {
        let err = DeviceError("Camera is closed", "CANCELLED")
        for cb in pendingSwitches { cb(.failure(err)) }
      }
    }

    stopSensorsAndObservers()

    sessionQueue.async { [captureSession, videoOutput] in
      videoOutput.setSampleBufferDelegate(nil, queue: nil)
      if captureSession.isRunning {
        captureSession.stopRunning()
      }
    }

    let tracePath = traceRecorder?.closeAndGetPath()
    if notifyServer {
      Task.detached(priority: .utility) { [device, sessionId, connectionEpoch, cameraId] in
        await Self.sendCameraControl(
          device: device,
          sessionId: sessionId,
          connectionEpoch: connectionEpoch,
          cameraId: cameraId
        )
      }
    }
    return tracePath
  }

  private func isClosed() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return closed
  }

  private func isCurrentGeneration(_ generation: Int64) -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return !closed && !terminalCallbackSent && generation == bindGeneration
  }

  private func configureSession(requestedFacing: String) throws {
    let (captureDevice, resolvedFacing) = try selectCamera(preferredFacing: requestedFacing)

    // 1. Detach delegate and bump generation BEFORE reconfiguring so in-flight samples from the
    //    previous lens can never be tagged with the new facing.
    videoOutput.setSampleBufferDelegate(nil, queue: nil)
    activeForwarder = nil
    stateLock.lock()
    bindGeneration += 1
    let gen = bindGeneration
    pendingUpload = nil
    lastVideoMonotonicMs = 0
    lastFaceCountMonotonicMs = 0
    stateLock.unlock()
    callbacks.onSourceChanged?(gen)

    // 2. Reconfigure inputs, device-supported preset, output, and initial capture rotation +
    //    unmirrored orientation atomically before any new samples can flow.
    captureSession.beginConfiguration()
    var committed = false
    defer {
      if !committed {
        captureSession.commitConfiguration()
        videoOutput.setSampleBufferDelegate(nil, queue: nil)
        activeForwarder = nil
      }
    }

    for input in captureSession.inputs {
      captureSession.removeInput(input)
    }

    let preferredPresets: [AVCaptureSession.Preset] = [.vga640x480, .medium, .hd1280x720, .high]
    if let preset = preferredPresets.first(where: {
      captureDevice.supportsSessionPreset($0) && captureSession.canSetSessionPreset($0)
    }) {
      captureSession.sessionPreset = preset
    }

    let input = try AVCaptureDeviceInput(device: captureDevice)
    guard captureSession.canAddInput(input) else {
      throw DeviceError("Camera input unavailable")
    }
    captureSession.addInput(input)

    if !captureSession.outputs.contains(videoOutput) {
      videoOutput.alwaysDiscardsLateVideoFrames = true
      videoOutput.videoSettings = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
      ]
      guard captureSession.canAddOutput(videoOutput) else {
        throw DeviceError("Camera output unavailable")
      }
      captureSession.addOutput(videoOutput)
    }

    let initialCoordinator = AVCaptureDevice.RotationCoordinator(
      device: captureDevice,
      previewLayer: nil
    )
    applyCaptureRotation(initialCoordinator.videoRotationAngleForHorizonLevelCapture)
    captureSession.commitConfiguration()
    committed = true

    // 3. Drain any already-queued samples from the previous lens and reset the filter cleanly
    //    before attaching the new per-bind forwarder. (sampleQueue never syncs to sessionQueue.)
    sampleQueue.sync {
      self.stateLock.withLock { self.frameFilter.reset() }
    }

    guard !isClosed() else { return }

    stateLock.lock()
    currentFacing = resolvedFacing
    stateLock.unlock()

    let forwarder = SampleForwarder(session: self, boundFacing: resolvedFacing, generation: gen)
    activeForwarder = forwarder
    videoOutput.setSampleBufferDelegate(forwarder, queue: sampleQueue)

    DispatchQueue.main.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      self.previewLayer?.session = self.captureSession
      self.installRotationCoordinator(device: captureDevice)
    }
  }

  @MainActor
  private func installRotationCoordinator(device captureDevice: AVCaptureDevice) {
    previewAngleObservation?.invalidate()
    captureAngleObservation?.invalidate()
    previewAngleObservation = nil
    captureAngleObservation = nil

    let coordinator = AVCaptureDevice.RotationCoordinator(
      device: captureDevice,
      previewLayer: previewLayer
    )
    rotationCoordinator = coordinator

    applyPreviewRotation(coordinator.videoRotationAngleForHorizonLevelPreview, to: previewLayer)
    let initialCaptureAngle = coordinator.videoRotationAngleForHorizonLevelCapture
    updateDisplayRotation(Self.currentPhysicalRotationDeg(fallback: displayRotationDeg))
    sessionQueue.async { [weak self] in
      self?.applyCaptureRotation(initialCaptureAngle)
    }

    previewAngleObservation = coordinator.observe(
      \.videoRotationAngleForHorizonLevelPreview,
      options: [.new]
    ) { [weak self] _, change in
      guard let angle = change.newValue else { return }
      Task { @MainActor [weak self] in
        guard let self else { return }
        self.applyPreviewRotation(angle, to: self.previewLayer)
      }
    }
    captureAngleObservation = coordinator.observe(
      \.videoRotationAngleForHorizonLevelCapture,
      options: [.new]
    ) { [weak self] _, change in
      guard let angle = change.newValue else { return }
      Task { @MainActor [weak self] in
        guard let self, !self.isClosed() else { return }
        self.updateDisplayRotation(Self.currentPhysicalRotationDeg(fallback: self.displayRotationDeg))
      }
      self?.sessionQueue.async { [weak self] in
        self?.applyCaptureRotation(angle)
      }
    }
  }

  @MainActor
  private func applyPreviewRotation(_ angle: CGFloat, to layer: AVCaptureVideoPreviewLayer?) {
    guard let connection = layer?.connection, connection.isVideoRotationAngleSupported(angle) else {
      return
    }
    connection.videoRotationAngle = angle
    callbacks.onPreviewRotated?()
  }

  private func applyCaptureRotation(_ angle: CGFloat) {
    guard let connection = videoOutput.connection(with: .video) else { return }
    if connection.isVideoRotationAngleSupported(angle) {
      connection.videoRotationAngle = angle
    }
    if connection.isVideoMirroringSupported {
      connection.automaticallyAdjustsVideoMirroring = false
      // Always deliver unmirrored buffers so front-camera roll matches CameraPoseMath.
      connection.isVideoMirrored = false
    }
  }

  private func selectCamera(preferredFacing: String) throws -> (AVCaptureDevice, String) {
    let preferredPosition: AVCaptureDevice.Position = preferredFacing == "user" ? .front : .back
    let alternatePosition: AVCaptureDevice.Position = preferredPosition == .front ? .back : .front

    if let primary = findCamera(position: preferredPosition) {
      return (primary, preferredPosition == .front ? "user" : "environment")
    }
    if let fallback = findCamera(position: alternatePosition) {
      return (fallback, alternatePosition == .front ? "user" : "environment")
    }
    throw DeviceError("No camera available on this device")
  }

  private func findCamera(position: AVCaptureDevice.Position) -> AVCaptureDevice? {
    // Prefer standard wide-angle camera, falling back to ultra-wide (Center Stage on iPad Mini 8).
    let discovery = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.builtInWideAngleCamera, .builtInUltraWideCamera],
      mediaType: .video,
      position: position
    )
    return discovery.devices.first
  }

  private func startSensorsAndObservers() {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      NotificationCenter.default.addObserver(self, selector: #selector(self.refreshCallLocation),
        name: CallLocality.changed, object: nil)
      self.refreshCallLocation()
      if self.locationManager == nil { self.startCoreMotion(allowTrueNorth: false) }

      UIDevice.current.beginGeneratingDeviceOrientationNotifications()
      self.didBeginDeviceOrientation = true
      self.updateDisplayRotation(Self.currentPhysicalRotationDeg(fallback: self.displayRotationDeg))

      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: AVCaptureSession.wasInterruptedNotification,
        object: self.captureSession,
        queue: .main
      ) { [weak self] _ in
        guard let self, !self.isCameraInterruptionSuppressed() else { return }
        self.callbacks.onStoppedByServer("camera_interrupted")
      }
      self.runtimeErrorObserver = NotificationCenter.default.addObserver(
        forName: AVCaptureSession.runtimeErrorNotification,
        object: self.captureSession,
        queue: .main
      ) { [weak self] note in
        guard let self, !self.isCameraInterruptionSuppressed() else { return }
        let err = note.userInfo?[AVCaptureSessionErrorKey] as? NSError
        self.callbacks.onError(err?.localizedDescription ?? "Camera session error")
      }
      self.orientationObserver = NotificationCenter.default.addObserver(
        forName: UIDevice.orientationDidChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor [weak self] in
          guard let self, !self.isClosed() else { return }
          self.updateDisplayRotation(Self.currentPhysicalRotationDeg(fallback: self.displayRotationDeg))
        }
      }
    }
  }

  private func startCoreMotion(allowTrueNorth: Bool) {
    guard motionManager.isDeviceMotionAvailable else { return }
    let available = CMMotionManager.availableAttitudeReferenceFrames()
    var chain: [(CMAttitudeReferenceFrame, Bool)] = []
    if allowTrueNorth && available.contains(.xTrueNorthZVertical) {
      chain.append((.xTrueNorthZVertical, true))
    }
    if available.contains(.xMagneticNorthZVertical) {
      chain.append((.xMagneticNorthZVertical, true))
    }
    if available.contains(.xArbitraryCorrectedZVertical) {
      chain.append((.xArbitraryCorrectedZVertical, false))
    }
    if available.contains(.xArbitraryZVertical) {
      chain.append((.xArbitraryZVertical, false))
    }
    guard !chain.isEmpty else { return }

    sensorLock.lock()
    motionReferenceChain = chain
    motionChainIndex = 0
    sensorLock.unlock()

    startMotionUpdatesAtCurrentIndex()
  }

  private func startMotionUpdatesAtCurrentIndex() {
    guard !isClosed() else { return }
    sensorLock.lock()
    guard motionChainIndex < motionReferenceChain.count else {
      sensorLock.unlock()
      return
    }
    let (frame, isNorthRef) = motionReferenceChain[motionChainIndex]
    let currentIndex = motionChainIndex
    northReferencedMotion = isNorthRef
    sensorLock.unlock()

    motionManager.deviceMotionUpdateInterval = 1.0 / 30.0
    motionManager.startDeviceMotionUpdates(using: frame, to: motionQueue) { [weak self] motion, error in
      guard let self, !self.isClosed() else { return }
      if error != nil {
        // Step down the attitude reference chain (e.g., TrueNorth -> MagneticNorth -> Arbitrary)
        // instead of silently dropping IMU/gyro samples for the session.
        self.motionManager.stopDeviceMotionUpdates()
        self.sensorLock.lock()
        let canAdvance = self.motionChainIndex == currentIndex
          && (currentIndex + 1) < self.motionReferenceChain.count
        if canAdvance {
          self.motionChainIndex = currentIndex + 1
        }
        self.sensorLock.unlock()
        if canAdvance {
          self.startMotionUpdatesAtCurrentIndex()
        }
        return
      }
      guard let motion else { return }
      let rm = motion.attitude.rotationMatrix
      let mat = CameraPoseMath.RotationMatrix3x3(
        m11: rm.m11, m12: rm.m12, m13: rm.m13,
        m21: rm.m21, m22: rm.m22, m23: rm.m23,
        m31: rm.m31, m32: rm.m32, m33: rm.m33
      )
      let vel = CameraPoseMath.angularVelocityDegPerSec(
        wx: motion.rotationRate.x,
        wy: motion.rotationRate.y,
        wz: motion.rotationRate.z
      )
      self.sensorLock.lock()
      self.lastMotionMatrix = mat
      self.lastGravity = (motion.gravity.x, motion.gravity.y, motion.gravity.z)
      if !self.hasGyro || vel > self.peakAngularVelDegPerSec {
        self.peakAngularVelDegPerSec = vel
      }
      self.hasGyro = true
      self.sensorLock.unlock()
    }
  }

  private static func isLocationAuthorized(_ status: CLAuthorizationStatus) -> Bool {
    status == .authorizedWhenInUse || status == .authorizedAlways
  }

  @MainActor
  func setPermissionPromptActive(_ active: Bool) {
    if active {
      stateLock.withLock { suppressInterruptionDepth += 1 }
    } else {
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.stateLock.withLock {
          self.suppressInterruptionDepth = max(0, self.suppressInterruptionDepth - 1)
        }
      }
    }
  }

  @MainActor
  func refreshLocationAccuracy() {
    guard !isClosed(), let manager = locationManager else { return }
    let authorized = Self.isLocationAuthorized(manager.authorizationStatus)
    let fullAccuracy = authorized && manager.accuracyAuthorization == .fullAccuracy
    sensorLock.withLock {
      if !authorized { lastLocation = nil }
      hasFullLocationAccuracy = fullAccuracy
    }
  }

  @MainActor @objc private func refreshCallLocation() {
    guard !isClosed() else { return }
    let allowed = CallLocality.sharingEnabled
      && Self.isLocationAuthorized(CLLocationManager().authorizationStatus)
    guard allowed != (locationManager != nil) else { return }

    motionManager.stopDeviceMotionUpdates()
    startCoreMotion(allowTrueNorth: allowed)
    if allowed {
      startForegroundLocation()
      return
    }

    locationManager?.stopUpdatingLocation()
    locationManager?.delegate = nil
    locationManager = nil
    sensorLock.withLock {
      lastLocation = nil
      hasFullLocationAccuracy = false
    }
    let generation = stateLock.withLock {
      locationGeneration += 1
      frameFilter = CameraFrameFilter<FramePayload>()
      activeBurst?.cancel()
      activeBurst = nil
      geospatialPolicy.clearLock()
      locationUpload?.cancel()
      pendingUpload = nil
      return locationGeneration
    }
    Task.detached { [device, sessionId, connectionEpoch, cameraId] in
      await Self.sendCameraControl(device: device, sessionId: sessionId,
        connectionEpoch: connectionEpoch, cameraId: cameraId, revokedGeneration: generation)
    }
  }

  @MainActor
  private func startForegroundLocation() {
    let manager = CLLocationManager()
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyBest
    manager.distanceFilter = 1.0
    let authorized = Self.isLocationAuthorized(manager.authorizationStatus)
    let fullAccuracy = authorized && manager.accuracyAuthorization == .fullAccuracy
    let allowCachedFix = stateLock.withLock { locationGeneration == 0 }
    sensorLock.lock()
    hasFullLocationAccuracy = fullAccuracy
    if authorized, allowCachedFix,
      let cached = manager.location,
      cached.horizontalAccuracy >= 0,
      abs(cached.timestamp.timeIntervalSinceNow) <= Self.maxCachedLocationAgeSec
    {
      lastLocation = cached
    } else if !authorized {
      lastLocation = nil
    }
    sensorLock.unlock()
    manager.startUpdatingLocation()
    locationManager = manager
  }

  private func stopSensorsAndObservers() {
    motionManager.stopDeviceMotionUpdates()
    sensorLock.lock()
    lastMotionMatrix = nil
    lastGravity = nil
    lastLocation = nil
    hasGyro = false
    peakAngularVelDegPerSec = 0
    hasFullLocationAccuracy = false
    sensorLock.unlock()

    let teardown = {
      NotificationCenter.default.removeObserver(self)
      self.previewAngleObservation?.invalidate()
      self.captureAngleObservation?.invalidate()
      self.previewAngleObservation = nil
      self.captureAngleObservation = nil
      self.rotationCoordinator = nil
      if let obs = self.interruptionObserver {
        NotificationCenter.default.removeObserver(obs)
        self.interruptionObserver = nil
      }
      if let obs = self.runtimeErrorObserver {
        NotificationCenter.default.removeObserver(obs)
        self.runtimeErrorObserver = nil
      }
      if let obs = self.orientationObserver {
        NotificationCenter.default.removeObserver(obs)
        self.orientationObserver = nil
      }
      self.locationManager?.stopUpdatingLocation()
      self.locationManager?.delegate = nil
      self.locationManager = nil
      if self.didBeginDeviceOrientation {
        self.didBeginDeviceOrientation = false
        UIDevice.current.endGeneratingDeviceOrientationNotifications()
      }
    }
    if Thread.isMainThread {
      teardown()
    } else {
      // Strong capture guarantees cleanup runs even if the caller immediately drops `self`.
      DispatchQueue.main.async(execute: teardown)
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard manager === locationManager, !isClosed() else { return }
    let authorized = Self.isLocationAuthorized(manager.authorizationStatus)
    let full = authorized && manager.accuracyAuthorization == .fullAccuracy
    sensorLock.lock()
    hasFullLocationAccuracy = full
    if !authorized {
      lastLocation = nil
    } else if let fix = locations.last, fix.horizontalAccuracy >= 0 {
      lastLocation = fix
    }
    sensorLock.unlock()
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard manager === locationManager, !isClosed() else { return }
    let authorized = Self.isLocationAuthorized(manager.authorizationStatus)
    let full = authorized && manager.accuracyAuthorization == .fullAccuracy
    sensorLock.lock()
    hasFullLocationAccuracy = full
    if !authorized {
      lastLocation = nil
    }
    sensorLock.unlock()
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    // Location is optional; never disrupt live camera capture.
  }

  private func isCameraInterruptionSuppressed() -> Bool {
    stateLock.withLock { cameraPausedForBurst || suppressInterruptionDepth > 0 }
  }

  private func currentImuHeading(facing activeFacing: String) -> Double? {
    let dispRot = stateLock.withLock { displayRotationDeg }
    let (mat, northRef) = sensorLock.withLock { (lastMotionMatrix, northReferencedMotion) }
    guard let mat, northRef else { return nil }
    return CameraPoseMath.fromCoreMotionMatrix(
      mat,
      displayRotationDeg: dispRot,
      facing: activeFacing,
      northReferenced: true
    )?.headingDeg
  }

  private func maybeStartGeospatialBurst(nowMs: Int64, generation: Int) {
    guard GeospatialBurstLocalizer.isConfigured else { return }
    let (loc, fullAccuracy) = sensorLock.withLock { (lastLocation, hasFullLocationAccuracy) }
    guard let loc, loc.horizontalAccuracy >= 0 else { return }
    let gpsAgeMs = Int64(max(0.0, -loc.timestamp.timeIntervalSinceNow * 1000.0))
    guard geospatialPolicy.shouldStartBurst(
      facing: facing,
      arCoreConfigured: true,
      fineLocationGranted: fullAccuracy,
      gpsLat: loc.coordinate.latitude,
      gpsLon: loc.coordinate.longitude,
      gpsAccuracyM: loc.horizontalAccuracy,
      gpsAgeMs: gpsAgeMs,
      nowMs: nowMs
    ) else { return }
    guard geospatialPolicy.tryBeginBurst() else { return }

    let gpsLat = loc.coordinate.latitude
    let gpsLon = loc.coordinate.longitude
    sessionQueue.async { [weak self] in
      guard let self else { return }
      let burst = GeospatialBurstLocalizer()
      let shouldRun = self.stateLock.withLock { () -> Bool in
        if self.closed || self.terminalCallbackSent || generation != self.locationGeneration
          || self.currentFacing != "environment"
          || self.cameraPausedForBurst
        {
          return false
        }
        self.cameraPausedForBurst = true
        self.suppressInterruptionDepth += 1
        self.desiredFacingDuringBurst = nil
        self.activeBurst = burst
        self.bindGeneration += 1
        VoicePeerVideoBridge.shared.detachCamera(token: self.videoSessionToken)
        return true
      }
      guard shouldRun else {
        self.geospatialPolicy.recordBurstCancelled()
        return
      }
      self.callbacks.onSourceChanged?(self.stateLock.withLock { self.bindGeneration })

      // Pause AVFoundation completely before starting ARSession so both never contend for the lens.
      self.videoOutput.setSampleBufferDelegate(nil, queue: nil)
      self.activeForwarder = nil
      if self.captureSession.isRunning {
        self.captureSession.stopRunning()
      }

      burst.runBurst(
        imuHeadingProvider: { [weak self] in
          self?.currentImuHeading(facing: "environment")
        },
        gpsLatAtStart: gpsLat,
        gpsLonAtStart: gpsLon
      ) { [weak self] outcome in
        guard let self else { return }
        self.stateLock.withLock {
          let current = self.activeBurst === burst && !self.closed
          if current { self.activeBurst = nil }
          if !current || outcome.cancelled {
            self.geospatialPolicy.recordBurstCancelled()
          } else if let vpsLock = outcome.lock {
            self.geospatialPolicy.recordBurstSucceeded(vpsLock)
          } else {
            let finishMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
            self.geospatialPolicy.recordBurstFailed(permanent: outcome.permanentFailure, nowMs: finishMs)
          }
        }

        self.sessionQueue.async { [weak self] in
          guard let self else { return }
          let releaseSuppressionOnMain = { [weak self] in
            DispatchQueue.main.async {
              guard let self else { return }
              self.stateLock.withLock {
                self.suppressInterruptionDepth = max(0, self.suppressInterruptionDepth - 1)
              }
            }
          }

          let (isSessionClosed, initialTarget) = self.stateLock.withLock { () -> (Bool, String) in
            let desired = self.desiredFacingDuringBurst ?? self.currentFacing
            self.desiredFacingDuringBurst = nil
            return (self.closed || self.terminalCallbackSent, desired)
          }
          if isSessionClosed {
            let switchCompletions = self.stateLock.withLock {
              () -> [@MainActor (Result<String, Error>) -> Void] in
              self.cameraPausedForBurst = false
              let completions = self.pendingSwitchCompletions
              self.pendingSwitchCompletions.removeAll()
              return completions
            }
            releaseSuppressionOnMain()
            if !switchCompletions.isEmpty {
              DispatchQueue.main.async {
                let err = DeviceError("Camera is closed", "CANCELLED")
                for cb in switchCompletions { cb(.failure(err)) }
              }
            }
            return
          }

          do {
            var targetFacing = initialTarget
            try self.configureSession(requestedFacing: targetFacing)
            guard !self.isClosed() else {
              self.stateLock.withLock { self.cameraPausedForBurst = false }
              releaseSuppressionOnMain()
              return
            }
            self.captureSession.startRunning()

            // Re-check once in case `switchFacing` arrived while `configureSession`/`startRunning`
            // was still executing with `cameraPausedForBurst == true`.
            while !self.isClosed() {
              let lateDesired = self.stateLock.withLock { () -> String? in
                guard let next = self.desiredFacingDuringBurst, next != targetFacing else {
                  self.desiredFacingDuringBurst = nil
                  return nil
                }
                self.desiredFacingDuringBurst = nil
                return next
              }
              guard let lateDesired else { break }
              targetFacing = lateDesired
              try self.configureSession(requestedFacing: targetFacing)
              guard !self.isClosed() else { break }
              if !self.captureSession.isRunning {
                self.captureSession.startRunning()
              }
            }

            let (closedDuringResume, switchCompletions) = self.stateLock.withLock {
              () -> (Bool, [@MainActor (Result<String, Error>) -> Void]) in
              self.cameraPausedForBurst = false
              self.desiredFacingDuringBurst = nil
              let completions = self.pendingSwitchCompletions
              self.pendingSwitchCompletions.removeAll()
              let isClosedNow = self.closed || self.terminalCallbackSent
              if !isClosedNow {
                VoicePeerVideoBridge.shared.attachCamera(token: self.videoSessionToken)
              }
              return (isClosedNow, completions)
            }
            releaseSuppressionOnMain()
            if closedDuringResume {
              if !switchCompletions.isEmpty {
                DispatchQueue.main.async {
                  let err = DeviceError("Camera is closed", "CANCELLED")
                  for cb in switchCompletions { cb(.failure(err)) }
                }
              }
            } else if !switchCompletions.isEmpty {
              let resolved = self.facing
              DispatchQueue.main.async {
                for cb in switchCompletions { cb(.success(resolved)) }
              }
            }
          } catch {
            let switchCompletions = self.stateLock.withLock {
              () -> [@MainActor (Result<String, Error>) -> Void] in
              self.cameraPausedForBurst = false
              self.desiredFacingDuringBurst = nil
              let completions = self.pendingSwitchCompletions
              self.pendingSwitchCompletions.removeAll()
              return completions
            }
            releaseSuppressionOnMain()
            let message = (error as? DeviceError)?.message ?? error.localizedDescription
            DispatchQueue.main.async {
              for cb in switchCompletions { cb(.failure(error)) }
              self.callbacks.onError("Unable to resume camera: \(message)")
            }
          }
        }
      }
    }
  }

  private func handleSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    connection: AVCaptureConnection,
    boundFacing: String,
    generation: Int64
  ) {
    // Defense-in-depth: confirm the sample's hardware port position matches `boundFacing`.
    if let sourcePos = connection.inputPorts.first?.sourceDevicePosition, sourcePos != .unspecified {
      let expectedPos: AVCaptureDevice.Position = boundFacing == "user" ? .front : .back
      if sourcePos != expectedPos { return }
    }

    let nowMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
    let videoBridgeReady = VoicePeerVideoBridge.shared.isAcceptingFrames

    stateLock.lock()
    if closed || terminalCallbackSent || generation != bindGeneration {
      stateLock.unlock()
      return
    }
    if firstFrameMonotonicMs < 0 { firstFrameMonotonicMs = nowMs }
    let atMs = max(Int64(0), nowMs - firstFrameMonotonicMs)
    let dispRot = displayRotationDeg

    let runVideo =
      videoBridgeReady
      && (lastVideoMonotonicMs == 0 || nowMs - lastVideoMonotonicMs >= Self.videoFrameIntervalMs)
    if runVideo {
      lastVideoMonotonicMs = nowMs
    }

    let runFaceCount =
      callbacks.onIdentityHint != nil
      && !faceCountInFlight
      && (lastFaceCountMonotonicMs == 0
        || nowMs - lastFaceCountMonotonicMs >= Self.faceLocalizationIntervalMs)
    if runFaceCount {
      faceCountInFlight = true
      lastFaceCountMonotonicMs = nowMs
    }

    let runScene =
      lastSampleMonotonicMs == 0 || nowMs - lastSampleMonotonicMs >= Self.minFrameIntervalMs
    if runScene {
      lastSampleMonotonicMs = nowMs
    }
    let keepaliveDue =
      runScene
      && lastUploadEnqueuedMs >= 0
      && (nowMs - lastUploadEnqueuedMs) >= Self.keepaliveIntervalMs
    stateLock.unlock()

    if !runVideo && !runFaceCount && !runScene { return }
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
      if runFaceCount {
        stateLock.lock()
        faceCountInFlight = false
        stateLock.unlock()
      }
      return
    }

    if runVideo {
      let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
      let timeStampNs: Int64
      if pts.isValid && pts.isNumeric {
        timeStampNs = CMTimeConvertScale(pts, timescale: 1_000_000_000, method: .default).value
      } else {
        timeStampNs = Int64(ProcessInfo.processInfo.systemUptime * 1_000_000_000.0)
      }
      VoicePeerVideoBridge.shared.pushFrame(
        pixelBuffer: pixelBuffer,
        rotation: ._0,
        timeStampNs: timeStampNs
      )
    }

    if runFaceCount {
      let capturedAtMs = Self.captureEpochMs(sampleBuffer)
      let source = OwnerTrackProjection.Source(
        width: CVPixelBufferGetWidth(pixelBuffer),
        height: CVPixelBufferGetHeight(pixelBuffer),
        rotationDeg: Double(connection.videoRotationAngle)
      )
      faceCountQueue.async { [weak self] in
        guard let self else { return }
        defer {
          self.stateLock.lock()
          self.faceCountInFlight = false
          self.stateLock.unlock()
        }
        guard self.isCurrentGeneration(generation) else { return }
        autoreleasepool {
          self.localizeFaces(
            in: pixelBuffer,
            source: source,
            atMs: atMs,
            capturedAtMs: capturedAtMs,
            generation: generation
          )
        }
      }
    }

    if !runScene { return }

    let (version, filter) = stateLock.withLock { (locationGeneration, frameFilter) }
    let pose = capturePoseSnapshot(
      facing: boundFacing,
      displayRotationDeg: dispRot,
      resetGyroPeak: true
    )
    let motionStable = CameraFrameFilter<FramePayload>.isMotionStable(pose.angularVelDegPerSec)

    // Fast path: skip luma/JPEG work when a motion-blurred frame would be dropped anyway.
    if traceRecorder == nil && !keepaliveDue && !motionStable {
      return
    }

    guard let luma = extractLuma(from: pixelBuffer) else { return }

    // Lazily encode JPEG at most once per frame: only when tracing, keeping alive, or when the
    // filter actually accepts the frame against the post-window-close `lastKept`.
    var encodedCache: EncodedFrame?
    var encodeAttempted = false
    let ensureEncoded: () -> EncodedFrame? = {
      if !encodeAttempted {
        encodeAttempted = true
        encodedCache = self.encodeJpeg(from: pixelBuffer)
      }
      return encodedCache
    }

    if let traceRecorder, let encoded = ensureEncoded() {
      stateLock.withLock {
        guard version == locationGeneration else { return }
        traceRecorder.record(
          atMs: atMs,
          jpeg: encoded.jpeg,
          poseTrackJsonLine: CameraPoseMath.toPoseTrackJsonLine(atMs: atMs, pose: pose)
        )
      }
    }

    let kept = filter.offer(
      luma: luma,
      atMs: atMs,
      angularVelDegPerSec: pose.angularVelDegPerSec
    ) {
      guard let encoded = ensureEncoded() else { return nil }
      return FramePayload(
        jpeg: encoded.jpeg,
        width: encoded.width,
        height: encoded.height,
        pose: pose
      )
    }

    let keepalivePayload: FramePayload?
    if kept == nil && keepaliveDue, let encoded = ensureEncoded() {
      keepalivePayload = FramePayload(
        jpeg: encoded.jpeg,
        width: encoded.width,
        height: encoded.height,
        pose: pose
      )
    } else {
      keepalivePayload = nil
    }

    stateLock.lock()
    if closed || terminalCallbackSent || generation != bindGeneration || version != locationGeneration {
      stateLock.unlock()
      return
    }
    let upload: PendingUpload?
    if let kept {
      upload = PendingUpload(locationGeneration: version, atMs: kept.atMs, payload: kept.payload, luma: kept.luma)
    } else if let keepalivePayload {
      upload = PendingUpload(locationGeneration: version, atMs: atMs, payload: keepalivePayload, luma: luma)
    } else {
      upload = nil
    }
    guard let upload else {
      stateLock.unlock()
      return
    }
    lastUploadEnqueuedMs = nowMs
    pendingUpload = upload
    let shouldStartDrain = !uploaderRunning
    if shouldStartDrain { uploaderRunning = true }
    stateLock.unlock()

    if shouldStartDrain {
      drainUploads()
    }
    if boundFacing == "environment" {
      maybeStartGeospatialBurst(nowMs: nowMs, generation: version)
    }
  }

  /// Runs on `faceCountQueue`. A busy detector skips frames rather than queueing them.
  private func localizeFaces(
    in pixelBuffer: CVPixelBuffer,
    source: OwnerTrackProjection.Source,
    atMs: Int64,
    capturedAtMs: Int64,
    generation: Int64
  ) {
    facePlan.begin(generation: generation)
    guard let hint = OwnerFaceCounter.detect(
      in: pixelBuffer,
      atMs: atMs,
      needsCrops: { facePlan.needsVerification($0, atMs: atMs) }
    ) else { return }
    if hint.faceCount == 0, !facePlan.shouldReportEmpty(atMs: atMs) { return }

    let next = stateLock.withLock { () -> Int64? in
      guard !closed, !terminalCallbackSent, generation == bindGeneration else { return nil }
      identitySequence += 1
      return identitySequence
    }
    guard let sequence = next else { return }
    let stamp = OwnerFaceCounter.FrameStamp(
      generation: generation, sequence: sequence, capturedAtMs: capturedAtMs
    )
    let frame = OwnerTrackGate.Frame(
      generation: generation, sequence: sequence, capturedAtMs: capturedAtMs, source: source
    )
    callbacks.onIdentityHint?(
      hint.toDictionary(cameraId: cameraId, frame: stamp), frame, hint.faceCount
    )
  }

  /// Camera timestamps use the host clock because this session has no audio input.
  private static func captureEpochMs(_ sampleBuffer: CMSampleBuffer) -> Int64 {
    let nowMs = Date().timeIntervalSince1970 * 1000.0
    let captured = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    guard captured.isValid, captured.isNumeric else { return Int64(nowMs) }
    let now = CMClockGetTime(CMClockGetHostTimeClock())
    let ageMs = CMTimeGetSeconds(CMTimeSubtract(now, captured)) * 1000.0
    return Int64(nowMs - max(0.0, ageMs))
  }

  private func dequeueNextUpload() -> PendingUpload? {
    stateLock.lock()
    defer { stateLock.unlock() }
    if closed || terminalCallbackSent {
      pendingUpload = nil
      uploaderRunning = false
      return nil
    }
    guard let next = pendingUpload else {
      uploaderRunning = false
      return nil
    }
    pendingUpload = nil
    return next
  }

  private func drainUploads() {
    Task.detached(priority: .userInitiated) { [weak self] in
      guard let self else { return }
      while let next = self.dequeueNextUpload() {
        let shouldContinue = await self.uploadFrame(next)
        if !shouldContinue {
          self.clearPendingUploaderState()
          break
        }
      }
    }
  }

  private func clearPendingUploaderState() {
    stateLock.withLock {
      pendingUpload = nil
      uploaderRunning = false
    }
  }

  private func capturePoseSnapshot(
    facing: String,
    displayRotationDeg: Int,
    resetGyroPeak: Bool
  ) -> CameraPoseMath.FramePoseSnapshot {
    sensorLock.lock()
    let mat = lastMotionMatrix
    let grav = lastGravity
    let northRef = northReferencedMotion
    var angularVel: Double?
    if hasGyro {
      angularVel = peakAngularVelDegPerSec
      if resetGyroPeak { peakAngularVelDegPerSec = 0 }
    }
    let loc = lastLocation
    sensorLock.unlock()

    var headingDeg: Double?
    var pitchDeg: Double?
    var rollDeg: Double?
    if let mat,
      let orient = CameraPoseMath.fromCoreMotionMatrix(
        mat,
        displayRotationDeg: displayRotationDeg,
        facing: facing,
        northReferenced: northRef
      )
    {
      headingDeg = orient.headingDeg
      pitchDeg = orient.pitchDeg
      rollDeg = orient.rollDeg
    } else if let grav,
      let orient = CameraPoseMath.fromGravity(
        gx: grav.0,
        gy: grav.1,
        gz: grav.2,
        displayRotationDeg: displayRotationDeg,
        facing: facing
      )
    {
      pitchDeg = orient.pitchDeg
      rollDeg = orient.rollDeg
    }

    var locFix: CameraPoseMath.LocationFix?
    if facing == "environment" {
      let nowMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
      let gpsLat = (loc != nil && loc!.horizontalAccuracy >= 0) ? loc!.coordinate.latitude : nil
      let gpsLon = (loc != nil && loc!.horizontalAccuracy >= 0) ? loc!.coordinate.longitude : nil
      if let fused = geospatialPolicy.fuse(
        liveImuHeadingDeg: headingDeg,
        liveGpsLat: gpsLat,
        liveGpsLon: gpsLon,
        nowMs: nowMs
      ) {
        headingDeg = fused.headingDeg
        locFix = fused.location
      }
    }
    if locFix == nil, let loc, loc.horizontalAccuracy >= 0 {
      let ageMs = Int64(max(0.0, -loc.timestamp.timeIntervalSinceNow * 1000.0))
      locFix = CameraPoseMath.LocationFix(
        latitude: loc.coordinate.latitude,
        longitude: loc.coordinate.longitude,
        accuracyM: loc.horizontalAccuracy,
        altitudeM: loc.verticalAccuracy >= 0 ? loc.altitude : nil,
        headingAccuracyDeg: nil,
        source: "gps",
        ageMs: ageMs
      )
    }

    return CameraPoseMath.FramePoseSnapshot(
      facing: facing,
      headingDeg: headingDeg,
      pitchDeg: pitchDeg,
      rollDeg: rollDeg,
      angularVelDegPerSec: angularVel,
      location: locFix
    )
  }

  private func extractLuma(
    from pixelBuffer: CVPixelBuffer
  ) -> CameraFrameFilter<FramePayload>.LumaPlane? {
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    guard CVPixelBufferIsPlanar(pixelBuffer),
      let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)
    else { return nil }

    let width = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
    let height = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
    let bytesPerRow = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
    let ptr = base.assumingMemoryBound(to: UInt8.self)

    return CameraFrameFilter<FramePayload>.downsampleLuma(
      yBytes: ptr,
      length: height * bytesPerRow,
      srcWidth: width,
      srcHeight: height,
      bytesPerRow: bytesPerRow,
      targetWidth: Self.lumaTargetWidth
    )
  }

  private func encodeJpeg(from pixelBuffer: CVPixelBuffer) -> EncodedFrame? {
    var image = CIImage(cvPixelBuffer: pixelBuffer)
    let extent = image.extent
    guard extent.width > 0, extent.height > 0 else { return nil }
    if extent.width > Self.jpegMaxWidth {
      let scale = Self.jpegMaxWidth / extent.width
      image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let options: [CIImageRepresentationOption: Any] = [
      kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: Self.jpegQuality
    ]
    guard let jpeg = ciContext.jpegRepresentation(of: image, colorSpace: colorSpace, options: options)
    else { return nil }
    let finalExtent = image.extent.integral
    return EncodedFrame(
      jpeg: jpeg,
      width: max(1, Int(finalExtent.width)),
      height: max(1, Int(finalExtent.height))
    )
  }

  private enum IdentityEndpoint: String {
    case profile = "owner-profile"
    case hint = "identity-hint"
  }

  private enum IdentityResponse {
    case data(Data)
    case denied
  }

  func loadOwnerProfile() async -> Data? {
    guard case .data(let data) = await performIdentityRequest(.profile) else { return nil }
    return data
  }

  func postIdentityHint(hintData: Data, revision: String?) async -> (accepted: Bool, denied: Bool) {
    guard hintData.count <= 4 * 1024 else { return (false, false) }
    switch await performIdentityRequest(.hint, body: hintData, revision: revision) {
    case .denied:
      return (false, true)
    case .data(let data):
      struct Receipt: Decodable { let delivered: Bool }
      return ((try? JSONDecoder().decode(Receipt.self, from: data))?.delivered == true, false)
    case nil:
      return (false, false)
    }
  }

  /// Profile reads and coarse hint posts are each single-flight and bound to this camera leg.
  private func performIdentityRequest(_ endpoint: IdentityEndpoint, body: Data? = nil, revision: String? = nil) async -> IdentityResponse? {
    let task: Task<IdentityResponse?, Never>? = stateLock.withLock {
      guard !closed, !terminalCallbackSent else { return nil }
      // A new matcher after revocation must never inherit an earlier profile read.
      guard identityTasks[endpoint] == nil else { return nil }
      let created = Task<IdentityResponse?, Never> { [device, sessionId, connectionEpoch, cameraId] in
        do {
          let encodedSession = try DeviceAPI.component(sessionId)
          var request = try device.request("/v1/sessions/\(encodedSession)/camera/\(endpoint.rawValue)")
          request.timeoutInterval = 8
          request.setValue(String(connectionEpoch), forHTTPHeaderField: "X-Connection-Epoch")
          request.setValue(cameraId, forHTTPHeaderField: "X-Camera-Id")
          switch endpoint {
          case .profile:
            request.httpMethod = "GET"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
          case .hint:
            if let revision {
              guard revision.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil else { return nil }
              request.setValue(revision, forHTTPHeaderField: "X-Owner-Revision")
            }
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
          }
          let (data, _) = try await DeviceAPI.perform(request)
          return Task.isCancelled ? nil : .data(data)
        } catch let error as DeviceError where error.code == "HTTP_401" || error.code == "HTTP_403" {
          return .denied
        } catch {
          return nil
        }
      }
      identityTasks[endpoint] = created
      return created
    }
    guard let task else { return nil }
    let data = await task.value
    return stateLock.withLock {
      guard !closed, !terminalCallbackSent else { return nil }
      if identityTasks[endpoint] == task { identityTasks[endpoint] = nil }
      return data
    }
  }

  private func uploadFrame(_ item: PendingUpload) async -> Bool {
    guard !isClosed() else { return false }
    do {
      let encodedSession = try DeviceAPI.component(sessionId)
      var request = try device.request("/v1/sessions/\(encodedSession)/camera")
      request.httpMethod = "POST"
      request.timeoutInterval = 5
      request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
      request.setValue(String(connectionEpoch), forHTTPHeaderField: "X-Connection-Epoch")
      request.setValue(cameraId, forHTTPHeaderField: "X-Camera-Id")
      request.setValue(String(item.locationGeneration), forHTTPHeaderField: "X-Location-Generation")
      request.setValue(String(item.atMs), forHTTPHeaderField: "X-Frame-At-Ms")
      request.setValue("\(item.payload.width)x\(item.payload.height)", forHTTPHeaderField: "X-Frame-Size")
      request.setValue("\(item.luma.width)x\(item.luma.height)", forHTTPHeaderField: "X-Luma-Size")
      if let poseHeader = CameraPoseMath.toPoseJsonString(item.payload.pose) {
        request.setValue(poseHeader, forHTTPHeaderField: "X-Camera-Pose")
      }
      var body = Data(capacity: item.luma.data.count + item.payload.jpeg.count)
      body.append(item.luma.data)
      body.append(item.payload.jpeg)
      request.httpBody = body

      let upload = stateLock.withLock { () -> Task<(Data, URLResponse), Error>? in
        guard item.locationGeneration == locationGeneration, !closed else { return nil }
        let task = Task { [request] in try await DeviceAPI.session.data(for: request) }
        if item.payload.pose.location != nil { locationUpload = task }
        return task
      }
      guard let upload else { return !isClosed() }
      defer { stateLock.withLock { locationUpload = nil } }
      let (_, response) = try await upload.value
      guard let http = response as? HTTPURLResponse else { return true }
      return handleUploadHttpStatus(http.statusCode)
    } catch {
      // Transient tailnet blips drop one frame; next sharp/keepalive frame uploads cleanly.
      return !isClosed()
    }
  }

  private func handleUploadHttpStatus(_ statusCode: Int) -> Bool {
    enum Action {
      case keepGoing
      case stopSilent
      case stopByServer
      case stopWithError
    }
    let action: Action = stateLock.withLock {
      if closed || terminalCallbackSent {
        return .stopSilent
      }
      if (200..<300).contains(statusCode) {
        consecutiveUploadRejections = 0
        return .keepGoing
      }
      if [401, 403, 404, 409].contains(statusCode) {
        terminalCallbackSent = true
        pendingUpload = nil
        VoicePeerVideoBridge.shared.detachCamera(token: videoSessionToken)
        return .stopByServer
      }
      consecutiveUploadRejections += 1
      if consecutiveUploadRejections >= Self.maxConsecutiveUploadRejections {
        terminalCallbackSent = true
        pendingUpload = nil
        VoicePeerVideoBridge.shared.detachCamera(token: videoSessionToken)
        return .stopWithError
      }
      return .keepGoing
    }
    switch action {
    case .keepGoing:
      return true
    case .stopSilent:
      return false
    case .stopByServer:
      DispatchQueue.main.async { [weak self] in
        self?.callbacks.onStoppedByServer("server_stopped")
      }
      return false
    case .stopWithError:
      DispatchQueue.main.async { [weak self] in
        self?.callbacks.onError("Camera upload rejected (HTTP \(statusCode))")
      }
      return false
    }
  }

  private static func sendCameraControl(
    device: Enrollment,
    sessionId: String,
    connectionEpoch: Int,
    cameraId: String,
    revokedGeneration: Int? = nil
  ) async {
    do {
      let encodedSession = try DeviceAPI.component(sessionId)
      var request = try device.request("/v1/sessions/\(encodedSession)/camera")
      request.httpMethod = revokedGeneration == nil ? "DELETE" : "PATCH"
      if let revokedGeneration {
        request.setValue(String(revokedGeneration), forHTTPHeaderField: "X-Location-Generation")
      }
      request.timeoutInterval = 5
      request.setValue(String(connectionEpoch), forHTTPHeaderField: "X-Connection-Epoch")
      request.setValue(cameraId, forHTTPHeaderField: "X-Camera-Id")
      _ = try await DeviceAPI.session.data(for: request)
    } catch {
      // Best-effort stop signal; daemon also closes camera on connection loss or timeout.
    }
  }

  /// Matches `videoRotationAngleForHorizonLevelCapture` (physical gravity orientation, independent
  /// of Rotation Lock). Falls back to `interfaceOrientation` when flat or unknown.
  @MainActor
  static func currentPhysicalRotationDeg(fallback: Int? = nil) -> Int {
    switch UIDevice.current.orientation {
    case .portrait: return 0
    case .landscapeLeft: return 90 // 90 deg CCW: top edge on left, bottom/home on right
    case .portraitUpsideDown: return 180
    case .landscapeRight: return 270 // 90 deg CW: top edge on right, bottom/home on left
    default:
      if let fallback { return fallback }
      let orientation = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .first { $0.activationState == .foregroundActive }?
        .interfaceOrientation
      switch orientation {
      case .landscapeRight: return 90
      case .portraitUpsideDown: return 180
      case .landscapeLeft: return 270
      default: return 0
      }
    }
  }
}
