/**
 * What she writes to the owner of her own accord is part of their conversation, also where memory may
 * not keep it. On the real daemon runtime with scripted models.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { count, MAC, session } from "./chat-lane-fixture.ts";
import { dm, fixture, now } from "./message-wakes-fixture.ts";
import { ControlSocket, FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";

useBrainDaemon();

const TIP = "Lunch with Ilo on Monday runs into your pottery class.";

/** The owner at the computer, where messages wake her. Time passes only as a test lets it. */
async function owner(clock: ReturnType<typeof stoppedClock>) {
  const wakes = fixture();
  const realtime = new FakePhoneRealtime();
  const { work, onCall: askOnCall } = await session({
    ...wakes.options,
    whatsappEnabled: () => true,
    realtime,
  });
  const posts = () =>
    work.ledger.replay(MAC, 0).events.filter(({ eventId }) => eventId.startsWith("own-post:"));

  return {
    work,
    posts,
    askOnCall,
    /** What the owner types, and all that her thread then has. */
    async typed(words: string, says = "Fine.") {
      const { say } = await work.owner(MAC);
      const requests = await clock.through(say(crypto.randomUUID(), words, [], [{ says }]));
      await clock.pass(1000);
      return requests[0]!.text;
    },
    /** Somebody writes, and she considers it. Returns what she knew as she did. */
    async wake(text?: string) {
      const turn = wakes.turns.length;
      const before = posts().length;
      wakes.next(`message ${turn}`);
      await work.runtime.whatsappActivity(dm, now());
      await clock.pass(5000);
      await until(() => wakes.turns[turn]);
      // Nobody recorded what the message drew on.
      await wakes.finish(turn, text, "unknown");
      if (text) await until(() => posts().length > before);
      await clock.pass(1000);
      return JSON.stringify(wakes.turns[turn]!.operator.actions);
    },
    /** What long-term memory may be offered of what was said in her threads. */
    offeredToMemory: () =>
      work.ledger.database
        .query<{ text: string }, []>(
          "SELECT capture_text AS text FROM brain_transcript_entries WHERE capture_text IS NOT NULL",
        )
        .all()
        .map(({ text }) => text)
        .join("\n"),
    /** What the last call was told as it began. */
    onCall() {
      const { persona, contextSnapshot } = realtime.created.at(-1)!;
      return persona.effectiveLiveInstructions + JSON.stringify(contextSnapshot);
    },
  };
}

test("a tip stays known to later wakes and in the chat, and so does what the owner says to it", async () => {
  using clock = stoppedClock();
  const { typed, wake, posts, offeredToMemory } = await owner(clock);
  await typed("Good morning");

  expect(await wake(TIP)).not.toContain(TIP);
  const again = "Once more: Monday's lunch and the pottery class overlap.";
  expect(await wake(again)).toContain(TIP);
  expect(posts().map(({ ingestionPolicy }) => ingestionPolicy)).toEqual(["exclude", "exclude"]);

  // The thread of the chat was open before she wrote.
  const answer = "You told me already. The pottery class is only a placeholder.";
  const asked = await typed(answer, "Then I leave it be.");
  for (const text of [TIP, again]) expect(count(asked, text)).toBe(1);
  // It has them from then on, and they are not told as news again.
  const next = await typed("Thanks");
  for (const text of [TIP, again]) expect(count(next, text)).toBe(1);

  const third = await wake();
  for (const text of [TIP, again, answer, "Then I leave it be."]) expect(third).toContain(text);
  // Memory gets neither of them, and goes on with the rest of the chat.
  for (const text of [TIP, again]) expect(offeredToMemory()).not.toContain(text);
  expect(offeredToMemory()).toContain("Then I leave it be.");
});

test("the first thread of the chat is told the tip once, though it begins with the history of a call", async () => {
  using clock = stoppedClock();
  const { askOnCall, typed, wake, posts } = await owner(clock);
  await clock.through(askOnCall("Check on the ferns", "They need water."));
  await clock.pass(1000);
  await wake(TIP);
  expect(posts()).toHaveLength(1);

  const first = await typed("What meeting is that?");
  expect(first).toContain("Check on the ferns");
  expect(count(first, TIP)).toBe(1);
  expect(count(await typed("Thanks"), TIP)).toBe(1);
});

test("a call with the owner and its work know the tip, and somebody else's call does not", async () => {
  using clock = stoppedClock();
  const { work, typed, wake, onCall } = await owner(clock);
  await typed("Good morning");
  await wake(TIP);

  const caller = {
    sessionChannel: "phone_call",
    callerNumber: "+34600000001",
    callDirection: "inbound",
  } as const;
  const line = await ControlSocket.open(`ws://127.0.0.1:${work.runtime.port}/v1/control`);
  onCleanup(() => line.close());
  const epoch = await line.start("line", caller);
  await clock.through(openCall(work.runtime, "line", epoch, caller));
  expect(onCall()).not.toContain("pottery");

  const { socket } = await work.owner(MAC);
  await clock.through(openCall(work.runtime, MAC, socket.epoch));
  expect(onCall()).toContain(TIP);
  const asked = work.requests.length;
  await clock.through(
    work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: "move-lunch",
      name: "delegate_to_operator",
      instruction: "Find another day for lunch",
    }),
  );
  await clock.until(() => work.requests.length > asked);
  expect(work.requests[asked]!.text).toContain(TIP);
});
