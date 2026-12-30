import { describe, expect, test } from "bun:test";
import {
  bindVoiceCallTools,
  endVoiceCallToolName,
  type VoiceCallEndRequest,
  type VoiceCallToolEvent,
} from "./voice-call-tools.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";

describe("bindVoiceCallTools", () => {
  test("ends an active voice call, is idempotent on repeat, and emits telemetry", async () => {
    const requests: VoiceCallEndRequest[] = [];
    const events: VoiceCallToolEvent[] = [];
    let active = true;
    const binding = bindVoiceCallTools({
      sessionId: "sess-1",
      isVoiceCallActive: () => active,
      isFromCall: true,
      requestEnd: async (input) => {
        requests.push(input);
        return { ok: true, ending: true, reason: input.reason };
      },
      onEvent: (event) => events.push(event),
    });

    expect(binding.tools.map((tool) => tool.name)).toEqual([endVoiceCallToolName]);

    const first = await binding.invoke(
      endVoiceCallToolName,
      { reason: "User asked to hang up" },
      { toolCallId: "tc-1" },
    );
    expect(first).toMatchObject({
      ok: true,
      ending: true,
      reason: "User asked to hang up",
    });
    expect(requests).toEqual([
      { sessionId: "sess-1", reason: "User asked to hang up", waitForResult: false },
    ]);

    active = false;
    const repeat = await binding.invoke(endVoiceCallToolName, {}, { toolCallId: "tc-2" });
    expect(repeat).toMatchObject({
      ok: true,
      ending: true,
    });
    expect(requests).toHaveLength(1);
    expect(events.map((event) => event.outcome)).toEqual(["completed", "idempotent"]);
  });

  test.each([
    ["to hear the result first", true, { hearResultFirst: true }, true],
    ["it left for later", true, { hearResultFirst: false }, false],
    [
      "something from the chat, where no work is waited for",
      false,
      { hearResultFirst: true },
      false,
    ],
  ])("the line waits only if they want %s", async (_what, isFromCall, args, waits) => {
    const requests: VoiceCallEndRequest[] = [];
    const binding = bindVoiceCallTools({
      sessionId: "sess-5",
      isVoiceCallActive: true,
      isFromCall,
      requestEnd: (input) => (requests.push(input), { ok: true }),
    });
    const ended = JSON.stringify([
      await binding.invoke(endVoiceCallToolName, args, { toolCallId: "first" }),
      await binding.invoke(endVoiceCallToolName, {}, { toolCallId: "again" }),
    ]);
    expect(requests).toMatchObject([{ waitForResult: waits }]);
    // Work that they asked for on the call has nobody to say goodbye to once that closes.
    expect(ended.split(NOTHING_TO_ADD)).toHaveLength(isFromCall && !waits ? 3 : 1);
  });

  test("denies when no voice call is active or arguments are invalid", async () => {
    const events: VoiceCallToolEvent[] = [];
    const binding = bindVoiceCallTools({
      sessionId: "sess-2",
      isVoiceCallActive: () => false,
      requestEnd: () => {
        throw new Error("should not be called");
      },
      onEvent: (event) => events.push(event),
    });

    const inactive = await binding.invoke(endVoiceCallToolName, {}, { toolCallId: "tc-inactive" });
    expect(inactive).toEqual({ kind: "denied", reason: "There is no active voice call to end." });

    const badArgs = await binding.invoke(
      endVoiceCallToolName,
      { reason: "   ", extra: true },
      { toolCallId: "tc-bad" },
    );
    expect(badArgs).toEqual({ kind: "denied", reason: "Invalid end_voice_call arguments." });
    expect(events.map((event) => event.outcome)).toEqual(["denied", "denied"]);
  });

  test("a call that is over already is no failure, and a later one is left alone", async () => {
    const events: VoiceCallToolEvent[] = [];
    const binding = bindVoiceCallTools({
      sessionId: "sess-4",
      isVoiceCallActive: true,
      isCallOver: () => true,
      requestEnd: () => {
        throw new Error("should not be called");
      },
      onEvent: (event) => events.push(event),
    });
    const result = await binding.invoke(endVoiceCallToolName, {}, { toolCallId: "late" });
    expect(result).toMatchObject({ ok: true, ended: true });
    expect(events.map((event) => event.outcome)).toEqual(["idempotent"]);
  });

  test("shares a single in-flight hangup request across concurrent calls", async () => {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const binding = bindVoiceCallTools({
      sessionId: "sess-3",
      isVoiceCallActive: true,
      requestEnd: async (input) => {
        calls += 1;
        await gate.promise;
        return { ok: true, ending: true, reason: input.reason };
      },
    });

    const first = binding.invoke(endVoiceCallToolName, { reason: "first" }, { toolCallId: "c1" });
    const second = binding.invoke(endVoiceCallToolName, { reason: "second" }, { toolCallId: "c2" });
    gate.resolve();

    expect(await first).toMatchObject({ ok: true, ending: true, reason: "first" });
    expect(await second).toMatchObject({ ok: true, ending: true, reason: "second" });
    expect(calls).toBe(1);
  });
});
