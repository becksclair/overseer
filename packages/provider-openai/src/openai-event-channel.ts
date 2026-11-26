import type { OwningClientSession } from "@overseer/protocol";

export function createOpenAiEventChannel(
  peer: Pick<RTCPeerConnection, "createDataChannel">,
  dcid: OwningClientSession["openaiDataChannelId"],
) {
  const channel = peer.createDataChannel(
    "oai-events",
    dcid === undefined ? undefined : { negotiated: true, id: dcid },
  );
  let started = false;
  const pending: string[] = [];
  return {
    channel,
    get sessionStarted() {
      return started;
    },
    markSessionStarted() {
      started = true;
      for (const message of pending.splice(0)) channel.send(message);
    },
    send(event: unknown) {
      if (channel.readyState !== "open") return false;
      const message = JSON.stringify(event);
      if (started) channel.send(message);
      else pending.push(message);
      return true;
    },
  };
}
