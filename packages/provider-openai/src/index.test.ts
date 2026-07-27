import { describe, expect, test } from "bun:test";
import { createBargeInController, parseRealtimeEvent, sidebandUrl } from "./index.ts";

describe("OpenAI realtime transport", () => {
  test("uses protocol events for barge-in", () => {
    const controller = createBargeInController();
    expect(controller.cancelResponse()).toEqual({ type: "response.cancel" });
    expect(controller.clearOutputBuffer()).toEqual({ type: "output_audio_buffer.clear" });
  });

  test("ignores malformed data channel messages", () => {
    expect(parseRealtimeEvent("not json")).toBeUndefined();
    expect(parseRealtimeEvent("{}")) .toBeUndefined();
    expect(parseRealtimeEvent('{"type":"session.created"}')?.type).toBe("session.created");
  });

  test("joins an existing call without a model query", () => {
    expect(sidebandUrl("rtc_test")).toBe("wss://api.openai.com/v1/realtime?call_id=rtc_test");
    expect(() => sidebandUrl("rtc_test&model=gpt-realtime")).toThrow("Invalid Realtime call ID");
  });
});
