import Capacitor
import WebRTC

/// Native audio and the event channel survive WebKit suspension during a call.
@objc(VoicePeer)
final class VoicePeer: CAPPlugin, CAPBridgedPlugin, RTCPeerConnectionDelegate,
  RTCDataChannelDelegate
{
  let identifier = "VoicePeer"
  let jsName = "NativeOpenAiMedia"
  let pluginMethods = methods(["offer", "answer", "send", "setAudio", "stats", "close"])
  weak var audio: CallAudio?
  private lazy var factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory()
  }()
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var microphone: RTCAudioTrack?
  private var outputGain: Double = 1.0
  private var id: String?
  private var pending: CAPPluginCall?
  private let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)

  @objc func offer(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard let next = call.getString("id"), let callId = call.getString("callId"),
        audio?.id == callId, peer == nil
      else {
        call.reject("Call unavailable")
        return
      }
      let config = RTCConfiguration()
      config.sdpSemantics = .unifiedPlan
      config.bundlePolicy = .maxBundle
      config.tcpCandidatePolicy = .disabled
      guard
        let connection = factory.peerConnection(
          with: config, constraints: constraints, delegate: self)
      else {
        call.reject("Cannot start voice")
        return
      }
      peer = connection
      id = next
      pending = call
      if let rawGain = call.getDouble("outputGain"), rawGain.isFinite {
        outputGain = min(4.0, max(0.25, rawGain))
      } else {
        outputGain = 1.0
      }
      let track = factory.audioTrack(withTrackId: "microphone")
      microphone = track
      track.isEnabled = call.getBool("inputEnabled") ?? true
      let transceiver = RTCRtpTransceiverInit()
      transceiver.direction = .sendRecv
      let options = RTCDataChannelConfiguration()
      if call.getInt("dcid") == 4 {
        options.isNegotiated = true
        options.channelId = 4
      }
      guard connection.addTransceiver(with: track, init: transceiver) != nil,
        let events = connection.dataChannel(forLabel: "oai-events", configuration: options)
      else {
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
            self.applyRemoteOutputGain()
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

  @objc func setAudio(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      guard let microphone, id == call.getString("id") else {
        call.reject("Call ended")
        return
      }
      microphone.isEnabled = call.getBool("inputEnabled") == true
      call.resolve()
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
        for item in report.statistics.values {
          guard let level = item.values["audioLevel"] as? NSNumber else { continue }
          if item.type == "media-source" { input = level.doubleValue }
          if item.type == "inbound-rtp" { output = level.doubleValue }
        }
        call.resolve(["inputLevel": input, "outputLevel": output])
      }
    }
  }

  @objc func close(_ call: CAPPluginCall) {
    DispatchQueue.main.async { [self] in
      if id == call.getString("id") { shutdown() }
      call.resolve()
    }
  }

  private func applyRemoteOutputGain() {
    guard let peer, outputGain != 1.0 else { return }
    for receiver in peer.receivers {
      if let audioTrack = receiver.track as? RTCAudioTrack {
        audioTrack.source.volume = outputGain
      }
    }
  }

  private func shutdown() {
    pending?.reject("Could not prepare microphone and WebRTC")
    pending = nil
    id = nil
    outputGain = 1.0
    microphone?.isEnabled = false
    microphone = nil
    channel?.delegate = nil
    channel?.close()
    channel = nil
    peer?.delegate = nil
    peer?.close()
    peer = nil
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
      if self.peer === connection { self.applyRemoteOutputGain() }
    }
  }
  func peerConnection(
    _ connection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver,
    streams mediaStreams: [RTCMediaStream]
  ) {
    DispatchQueue.main.async {
      if self.peer === connection { self.applyRemoteOutputGain() }
    }
  }
  func peerConnection(_ connection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ connection: RTCPeerConnection) {}
  func peerConnection(_ connection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  func peerConnection(_ connection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ connection: RTCPeerConnection, didOpen channel: RTCDataChannel) {}
}
