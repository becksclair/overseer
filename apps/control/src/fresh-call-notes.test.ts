import { expect, test } from "bun:test";
import type { OperatorDispatchContext } from "@overseer/operator-contract";
import { ownClock } from "@overseer/test-support/clock";
import { z } from "zod";
import { type FreshCallNotes, freshCallNotes } from "./fresh-call-notes.ts";
import type { ObjectiveBrain } from "./objective-runner.ts";
import { FakeOperator, OPERATOR_MODEL } from "./runtime-fixture.ts";

ownClock();

const call = {
  now: "Wednesday",
  notedAt: "Tuesday",
  place: "Example Optician",
  goal: "Book an eye test for next Tuesday",
  notes: "Rebecca is free on Tuesday at 11:00",
  since: { owner: [] },
};
const written: FreshCallNotes = { notes: "Busy on Tuesday, 10:30 to 12:00", isAllCurrent: true };

/** Has the calendar beside a model that does what `think` says with its tools. */
function look(
  think: (use: (name: string, args: unknown) => Promise<unknown>) => Promise<void>,
  signal = new AbortController().signal,
) {
  const discarded: unknown[] = [];
  const operator = new FakeOperator();
  operator.events = async () => (async function* () {})();
  operator.dispatch = async (action, context?: OperatorDispatchContext) => {
    await think((name, args) => context!.tools!.invoke(name, args, { toolCallId: name }));
    return { kind: "accepted", commandId: action.commandId };
  };
  const notes = freshCallNotes({
    brain: {
      brain: {
        createEphemeral: async () => operator,
        discard: async (it: unknown) => void discarded.push(it),
      },
      model: () => OPERATOR_MODEL,
    } as unknown as ObjectiveBrain,
    reads: () => ({
      tools: [{ name: "calendar", description: "", inputSchema: z.object({}) }],
      invoke: async () => ({ kind: "untrusted", source: "calendar", data: "Vet, 10:30 to 12:00" }),
    }),
    signal,
    call,
    rules: () => undefined,
  });
  return { notes, discarded, operator };
}

test("reads what the chat can read and gives the notes as they stand now", async () => {
  let read: unknown;
  const { notes, discarded, operator } = look(async (use) => {
    read = await use("calendar", {});
    await use("write_call_notes", written);
    // They are final.
    expect(await use("write_call_notes", { ...written, notes: "Free" })).toMatchObject({
      kind: "denied",
    });
  });
  expect(await notes).toEqual(written);
  expect(read).toMatchObject({ data: "Vet, 10:30 to 12:00" });
  expect(discarded).toEqual([operator]);
});

test("leaves the notes as they are when it ends without any", async () => {
  expect(await look(async () => {}).notes).toBeUndefined();
});

test("keeps notes that were given before the model broke off", async () => {
  const { notes } = look(async (use) => {
    await use("write_call_notes", written);
    throw new Error("lost connection");
  });
  expect(await notes).toEqual(written);
});

test("ends with whoever asked for it", async () => {
  const over = new AbortController();
  const { notes } = look(() => new Promise(() => {}), over.signal);
  over.abort();
  await expect(notes).rejects.toMatchObject({ name: "AbortError" });
});

test("does not wait for a model that never answers", async () => {
  await expect(look(() => new Promise(() => {})).notes).rejects.toMatchObject({
    name: "TimeoutError",
  });
});
