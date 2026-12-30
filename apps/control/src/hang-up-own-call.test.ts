import { expect, spyOn, test } from "bun:test";
import { voiceLine } from "./voice-line-fixture.ts";

const OTHER = { callId: "cell-2", callerNumber: "+34600111222" };

test.each([
  // The phone has named the call of the session, whatever is known of the line.
  ["whose phone has named it", "cell-1", false, false, { ended: true }, ["cell-1"]],
  [
    "whose phone has named it, with another on the line",
    "cell-1",
    false,
    true,
    { ended: true },
    [],
  ],
  // An old app names none, so it is the one that the line had when this began.
  ["of an old app", "", true, false, { ended: true }, ["cell-1"]],
  ["of an old app, with another on the line", "", true, true, { ended: true }, []],
  ["of an old app, and nobody knows whose the line is", "", false, true, { kind: "denied" }, []],
  ["of an old app that says nothing of its calls", "", false, false, { ended: true }, [undefined]],
])(
  "a hang-up after a goodbye ends only the call it is for: one %s",
  async (_, named, isKnown, isTaken, result, ended) => {
    const line = await voiceLine();
    if (isKnown) await line.cellular("active", "inbound");
    const { sessionId, status } = await line.connectVoice("inbound", named);
    expect(status).toBe(200);
    spyOn(line.gateway, "finishPhoneSpeech").mockImplementation(async () => {
      if (isTaken) await line.cellular("active", "inbound", OTHER);
      return undefined;
    });
    const end = await line.runtime.invokePhoneCallTool({
      sessionId,
      name: "end_phone_call",
      arguments: { reason: "Goodbye" },
    });
    expect(end).toMatchObject(result);
    const hangUps = line.phone.commands.filter(({ type }) => type === "end_call");
    expect(hangUps.map(({ callId }) => callId)).toEqual(ended);
  },
);
