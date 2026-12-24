import { expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorEvent,
} from "@overseer/operator-contract";
import { createBookingReader, type BookingCall } from "./booking-reader.ts";

const call: BookingCall = {
  callClock: "Thursday, 24 December 2026 at 12:00, Europe/Madrid (UTC+01:00)",
  goal: "Reserva una mesa para dos mañana a las ocho.",
  venueName: "Taberna del Mar",
  turns: [{ speaker: "venue", text: "Reservada, mañana a las ocho." }],
};
const event = {
  title: "Mesa para dos",
  start: "2026-12-25T20:00:00+01:00",
  end: "2026-12-25T21:30:00+01:00",
};

function readerThatHears(reply?: string) {
  const dispatched: [OperatorAction, OperatorDispatchContext | undefined][] = [];
  const target = { projectId: "brain", threadId: "ephemeral:booking" } as const;
  let discarded = 0;
  const model = { instanceId: "brain", model: "reader", options: [] };
  const read = createBookingReader({
    model: () => model,
    brain: {
      createEphemeral: async () => ({
        target: { ...target, model },
        reconcile: async () => undefined,
        dispatch: async (action, context) => {
          dispatched.push([action, context]);
          return { kind: "accepted", commandId: action.commandId };
        },
        events: async () =>
          (async function* (): AsyncGenerator<OperatorEvent> {
            const { threadId } = target;
            if (reply === undefined) {
              yield { kind: "failed", threadId, eventId: "end", message: "down" };
              return;
            }
            yield {
              kind: "assistant-text",
              threadId,
              eventId: "text",
              messageID: "text",
              text: reply,
              finalized: true,
            };
            yield { kind: "completed", threadId, eventId: "end" };
          })(),
      }),
      discard: async () => void discarded++,
    },
  });
  return { read, dispatched, discarded: () => discarded };
}

test("the reader gets the finished call and no tools", async () => {
  const settled = { appointment: "settled", event } as const;
  const reader = readerThatHears("```json\n" + JSON.stringify(settled) + "\n```");
  expect(await reader.read(call, "phone-1")).toEqual(settled);
  const [action, context] = reader.dispatched[0]!;
  expect(action).toMatchObject({ kind: "prompt", text: JSON.stringify(call) });
  expect(context?.tools).toBeUndefined();
  expect(reader.discarded()).toBe(1);
});

test("a slot without its offset, or an answer that is not one, is no appointment", async () => {
  const local = { ...event, start: "2026-12-25T20:00:00" };
  for (const reply of [
    JSON.stringify({ appointment: "settled", event: local }),
    JSON.stringify({ appointment: "settled" }),
    "It is booked for tomorrow.",
  ]) {
    const reader = readerThatHears(reply);
    await expect(reader.read(call, "phone-1")).rejects.toThrow();
    expect(reader.discarded()).toBe(1);
  }
  expect(await readerThatHears().read(call, "phone-1")).toBeUndefined();
});
