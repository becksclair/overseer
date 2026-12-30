import { describe, expect, test } from "bun:test";
import {
  bindVoiceCallTools,
  endVoiceCallToolName,
  type VoiceCallEndRequest,
  type VoiceCallToolEvent,
} from "./voice-call-tools.ts";

describe("bindVoiceCallTools", () => {
  test("ends an active voice call, is idempotent on repeat, and emits telemetry", async () => {
    const requests: VoiceCallEndRequest[] = [];
    const events: VoiceCallToolEvent[] = [];
    let active = true;
    const binding = bindVoiceCallTools({
      sessionId: "sess-1",
      isVoiceCallActive: () => active,
      waitForResult: true,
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
      { sessionId: "sess-1", reason: "User asked to hang up", waitForResult: true },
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
