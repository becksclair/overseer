// Simulator-only extension appended to a disposable copy of LiveCameraSession.swift.
// Exercise real Core Location and the frame upload path without a hardware camera.
import Capacitor

extension LiveCameraSession {
  @MainActor static func testCallLocation() async throws {
    let locality = CallLocality()
    func share(_ enabled: Bool) {
      locality.configure(CAPPluginCall(callbackId: "test", methodName: "callLocation",
        options: ["enabled": enabled], success: { _, _ in }, error: { _ in })!)
    }
    let device = try JSONDecoder().decode(Enrollment.self, from: Data(
      #"{"origin":"http://127.0.0.1:19838","displayName":"QA","deviceId":"test","credential":"test"}"#.utf8))
    share(false)
    let preview = AVCaptureVideoPreviewLayer()
    defer { withExtendedLifetime(preview) {} }
    let camera = LiveCameraSession(device: device, sessionId: "ios", connectionEpoch: 1,
      cameraId: UUID().uuidString, initialFacing: "environment", recordTrace: false,
      previewLayer: preview, initialDisplayRotationDeg: 0,
      callbacks: Callbacks(onStoppedByServer: { _ in }, onError: { _ in }, onIdentityHint: nil))
    camera.startSensorsAndObservers()
    defer { _ = camera.stop(notifyServer: true) }

    var previous: CLLocationManager?
    for (index, enabled) in [false, true, false, true].enumerated() {
      if index > 0 { share(enabled) }
      try await Task.sleep(for: .milliseconds(300))
      if !enabled, let previous {
        camera.locationManager(previous, didUpdateLocations: [CLLocation(latitude: 1, longitude: 2)])
      }
      if enabled {
        previous = camera.locationManager
        for _ in 0..<50 where camera.sensorLock.withLock({ camera.lastLocation == nil }) {
          try await Task.sleep(for: .milliseconds(100))
        }
      }
      let pose = camera.capturePoseSnapshot(facing: "environment", displayRotationDeg: 0, resetGyroPeak: false)
      let frame = FramePayload(jpeg: Data([255, 216, 255, 217]), width: 1, height: 1, pose: pose)
      _ = await camera.uploadFrame(PendingUpload(locationGeneration: camera.locationGeneration, atMs: Int64(index), payload: frame,
        luma: .init(width: 1, height: 1, data: Data([0]))))
      let manager = camera.locationManager != nil
      let fix = pose.location != nil
      NSLog("CameraPrivacy step=%d enabled=%d manager=%d fix=%d", index, enabled, manager, fix)
      precondition(manager == enabled && fix == enabled)
    }
    NSLog("CameraPrivacy PASS")
  }
}
