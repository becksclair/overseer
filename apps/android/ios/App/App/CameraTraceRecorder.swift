import Foundation

/// Opt-in local dev trace recorder for offline Mac replay tuning.
///
/// Off by default and started only when explicitly toggled in dev settings. Writes synchronized
/// `poses.jsonl`, `frames/<index>-<atMs>.jpg`, and `meta.json` under the app's Documents folder
/// so traces can be copied to `~/.local/share/overseer-camera-eval/walks/<name>/` via Xcode or
/// `xcrun devicectl device copy from`.
final class CameraTraceRecorder {
  private let lock = NSLock()
  private let traceDir: URL
  private let framesDir: URL
  private let poseHandle: FileHandle
  private var frameCount = 0
  private var closed = false

  private init(traceDir: URL, framesDir: URL, poseHandle: FileHandle) {
    self.traceDir = traceDir
    self.framesDir = framesDir
    self.poseHandle = poseHandle
  }

  static func create() throws -> CameraTraceRecorder {
    let fm = FileManager.default
    let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first
      ?? URL.temporaryDirectory
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "yyyyMMdd-HHmmss-SSS"
    let suffix = String(UUID().uuidString.prefix(4)).lowercased()
    let dir = docs
      .appendingPathComponent("camera-eval/walks", isDirectory: true)
      .appendingPathComponent("walk-\(formatter.string(from: Date()))-\(suffix)", isDirectory: true)
    let frames = dir.appendingPathComponent("frames", isDirectory: true)
    try fm.createDirectory(at: frames, withIntermediateDirectories: true)
    let posesUrl = dir.appendingPathComponent("poses.jsonl")
    fm.createFile(atPath: posesUrl.path, contents: nil)
    let handle = try FileHandle(forWritingTo: posesUrl)
    return CameraTraceRecorder(traceDir: dir, framesDir: frames, poseHandle: handle)
  }

  func record(atMs: Int64, jpeg: Data, poseTrackJsonLine: String?) {
    lock.lock()
    defer { lock.unlock() }
    guard !closed else { return }
    do {
      if let line = poseTrackJsonLine, !line.isEmpty,
        let lineData = (line + "\n").data(using: .utf8)
      {
        try poseHandle.write(contentsOf: lineData)
      }
      if !jpeg.isEmpty {
        let name = String(format: "%06d-%08lld.jpg", frameCount, max(Int64(0), atMs))
        try jpeg.write(to: framesDir.appendingPathComponent(name))
        frameCount += 1
      }
    } catch {
      // Dev trace I/O failures must never disrupt the live voice/camera session.
    }
  }

  func closeAndGetPath() -> String {
    lock.lock()
    defer { lock.unlock() }
    if !closed {
      closed = true
      try? poseHandle.synchronize()
      try? poseHandle.close()
      let meta = "{\"frames\":\(frameCount),\"posesFile\":\"poses.jsonl\",\"framesDir\":\"frames\"}\n"
      try? Data(meta.utf8).write(to: traceDir.appendingPathComponent("meta.json"))
    }
    return traceDir.path
  }
}
