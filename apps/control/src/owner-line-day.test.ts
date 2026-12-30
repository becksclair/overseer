/** What the owner has on that day, on their unlocked phone line, with the real daemon and gateway. */
import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { dayWith, incoming, type LiveAppend, passphrase } from "./owner-line-fixture.ts";
import { putPhoneLineSettings } from "./phone-runtime-fixture.ts";

useBrainDaemon();

const CHOIR = "Choir rehearsal";
const READ_MS = 20;

const isThought = ({ type }: LiveAppend) => type === "session.thinking.append";

/** `reads` says what Live does with their day, each time that it comes. */
async function ownersCall(
  reads: (times: number) => "takes" | "refuses" | "waits" = () => "takes",
  isAway = false,
) {
  const { day, extra } = dayWith(CHOIR);
  day.isAway = isAway;
  /** What she was given, in its order, and how often she was given their day. */
  const given: LiveAppend[] = [];
  let days = 0;
  let finish: (() => void) | undefined;
  /** What the judge of each turn was told that she has. */
  const judged: (readonly string[])[] = [];
  const handedOver: string[] = [];
  const call = await incoming(extra, false, undefined, {
    personaId: "marta",
    // Each millisecond of a test is costly here, so no turn waits for long.
    timing: { userTurnGapMs: 5, delegatedTurnGapMs: 5, missedDelegationMs: 5 },
    classify: async ({ ownerBriefingCovers, onKnownPlans }) => {
      judged.push(ownerBriefingCovers ?? []);
      return onKnownPlans?.() ? "none" : "delegate";
    },
    onFunctionCall: async ({ name }) => void handedOver.push(name),
    onAppend(append, answer) {
      const isDay = append.content.includes(CHOIR);
      const does = isDay ? reads(++days) : "takes";
      const isTaken = does !== "refuses";
      const read = () => {
        if (isTaken) given.push(append);
        answer(isTaken);
      };
      if (does === "waits") finish = read;
      else setTimeout(read, READ_MS);
    },
  });
  const clock = stoppedClock();
  const hers = () => given.filter(({ content }) => content.includes(CHOIR));
  return {
    ...call,
    clock,
    day,
    given,
    judged,
    handedOver,
    days: () => days,
    hers,
    /** Live has read what waited. */
    finish: () => finish!(),
    async unlock() {
      call.hear(`${passphrase}.`);
      if (day.isAway)
        await clock.until(
          () => day.looks > 0 && given.some(isThought),
          "the word that there is none",
        );
      else await clock.until(() => days > 0, "their day");
    },
    /** They ask, and she hands it over herself. */
    async asks(startMs: number) {
      call.hear("What do I have today?", startMs);
      call.emit({ type: "session.delegation.created", delegation: { id: `ask-${startMs}` } });
      const before = judged.length;
      await clock.until(() => judged.length > before, "the judge");
      await clock.pass(READ_MS);
    },
    [Symbol.dispose]: () => clock[Symbol.dispose](),
  };
}

test("she has their day as soon as Live has read it to her, right behind their standing rules", async () => {
  using call = await ownersCall();
  await call.unlock();
  await call.asks(20_000);
  expect(call.judged).toEqual([expect.arrayContaining(["calendar"])]);
  expect(call.handedOver).toEqual([]);
  const at = call.given.findIndex(({ content }) => content.includes(CHOIR));
  expect(call.given[at]!.type).toBe("session.thinking.append");
  expect(at).toBeLessThanOrEqual(2);
});

test("a day that Live refuses comes again, and she counts as having it only then", async () => {
  using call = await ownersCall((times) => (times === 1 ? "refuses" : "waits"));
  await call.unlock();
  await call.clock.until(() => call.days() === 2, "their day again");
  expect(call.hers()).toEqual([]);
  call.finish();
  await call.asks(20_000);
  expect(call.hers()).toHaveLength(1);
  expect(call.judged).toEqual([expect.arrayContaining(["calendar"])]);
});

test("a day that Live never takes is looked up when they ask", async () => {
  using call = await ownersCall(() => "refuses");
  await call.unlock();
  await call.clock.until(() => call.days() > 1, "their day again");
  await call.clock.pass(3 * READ_MS);
  await call.asks(20_000);
  expect(call.judged).toEqual([expect.not.arrayContaining(["calendar"])]);
  expect(call.handedOver).toEqual(["delegate_to_operator"]);
});

test("what she answers before she has been read their day is looked up after all", async () => {
  using call = await ownersCall(() => "waits");
  await call.unlock();
  call.hear("What do I have today?", 20_000);
  await call.clock.pass(20);
  call.says("Nothing at all today.", 21_000);
  await call.clock.pass(20);
  call.finish();
  await call.clock.until(() => call.handedOver.length > 0, "the lookup");
  expect(call.judged).toEqual([expect.not.arrayContaining(["calendar"])]);

  // From now on she has it.
  await call.asks(40_000);
  expect(call.judged.at(-1)).toContain("calendar");
  expect(call.handedOver).toHaveLength(1);
});

test("after a compaction she is read their day again, as it is by then", async () => {
  using call = await ownersCall();
  await call.unlock();
  await call.asks(20_000);
  expect(call.hers()).toHaveLength(1);

  call.day.start = "2030-05-14T17:30:00Z";
  for (const usage_ratio of [0.92, 0.31])
    call.emit({
      type: "session.usage.updated",
      usage: { seconds: 60 },
      context_window: { usage_ratio },
    });
  await call.clock.until(() => call.hers().length === 2, "their day again");
  expect(call.hers()[1]!.content).toContain("7:30: Choir");
  await call.asks(40_000);
  expect(call.judged.at(-1)).toContain("calendar");
});

test("a day that moves during the call reaches her", async () => {
  using call = await ownersCall();
  await call.unlock();
  await call.asks(20_000);
  call.day.start = "2030-05-14T17:30:00Z";
  await putPhoneLineSettings(call.work.runtime, {});
  await call.clock.until(() => call.hers().length === 2, "the change");
  expect(call.hers()[1]!.content).toContain("7:30: Choir");
});

test("a calendar that could not be read as the line opened comes as reliably once it can", async () => {
  using call = await ownersCall((times) => (times === 1 ? "refuses" : "waits"), true);
  await call.unlock();
  await call.asks(20_000);
  expect(call.judged.at(-1)).not.toContain("calendar");

  call.day.isAway = false;
  await putPhoneLineSettings(call.work.runtime, {});
  await call.clock.until(() => call.days() === 2, "their day again");
  call.says("Give me a second.", 30_000);
  expect(call.hers()).toEqual([]);
  call.finish();
  await call.asks(40_000);
  expect(call.hers()).toHaveLength(1);
  expect(call.judged.at(-1)).toContain("calendar");
});

test("a change that Live never takes is looked up when they ask", async () => {
  using call = await ownersCall((times) => (times === 1 ? "takes" : "refuses"));
  await call.unlock();
  await call.asks(20_000);
  expect(call.judged.at(-1)).toContain("calendar");
  call.day.start = "2030-05-14T17:30:00Z";
  await putPhoneLineSettings(call.work.runtime, {});
  await call.clock.until(() => call.days() > 2, "the change again");
  await call.clock.pass(3 * READ_MS);
  await call.asks(40_000);
  expect(call.judged.at(-1)).not.toContain("calendar");
  expect(call.handedOver).toEqual(["delegate_to_operator"]);
});
