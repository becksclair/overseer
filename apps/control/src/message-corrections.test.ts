/** A correction need not be dispatched to count. These run the daemon with a loopback messenger. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { CARDS, type Card, startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const to = "+12025550101";
const text = "Noon works.";
const request = `Tell ${to} that noon works.`;
const stop = "No, wait, don't send that!";
const mac = "mac";

async function preparing(from: "work" | "chat" | "call", confirm = true) {
  const judged: string[] = [];
  const check: { during?: () => Promise<void> } = {};
  const work = await startTypedWork(
    {
      judgeAskedMessage: async ({ instruction }) => {
        judged.push(instruction);
        if (check.during && judged.length === 1) {
          await check.during();
          return "aligned";
        }
        return confirm ? "confirm" : "aligned";
      },
    },
    { isOn: from !== "work" },
  );
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const release = work.holdWorkers();
  const [name, args] = write(text);
  work.follow([[name, { ...args, owner_asked: { messages: [{ to, text }] } }]]);
  const epoch = owner.socket.epoch;
  if (from === "call") {
    await openCall(work.runtime, mac, epoch);
    const eventId = "voice:rtc_mac:user:100";
    work.ledger.appendEvent(mac, epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: eventId, text: request },
    });
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: mac,
      providerSessionId: "rtc_mac",
      providerCallId: "message",
      name: "delegate_to_operator",
      instruction: "Send the message.",
    });
  } else owner.socket.send(task(mac, epoch, "request", request));
  await until(() => work.workers[0]?.task || work.requests.length > 1);
  expect(work.workers[0]?.task).toContain("Write Noon works.");
  if (from !== "call") expect(work.ledger.taskDispatchForCommand("request")?.lane).toBe(from);
  const card = () =>
    owner.socket.messages
      .filter((event) => event.type === "action.approval")
      .map(({ approval }) => approval as Card | null)
      .findLast((shown) => shown?.state === "pending");
  const finish = async () => {
    release();
    await until(() => work.notes.length || card());
    const waiting = card();
    if (waiting) owner.approve(waiting, "deny");
    return !!waiting;
  };
  return { work, owner, judged, finish, check };
}

test.each(["work", "chat", "call"] as const)(
  "a queued correction counts before sending from %s",
  async (from) => {
    const { work, owner, judged, finish } = await preparing(from);
    await owner.leave("correction", stop, []);
    const asked = await finish();
    expect(work.notes).toEqual([]);
    expect(asked).toBe(true);
    expect(judged).toEqual([request + "\n" + stop]);
  },
);

test("an unrelated queued message is judged with the request and needs no card", async () => {
  const { work, owner, judged, finish } = await preparing("chat", false);
  const other = "What time is the last train?";
  await owner.leave("train", other, []);
  expect(await finish()).toBe(false);
  expect(work.notes).toEqual(["send_message Noon works."]);
  expect(judged).toEqual([request + "\n" + other]);
});

test("a typed correction from the owner's other device counts", async () => {
  const { work, judged, finish } = await preparing("work");
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner("pocket", "phone");
  phone.socket.send({ ...task("pocket", phone.socket.epoch, "change", stop), source: "android" });
  await until(() => work.state("change") || phone.socket.errors.length);
  expect(phone.socket.errors).toEqual([]);
  expect(await finish()).toBe(true);
  expect(work.notes).toEqual([]);
  expect(judged).toEqual([request + "\n" + stop]);
});

test("typing a stop during the check invalidates a positive verdict", async () => {
  const { work, owner, judged, finish, check } = await preparing("chat");
  const other = "What time is the last train?";
  await owner.leave("train", other, []);
  check.during = () => owner.leave("correction", stop, []);
  expect(await finish()).toBe(true);
  expect(judged).toEqual([request + "\n" + other, [request, other, stop].join("\n")]);
  expect(work.notes).toEqual([]);
});

test("a fresh request a week after confirmed delivery can send the same message", async () => {
  const judged: string[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ instruction }) => {
      judged.push(instruction);
      return "aligned";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const message = "I'm on my way.";
  const [name, args] = write(message);
  const statement = [
    name,
    { ...args, owner_asked: { messages: [{ to, text: message }] } },
  ] as const;
  await owner.say("first", `Tell ${to} I'm on my way.`, [], [[...statement]]);
  expect(work.notes).toEqual(["send_message " + message]);
  const week = 7 * 86400_000;
  expect(
    work.ledger.database
      .query(
        "UPDATE approved_cards SET approved_at=approved_at-?1, since=since-?1 WHERE state='done'",
      )
      .run(week).changes,
  ).toBe(1);
  await work.restart();
  const next = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const again = `Text ${to} I'm on my way.`;
  const sending = next.say("next", again, [], [[...statement]]);
  await until(
    () =>
      work.notes.length > 1 ||
      next.socket.messages.some(
        (event) =>
          event.type === "action.approval" && (event.approval as Card | null)?.state === "pending",
      ),
  );
  expect(work.notes).toEqual(["send_message " + message, "send_message " + message]);
  await sending;
  expect(judged).toEqual([again]);
});
