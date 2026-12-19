import Capacitor
import CoreVideo
import Foundation
import WebRTC

/// Thread-safe coordinator between `VoicePeer` (main-queue WebRTC lifecycle) and
/// `LiveCameraSession` (background-queue AVFoundation frame capture).
///
/// Ensures zero video frames flow unless a peer has a negotiated `sendonly` video transceiver,
/// has completed SDP answer negotiation, and has video attached (either via `LiveCameraSession`
/// or an explicit `setVideoEnabled` call).
final class VoicePeerVideoBridge: @unchecked Sendable {
  static let shared = VoicePeerVideoBridge()

  private let lock = NSLock()
  private weak var peerOwner: VoicePeer?
  private var peerId: String?
  private var peerReady = false
  private var videoSource: RTCVideoSource?
  private var videoCapturer: RTCVideoCapturer?
  private var attachedCameraToken: UUID?
  private var explicitlyEnabled: Bool?
  private var lastTimeStampNs: Int64 = 0

  private init() {}

  /// Fast check used by `LiveCameraSession` to skip pixel buffer extraction when video streaming
  /// is not active.
  var isAcceptingFrames: Bool {
    lock.withLock {
      peerReady
        && isAttachmentRequestedLocked()
        && videoSource != nil
        && videoCapturer != nil
    }
  }

  func registerPeer(
    peerId: String,
    owner: VoicePeer,
    source: RTCVideoSource,
    capturer: RTCVideoCapturer
  ) {
    lock.withLock {
      self.peerOwner = owner
      self.peerId = peerId
      self.peerReady = false
      self.videoSource = source
      self.videoCapturer = capturer
      self.explicitlyEnabled = nil
      self.lastTimeStampNs = 0
    }
  }

  func markPeerReady(peerId: String) -> Bool {
    lock.withLock {
      guard self.peerId == peerId else { return false }
      self.peerReady = true
      return isAttachmentRequestedLocked()
    }
  }

  func setExplicitVideoEnabled(peerId: String, enabled: Bool) -> Bool {
    lock.withLock {
      guard self.peerId == peerId else { return false }
      self.explicitlyEnabled = enabled
      return self.peerReady && enabled
    }
  }

  func shouldAttachTrack(for peerId: String) -> Bool {
    lock.withLock {
      guard self.peerId == peerId, self.peerReady else { return false }
      return isAttachmentRequestedLocked()
    }
  }

  func unregisterPeer(peerId: String?, owner: VoicePeer) {
    lock.withLock {
      let ownerMatches = (self.peerOwner === owner)
      let idMatches = (peerId != nil && self.peerId == peerId)
      guard ownerMatches || idMatches else { return }
      self.peerOwner = nil
      self.peerId = nil
      self.peerReady = false
      self.videoSource = nil
      self.videoCapturer = nil
      self.explicitlyEnabled = nil
      self.lastTimeStampNs = 0
    }
  }

  /// Called by `LiveCameraSession` when capture starts. Attaches the pre-negotiated `RTCVideoTrack`
  /// on the active `VoicePeer` if video was negotiated and not explicitly disabled by JS.
  func attachCamera(token: UUID) {
    let target: (VoicePeer, String)? = lock.withLock {
      attachedCameraToken = token
      guard peerReady, let owner = peerOwner, let id = peerId else { return nil }
      return (owner, id)
    }
    if let (owner, id) = target {
      owner.syncVideoTrackAttachment(peerId: id)
    }
  }

  /// Called immediately by `LiveCameraSession` when capture stops or pauses so
  /// `videoSender.track = nil` and `isEnabled = false` take effect right away and stop video
  /// billing. Preserves an explicit `setVideoEnabled(false)` choice across camera restarts.
  func detachCamera(token: UUID) {
    let target: (VoicePeer, String)? = lock.withLock {
      guard attachedCameraToken == token else { return nil }
      attachedCameraToken = nil
      if explicitlyEnabled == true {
        explicitlyEnabled = nil
      }
      guard let owner = peerOwner, let id = peerId else { return nil }
      return (owner, id)
    }
    if let (owner, id) = target {
      owner.syncVideoTrackAttachment(peerId: id)
    }
  }

  /// Feeds a captured `CVPixelBuffer` into WebRTC's `RTCVideoSource` via `RTCCVPixelBuffer`.
  /// Safe to call directly from AVFoundation's capture queue.
  @discardableResult
  func pushFrame(
    pixelBuffer: CVPixelBuffer,
    rotation: RTCVideoRotation = ._0,
    timeStampNs: Int64
  ) -> Bool {
    let target: (RTCVideoSource, RTCVideoCapturer, Int64)? = lock.withLock {
      guard peerReady,
        isAttachmentRequestedLocked(),
        let source = videoSource,
        let capturer = videoCapturer
      else { return nil }
      let ts = timeStampNs > lastTimeStampNs ? timeStampNs : lastTimeStampNs + 1_000_000
      lastTimeStampNs = ts
      return (source, capturer, ts)
    }
    guard let (source, capturer, ts) = target else { return false }
    let rtcBuffer = RTCCVPixelBuffer(pixelBuffer: pixelBuffer)
    let frame = RTCVideoFrame(buffer: rtcBuffer, rotation: rotation, timeStampNs: ts)
    source.capturer(capturer, didCapture: frame)
    return true
  }

  private func isAttachmentRequestedLocked() -> Bool {
    explicitlyEnabled ?? (attachedCameraToken != nil)
  }
}

/// Native audio, opt-in H.264 video, and the event channel survive WebKit suspension during a call.
@objc(VoicePeer)
final class VoicePeer: CAPPlugin, CAPBridgedPlugin, RTCPeerConnectionDelegate,
  RTCDataChannelDelegate
{
  let identifier = "VoicePeer"
  let jsName = "NativeOpenAiMedia"
  let pluginMethods = methods([
    "offer", "answer", "send", "setAudio", "setVideoEnabled", "activatePrewarmed", "stats", "close",
  ])
  weak var audio: CallAudio?
  private lazy var factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory(
      encoderFactory: RTCDefaultVideoEncoderFactory(),
      decoderFactory: RTCDefaultVideoDecoderFactory()
    )
  }()
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var microphone: RTCAudioTrack?
  private var audioTransceiver: RTCRtpTransceiver?
  private var videoTransceiver: RTCRtpTransceiver?
  private var videoSender: RTCRtpSender?
  private var videoSource: RTCVideoSource?
  private var videoCapturer: RTCVideoCapturer?
  private var videoTrack: RTCVideoTrack?
  private var outputGain: Double = 1.0
  private var outputEnabled = true
  private var isPrewarmed = false
  private var videoAnswerAccepted = false
  private var lastVideoFramesSent: Int64?
  private var lastVideoStatsAtMs: Double?
  private var id: String?
  private var pending: CAPPluginCall?
  private let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)

  @objc func offer(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      let prewarm = call.getBool("prewarm") ?? false
      let startMuted = prewarm || (call.getBool("startMuted") ?? false)
      guard let next = call.getString("id"), !next.isEmpty else {
        call.reject("Call unavailable")
        return
      }
      if prewarm {
        guard audio?.id == nil else {
          call.reject("Call unavailable")
          return
        }
        if peer != nil {
          if isPrewarmed {
            shutdown()
          } else {
            call.reject("Call unavailable")
            return
          }
        }
        let rtcAudio = RTCAudioSession.sharedInstance()
        rtcAudio.useManualAudio = true
        rtcAudio.isAudioEnabled = false
      } else {
        if isPrewarmed && peer != nil {
          shutdown()
        }
        guard let callId = call.getString("callId"), audio?.id == callId, peer == nil else {
          call.reject("Call unavailable")
          return
        }
        let rtcAudio = RTCAudioSession.sharedInstance()
        if rtcAudio.useManualAudio {
          rtcAudio.isAudioEnabled = true
          rtcAudio.useManualAudio = false
        }
      }
      let config = RTCConfiguration()
      config.sdpSemantics = .unifiedPlan
      config.bundlePolicy = .maxBundle
      config.tcpCandidatePolicy = .disabled
      guard
        let connection = factory.peerConnection(
          with: config, constraints: constraints, delegate: self)
      else {
        if prewarm {
          let rtcAudio = RTCAudioSession.sharedInstance()
          rtcAudio.isAudioEnabled = false
          rtcAudio.useManualAudio = false
        }
        call.reject("Cannot start voice")
        return
      }
      peer = connection
      id = next
      pending = call
      isPrewarmed = prewarm
      videoAnswerAccepted = false
      lastVideoFramesSent = nil
      lastVideoStatsAtMs = nil
      if let rawGain = call.getDouble("outputGain"), rawGain.isFinite {
        outputGain = min(4.0, max(0.25, rawGain))
      } else {
        outputGain = 1.0
      }
      outputEnabled = call.getBool("outputEnabled") ?? true
      if startMuted {
        outputEnabled = false
      }
      let transceiver = RTCRtpTransceiverInit()
      transceiver.direction = (call.getBool("sendOnly") ?? false) ? .sendOnly : .sendRecv
      let options = RTCDataChannelConfiguration()
      if call.getInt("dcid") == 4 {
        options.isNegotiated = true
        options.channelId = 4
      }
      if prewarm {
        guard let aTransceiver = connection.addTransceiver(of: .audio, init: transceiver) else {
          shutdown()
          return
        }
        aTransceiver.sender.track = nil
        audioTransceiver = aTransceiver
        microphone = nil
      } else {
        let track = factory.audioTrack(withTrackId: "microphone")
        microphone = track
        track.isEnabled = startMuted ? false : (call.getBool("inputEnabled") ?? true)
        guard let aTransceiver = connection.addTransceiver(with: track, init: transceiver) else {
          shutdown()
          return
        }
        audioTransceiver = aTransceiver
      }
      let videoEnabled = call.getBool("videoEnabled") ?? false
      if videoEnabled {
        let sendOnlyInit = RTCRtpTransceiverInit()
        sendOnlyInit.direction = .sendOnly
        guard let vTransceiver = connection.addTransceiver(of: .video, init: sendOnlyInit) else {
          shutdown()
          return
        }
        let source = factory.videoSource()
        let capturer = RTCVideoCapturer(delegate: source)
        let vTrack = factory.videoTrack(with: source, trackId: "camera")
        vTrack.isEnabled = false
        vTransceiver.sender.track = nil
        videoTransceiver = vTransceiver
        videoSender = vTransceiver.sender
        videoSource = source
        videoCapturer = capturer
        videoTrack = vTrack
        VoicePeerVideoBridge.shared.registerPeer(
          peerId: next,
          owner: self,
          source: source,
          capturer: capturer
        )
      }
      guard let events = connection.dataChannel(forLabel: "oai-events", configuration: options) else {
        shutdown()
        return
      }
      channel = events
      events.delegate = self
      connection.offer(for: constraints) { description, error in
        DispatchQueue.main.async {
          guard connection === self.peer else { return }
          guard let description, error == nil else {
            self.shutdown()
            return
          }
          connection.setLocalDescription(description) { error in
            DispatchQueue.main.async {
              guard connection === self.peer else { return }
              if error != nil { self.shutdown() } else { self.finishOffer() }
            }
          }
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
        if self.peer === connection && self.pending != nil { self.shutdown() }
      }
    }
  }

  private func finishOffer() {
    guard let pending, peer?.iceGatheringState == .complete, let sdp = peer?.localDescription?.sdp
    else { return }
    guard sdp.split(whereSeparator: \.isNewline).contains(where: { $0.hasPrefix("a=candidate:") })
    else {
      shutdown()
      return
    }
    self.pending = nil
    pending.resolve(["sdp": sdp])
  }

  @objc func answer(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard let peer, id == call.getString("id"), let sdp = call.getString("sdp") else {
        call.reject("Call ended")
        return
      }
      peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { error in
        DispatchQueue.main.async {
          if peer === self.peer && error == nil {
            self.applyRemoteOutputAudio()
            if let currentId = self.id, let transceiver = self.videoTransceiver, self.videoSender != nil {
              var direction = RTCRtpTransceiverDirection.inactive
              let videoAccepted =
                !transceiver.isStopped
                && transceiver.currentDirection(&direction)
                && (direction == .sendOnly || direction == .sendRecv)
              self.videoAnswerAccepted = videoAccepted
              if videoAccepted {
                if !self.isPrewarmed {
                  let shouldAttach = VoicePeerVideoBridge.shared.markPeerReady(peerId: currentId)
                  self.applyVideoTrackAttachment(shouldAttach)
                } else {
                  self.applyVideoTrackAttachment(false)
                }
              } else {
                VoicePeerVideoBridge.shared.unregisterPeer(peerId: currentId, owner: self)
                self.applyVideoTrackAttachment(false)
              }
            }
            call.resolve()
          } else {
            call.reject("Could not connect voice")
          }
        }
      }
    }
  }

  @objc func send(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard let channel, id == call.getString("id"), channel.readyState == .open,
        let message = call.getString("message"),
        channel.sendData(RTCDataBuffer(data: Data(message.utf8), isBinary: false))
      else {
        call.reject("Voice channel unavailable")
        return
      }
      call.resolve()
    }
  }

  @objc func activatePrewarmed(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard peer != nil, let currentId = id, currentId == call.getString("id") else {
        call.reject("Call ended")
        return
      }
      let nextInput = call.getBool("inputEnabled") ?? true
      let nextOutput = call.getBool("outputEnabled") ?? true
      if !isPrewarmed {
        microphone?.isEnabled = nextInput
        outputEnabled = nextOutput
        applyRemoteOutputAudio()
        call.resolve()
        return
      }
      guard let callId = call.getString("callId"), audio?.id == callId else {
        call.reject("Call unavailable")
        return
      }
      promotePrewarmedPeer(peerId: currentId, inputEnabled: nextInput, outputEnabled: nextOutput)
      call.resolve()
    }
  }

  private func promotePrewarmedPeer(peerId: String, inputEnabled: Bool, outputEnabled: Bool) {
    let track: RTCAudioTrack
    if let existing = microphone {
      track = existing
    } else {
      let created = factory.audioTrack(withTrackId: "microphone")
      microphone = created
      track = created
    }
    track.isEnabled = inputEnabled
    if let sender = audioTransceiver?.sender, sender.track !== track {
      sender.track = track
    }
    self.outputEnabled = outputEnabled
    isPrewarmed = false
    let rtcAudio = RTCAudioSession.sharedInstance()
    rtcAudio.isAudioEnabled = true
    rtcAudio.useManualAudio = false
    applyRemoteOutputAudio()
    if videoAnswerAccepted {
      let shouldAttach = VoicePeerVideoBridge.shared.markPeerReady(peerId: peerId)
      applyVideoTrackAttachment(shouldAttach)
    }
  }

  @objc func setAudio(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard peer != nil, let currentId = id, currentId == call.getString("id") else {
        call.reject("Call ended")
        return
      }
      if isPrewarmed {
        let nextInput = call.getBool("inputEnabled") ?? true
        let nextOutput = call.getBool("outputEnabled") ?? true
        if !nextInput && !nextOutput {
          outputEnabled = false
          applyRemoteOutputAudio()
          call.resolve()
          return
        }
        guard let callId = call.getString("callId"), audio?.id == callId else {
          call.reject("Call unavailable")
          return
        }
        promotePrewarmedPeer(peerId: currentId, inputEnabled: nextInput, outputEnabled: nextOutput)
        call.resolve()
        return
      }
      guard let microphone else {
        call.reject("Call ended")
        return
      }
      microphone.isEnabled = call.getBool("inputEnabled") ?? true
      outputEnabled = call.getBool("outputEnabled") ?? true
      applyRemoteOutputAudio()
      call.resolve()
    }
  }

  @objc func setVideoEnabled(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard peer != nil, let currentId = id, currentId == call.getString("id") else {
        call.reject("Call ended")
        return
      }
      let enabled = call.getBool("enabled") ?? call.getBool("videoEnabled") ?? false
      guard videoSender != nil, videoTrack != nil else {
        if enabled {
          call.reject("Video not negotiated for this call")
        } else {
          call.resolve(["enabled": false])
        }
        return
      }
      let attached = VoicePeerVideoBridge.shared.setExplicitVideoEnabled(
        peerId: currentId,
        enabled: enabled
      )
      applyVideoTrackAttachment(attached)
      call.resolve(["enabled": attached])
    }
  }

  private static func sanitizeVideoCodec(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count >= 3, trimmed.count <= 64,
      trimmed.range(
        of: "\\A[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,20}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,40}\\z",
        options: .regularExpression
      ) != nil
    else { return nil }
    return trimmed
  }

  private static func transceiverDirectionName(_ direction: RTCRtpTransceiverDirection) -> String? {
    switch direction {
    case .sendOnly: return "sendonly"
    case .sendRecv: return "sendrecv"
    case .recvOnly: return "recvonly"
    case .inactive: return "inactive"
    case .stopped: return "stopped"
    @unknown default: return nil
    }
  }

  @objc func stats(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard let peer, id == call.getString("id") else {
        call.reject("Call ended")
        return
      }
      peer.statistics { report in
        var input = 0.0
        var output = 0.0
        var videoBytesSent: Int64 = 0
        var videoFramesEncoded: Int64 = 0
        var videoFramesSent: Int64 = 0
        var videoPacketsSent: Int64 = 0
        var reportedFpsSum = 0.0
        var hasReportedFps = false
        var activeCodec: String?
        var fallbackCodec: String?
        for item in report.statistics.values {
          if let level = item.values["audioLevel"] as? NSNumber {
            if item.type == "media-source" { input = level.doubleValue }
            if item.type == "inbound-rtp" { output = level.doubleValue }
          }
          if item.type == "outbound-rtp" {
            let kind = (item.values["kind"] as? String) ?? (item.values["mediaType"] as? String)
            if kind == "video" {
              let streamBytes = max(Int64(0), (item.values["bytesSent"] as? NSNumber)?.int64Value ?? 0)
              let streamEncoded = max(Int64(0), (item.values["framesEncoded"] as? NSNumber)?.int64Value ?? 0)
              let streamSent = max(Int64(0), (item.values["framesSent"] as? NSNumber)?.int64Value ?? 0)
              let streamPackets = max(Int64(0), (item.values["packetsSent"] as? NSNumber)?.int64Value ?? 0)
              videoBytesSent += streamBytes
              videoFramesEncoded += streamEncoded
              videoFramesSent += streamSent
              videoPacketsSent += streamPackets
              if let rawFps = item.values["framesPerSecond"] as? NSNumber {
                let value = rawFps.doubleValue
                if value.isFinite && value >= 0.0 {
                  reportedFpsSum += value
                  hasReportedFps = true
                }
              }
              if let codecId = item.values["codecId"] as? String,
                let codecStats = report.statistics[codecId],
                let mime = codecStats.values["mimeType"] as? String,
                let cleanCodec = Self.sanitizeVideoCodec(mime)
              {
                if fallbackCodec == nil { fallbackCodec = cleanCodec }
                if activeCodec == nil && (streamBytes > 0 || streamSent > 0) {
                  activeCodec = cleanCodec
                }
              }
            }
          }
        }
        DispatchQueue.main.async {
          guard peer === self.peer else {
            call.reject("Call ended")
            return
          }
          let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
          var resolvedFps: Double? =
            hasReportedFps && reportedFpsSum.isFinite && reportedFpsSum >= 0.0
            ? (reportedFpsSum * 10.0).rounded() / 10.0
            : nil
          if call.getBool("includeVideoStats") != false {
            if resolvedFps == nil,
              let prevFrames = self.lastVideoFramesSent,
              let prevAtMs = self.lastVideoStatsAtMs,
              nowMs > prevAtMs,
              videoFramesSent >= prevFrames
            {
              let deltaFps = Double(videoFramesSent - prevFrames) * 1000.0 / (nowMs - prevAtMs)
              if deltaFps.isFinite && deltaFps >= 0.0 {
                resolvedFps = (deltaFps * 10.0).rounded() / 10.0
              }
            }
            self.lastVideoFramesSent = videoFramesSent
            self.lastVideoStatsAtMs = nowMs
          }
          var currentDirectionName: String?
          var directionName: String?
          var videoEnabledFlag = false
          var videoSendingFlag = false
          if peer === self.peer {
            videoEnabledFlag = self.videoTransceiver != nil
            videoSendingFlag = self.videoSender?.track != nil
            if let transceiver = self.videoTransceiver {
              directionName = Self.transceiverDirectionName(transceiver.direction)
              if transceiver.isStopped {
                currentDirectionName = "stopped"
              } else {
                var currentDir = RTCRtpTransceiverDirection.inactive
                if transceiver.currentDirection(&currentDir) {
                  currentDirectionName = Self.transceiverDirectionName(currentDir)
                }
              }
            }
          }
          let resolvedCodec = activeCodec ?? fallbackCodec
          var videoPayload: [String: Any] = [
            "enabled": videoEnabledFlag,
            "sending": videoSendingFlag,
            "bytesSent": videoBytesSent,
            "framesEncoded": videoFramesEncoded,
            "framesSent": videoFramesSent,
            "packetsSent": videoPacketsSent,
            "fps": NSNull(),
            "codec": NSNull(),
            "currentDirection": NSNull(),
          ]
          if let resolvedFps {
            videoPayload["fps"] = resolvedFps
          }
          if let resolvedCodec {
            videoPayload["codec"] = resolvedCodec
          }
          if let currentDirectionName {
            videoPayload["currentDirection"] = currentDirectionName
          }
          if let directionName {
            videoPayload["direction"] = directionName
          }
          call.resolve([
            "inputLevel": input,
            "outputLevel": output,
            "video": videoPayload,
          ])
        }
      }
    }
  }

  @objc func close(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      if id == call.getString("id") { shutdown() }
      call.resolve()
    }
  }

  func closePrewarmedIfIdle() {
    DispatchQueue.main.async { [self] in
      if isPrewarmed && peer != nil { shutdown() }
    }
  }

  func syncVideoTrackAttachment(peerId: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.id == peerId, self.peer != nil else { return }
      let attached = VoicePeerVideoBridge.shared.shouldAttachTrack(for: peerId)
      self.applyVideoTrackAttachment(attached)
    }
  }

  private func applyVideoTrackAttachment(_ attached: Bool) {
    guard let sender = videoSender, let track = videoTrack else { return }
    if attached {
      track.isEnabled = true
      if sender.track !== track {
        sender.track = track
      }
    } else {
      if sender.track != nil {
        sender.track = nil
      }
      track.isEnabled = false
    }
  }

  private func applyRemoteOutputAudio() {
    guard let peer else { return }
    let targetVolume = outputEnabled ? outputGain : 0.0
    for receiver in peer.receivers {
      if let audioTrack = receiver.track as? RTCAudioTrack {
        audioTrack.isEnabled = outputEnabled
        audioTrack.source.volume = targetVolume
      }
    }
  }

  private func shutdown() {
    let closingId = id
    pending?.reject("Could not prepare microphone and WebRTC")
    pending = nil
    id = nil
    outputGain = 1.0
    outputEnabled = true
    isPrewarmed = false
    videoAnswerAccepted = false
    lastVideoFramesSent = nil
    lastVideoStatsAtMs = nil
    VoicePeerVideoBridge.shared.unregisterPeer(peerId: closingId, owner: self)
    videoSender?.track = nil
    videoTrack?.isEnabled = false
    videoSender = nil
    videoTrack = nil
    videoCapturer = nil
    videoSource = nil
    videoTransceiver = nil
    audioTransceiver?.sender.track = nil
    audioTransceiver = nil
    microphone?.isEnabled = false
    microphone = nil
    channel?.delegate = nil
    channel?.close()
    channel = nil
    peer?.delegate = nil
    peer?.close()
    peer = nil
    let rtcAudio = RTCAudioSession.sharedInstance()
    if rtcAudio.useManualAudio {
      rtcAudio.isAudioEnabled = false
      rtcAudio.useManualAudio = false
    }
  }

  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    let state = dataChannel.readyState
    DispatchQueue.main.async {
      guard self.channel === dataChannel, let id = self.id, state == .open || state == .closed
      else { return }
      self.notifyListeners("state", data: ["id": id, "state": state == .open ? "open" : "closed"])
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    guard !buffer.isBinary, let text = String(data: buffer.data, encoding: .utf8) else { return }
    DispatchQueue.main.async {
      guard self.channel === dataChannel, let id = self.id else { return }
      self.notifyListeners("event", data: ["id": id, "message": text])
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceGatheringState) {
    DispatchQueue.main.async { if self.peer === connection { self.finishOffer() } }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceConnectionState) {
    guard state == .failed || state == .disconnected else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + (state == .failed ? 0 : 6)) {
      guard self.peer === connection, connection.iceConnectionState == state, let id = self.id
      else { return }
      self.notifyListeners("state", data: ["id": id, "state": "failed"])
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCSignalingState) {}
  func peerConnection(_ connection: RTCPeerConnection, didAdd stream: RTCMediaStream) {
    DispatchQueue.main.async {
      if self.peer === connection { self.applyRemoteOutputAudio() }
    }
  }
  func peerConnection(
    _ connection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver,
    streams mediaStreams: [RTCMediaStream]
  ) {
    DispatchQueue.main.async {
      if self.peer === connection { self.applyRemoteOutputAudio() }
    }
  }
  func peerConnection(
    _ connection: RTCPeerConnection, didStartReceivingOn transceiver: RTCRtpTransceiver
  ) {
    DispatchQueue.main.async {
      if self.peer === connection { self.applyRemoteOutputAudio() }
    }
  }
  func peerConnection(_ connection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ connection: RTCPeerConnection) {}
  func peerConnection(_ connection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  func peerConnection(_ connection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ connection: RTCPeerConnection, didOpen channel: RTCDataChannel) {}
}
