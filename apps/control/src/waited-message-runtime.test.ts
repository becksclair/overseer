/**
 * A message that is typed while she is busy waits for its turn, and then stands behind replies that
 * the owner did not have when they wrote it. On the real daemon runtime with a scripted model.
 */
import { expect, test } from "bun:test";
import { rename } from "node:fs/promises";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { append } from "./main-conversation-fixture.ts";
import { OwnerClock } from "./owner-clock.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { LATER_WORDS_NOT_SHOWN } from "./source-labels.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const HANDSET = "handset";
const WAITED = "and it waited until now";

async function busy(options: Parameters<typeof startTypedWork>[0] = {}) {
  const work = await startTypedWork(options);
  enrollPhone(work.ledger, HANDSET);
  /** Asks something that she is at work on until the returned function runs. */
  const start = async (
    { socket }: Awaited<ReturnType<typeof work.owner>>,
    session: string,
    id: string,
  ) => {
    const asked = work.requests.length;
    const finish = work.keepBusy();
    socket.send({
      ...task(session, socket.epoch, id, `Request ${id}`),
      source: session === "phone" ? "android" : "desktop",
    });
    await until(() => work.requests.length > asked);
    return finish;
  };
  /** Types a message that has to wait. What happens next has a later time than the message. */
  const leave = async (from: Awaited<ReturnType<typeof work.owner>>, id: string, words: string) => {
    await from.leave(id, words, []);
    const written = Date.parse(work.ledger.taskDispatchForCommand(id)!.createdAt);
    await until(() => Date.now() > written);
  };
  const answered = (session: string, count: number) =>
    until(() => outcomes(work.ledger, session).length === count);
  /** What the last message of a request to the model says, which is the owner's with its context. */
  const newest = (index: number) => {
    const messages = JSON.parse(work.requests[index]!.text) as { role: string }[];
    return JSON.stringify(messages.findLast(({ role }) => role === "user"));
  };
  return { ...work, work, start, leave, answered, newest };
}

test("a message that waited says when it was written and which replies came after it", async () => {
  const ownerClock = new OwnerClock();
  ownerClock.seenIn("Europe/Madrid");
  const { owner, start, leave, answered, newest, requests, ledger } = await busy({
    ownerClock,
  });
  const mac = await owner("mac");
  await mac.say("before", "Which bakeries are there?", [], []);
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "No, the other one");
  await leave(mac, "third", "And two loaves");
  finish();
  await answered("mac", 4);
  expect(requests).toHaveLength(4);

  expect(newest(1)).not.toContain(WAITED);
  const written = (id: string) => {
    const at = new Date(ledger.taskDispatchForCommand(id)!.createdAt);
    const inMadrid = (options: Intl.DateTimeFormatOptions) =>
      at.toLocaleString("en-GB", { ...options, timeZone: "Europe/Madrid" });
    const day = inMadrid({ weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const time = inMadrid({ hour: "2-digit", minute: "2-digit" });
    return `The owner wrote this message on ${day} at ${time} (Europe/Madrid)`;
  };
  expect(newest(2)).toContain(
    `${written("second")}, ${WAITED}. When they wrote it, your last reply here was not finished yet.`,
  );
  expect(newest(3)).toContain(
    `${written("third")}, ${WAITED}. When they wrote it, your last 2 replies here were not finished yet.`,
  );

  // The next one is written with every reply there.
  await mac.say("later", "Thank you", [], []);
  expect(newest(4)).not.toContain(WAITED);
});

test("one that brings along what was said on a call is told that it waited as well", async () => {
  const { owner, start, leave, answered, newest, ledger } = await busy({
    openAiRealtime: Object.assign(new FakePhoneRealtime(), { lastHiddenReply: () => ({}) }),
  });
  const mac = await owner("mac");
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "No, the other one");
  finish();
  await answered("mac", 2);
  expect(ledger.taskDispatchForCommand("second")!.transcriptTail).toBeDefined();
  expect(newest(1)).toContain(WAITED);
});

test("one that waited for work on another device is told so, whichever device it is", async () => {
  const { owner, start, leave, answered, newest } = await busy();
  const [mac, phone] = [await owner("mac"), await owner("phone", HANDSET)];
  const devices = [
    { from: mac, session: "mac", to: phone, other: "phone" },
    { from: phone, session: "phone", to: mac, other: "mac" },
  ];
  for (const [index, { from, session, to, other }] of devices.entries()) {
    const finish = await start(from, session, `job-${session}`);
    await leave(to, `waits-${other}`, "No, the other one");
    finish();
    await answered(other, index + 1);
    expect(newest(index * 2 + 1)).toContain(
      "your last reply on a call or another device was not finished yet.",
    );
  }
});

test.each([
  ["began after it was written", 61_000, true],
  ["had begun when it was written, and was recorded later", 1_000, false],
])("a spoken reply on a call counts if it %s", async (_, startMs, counts) => {
  const { work, owner, start, leave, newest, state } = await busy();
  const [mac, phone] = [await owner("mac"), await owner("phone", HANDSET)];
  const finish = await start(mac, "mac", "first");
  await openCall(work.runtime, "phone", phone.socket.epoch);
  const say = (role: "user" | "assistant", text: string, at: number) =>
    work.runtime.recordVoiceTurn({
      voiceSessionId: "phone",
      providerSessionId: "rtc_phone",
      role,
      text,
      sources: [],
      startMs: at,
    });
  await say("user", "Which one do you like?", 60_000);
  await leave(mac, "second", "No, the other one");
  await say("assistant", "The lighthouse.", startMs);
  mac.cancel("first");
  await until(() => state("first") === "cancelled");
  finish();
  await until(() => state("second") === "completed");
  expect(newest(1)).toContain("You: The lighthouse.");
  const words =
    "When they wrote it, at least your last reply on a call or another device was not finished";
  expect(newest(1).includes(words)).toBe(counts);
});

test("a restart keeps what is known of a message that waits", async () => {
  const { work, owner, start, leave, newest, requests, ledger, outages } = await busy();
  const mac = await owner("mac");
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "No, the other one");
  outages.add("mac");
  finish();
  await until(() => outcomes(ledger, "mac").length === 1);
  await work.restart();
  expect(ledger.taskDispatchForCommand("second")?.state).toBe("queued");
  outages.delete("mac");
  await owner("mac");
  await until(() => outcomes(ledger, "mac").length === 2);
  expect(requests).toHaveLength(2);
  expect(newest(1)).toContain("your last reply here was not finished yet.");
});

/** Words of the owner on a call that no model is shown. */
const sayHidden = (ledger: Ledger, session: string) => {
  const turnId = `voice:own:user:${session}`;
  append(ledger, session, {
    eventId: turnId,
    source: "openai",
    ingestionPolicy: "exclude",
    type: "UserTurnFinal",
    payload: { turnId, text: "Neither of them." },
  });
};

test("a request that was sent with the sign for hidden words is not brought again for them", async () => {
  const { owner, start, leave, answered, newest, ledger } = await busy();
  const mac = await owner("mac");
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "No, the other one");
  sayHidden(ledger, "mac");
  finish();
  await answered("mac", 2);
  expect(newest(1)).toContain(`${WAITED}. When they wrote it, your last reply here`);
  expect(newest(1)).toContain(LATER_WORDS_NOT_SHOWN);

  await mac.say("third", "Thank you", [], []);
  expect(newest(2)).not.toContain("No, the other one");
  expect(newest(2)).not.toContain(LATER_WORDS_NOT_SHOWN);
});

test("the sign is given once, also if nothing could be told of other sessions at first", async () => {
  let isPrivate = true;
  const { owner, start, leave, answered, newest, ledger } = await busy({
    isSessionExcludedFromHindsight: () => isPrivate,
  });
  const mac = await owner("mac");
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "No, the other one");
  sayHidden(ledger, "mac");
  finish();
  await answered("mac", 2);
  expect(newest(1)).toContain(LATER_WORDS_NOT_SHOWN);

  isPrivate = false;
  await mac.say("third", "Thank you", [], []);
  expect(newest(2)).not.toContain(LATER_WORDS_NOT_SHOWN);
});

test("hidden words that come after the sign was decided are signed by the next request", async () => {
  let isDue = false;
  let ledger: Ledger;
  const { owner, newest, ...work } = await busy({
    // The tools are bound once the prompt is written, and before the thread takes it.
    obsidianRead: () => {
      if (isDue) sayHidden(ledger, "mac");
      isDue = false;
      return undefined;
    },
  });
  ({ ledger } = work);
  const mac = await owner("mac");
  await mac.say("before", "Which bakeries are there?", [], []);
  // With something to tell, the prompt also notes how far it told.
  await (await owner("phone", HANDSET)).say("elsewhere", "Is the oven on?", [], []);
  isDue = true;
  await mac.say("asked", "The one by the station", [], []);
  expect(newest(2)).toContain("Is the oven on?");
  expect(newest(2)).not.toContain(LATER_WORDS_NOT_SHOWN);

  await mac.say("after", "Did you get that?", [], []);
  expect(newest(3)).toContain(`The one by the station ${LATER_WORDS_NOT_SHOWN}`);
  await mac.say("later", "Thank you", [], []);
  expect(newest(4)).not.toContain(LATER_WORDS_NOT_SHOWN);
});

test.each([
  ["and was followed by hidden words is told once, whole, with its reason and the sign", true],
  ["is told once, whole, with its reason", false],
])("a request that failed before it was sent %s", async (_, isFollowed) => {
  const { work, owner, newest, ledger, keyFile, state } = await busy();
  const mac = await owner("mac");
  await mac.say("before", "Which bakeries are there?", [], []);
  const words = `The cake is for Sunday. ${"No nuts, please. ".repeat(60)}And two candles.`;
  await rename(keyFile, `${keyFile}.away`);
  mac.socket.send(task("mac", mac.socket.epoch, "fails", words));
  await until(() => state("fails") === "failed");
  await rename(`${keyFile}.away`, keyFile);
  if (isFollowed) sayHidden(ledger, "mac");
  await mac.say("after", "Did you get that?", [], []);
  expect(work.requests).toHaveLength(2);
  expect(newest(1).split(words)).toHaveLength(2);
  expect(newest(1).split(LATER_WORDS_NOT_SHOWN)).toHaveLength(isFollowed ? 2 : 1);
  const [, afterwards] = newest(1).split(words);
  expect(afterwards).toMatch(/^[\\"]+ never reached you\. The chat gave the owner this reason: /u);

  await mac.say("later", "Thank you", [], []);
  expect(newest(2)).not.toContain("The cake is for Sunday.");
  expect(newest(2)).not.toContain(LATER_WORDS_NOT_SHOWN);
});

test("nothing is said of a wait in which no reply came", async () => {
  const { owner, start, leave, newest, state } = await busy();
  const mac = await owner("mac");
  const finish = await start(mac, "mac", "first");
  await leave(mac, "second", "Something else");
  mac.cancel("first");
  await until(() => state("first") === "cancelled");
  finish();
  await until(() => state("second") === "completed");
  expect(newest(1)).not.toContain(WAITED);
});
