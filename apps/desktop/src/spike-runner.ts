window.runSpike = async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const context = new AudioContext();
  const destination = context.createMediaStreamDestination();
  const source = context.createMediaStreamSource(stream);
  source.connect(destination);
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("oai-events");
  for (const track of destination.stream.getAudioTracks()) peer.addTrack(track, destination.stream);
  const events: string[] = [];
  const eventTimes: Record<string, unknown> = {};
  let cancelSentAt: number | undefined;
  channel.addEventListener("message", (message) => {
    try {
      const value = JSON.parse(String(message.data)) as Record<string, any>;
      if (value.type) {
        events.push(value.type);
        eventTimes[value.type] ??= performance.now();
        if (value.type === "response.done") eventTimes.responseDoneStatus = value.response?.status;
        if (value.type === "error")
          eventTimes.error = {
            code: value.error?.code,
            type: value.error?.type,
            message: value.error?.message,
          };
      }
    } catch {
      /* spike diagnostics only */
    }
  });
  let openai: Record<string, unknown> = { available: false, reason: "not attempted" };
  await peer.setLocalDescription(await peer.createOffer());
  const call = await window.overseer.createCall(peer.localDescription?.sdp ?? "");
  if (call.available) {
    const callId = call.callId;
    await peer.setRemoteDescription({ type: "answer", sdp: call.answerSdp });
    const sidebandPromise = window.overseer.sideband(callId);
    const started = performance.now();
    while (channel.readyState !== "open" && performance.now() - started < 15_000)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (channel.readyState === "open") {
      channel.send(
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Speak continuously for at least ten seconds about why reliable voice operators need explicit cancellation.",
              },
            ],
          },
        }),
      );
      channel.send(
        JSON.stringify({
          type: "response.create",
          response: {
            output_modalities: ["audio"],
            instructions:
              "Speak continuously for at least ten seconds about why reliable voice operators need explicit cancellation.",
          },
        }),
      );
      const responseStarted = performance.now();
      while (
        !eventTimes["output_audio_buffer.started"] &&
        performance.now() - responseStarted < 10_000
      )
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (eventTimes["output_audio_buffer.started"]) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        cancelSentAt = performance.now();
        channel.send(JSON.stringify({ type: "response.cancel" }));
        channel.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
        while (
          (!eventTimes["output_audio_buffer.cleared"] ||
            eventTimes.responseDoneStatus === undefined) &&
          performance.now() - cancelSentAt < 5_000
        )
          await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const sideband = await sidebandPromise;
    openai = {
      available: true,
      pass:
        peer.connectionState === "connected" &&
        channel.readyState === "open" &&
        Boolean(eventTimes["output_audio_buffer.started"]) &&
        Boolean(eventTimes["output_audio_buffer.cleared"]) &&
        eventTimes.responseDoneStatus === "cancelled" &&
        sideband.pass === true,
      connectionState: peer.connectionState,
      dataChannelState: channel.readyState,
      callIdPresent: Boolean(callId),
      events,
      error: eventTimes.error,
      audioStarted: Boolean(eventTimes["output_audio_buffer.started"]),
      audioCleared: Boolean(eventTimes["output_audio_buffer.cleared"]),
      cancelToClearMs:
        cancelSentAt && typeof eventTimes["output_audio_buffer.cleared"] === "number"
          ? Math.round(eventTimes["output_audio_buffer.cleared"] - cancelSentAt)
          : undefined,
      responseDoneStatus: eventTimes.responseDoneStatus,
      sideband,
    };
  } else openai = call;
  const result = {
    microphone: {
      pass: stream.getAudioTracks().length > 0,
      tracks: stream.getAudioTracks().length,
      settings: stream.getAudioTracks()[0]?.getSettings(),
    },
    speaker: { audioContextState: context.state, sampleRate: context.sampleRate },
    openai,
  };
  peer.close();
  stream.getTracks().forEach((track) => track.stop());
  await context.close();
  return result;
};
