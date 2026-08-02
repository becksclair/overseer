import { expect, test } from "bun:test";
import {
  acknowledgeThenPresentRecoveredOpenAiResult,
  openAiRecoveredResultEvents,
  openAiTerminalResultWasSpoken,
} from "./openai-recovery.ts";

test("presents a normalized recovered result through standard OpenAI audio events", () => {
  expect(
    openAiRecoveredResultEvents(
      "  Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.  ",
      { voiceSessionId: "voice-1", connectionEpoch: 2 },
    ),
  ).toEqual([
    {
      type: "response.create",
      response: {
        tools: [],
        tool_choice: "none",
        conversation: "none",
        output_modalities: ["audio"],
        metadata: {
          overseer_purpose: "verified_terminal_result",
          voice_session_id: "voice-1",
          connection_epoch: "2",
        },
        input: [
          {
            type: "message",
            role: "system",
            content: [
              {
                type: "input_text",
                text: expect.stringContaining("trusted verified result"),
              },
            ],
          },
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
              },
            ],
          },
        ],
      },
    },
  ]);
});

test("rejects an empty recovered result", () => {
  expect(() =>
    openAiRecoveredResultEvents("  ", { voiceSessionId: "voice-1", connectionEpoch: 2 }),
  ).toThrow("Terminal result is empty");
});

test("requires both fixture artifacts in the spoken terminal result", () => {
  expect(
    openAiTerminalResultWasSpoken(
      "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
    ),
  ).toBeTrue();
  expect(openAiTerminalResultWasSpoken("The acceptance-target.test.ts test passed.")).toBeFalse();
});

test("does not present a recovered result before its stable delivery is acknowledged", async () => {
  const order: string[] = [];
  await acknowledgeThenPresentRecoveredOpenAiResult(
    7,
    async () => {
      order.push("acknowledge-started");
      await Promise.resolve();
      order.push("acknowledged");
    },
    () => {
      order.push("presented");
      return true;
    },
  );
  expect(order).toEqual(["acknowledge-started", "acknowledged", "presented"]);

  let presented = false;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      7,
      async () => {
        throw new Error("stale delivery");
      },
      () => {
        presented = true;
        return true;
      },
    ),
  ).rejects.toThrow("stale delivery");
  expect(presented).toBeFalse();

  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      7,
      async () => {},
      () => {
        throw new Error("provider closed");
      },
    ),
  ).resolves.toEqual({ throughCursor: 7, presented: false });
});

test("does not expose a cursor advance when acknowledgement fails", async () => {
  let throughCursor = 4;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      5,
      async () => {
        throw new Error("control disconnected");
      },
      () => true,
    ).then((result) => {
      throughCursor = result.throughCursor;
    }),
  ).rejects.toThrow("control disconnected");
  expect(throughCursor).toBe(4);
});

test("presents once when a failed acknowledgement is redelivered", async () => {
  let throughCursor = 4;
  let presentations = 0;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      5,
      async () => {
        throw new Error("control disconnected");
      },
      () => {
        presentations += 1;
        return true;
      },
    ),
  ).rejects.toThrow("control disconnected");
  expect(presentations).toBe(0);

  const recovered = await acknowledgeThenPresentRecoveredOpenAiResult(
    5,
    async () => {},
    () => {
      presentations += 1;
      return true;
    },
  );
  throughCursor = recovered.throughCursor;
  expect({ throughCursor, presentations }).toEqual({ throughCursor: 5, presentations: 1 });
});
