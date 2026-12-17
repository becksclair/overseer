import AVFoundation
import CoreImage
import CoreLocation
import CoreMotion
import Foundation
import UIKit

/// Owns iPadOS `AVCaptureSession` (~4 fps, front Center Stage / rear wide — no LiDAR/TrueDepth),
/// `CMMotionManager` attitude/gravity/gyroscope, optional foreground `CLLocationManager`,
/// on-device `CameraFrameFilter`, optional local dev trace recording, and single-flight uploads to
/// `/v1/sessions/:id/camera` with `X-Camera-Pose`.
final class LiveCameraSession: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate,
  CLLocationManagerDelegate, @unchecked Sendable
{
  struct Callbacks {
    let onStoppedByServer: (String) -> Void
    let onError: (String) -> Void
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
    let atMs: Int64
    let payload: FramePayload
    let luma: CameraFrameFilter<FramePayload>.LumaPlane
  }

  private static let minFrameIntervalMs: Int64 = 230 // ~4 fps target
  private static let keepaliveIntervalMs: Int64 = 2_000 // Stay below server FROZEN_AFTER_MS (3s)
  private static let maxCachedLocationAgeSec: TimeInterval = 15 * 60
  private static let lumaTargetWidth = 160
  private static let jpegMaxWidth: CGFloat = 640
  private static let jpegQuality: CGFloat = 0.78

  private let device: Enrollment
  private let sessionId: String
  private let connectionEpoch: Int
  let cameraId: String
  private let callbacks: Callbacks
  private weak var previewLayer: AVCaptureVideoPreviewLayer?
  private let traceRecorder: CameraTraceRecorder?

  private let captureSession = AVCaptureSession()
  private let sessionQueue = DispatchQueue(label: "com.heliasar.overseer.camera.session")
  private let sampleQueue = DispatchQueue(label: "com.heliasar.overseer.camera.sample")
  private let motionQueue: OperationQueue = {
    let q = OperationQueue()
    q.name = "com.heliasar.overseer.camera.motion"
    q.maxConcurrentOperationCount = 1
    return q
  }()
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private let videoOutput = AVCaptureVideoDataOutput()
  private let frameFilter = CameraFrameFilter<FramePayload>()

  private let stateLock = NSLock()
  private var closed = false
  private var currentFacing: String
  private var bindGeneration: Int64 = 0
  private var activeSampleFacing: String
  private var activeSampleGeneration: Int64 = 0
  private var displayRotationDeg: Int = 0
  private var firstFrameMonotonicMs: Int64 = -1
  private var lastSampleMonotonicMs: Int64 = 0
  private var lastUploadEnqueuedMs: Int64 = -1
  private var pendingUpload: PendingUpload?
  private var uploaderRunning = false

  // CoreMotion + CoreLocation state protected by `sensorLock`.
  private let sensorLock = NSLock()
  private let motionManager = CMMotionManager()
  private var northReferencedMotion = false
  private var lastMotionMatrix: CameraPoseMath.RotationMatrix3x3?
  private var lastGravity: (Double, Double, Double)?
  private var peakAngularVelDegPerSec: Double = 0
  private var hasGyro = false
  private var locationManager: CLLocationManager?
  private var lastLocation: CLLocation?

  private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
  private var previewAngleObservation: NSKeyValueObservation?
  private var captureAngleObservation: NSKeyValueObservation?
  private var interruptionObserver: NSObjectProtocol?
  private var orientationObserver: NSObjectProtocol?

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
    self.activeSampleFacing = normalized
    self.displayRotationDeg = initialDisplayRotationDeg
    self.previewLayer = previewLayer
    self.callbacks = callbacks
    self.traceRecorder = recordTrace ? (try? CameraTraceRecorder.create()) : nil
    super.init()
  }

  func start(onReady: @escaping @MainActor () -> Void) {
    startSensorsAndObservers()
    sessionQueue.async { [weak self] in
      guard let self else { return }
      if self.isClosed() { return }
      do {
        try self.configureSession(requestedFacing: self.facing)
        self.captureSession.startRunning()
        DispatchQueue.main.async {
          if !self.isClosed() { onReady() }
        }
      } catch {
        let message = (error as? DeviceError)?.message ?? error.localizedDescription
        DispatchQueue.main.async {
          self.callbacks.onError("Unable to open camera: \(message)")
        }
      }
    }
  }

  func switchFacing(_ nextFacing: String, completion: (@MainActor (String) -> Void)? = nil) {
    let normalized = nextFacing == "user" ? "user" : "environment"
    stateLock.lock()
    if closed || currentFacing == normalized {
      let active = currentFacing
      stateLock.unlock()
      if let completion { DispatchQueue.main.async { completion(active) } }
      return
    }
    currentFacing = normalized
    pendingUpload = nil
    stateLock.unlock()

    sampleQueue.async { [weak self] in
      self?.frameFilter.reset()
    }

    sessionQueue.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      do {
        try self.configureSession(requestedFacing: normalized)
        let resolvedFacing = self.facing
        if let completion {
          DispatchQueue.main.async { completion(resolvedFacing) }
        }
      } catch {
        let message = (error as? DeviceError)?.message ?? error.localizedDescription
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
    stateLock.unlock()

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
        await Self.sendDeleteToServer(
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

  private func configureSession(requestedFacing: String) throws {
    let (captureDevice, resolvedFacing) = try selectCamera(preferredFacing: requestedFacing)

    captureSession.beginConfiguration()
    defer { captureSession.commitConfiguration() }

    if captureSession.canSetSessionPreset(.vga640x480) {
      captureSession.sessionPreset = .vga640x480
    } else {
      captureSession.sessionPreset = .medium
    }

    for input in captureSession.inputs {
      captureSession.removeInput(input)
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

    stateLock.lock()
    currentFacing = resolvedFacing
    bindGeneration += 1
    let gen = bindGeneration
    activeSampleFacing = resolvedFacing
    activeSampleGeneration = gen
    stateLock.unlock()

    videoOutput.setSampleBufferDelegate(self, queue: sampleQueue)

    let layer = previewLayer
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      layer?.session = self.captureSession
      self.installRotationCoordinator(device: captureDevice, previewLayer: layer)
    }
  }

  @MainActor
  private func installRotationCoordinator(
    device captureDevice: AVCaptureDevice,
    previewLayer: AVCaptureVideoPreviewLayer?
  ) {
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
    applyCaptureRotation(coordinator.videoRotationAngleForHorizonLevelCapture)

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
      self?.sessionQueue.async {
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
  }

  private func applyCaptureRotation(_ angle: CGFloat) {
    guard let connection = videoOutput.connection(with: .video) else { return }
    if connection.isVideoRotationAngleSupported(angle) {
      connection.videoRotationAngle = angle
    }
    if connection.isVideoMirroringSupported {
      connection.automaticallyAdjustsVideoMirroring = false
      // Always deliver unmirrored buffers so front-camera roll matches MediaPipe / device-pose.ts.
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
    let available = CMMotionManager.availableAttitudeReferenceFrames()
    let frame: CMAttitudeReferenceFrame?
    let isNorthRef: Bool
    if available.contains(.xTrueNorthZVertical) {
      frame = .xTrueNorthZVertical
      isNorthRef = true
    } else if available.contains(.xMagneticNorthZVertical) {
      frame = .xMagneticNorthZVertical
      isNorthRef = true
    } else if available.contains(.xArbitraryCorrectedZVertical) {
      frame = .xArbitraryCorrectedZVertical
      isNorthRef = false
    } else if available.contains(.xArbitraryZVertical) {
      frame = .xArbitraryZVertical
      isNorthRef = false
    } else {
      frame = nil
      isNorthRef = false
    }

    sensorLock.lock()
    northReferencedMotion = isNorthRef
    sensorLock.unlock()

    if let frame, motionManager.isDeviceMotionAvailable {
      motionManager.deviceMotionUpdateInterval = 1.0 / 30.0
      motionManager.startDeviceMotionUpdates(using: frame, to: motionQueue) { [weak self] motion, _ in
        guard let self, let motion, !self.isClosed() else { return }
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

    DispatchQueue.main.async { [weak self] in
      guard let self, !self.isClosed() else { return }
      self.startForegroundLocationIfAuthorized()
      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: AVCaptureSession.wasInterruptedNotification,
        object: self.captureSession,
        queue: .main
      ) { [weak self] _ in
        self?.callbacks.onStoppedByServer("camera_interrupted")
      }
      self.orientationObserver = NotificationCenter.default.addObserver(
        forName: UIDevice.orientationDidChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor [weak self] in
          self?.updateDisplayRotation(Self.currentInterfaceRotationDeg())
        }
      }
    }
  }

  @MainActor
  private func startForegroundLocationIfAuthorized() {
    let manager = CLLocationManager()
    let status = manager.authorizationStatus
    guard status == .authorizedWhenInUse || status == .authorizedAlways else { return }
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyBest
    manager.distanceFilter = 1.0
    if let cached = manager.location,
      cached.horizontalAccuracy >= 0,
      abs(cached.timestamp.timeIntervalSinceNow) <= Self.maxCachedLocationAgeSec
    {
      sensorLock.lock()
      lastLocation = cached
      sensorLock.unlock()
    }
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
    sensorLock.unlock()

    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.previewAngleObservation?.invalidate()
      self.captureAngleObservation?.invalidate()
      self.previewAngleObservation = nil
      self.captureAngleObservation = nil
      self.rotationCoordinator = nil
      if let obs = self.interruptionObserver {
        NotificationCenter.default.removeObserver(obs)
        self.interruptionObserver = nil
      }
      if let obs = self.orientationObserver {
        NotificationCenter.default.removeObserver(obs)
        self.orientationObserver = nil
      }
      self.locationManager?.stopUpdatingLocation()
      self.locationManager?.delegate = nil
      self.locationManager = nil
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard !isClosed(), let fix = locations.last, fix.horizontalAccuracy >= 0 else { return }
    sensorLock.lock()
    lastLocation = fix
    sensorLock.unlock()
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    // Location is optional; never disrupt live camera capture.
  }

  func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    let nowMs = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)

    stateLock.lock()
    if closed {
      stateLock.unlock()
      return
    }
    let boundFacing = activeSampleFacing
    let gen = activeSampleGeneration
    if gen != bindGeneration {
      stateLock.unlock()
      return
    }
    if lastSampleMonotonicMs > 0 && nowMs - lastSampleMonotonicMs < Self.minFrameIntervalMs {
      stateLock.unlock()
      return
    }
    lastSampleMonotonicMs = nowMs
    if firstFrameMonotonicMs < 0 { firstFrameMonotonicMs = nowMs }
    let atMs = max(Int64(0), nowMs - firstFrameMonotonicMs)
    let keepaliveDue = lastUploadEnqueuedMs >= 0 && (nowMs - lastUploadEnqueuedMs) >= Self.keepaliveIntervalMs
    let dispRot = displayRotationDeg
    stateLock.unlock()

    let pose = capturePoseSnapshot(facing: boundFacing, displayRotationDeg: dispRot)
    let motionStable = CameraFrameFilter<FramePayload>.isMotionStable(pose.angularVelDegPerSec)

    // Fast path: skip luma/JPEG work when a motion-blurred frame would be dropped anyway.
    if traceRecorder == nil && !keepaliveDue && !motionStable {
      return
    }

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    guard let luma = extractLuma(from: pixelBuffer) else { return }

    var encodedCache: EncodedFrame?
    if traceRecorder != nil {
      encodedCache = encodeJpeg(from: pixelBuffer)
      if let encoded = encodedCache {
        traceRecorder?.record(
          atMs: atMs,
          jpeg: encoded.jpeg,
          poseTrackJsonLine: CameraPoseMath.toPoseTrackJsonLine(atMs: atMs, pose: pose)
        )
      }
    }

    let encoded = encodedCache ?? encodeJpeg(from: pixelBuffer)
    guard let encoded else { return }
    let payload = FramePayload(
      jpeg: encoded.jpeg,
      width: encoded.width,
      height: encoded.height,
      pose: pose
    )

    let kept = frameFilter.offer(
      payload: payload,
      luma: luma,
      atMs: atMs,
      angularVelDegPerSec: pose.angularVelDegPerSec
    )

    stateLock.lock()
    if closed || gen != bindGeneration {
      stateLock.unlock()
      return
    }
    let upload: PendingUpload?
    if let kept {
      upload = PendingUpload(atMs: kept.atMs, payload: kept.payload, luma: kept.luma)
    } else if keepaliveDue {
      upload = PendingUpload(atMs: atMs, payload: payload, luma: luma)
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
  }

  private func dequeueNextUpload() -> PendingUpload? {
    stateLock.lock()
    defer { stateLock.unlock() }
    if closed {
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
        await self.uploadFrame(next)
      }
    }
  }

  private func capturePoseSnapshot(
    facing: String,
    displayRotationDeg: Int
  ) -> CameraPoseMath.FramePoseSnapshot {
    sensorLock.lock()
    let mat = lastMotionMatrix
    let grav = lastGravity
    let northRef = northReferencedMotion
    var angularVel: Double?
    if hasGyro {
      angularVel = peakAngularVelDegPerSec
      peakAngularVelDegPerSec = 0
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
    if let loc, loc.horizontalAccuracy >= 0 {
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

  private func uploadFrame(_ item: PendingUpload) async {
    guard !isClosed() else { return }
    do {
      let encodedSession = try DeviceAPI.component(sessionId)
      var request = try device.request("/v1/sessions/\(encodedSession)/camera")
      request.httpMethod = "POST"
      request.timeoutInterval = 5
      request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
      request.setValue(String(connectionEpoch), forHTTPHeaderField: "X-Connection-Epoch")
      request.setValue(cameraId, forHTTPHeaderField: "X-Camera-Id")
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

      let (_, response) = try await DeviceAPI.session.data(for: request)
      if let http = response as? HTTPURLResponse, [401, 403, 409].contains(http.statusCode) {
        DispatchQueue.main.async { [weak self] in
          self?.callbacks.onStoppedByServer("server_stopped")
        }
      }
    } catch {
      // Transient tailnet blips drop one frame; next sharp/keepalive frame uploads cleanly.
    }
  }

  private static func sendDeleteToServer(
    device: Enrollment,
    sessionId: String,
    connectionEpoch: Int,
    cameraId: String
  ) async {
    do {
      let encodedSession = try DeviceAPI.component(sessionId)
      var request = try device.request("/v1/sessions/\(encodedSession)/camera")
      request.httpMethod = "DELETE"
      request.timeoutInterval = 5
      request.setValue(String(connectionEpoch), forHTTPHeaderField: "X-Connection-Epoch")
      request.setValue(cameraId, forHTTPHeaderField: "X-Camera-Id")
      _ = try await DeviceAPI.session.data(for: request)
    } catch {
      // Best-effort stop signal; daemon also closes camera on connection loss or timeout.
    }
  }

  @MainActor
  static func currentInterfaceRotationDeg() -> Int {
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
