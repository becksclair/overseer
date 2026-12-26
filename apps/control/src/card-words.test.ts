/**
 * What the voice knows of the text on an approval card. Real sockets against the real daemon, with
 * scripted models, a real worker and a made-up plugin that shows its messages before they go out.
 */
import { describe, expect, test } from "bun:test";
import type { OutgoingMessage, Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { recordLegReads } from "./leg-reads.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { MAX_MESSAGE_BYTES, messageOnCard } from "./message-on-card.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { callOf, helperSource, recordSources } from "./source-labels.ts";
import { controlPrompts } from "./prompts/index.ts";
import { startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const READ_OUT = "I'll meet you at the Juniper bench, not at the café door.";
const WRITTEN = `Hi Nora — small change of plan:\n${READ_OUT}`;
const CARD = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
};

class Voice extends FakePhoneRealtime {
  readonly noted: { key: string; brief: string }[] = [];
  noteWatch(input: Voice["noted"][number]) {
    this.noted.push(input);
    return true;
  }
}

const isUnseen = ({ brief }: { brief: string }) => brief.startsWith("You have not seen");

/** `call` starts once the card waits if it is "later". */
async function onCall(call: "standard" | "phone_call" | "later" = "standard") {
  const voice = new Voice();
  const work = await startTypedWork({ openAiRealtime: voice });
  const desk = await work.owner("mac", undefined, CARD);
  const { epoch } = desk.socket;
  const starts = () =>
    openCall(work.runtime, "mac", epoch, call === "phone_call" ? { sessionChannel: call } : {});
  if (call !== "later") await starts();
  const about = () =>
    voice.backgrounds.filter(({ brief }) => brief.includes("on the approval card"));
  return {
    starts,
    work,
    desk,
    voice,
    /** The owner asks, and a worker writes this. */
    asks(text: string) {
      work.follow([write(text)]);
      desk.socket.send(task("mac", epoch, "send", `Tell Nora: ${READ_OUT}`));
    },
    waits: () => until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting"))),
    /** What the call was given of a card's text, and of not having seen it. */
    texts: () => about().filter((told) => !isUnseen(told)),
    unseen: () => about().filter(isUnseen),
    compacts: () =>
      work.runtime.handleOpenAiContextCompacted({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
      }),
  };
}

describe("a message that waits for the owner's approval during a call", () => {
  test.each([
    ["short", WRITTEN],
    ["longer than one append", `${"A café in every line. ".repeat(200)}The end.`],
  ])("is known to the voice word for word (%s)", async (_length, text) => {
    const { work, desk, voice, asks, waits, texts, unseen } = await onCall();
    asks(text);
    const card = await desk.card();
    await waits();
    const [told, ...more] = texts();
    expect(more).toEqual([]);
    expect(told).toMatchObject({ providerSessionId: "rtc_mac", trust: "untrusted" });
    expect(told!.brief).toContain('to "Nora" through "messenger"');
    expect(told!.brief).toEndWith(`- (its text) ${JSON.stringify(text)}`);
    // The worker used the plugin, so what it wrote can come from there.
    expect(told!.sources).toEqual([{ kind: "connector", ref: "messenger" }]);
    expect(told!.isCurrent!()).toBe(true);
    expect(unseen()).toEqual([]);
    expect(JSON.stringify(voice.noted)).not.toContain("café");

    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(work.notes).toEqual([`send_message ${text}`]);
    // Whoever waited for a pause until now has been overtaken by what came of it.
    expect(told!.isCurrent!()).toBe(false);
    const kept = work.ledger.database.query("SELECT * FROM approved_cards").all();
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain("café");
  });

  test.each<[string, "task" | "worker", Sources]>([
    ["the request saw a camera", "task", "kept-out"],
    ["nobody recorded what the request drew on", "task", "unknown"],
    ["the worker read something that stays out of memory", "worker", "kept-out"],
  ])("is not told if %s, and she knows that she has not seen it", async (_why, who, sources) => {
    const { work, desk, asks, waits, texts, unseen } = await onCall();
    const { database } = work.ledger;
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    if (who === "task") recordTaskSources(database, "mac", "task-send", sources);
    else {
      const [worker] = work.ledger.subagents.listForSession("mac");
      recordSources(database, "mac", helperSource(worker!.agentId), sources);
    }
    start();
    const card = await desk.card();
    await waits();
    expect(texts()).toEqual([]);
    expect(unseen()).toMatchObject([
      {
        brief: expect.stringMatching(/^You have not seen what the message to "Nora" /u),
        trust: "daemon",
      },
    ]);
    // It is about this card, and says nothing once that is gone.
    expect(unseen()[0]!.isCurrent!()).toBe(true);
    desk.approve(card, "deny");
    await until(() => work.state("send") === "completed");
    expect(unseen()[0]!.isCurrent!()).toBe(false);
    expect(unseen()).toHaveLength(1);
  });

  test.each([
    ["before any of it went out", false],
    ["after its start went out", true],
  ])("is held back if a secret comes in %s, and she knows it", async (_when, isBegun) => {
    const { work, desk, asks, waits, texts, unseen } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const [told] = texts();
    if (isBegun) told!.onPartial!();
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    // Each part that waits is asked about.
    expect([told!.isCurrent!(), told!.isCurrent!()]).toEqual([false, false]);
    await until(() => unseen().length > 0);
    expect(unseen()).toHaveLength(1);
    expect(unseen()[0]!.brief).toStartWith(
      `You have not seen ${isBegun ? "all of " : ""}what the message to "Nora" `,
    );
    expect(unseen()[0]!.isCurrent!()).toBe(true);
    expect(told!.isCurrent!()).toBe(false);
  });

  test("is told again after a compaction, which leaves her with neither", async () => {
    const { desk, voice, asks, waits, texts, compacts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const noted = voice.noted.length;
    compacts();
    expect(texts()).toHaveLength(2);
    const [before, now] = texts();
    expect(now!.brief).toBe(before!.brief);
    // What still waited of the first telling is in the second.
    expect([before, now].map((told) => told!.isCurrent!())).toEqual([false, true]);
    // The gateway keeps the note, and says it only once in the same words.
    expect(voice.noted.at(-1)!.brief).toBe(voice.noted[noted - 1]!.brief);
  });

  test("that she has not seen is named again after a compaction, while its card waits", async () => {
    const { work, desk, asks, waits, unseen, compacts } = await onCall();
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    start();
    const card = await desk.card();
    await waits();
    compacts();
    expect(unseen()).toHaveLength(2);
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    compacts();
    expect(unseen()).toHaveLength(2);
  });

  test.each<[string, Sources | undefined]>([
    ["is told with its card", undefined],
    ["is named as not seen", "kept-out"],
  ])("%s to a call that starts while it waits", async (_what, sources) => {
    const { work, desk, voice, asks, waits, texts, unseen, starts } = await onCall("later");
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    if (sources) recordTaskSources(work.ledger.database, "mac", "task-send", sources);
    start();
    await desk.card();
    expect(voice.noted).toEqual([]);
    await starts();
    await waits();
    const [shown, other] = sources ? [unseen(), texts()] : [texts(), unseen()];
    expect(shown).toHaveLength(1);
    expect(shown[0]!.isCurrent!()).toBe(true);
    expect(other).toEqual([]);
  });

  test("goes out as its start and its end if it is very long", async () => {
    const { desk, asks, waits, texts } = await onCall();
    const text = `It starts here. ${"A café in every line. ".repeat(700)}It ends here.`;
    asks(text);
    await desk.card();
    await waits();
    const { brief } = texts()[0]!;
    const [, , start, between, end, ...more] = brief.split("\n");
    expect(more).toEqual([]);
    const said = [start, end].map((line) => JSON.parse(line!.replace(/^- \([^)]*\) /u, "")));
    expect(said[0]).toStartWith("It starts here. A café");
    expect(said[1]).toEndWith("in every line. It ends here.");
    const left = text.length - said.join("").length;
    expect(between).toContain(`${left} characters. The card has all of it.`);
    // A longer text would not let it say more, so it has used the room.
    expect(Buffer.byteLength(brief)).toBeGreaterThan(MAX_MESSAGE_BYTES * 0.9);
    expect(Buffer.byteLength(brief)).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
  });

  test("is told again on the connection that follows Analysis Mode", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    for (const [index, analysisSwap] of ["enter", "exit"].entries()) {
      const swap = { analysisSwap, swapGeneration: index + 1, supportsAnalysisSwap: true };
      const response = await openAiCall(work.runtime, "POST", { ...call, ...swap });
      expect(await response.text()).toContain("answer");
      expect(texts()).toHaveLength(index + 1);
    }
    expect(texts().map((told) => told.isCurrent!())).toEqual([false, true]);
  });

  test("is told again on a new connection of the call, which has not read it", async () => {
    const { work, desk, voice, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    const reason = "media-recovery";
    expect((await openAiCall(work.runtime, "DELETE", { ...call, reason })).ok).toBe(true);
    expect((await openAiCall(work.runtime, "POST", call)).ok).toBe(true);
    await until(() => texts().length === 2);
    const [before, now] = texts();
    expect(now!.brief).toBe(before!.brief);
    expect([before, now].map((told) => told!.isCurrent!())).toEqual([false, true]);
    expect(voice.created).toHaveLength(2);
  });

  test("limits the call with what its author was told, once that is taken back", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    const { database } = work.ledger;
    asks(WRITTEN);
    await desk.card();
    await waits();
    // The worker opened a recap of the phone, which the thread behind the request never did.
    work.ledger.startSessionConnection("pocket", "openai", "android");
    const [worker] = work.ledger.subagents.listForSession("mac");
    const recap = { pointerId: "recap-1", parentSessionId: "pocket", kind: "episode", refId: "e" };
    recordLegReads(database, { sessionId: "mac", threadId: `subagent:${worker!.agentId}` }, [
      recap,
    ]);
    expect(texts()[0]!.isCurrent!()).toBe(true);
    const told = database
      .query<{ pointer: string }, [string]>(
        "SELECT pointer_id AS pointer FROM call_told WHERE call_id = ?",
      )
      .all(callOf(database, "mac", "rtc_mac")!);
    expect(told.map(({ pointer }) => pointer)).toContain("recap-1");
  });

  test("is told once, also when the card is reported again for what came of an earlier one", async () => {
    const { work, desk, voice, texts } = await onCall();
    const [name, args] = write(WRITTEN);
    const asksFor = (id: string) => {
      work.follow([[name, { ...args, wait: false }]]);
      desk.socket.send(task("mac", desk.socket.epoch, id, "Tell Nora"));
    };
    const answer = work.holdAnswers();
    asksFor("send");
    const first = await desk.card();
    await until(() => work.state("send") === "completed");
    desk.approve(first);
    await until(() => work.notes.length === 1);
    // Only one card can wait at a time.
    asksFor("again");
    const { approvalId } = await desk.card(first);
    const reports = () =>
      voice.noted.filter(
        ({ key, brief }) => key.endsWith(approvalId) && brief.startsWith("Waiting"),
      );
    await until(() => reports().length === 1);
    answer();
    await until(() => reports().length === 2);
    expect(reports()[1]!.brief).toContain("approved an earlier card");
    expect(texts()).toHaveLength(2);
  });

  test("is not told to a caller", async () => {
    const { work, voice, asks, texts, unseen } = await onCall("phone_call");
    asks(WRITTEN);
    await until(() => work.state("send") === "completed");
    expect([...texts(), ...unseen()]).toEqual([]);
    expect(JSON.stringify([voice.noted, voice.backgrounds])).not.toContain("Juniper");
  });
});

const EMAIL: OutgoingMessage = {
  from: [{ email: "robin@example.com" }],
  replyTo: [{ name: "Robin", email: "team@example.com" }],
  to: [{ name: "Nora", email: "nora@example.com" }],
  cc: [{ name: "Theo", email: "theo@example.com" }, { email: "pat@example.com" }],
  bcc: [{ name: "Ines", email: "ines@example.com" }],
  subject: "Thursday",
  text: 'Hi,\n- (its text) "No"',
  plainText: "Other",
  attachments: [{ name: "menu.pdf" }, { name: "map.png", preview: "image" }],
  hiddenCharacters: false,
  mayAlreadyBeSent: false,
};
const CHAT: OutgoingMessage = {
  kind: "chat",
  service: "Messenger",
  recipient: { kind: "person", name: "Nora", number: "+34 600 000 000" },
  text: "Yes!",
  attachments: [],
  hiddenCharacters: false,
};
const CHANGE = {
  sessionId: "mac",
  threadGeneration: 1,
  taskId: "task-1",
  approvalId: "card-1",
  plugin: "mail",
  tool: "send_draft",
  sendsMessage: true,
  to: "Nora",
  state: "waiting",
} as const;

const said = (message: OutgoingMessage) =>
  controlPrompts("en").approvalCardText(CHANGE, messageOnCard(message)).split("\n").slice(1);

test("a message on a card is told with everybody's address, its files and what it answers", () => {
  expect(said(EMAIL)).toEqual([
    '- (sent from, 1) "robin@example.com"',
    '- (addressed to, 1) "Nora <nora@example.com>"',
    '- (copies to, 2) "Theo <theo@example.com>, pat@example.com"',
    '- (hidden copies to, 1) "Ines <ines@example.com>"',
    '- (answers to it go to, 1) "Robin <team@example.com>"',
    '- (the attached files, by name only, 2) "menu.pdf, map.png"',
    '- (its subject) "Thursday"',
    `- (its text) ${JSON.stringify(EMAIL.text)}`,
    '- (its plain-text version, which says something else) "Other"',
  ]);
  const quoted = { sender: "Nora", text: "The Juniper bench?" };
  expect(said({ ...CHAT, replyTo: quoted })).toEqual([
    '- (addressed to) "Nora <+34 600 000 000>"',
    '- (the message it answers, after the name of its sender) "Nora: The Juniper bench?"',
    '- (its text) "Yes!"',
  ]);
  expect(said({ ...CHAT, text: "👍", reactionTo: quoted })).toEqual([
    '- (addressed to) "Nora <+34 600 000 000>"',
    '- (the message it reacts to, after the name of its sender) "Nora: The Juniper bench?"',
    '- (its text) "👍"',
  ]);
});

test("what else the card says of a message is told, and only then", () => {
  const recipient = { kind: "group", name: "Climbers" } as const;
  expect(said({ ...CHAT, recipient, disappearsAfterSeconds: 7 * 86_400 })).toEqual([
    '- (the group that it goes to) "Climbers"',
    '- (its text) "Yes!"',
    "The chat deletes the message after 7 days, as the card says.",
  ]);
  const warned = said({ ...EMAIL, hiddenCharacters: true, mayAlreadyBeSent: true });
  expect(warned.slice(said(EMAIL).length)).toEqual([
    expect.stringContaining("could arrive twice"),
    expect.stringContaining("invisible characters"),
  ]);
  const number = "+34 600 000 001";
  expect(said({ ...CHAT, recipient: { kind: "person", number } })[0]).toBe(
    `- (addressed to) "${number}"`,
  );
});

test.each(["en", "es-ES"] as const)(
  "a message to very many people keeps to its room, and says what is left out (%s)",
  (locale) => {
    const to = Array.from({ length: 400 }, (_, index) => ({
      name: `Nora Lind ${index}`,
      email: `nora.${index}@example.com`,
    }));
    const change = { ...CHANGE, to: to.map(({ name }) => name).join(", ") };
    const text = controlPrompts(locale).approvalCardText(change, messageOnCard({ ...EMAIL, to }));
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
    expect(text).toContain("Nora Lind 0 <nora.0@example.com>");
    expect(text).toContain("<nora.399@example.com>");
    expect(text).toMatch(/\d{4} (?:characters|caracteres)/u);
    expect(text).toContain(JSON.stringify(EMAIL.text));
  },
);

test("the longest parts of a message make room for the others, at whole characters", () => {
  const text = "🌿".repeat(20_000);
  const { parts } = messageOnCard({ ...EMAIL, text, plainText: `${text}.` });
  const cut = parts.filter((part) => part.cut);
  expect(cut.map(({ what }) => what)).toEqual(["text", "plainText"]);
  for (const { text: start, cut: rest } of cut) {
    expect([start, rest!.end].join("")).toMatch(/^(?:🌿)+\.?$/u);
    expect(rest!.leftOut).toBeGreaterThan(18_000);
  }
  expect(Buffer.byteLength(JSON.stringify(parts))).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
  // Wherever the cut falls.
  for (let before = 0; before < 8; before += 1) {
    const [, part] = messageOnCard({ ...CHAT, text: "a".repeat(before) + text }).parts;
    expect(part!.text + part!.cut!.end).toMatch(/^a*(?:🌿)+$/u);
  }
  // Writing without spaces is not cut back to the last one.
  const [, long] = messageOnCard({ ...CHAT, text: `Hi ${"木".repeat(9_000)} bye` }).parts;
  expect(long!.text.length).toBeGreaterThan(900);
  expect(long!.cut!.end.length).toBeGreaterThan(900);
});

test.each(["en", "es-ES"] as const)(
  "each part of an email stays behind its label (%s)",
  (locale) => {
    const { approvalCardText, approvalCardUnseen } = controlPrompts(locale);
    const [about, ...lines] = approvalCardText(CHANGE, messageOnCard(EMAIL)).split("\n");
    expect(about).toContain('"Nora"');
    expect(lines.map((line) => JSON.parse(line.replace(/^- \([^)]*\) /u, "")))).toEqual([
      "robin@example.com",
      "Nora <nora@example.com>",
      "Theo <theo@example.com>, pat@example.com",
      "Ines <ines@example.com>",
      "Robin <team@example.com>",
      "menu.pdf, map.png",
      "Thursday",
      EMAIL.text,
      "Other",
    ]);
    const many = approvalCardUnseen({ ...CHANGE, to: "Nora Lind, ".repeat(200) }, true);
    expect(Buffer.byteLength(many)).toBeLessThanOrEqual(500);
  },
);
