/**
 * The owner's number and hers on WhatsApp: on the real daemon runtime, dispatcher and ledger, with
 * a scripted model and a made-up connector.
 */
import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { MAC } from "./chat-lane-fixture.ts";
import { BURST, owner } from "./event-wakes-fixture.ts";
import type { Step } from "./typed-work-fixture.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";
import { FRIEND, US, whatsappConnector } from "./whatsapp-accounts-fixture.ts";
import { TWO_ACCOUNTS } from "./whatsapp-accounts.ts";
import { whatsappParts } from "./whatsapp-chat.ts";

useBrainDaemon();

const NOTHING: Step = { says: NOTHING_TO_ADD };
const CHATS = { plugin: "whatsapp-mcp", eventName: "whatsapp.chat_activity" };

async function daemon(
  clock: ReturnType<typeof stoppedClock>,
  whatsapp = whatsappConnector(),
  options: Parameters<typeof owner>[1] = {},
) {
  const parts = await owner(clock, { ...whatsapp.options, ...options });
  const { work, subscribe, deliver } = parts;
  const hers = subscribe({ ...CHATS, arguments: { account: "kate" } });
  const own = subscribe(CHATS);
  let events = 0;
  const eventsOf = (type: string) =>
    work.ledger.replay(MAC, 0).events.filter((event) => event.type === type);
  return {
    ...parts,
    whatsapp,
    hers,
    own,
    /** What the app shows as written by the owner. */
    asked: () =>
      eventsOf("TaskAccepted").flatMap((event) =>
        event.type === "TaskAccepted" && event.payload.submission ? [event.payload.submission] : [],
      ),
    answers: () =>
      eventsOf("AssistantTurnFinal").flatMap((event) =>
        event.type === "AssistantTurnFinal" ? [event.payload.text] : [],
      ),
    /** The connector tells of a chat in one of the accounts. */
    tell: (account: "own" | "kate", chat: string, id = `event ${++events}`) =>
      deliver(account === "own" ? own : hers, id, whatsapp.event(account, chat)),
    /** The owner writes to her number. */
    async write(words: Parameters<typeof whatsapp.writes>[2], id?: string) {
      whatsapp.writes("kate", US, words);
      await deliver(hers, id ?? `event ${++events}`, whatsapp.event("kate", US));
    },
    /** Waits for what went out through WhatsApp, and that nothing follows. */
    async sent(texts: string[]) {
      await clock.until(() => whatsapp.sent.length >= texts.length);
      await clock.pass(2 * BURST);
      expect(whatsapp.sent.map(({ text }) => text)).toEqual(texts);
    },
  };
}

test("with one account everything stays as it was, and no call names an account", async () => {
  using clock = stoppedClock();
  const whatsapp = whatsappConnector(["own"]);
  const { work, subscribe, deliver, settle, wakes } = await owner(clock, whatsapp.options);
  const chats = subscribe(CHATS);
  work.follow([NOTHING]);
  whatsapp.writes("own", FRIEND, { text: "Lunch at one?" });
  await deliver(chats, "one", whatsapp.event("own", FRIEND));
  await settle(1);

  expect(wakes()[0]!.text).toBe("Ilo");
  expect(whatsapp.calls.length).toBeGreaterThan(0);
  for (const { args } of whatsapp.calls) expect(args).not.toHaveProperty("account");
  const [item] = work.ledger.phoneErrands.listInboxItems();
  expect(item).toMatchObject({ title: "WhatsApp · Ilo" });
  expect(item!.whatsappMessage).toEqual({ chatId: FRIEND, messageId: expect.any(String) });
  for (const { text } of work.requests) expect(text).not.toContain(TWO_ACCOUNTS);
});

test("the same chat in two accounts is two chats", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, tell, settle, wakes } = await daemon(clock);
  work.follow([NOTHING, NOTHING]);
  whatsapp.writes("own", FRIEND, { text: "Lunch at one?" });
  whatsapp.writes("kate", FRIEND, { text: "Are you her assistant?" });
  await tell("own", FRIEND);
  await tell("kate", FRIEND);
  await settle(2);

  expect(wakes().map(({ text }) => text)).toEqual(["Ilo", "Assistant · Ilo"]);
  const [first, second] = work.requests;
  expect(first!.text).toContain("Lunch at one?");
  expect(first!.text).not.toContain("Are you her assistant?");
  expect(second!.text).toMatch(/\\?"account\\?": \\?"kate\\?"/u);
  const items = work.ledger.phoneErrands.listInboxItems();
  expect(
    items.map(({ title, whatsappMessage }) => [title, whatsappMessage?.account]),
  ).toContainEqual(["WhatsApp · Assistant · Ilo", "kate"]);
});

test("what the owner writes to her number is a request of theirs, and she answers there from it", async () => {
  using clock = stoppedClock();
  const app = await daemon(clock);
  const { work, whatsapp, wakes, asked, answers, tell, write, sent } = app;
  work.follow([{ says: "High tide is at six." }]);
  await write({ text: "When is high tide?" });
  await sent(["High tide is at six."]);

  expect(whatsapp.sent[0]).toEqual({ account: "kate", chat: US, text: "High tide is at six." });
  expect(asked().map(({ text }) => text)).toEqual(["When is high tide?"]);
  expect(answers()).toEqual(["High tide is at six."]);
  expect(work.requests[0]!.text).toContain("your own number on WhatsApp");
  expect(work.requests[0]!.text).toContain(TWO_ACCOUNTS);

  // Her answer arrives with the owner, which is no news to anybody.
  await tell("own", US);
  await clock.pass(2 * BURST);
  expect(wakes()).toEqual([]);
  expect(work.requests).toHaveLength(1);
  expect(work.ledger.phoneErrands.listInboxItems()).toEqual([]);

  // The next one belongs to the same conversation.
  work.follow([{ says: "At noon." }]);
  await write({ text: "And low tide?" });
  await sent(["High tide is at six.", "At noon."]);
  expect(work.requests.at(-1)!.text).toContain("When is high tide?");
});

test("a message that is delivered again, or before and after a restart, is asked and answered once", async () => {
  using clock = stoppedClock();
  const { work, hers, deliver, whatsapp, asked, tell, write, sent } = await daemon(clock);
  work.follow([{ says: "Six." }]);
  await write({ text: "When is high tide?" }, "one");
  await sent(["Six."]);
  await deliver(hers, "one", whatsapp.event("kate", US));
  await tell("kate", US);
  await clock.through(work.restart());
  await deliver(hers, "one", whatsapp.event("kate", US));
  await tell("kate", US);
  await sent(["Six."]);
  expect(asked()).toHaveLength(1);
  expect(work.requests).toHaveLength(1);
});

test("an answer that WhatsApp could not take is sent after a restart, and one that it took is not sent again", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, write, sent } = await daemon(clock);
  whatsapp.breaks(() => "unreachable");
  work.follow([{ says: "Six." }]);
  await write({ text: "When is high tide?" });
  await clock.pass(BURST);
  await sent([]);
  whatsapp.breaks(undefined);
  await clock.through(work.kill());
  await sent(["Six."]);

  whatsapp.breaks((tool) => (tool === "confirm_draft" ? "lost" : undefined));
  work.follow([{ says: "Noon." }]);
  await write({ text: "And low tide?" });
  await sent(["Six.", "Noon."]);
  whatsapp.breaks(undefined);
  await clock.through(work.kill());
  await sent(["Six.", "Noon."]);
});

test("the same answer to two questions goes out twice", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, write, sent } = await daemon(clock);
  work.follow([{ says: "Done." }]);
  await write({ text: "Switch on the lamp" });
  await sent(["Done."]);
  work.follow([{ says: "Done." }]);
  await write({ text: "And off again" });
  await sent(["Done.", "Done."]);
  // The connector takes the same words for the same message, unless they answer another one.
  expect(whatsapp.sent[1]!.reply).toBeDefined();
});

test("without the app, and while another request is answered, a message waits its turn", async () => {
  using clock = stoppedClock();
  const { work, socket, asked, write, sent } = await daemon(clock);
  socket.close();
  const held = work.holdNextDispatch();
  work.follow([{ says: "Six." }, { says: "Noon." }]);
  await write({ text: "When is high tide?" });
  const release = await clock.through(held);
  await write({ text: "And low tide?" });
  expect(asked()).toHaveLength(2);
  expect(work.requests).toHaveLength(0);
  release();
  await sent(["Six.", "Noon."]);
});

test("a message that arrives during a call is answered once in WhatsApp", async () => {
  using clock = stoppedClock();
  const { work, begin, asked, answers, write, sent } = await daemon(clock);
  const { hangUp } = await clock.through(begin());
  work.follow([{ says: "Six." }]);
  await write({ text: "When is high tide?" });
  await sent(["Six."]);
  await clock.through(hangUp());
  await sent(["Six."]);
  expect(asked()).toHaveLength(1);
  expect(answers()).toEqual(["Six."]);
});

test("a subscription with instructions does not wake her with her own words either", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, own, tell, wakes, settle, write, sent } = await daemon(clock);
  work.ledger.database
    .query("UPDATE connector_event_subscriptions SET instructions = ? WHERE id = ?")
    .run("Tell me what is new.", own);
  work.follow([{ says: "Six." }]);
  await write({ text: "When is high tide?" });
  await sent(["Six."]);
  await tell("own", US);
  await clock.pass(2 * BURST);
  expect(wakes()).toEqual([]);

  work.follow([NOTHING]);
  whatsapp.writes("own", FRIEND, { text: "Lunch?" });
  await tell("own", FRIEND);
  await settle(1);
});

test("a chat that the connector cannot place once is looked at anew with the next message", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, asked, wakes, settle, write, sent } = await daemon(clock);
  whatsapp.resolves(false);
  work.follow([NOTHING]);
  await write({ text: "Hello?" });
  await settle(1);
  expect([asked().length, wakes().length]).toEqual([0, 1]);

  whatsapp.resolves(true);
  work.follow([{ says: "Hello." }]);
  await write({ text: "Are you there?" });
  await sent(["Hello."]);
  expect(asked().map(({ text }) => text)).toEqual(["Are you there?"]);
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("photos, voice notes and replies of the owner come with their message", async () => {
  using clock = stoppedClock();
  const asksFor: unknown[] = [];
  const { work, asked, write, sent } = await daemon(clock, undefined, {
    whatsappFiles: {
      async file(ref) {
        asksFor.push(ref);
        if (ref.attachmentId === "gone") throw new Error("Not there");
        return PNG;
      },
      async transcript(ref) {
        asksFor.push(ref);
        return "Water the ferns tonight.";
      },
    },
  });
  work.follow([{ says: "A fern." }]);
  await write({ kind: "image", text: "What is this?", attachment: { id: "photo" } });
  await sent(["A fern."]);
  expect(asked()[0]).toMatchObject({ text: "What is this?", attachments: [{ mime: "image/png" }] });

  work.follow([{ says: "I will." }]);
  await write({
    kind: "audio",
    attachment: { id: "voice", voice_note: true },
    quote: { id: "m9", from_me: true, text: "A fern." },
  });
  await sent(["A fern.", "I will."]);
  expect(asked()[1]!.text).toBe("Water the ferns tonight.");
  expect(work.requests.at(-1)!.text).toMatch(/They answered these messages[^\n]*A fern\./u);

  work.follow([{ says: "I cannot open it." }]);
  await write({ kind: "image", attachment: { id: "gone" } });
  await sent(["A fern.", "I will.", "I cannot open it."]);
  expect(asked()[2]).toMatchObject({ text: "Image", attachments: [] });
  expect(work.requests.at(-1)!.text).toMatch(/attachment_id\W+gone/u);
  expect(asksFor).toContainEqual({ attachmentId: "photo", account: "kate" });
});

test("she is told what she had written there on her own, and not her answers again", async () => {
  using clock = stoppedClock();
  const { work, whatsapp, write, sent } = await daemon(clock);
  work.follow([{ says: "Six." }]);
  await write({ text: "When is high tide?" });
  await sent(["Six."]);
  const out = { from_me: true, origin: "connector", send_outcome: "accepted" };
  await clock.pass(2_000);
  whatsapp.writes("kate", FRIEND, { ...out, text: "To somebody else." });
  whatsapp.writes("kate", US, { ...out, text: "Your parcel is here. Shall I fetch it?" });
  work.follow([{ says: "On it." }]);
  await write({ text: "Yes please" });
  await sent(["Six.", "On it."]);
  const { text } = work.requests.at(-1)!;
  const [, before] = /since their last message: ([^\n]*)/u.exec(text)!;
  expect(before).toContain("Your parcel is here.");
  expect(before).not.toContain("Six.");
  expect(before).not.toContain("somebody else");
});

test("an answer fits what WhatsApp takes, with no word lost", () => {
  const long = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
  const parts = whatsappParts(`${long}\n\n${long}`);
  for (const part of parts) expect([...part].length).toBeLessThanOrEqual(4_000);
  expect(parts.join(" ").split(/\s+/u)).toEqual(`${long} ${long}`.split(" "));
  expect(whatsappParts("\u200BHello \u{1F469}\u200D\u{1F4BB}\r\n- one\n")).toEqual([
    "Hello \u{1F469}\u{1F4BB}\n- one",
  ]);
  expect(whatsappParts("\u200B")).toEqual([]);
});
