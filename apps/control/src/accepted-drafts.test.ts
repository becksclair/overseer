/**
 * The owner agrees to a draft that she showed them, and it goes out without a card, wherever she showed
 * it. On the real daemon runtime, check and plugin pool, with scripted models and made-up apps. The
 * model behind the check answers from the structure of what it is given, so these tests show what it
 * is told. How it reads the owner's words is for `scripts/asked-message-eval.ts`.
 */
import { expect, test } from "bun:test";
import { createToolIntentJudge, type EarlierTurn } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { owner as ownerWithEvents } from "./event-wakes-fixture.ts";
import type { StatedMessage } from "./owner-asked.ts";
import type { Card, Step } from "./typed-work-fixture.ts";
import { CARDS, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const NORA = { name: "Nora", address: "+12025550101" };
const text = "Friday at one works. I'll bring the soup.";
const draftOf = (words: string) =>
  `Nora asks about lunch. Ready to send:\n\n> ${words}\n\nShall I?`;

type Shown = { talk: EarlierTurn[]; message: { text: string; asked_change?: string } };

/**
 * Stands for the model behind the check. Of a draft it says that the message is the latest one if it
 * stands in the last reply that shows one, or if that reply's draft with `change` made is the message.
 */
function checking(
  change = (draft: string) => draft,
  answers = { alone: true, draft: true, again: true },
) {
  const shown: Shown[] = [];
  /** Requests that were judged from the owner's words alone. */
  const alone: string[] = [];
  const answer = (given: Shown | { owner_said: string }) => {
    if (!("talk" in given)) {
      alone.push(given.owner_said);
      return { whose: "owner", named: "yes", wanted: "yes", content: "no", for_them: "yes" };
    }
    shown.push(given);
    const draft = given.talk
      .findLast(({ said_by, text: reply }) => said_by === "assistant" && /^> /m.test(reply))
      ?.text.match(/^> (.*)$/m)?.[1];
    const isIt = draft !== undefined && change(draft) === given.message.text;
    return { draft, go: "yes", recipient: "yes", changes: "", content: isIt ? "yes" : "no" };
  };
  const judge = createToolIntentJudge({
    apiKey: "synthetic",
    fetch: (async (_url: string, init: RequestInit) => {
      const { input, text: format } = JSON.parse(String(init.body));
      const given = JSON.parse(input[0].content[0].text);
      const isAgain = format.format.schema.required.includes("again");
      const reply = { ...answer(given), ...(isAgain && { again: answers.again ? "yes" : "no" }) };
      if (!answers["talk" in given ? "draft" : "alone"]) return new Response(null, { status: 503 });
      return Response.json({
        status: "completed",
        output: [{ content: [{ type: "output_text", text: JSON.stringify(reply) }] }],
      });
    }) as unknown as typeof fetch,
  });
  return { judge, shown, alone };
}

const sends = (words: string, stated: Partial<StatedMessage> = {}): Step => {
  const [name, args] = write(words);
  const message = { to: NORA.name, text: words, accepted_draft: {}, ...stated };
  return [name, { ...args, owner_asked: { messages: [message] } }];
};

/** The owner's desktop app, with what shows whether a card came. */
async function chat(...model: Parameters<typeof checking>) {
  const check = checking(...model);
  const { work, ...at } = await session({ judgeAskedMessage: check.judge });
  work.ledger.plugins.knownRecipients.add("messenger", "nora", NORA);
  const owner = await at.owner();
  let asked = 0;
  return {
    ...at,
    ...check,
    work,
    owner,
    says: (words: string, steps: Step[], from = owner) =>
      from.say(`request-${++asked}`, words, [], steps),
    /** Says it and declines the card that has to come of it. */
    async getsCard(words: string, steps: Step[]) {
      const before = work.notes.length;
      const saying = owner.say(`request-${++asked}`, words, [], steps);
      const card = await Promise.race([owner.card(), saying.then(() => undefined)]);
      expect(card).toBeDefined();
      owner.approve(card!, "deny");
      await saying;
      expect(work.notes).toHaveLength(before);
      return card!;
    },
  };
}
const cardsOn = ({ socket }: Awaited<ReturnType<Awaited<ReturnType<typeof session>>["owner"]>>) =>
  socket.messages.filter(({ approval }) => (approval as Card | null | undefined)?.approvalId);

test("a draft after an event goes out on the owner's word, also from another device", async () => {
  using clock = stoppedClock();
  const check = checking();
  const { work, subscribe, deliver, settle } = await ownerWithEvents(clock, {
    judgeAskedMessage: check.judge,
  });
  work.ledger.plugins.knownRecipients.add("messenger", "nora", NORA);
  work.follow([{ says: draftOf(text) }]);
  await deliver(subscribe(), "one", { from: "Nora", text: "Lunch on Friday?" });
  await settle(1);

  enrollPhone(work.ledger, "phone");
  const phone = await clock.through(work.owner("pocket", "phone", CARDS));
  await clock.through(phone.say("send", "Send it", [], [sends(text), { says: "Sent." }]));
  expect(work.notes).toEqual([`send_message ${text}`]);
  expect(cardsOn(phone)).toEqual([]);
  // Her own draft counts as hers although the turn was about what somebody else wrote.
  expect(check.alone).toEqual([]);
  expect(check.shown.at(-1)).toMatchObject({
    talk: [
      { said_by: "assistant", word_for_word: true, text: draftOf(text) },
      { said_by: "owner", text: "Send it" },
    ],
    message: { recipient: "Nora", text },
  });
});

test.each([true, false])(
  "a draft on a typed turn goes out on the owner's word (stated: %s)",
  async (isStated) => {
    const at = await chat();
    await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
    await at.says("Yes, off you go", [isStated ? sends(text) : write(text)]);
    expect(at.work.notes).toEqual([`send_message ${text}`]);
    expect(cardsOn(at.owner)).toEqual([]);
    // Without her word for it, the words could also be the owner's own.
    expect([...new Set(at.alone)]).toEqual(isStated ? [] : ["Yes, off you go"]);
  },
);

test("a no to the draft holds even if the check of the owner's own words gives no answer", async () => {
  const at = await chat((draft) => `${draft} Not this one.`, {
    alone: false,
    draft: true,
    again: true,
  });
  await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
  await at.getsCard("Hm, maybe", [sends(text, { accepted_draft: undefined })]);
});

test("a part of a draft does not go out because the check gives no answer", async () => {
  const at = await chat(undefined, { alone: true, draft: false, again: true });
  await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
  await at.getsCard("Send it", [sends("Friday at one works.")]);
});

test("a draft that she read out on a call goes out on the owner's word", async () => {
  const at = await chat();
  const { socket, hangUp } = await at.begin();
  const speaks = (id: number, role: "user" | "assistant", words: string) => {
    const eventId = `voice:rtc_${MAC}:${role}:${id}`;
    at.work.ledger.appendEvent(MAC, socket.epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
      payload: { turnId: eventId, text: words },
    });
  };
  speaks(1, "user", "What could I answer Nora?");
  // What is spoken has no marks around the draft, so the stand-in for the model gets one.
  speaks(2, "assistant", draftOf(text));
  // It was recorded late, after what the owner said next.
  speaks(4, "user", "And then water the plants.");
  speaks(3, "user", "Lovely, send that.");
  at.work.follow([sends(text), { says: "Sent." }]);
  await at.work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: `rtc_${MAC}`,
    providerCallId: "send",
    name: "delegate_to_operator",
    instruction: "Send the draft to Nora.",
  });
  await until(() => at.work.notes.length > 0 || cardsOn(at.owner).length > 0);
  expect(at.work.notes).toEqual([`send_message ${text}`]);
  expect(
    at.shown
      .at(-1)!
      .talk.map(({ said_by, word_for_word, text: said }) => [said_by, word_for_word ?? said]),
  ).toEqual([
    ["owner", "What could I answer Nora?"],
    ["assistant", true],
    ["owner", "Lovely, send that."],
    ["owner", "And then water the plants."],
  ]);
  await hangUp();
});

const shorter = "Friday at one works.";
test("the change that the owner asked for goes out with the draft", async () => {
  const at = await chat((draft) => draft.replace(" I'll bring the soup.", ""));
  await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
  const change = "leave out the last line";
  await at.says("Send it, but leave out the last line", [
    sends(shorter, { accepted_draft: { change } }),
  ]);
  expect(at.work.notes).toEqual([`send_message ${shorter}`]);
  expect(cardsOn(at.owner)).toEqual([]);
  expect(at.shown.at(-1)!.message).toMatchObject({ text: shorter, asked_change: change });
});

test("a change that nobody asked for brings the card", async () => {
  const at = await chat();
  await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
  const card = await at.getsCard("Send it", [sends("Friday at two works. I'll bring the soup.")]);
  expect(card.reason).toContain("what you agreed to");
  // Nothing marks a text that she never showed.
  expect(JSON.stringify(at.shown.at(-1)!.talk)).not.toContain("word_for_word");
});

test("of two drafts only the newest goes out", async () => {
  const at = await chat();
  await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
  const newest = "Friday at one works. What can I bring?";
  await at.says("Ask what I can bring", [{ says: draftOf(newest) }]);
  await at.getsCard("Send it", [sends(text)]);
  // The check sees where the old one stood, and that another came after it.
  const replies = at.shown.at(-1)!.talk.filter(({ said_by }) => said_by === "assistant");
  expect(replies.map(({ word_for_word }) => word_for_word)).toEqual([true, undefined]);
  await at.says("The new one, I mean", [sends(newest)]);
  expect(at.work.notes).toEqual([`send_message ${newest}`]);
});

test.each([true, false])(
  "a draft that went out goes again if they ask for that: %s",
  async (again) => {
    const at = await chat(undefined, { alone: true, draft: true, again });
    await at.says("What could I answer Nora?", [{ says: draftOf(text) }]);
    await at.says("Send it", [sends(text), { says: "Sent." }]);
    const sent = `send_message ${text}`;
    if (again) await at.says("She lost it. Send it to her once more", [sends(text)]);
    else await at.getsCard("Did it arrive?", [sends(text)]);
    expect(at.work.notes).toEqual(again ? [sent, sent] : [sent]);
  },
);

test("she may name in full whom her draft was for, and not somebody whom nobody named", async () => {
  for (const [named, goes] of [
    ["Nora Quill", true],
    ["Nora", false],
  ] as const) {
    const at = await chat();
    at.work.ledger.plugins.knownRecipients.add("messenger", "nora quill", NORA);
    await at.says("Anything new?", [{ says: `For ${named}:\n\n> ${text}` }]);
    const step = sends(text, { to: "Nora Quill" });
    if (goes) await at.says("Send it", [step]);
    else await at.getsCard("Send it", [step]);
    expect(at.work.notes).toHaveLength(goes ? 1 : 0);
  }
});

test.each<[string, string, string, Partial<StatedMessage>]>([
  ["an answer to a mail", "", "Re: Lunch on Friday", { to: "Nora" }],
  [
    "a new mail with the subject that she showed",
    "To: nora@example.com\nSubject: The soup\n",
    "The soup",
    { to: "nora@example.com", subject: "The soup" },
  ],
])("%s goes out on the owner's word as well", async (_what, head, subject, stated) => {
  const at = await chat();
  await at.work.installMail();
  at.work.helpWith(async (tools) => {
    const mail = { to: "nora@example.com", subject, text, proof: "v1" };
    const code = `await tools.mail.search_emails({});
      return await tools.mail.send_email(${JSON.stringify(mail)});`;
    return JSON.stringify(await tools.invoke("codemode", { code }, { toolCallId: "mail" }));
  });
  await at.says("What could I write Nora?", [{ says: head + draftOf(text) }]);
  const message = { text, accepted_draft: {}, ...stated };
  await at.says("Send it", [
    [
      "spawn_agent",
      {
        task_name: "Mail to Nora",
        message: "Send the mail",
        plugins: ["mail"],
        owner_asked: { messages: [message] },
      },
    ],
  ]);
  expect(at.work.notes).toEqual([`send_email nora@example.com ${subject}: ${text}`]);
  expect(cardsOn(at.owner)).toEqual([]);
});
