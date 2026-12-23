import { describe, expect, test } from "bun:test";
import { createDesktopCommand } from "./desktop-state.ts";

describe("desktop voice state", () => {
  test("builds a fenced desktop command", () => {
    const command = createDesktopCommand(
      { sessionId: "voice-1", connectionEpoch: 2, provider: "openai" },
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
