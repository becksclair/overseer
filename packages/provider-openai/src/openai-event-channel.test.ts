import { describe, expect, mock, test } from "bun:test";
import { OPENAI_WEBRTC_DATA_CHANNEL_ID } from "@overseer/protocol";
import { createOpenAiEventChannel } from "./openai-event-channel.ts";

describe("OpenAI event channel", () => {
  test.each([undefined, OPENAI_WEBRTC_DATA_CHANNEL_ID])(
    "uses the daemon's advertised channel and waits for session.started (dcid %s)",
    (dcid) => {
      const channel = { readyState: "open", send: mock() };
      const createDataChannel = mock(() => channel as unknown as RTCDataChannel);
      const events = createOpenAiEventChannel({ createDataChannel }, dcid);
      expect(createDataChannel).toHaveBeenCalledWith(
        "oai-events",
        dcid === undefined ? undefined : { negotiated: true, id: 4 },
      );
      events.send({ type: "first" });
      expect(channel.send).not.toHaveBeenCalled();
      events.markSessionStarted();
      events.markSessionStarted();
      events.send({ type: "second" });
      expect(channel.send.mock.calls).toEqual([['{"type":"first"}'], ['{"type":"second"}']]);
      channel.readyState = "closed";
      events.send({ type: "late" });
      expect(channel.send).toHaveBeenCalledTimes(2);
    },
  );
});
