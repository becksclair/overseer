import { describe, expect, test } from "bun:test";
import {
  activityForRealtimeEvent,
  createDesktopCommand,
  delegatedInstruction,
} from "./desktop-state.ts";

describe("desktop voice state", () => {
  test("maps realtime lifecycle events to orb activity", () => {
    expect(activityForRealtimeEvent("response.created", "listening")).toBe("thinking");
    expect(activityForRealtimeEvent("output_audio_buffer.started", "thinking")).toBe("speaking");
    expect(activityForRealtimeEvent("response.done", "speaking")).toBe("listening");
  });

  test("parses only the operator delegation tool", () => {
    expect(
      delegatedInstruction({
        type: "response.function_call_arguments.done",
        name: "delegate_to_operator",
        call_id: "call-1",
        arguments: JSON.stringify({ instruction: "Inspect the project" }),
      }),
    ).toEqual({ callId: "call-1", instruction: "Inspect the project" });
    expect(delegatedInstruction({ type: "response.done" })).toBeUndefined();
  });

  test("builds a fenced desktop command", () => {
    const command = createDesktopCommand(
      { sessionId: "voice-1", connectionEpoch: 2 },
      "TaskCancel",
      { reason: "Stop" },
      "task-1",
    );
    expect(command).toMatchObject({
      protocolVersion: 1,
      sessionId: "voice-1",
      connectionEpoch: 2,
      source: "desktop",
      taskId: "task-1",
      type: "TaskCancel",
    });
  });
});
