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

type Use = (name: string, args: unknown) => Promise<unknown>;
const untrusted = (data: unknown) => ({ kind: "untrusted", source: "calendar", data });

/** Has the calendar beside a model that does what `think` says with its tools. */
function look(
  think: (use: Use) => Promise<void>,
  signal = new AbortController().signal,
  read: (args: unknown) => unknown = () => untrusted("Vet, 10:30 to 12:00"),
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
      invoke: async (_name, args) => read(args),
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
    await use("calendar", {});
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

test.each([
  ["failed", () => ({ kind: "unavailable", reason: "The calendar did not answer" })],
  ["broke off", () => Promise.reject(new Error("lost connection"))],
  ["was cut short", () => untrusted({ events: [], hasMore: true })],
  ["shows an older state", () => untrusted({ phone: { battery: { lastKnown: true } } })],
])("notes do not count as current if a lookup %s", async (_what, second) => {
  const { notes } = look(
    async (use) => {
      await use("calendar", { day: 1 });
      await use("calendar", { day: 2 }).catch(() => {});
      await use("write_call_notes", written);
    },
    undefined,
    (args) => ((args as { day: number }).day === 1 ? untrusted({ events: [] }) : second()),
  );
  expect(await notes).toEqual({ ...written, isAllCurrent: false });
});

test("notes count as current once a long list was read to its end", async () => {
  const { notes } = look(
    async (use) => {
      await use("calendar", { day: 1 });
      await use("calendar", { day: 1, offset: 35 });
      await use("write_call_notes", written);
    },
    undefined,
    (args) => untrusted({ events: [], hasMore: !(args as { offset?: number }).offset }),
  );
  expect(await notes).toEqual(written);
});

test("the notes wait for lookups that are still running", async () => {
  const reading = Promise.withResolvers<unknown>();
  const { notes } = look(
    async (use) => {
      const read = use("calendar", {});
      expect(await use("write_call_notes", written)).toMatchObject({ kind: "denied" });
      reading.resolve(untrusted("Vet, 10:30 to 12:00"));
      await read;
      expect(await use("write_call_notes", written)).toEqual({ saved: true });
    },
    undefined,
    () => reading.promise,
  );
  expect(await notes).toEqual(written);
});

test.each([
  ["was looked up", async () => {}],
  ["but the list of apps was read", (use: Use) => use("list_connected_reads", {})],
  ["could be read", (use: Use) => use("calendar", {})],
])("there are no new notes if nothing %s", async (_what, before) => {
  const { notes } = look(
    async (use) => {
      await before(use);
      expect(await use("write_call_notes", written)).toMatchObject({ kind: "denied" });
    },
    undefined,
    () => ({ kind: "unavailable" }),
  );
  expect(await notes).toBeUndefined();
});
