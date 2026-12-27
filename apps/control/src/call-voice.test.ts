import { beforeEach, describe, expect, test } from "bun:test";
import { type Basis, NOTHING } from "./call-reads.ts";
import { recordedVoice } from "./call-voice.ts";
import { FakePhoneRealtime } from "./phone-runtime-fixture.ts";

const call = { voiceSessionId: "kitchen", providerSessionId: "leg" };
const basis: Basis = { tasks: ["task"] };
/** What happened, in order. */
let events: string[];
let isRecorded: boolean;
/** What a note was given to be said later, and what a message asks before it goes out. */
let later: { toSay?: () => string | undefined; isCurrent?: () => boolean };
beforeEach(() => {
  [events, isRecorded, later] = [[], true, {}];
});

const tell = (name: string) => (input: typeof later & object) => {
  expect(input).not.toHaveProperty("restsOn");
  events.push(name);
  later = input;
  return true;
};
const voice = () => {
  const gateway = Object.assign(new FakePhoneRealtime(), {
    noteWatch: tell("noteWatch"),
    addBackground: tell("addBackground"),
    deliverVisualAnswer: tell("deliverVisualAnswer"),
    sendFunctionOutput: async (input: object) => void tell("sendFunctionOutput")(input),
  });
  return recordedVoice(gateway, ({ providerSessionId }, { tasks }) => {
    events.push(`record ${providerSessionId} ${tasks?.join()}`);
    return isRecorded;
  });
};
const note = { ...call, key: "card", brief: "A card is waiting.", sources: [] };
const output = { ...call, providerCallId: "asked", output: "Done", createResponse: false };

describe("what a call is told is recorded", () => {
  test("before it goes out", async () => {
    voice().noteWatch!({ ...note, restsOn: () => basis });
    await voice().sendFunctionOutput({
      ...output,
      sources: [],
      outcomeKnownAt: undefined,
      restsOn: basis,
    });
    expect(events).toEqual([
      "record leg task",
      "noteWatch",
      "record leg task",
      "sendFunctionOutput",
    ]);
  });

  test("again when a note is said later, since the work can have read more", () => {
    voice().noteWatch!({
      ...note,
      toSay: () => "It was sent.",
      outcomeKnownAt: undefined,
      restsOn: basis,
    });
    events = [];
    expect(later.toSay!()).toBe("It was sent.");
    expect(events).toEqual(["record leg task"]);
    isRecorded = false;
    expect(later.toSay!()).toBeUndefined();
  });

  test("only once a message that waits is sure to go out", () => {
    let isCurrent = false;
    const input = { ...call, brief: "News", isCurrent: () => isCurrent, restsOn: basis };
    voice().addBackground!({ ...input, trust: "daemon", sources: [] });
    expect(later.isCurrent!()).toBe(false);
    expect(events).toEqual(["addBackground"]);
    isCurrent = true;
    expect(later.isCurrent!()).toBe(true);
    expect(events).toEqual(["addBackground", "record leg task"]);
  });
});

test("a call is told nothing that could not be recorded", async () => {
  isRecorded = false;
  expect(voice().noteWatch!({ ...note, restsOn: basis })).toBe(false);
  expect(
    voice().sendFunctionOutput({
      ...output,
      sources: [],
      outcomeKnownAt: undefined,
      restsOn: basis,
    }),
  ).rejects.toThrow("could not be recorded");
  expect(events).not.toContain("noteWatch");
  expect(events).not.toContain("sendFunctionOutput");
});

test("what rests on nothing that can be taken back needs no record", () => {
  isRecorded = false;
  expect(voice().noteWatch!({ ...note, restsOn: NOTHING })).toBe(true);
  expect(events).toEqual(["noteWatch"]);
});
