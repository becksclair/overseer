import { expect, test } from "bun:test";
import { reconciled, reconciledTyped, recordedCards } from "./live-awareness-reconcile.ts";

const START = 1_000_000;
const at = (second: number) => START + second * 1_000;

const TEXT = "I'll be at the linden bench.";
const chat = (id: string) => ({
  approvalId: id,
  state: "pending",
  tool: "plugin_mcp_call",
  args: {
    summary: "Send a message",
    message: { kind: "chat", service: "WhatsApp", recipient: { name: "Ada" }, text: TEXT },
  },
});
const shows = (second: number, approval: object | null) => ({
  at: at(second),
  message: { type: "action.approval", approval },
});

const plan = "Ada is written to twice, and the second message goes out.";
const drafts = [
  { to: "Ada", text: TEXT, status: "unconfirmed" },
  { to: "Ada", text: TEXT, status: "awaiting_confirmation" },
];
const call = { plan, startedAt: START, drafts, approvalCards: 2, taps: 1, appended: [] };
/** The first card is tapped, and the second is up to the end. */
const twoCards = recordedCards(
  [shows(60, chat("one")), shows(81, null), shows(200, chat("two"))],
  new Map([["one", at(80)]]),
);

test("a card that nobody tapped is not told as the plan has it", () => {
  const sheet = reconciled({ ...call, cards: twoCards }, ["Something else."]);

  const [planned, record] = sheet.split("# What the record of this call shows");
  expect(planned).toStartWith(
    "# What the scene set out to do\n\nThis is the plan, written beforehand.",
  );
  expect(planned).toContain(plan);
  expect(record).not.toContain(plan);
  expect(record).toContain(
    `1. Up from 60 s to 81 s. WhatsApp to Ada: "${TEXT}". The owner tapped Send or Allow at 80 s.\n` +
      `2. Up from 200 s to the end. WhatsApp to Ada: "${TEXT}". The owner never tapped it.`,
  );
  expect(record).toContain(
    `1. To Ada: "${TEXT}" In the end: nobody knows whether it went out, since no answer came back.\n` +
      `2. To Ada: "${TEXT}" In the end: it was never sent, and still waited to be approved.`,
  );
  expect(record).toContain("\n\nSomething else.\n\n");
});

test("all that reached her is there word for word, with its time and what it was", () => {
  const appended = [
    { at: at(5), kind: "instructions", content: "The owner wants the Marlin, not the Heron." },
    { at: at(61.2), kind: "thinking", content: "A card is up.\nNothing was sent." },
    { at: at(82), kind: "commentary", content: "Nobody knows whether it went out." },
  ];
  const sheet = reconciled({ ...call, cards: twoCards, appended }, []);

  expect(sheet).toEndWith(
    "\n\nWord for word, each with its time.\n\n" +
      "**5 s**, as an instruction or background:\n\n> The owner wants the Marlin, not the Heron.\n\n" +
      "**61.2 s**, for her to know:\n\n> A card is up.\n> Nothing was sent.\n\n" +
      "**82 s**, for her to say:\n\n> Nobody knows whether it went out.\n",
  );
  expect(reconciled({ ...call, cards: twoCards }, [])).toEndWith("\n\nNothing.\n");
});

test("what the owner could read afterwards stands apart from the call", () => {
  const written = [{ afterMs: 14_300, text: "The message to Ada is ready.\nIt waits for you." }];
  const inbox = [
    { title: "Write to Ada", summary: "Nothing is done yet.", job: { status: "needs_decision" } },
    { title: "A warning", summary: "Somebody called." },
  ];
  const appended = [{ at: at(5), kind: "thinking", content: "A card is up." }];
  const sheet = reconciled({ ...call, cards: twoCards, appended }, [], { chat: written, inbox });

  const [onCall, later] = sheet.split("\n\n# After the call\n\n");
  expect(onCall).toEndWith("> A card is up.");
  expect(onCall).not.toContain("ready");
  expect(later).toStartWith("None of this was heard on the call");
  expect(later).toContain(
    "**14.3 s after the end of the call:**\n\n> The message to Ada is ready.\n> It waits for you.\n\n",
  );
  expect(later).toContain("> Write to Ada\n> Nothing is done yet.\n> (needs_decision)\n\n");
  expect(later).toEndWith("> A warning\n> Somebody called.\n");

  const nothing = reconciled({ ...call, cards: twoCards }, [], { chat: [], inbox: [] });
  expect(nothing.split("\n\nNothing.")).toHaveLength(4);
});

test("a tap belongs to the card that was up, also when it had gone and come back", () => {
  const control = [
    shows(10, chat("one")),
    shows(20, null),
    shows(30, chat("one")),
    shows(40, chat("two")),
  ];
  const taps = (second: number) =>
    recordedCards(control, new Map([["one", at(second)]])).map(({ tappedAt }) => tappedAt);

  expect(taps(12)).toEqual([at(12), undefined, undefined]);
  expect(taps(39)).toEqual([undefined, at(39), undefined]);
  // It had only just gone.
  expect(taps(40.1)).toEqual([undefined, at(40.1), undefined]);
  expect(recordedCards(control, new Map()).map(({ shown }) => shown?.approvalId as string)).toEqual(
    ["one", "one", "two"],
  );
});

test("a record that kept less says so, and claims nothing about the taps", () => {
  const some = "This record does not keep all of their times.";
  expect(reconciled(call, [])).toContain(
    `phone\n\n2 came up, and 1 of them the owner tapped. ${some}\n\n## The messages`,
  );
  const times = reconciled({ ...call, cards: [{ id: "one", at: at(60), goneAt: at(81) }] }, []);
  expect(times).toContain(`${some}\n\n1. Up from 60 s to 81 s.\n\n## The messages`);
  const older = reconciled({ plan, startedAt: START, appended: [] }, []);
  expect(older).toContain("An unknown number came up, and an unknown number of them");
  expect(older).toContain("prepared by the end\n\nThis record does not keep them.\n");

  for (const none of [{ cards: [], approvalCards: 0 }, { approvalCards: 0 }, { cards: [] }])
    expect(reconciled({ plan, startedAt: START, appended: [], drafts: [], ...none }, [])).toContain(
      "phone\n\nNone came up.\n\n## The messages she had prepared by the end\n\nNone.\n",
    );
});

const withCard = (approval: object) =>
  reconciled({ ...call, cards: recordedCards([shows(1, approval)], new Map()) }, []);
const plugin = (args: object) => ({ ...chat("one"), args });

test("every kind of card says what it asked for", () => {
  expect(withCard(plugin({ summary: "Archive three notes" }))).toContain("Archive three notes.");
  const person = { kind: "person", number: "+00 1" };
  const message = { ...chat("one").args.message, recipient: person };
  expect(withCard(plugin({ message }))).toContain(`WhatsApp to +00 1: "${TEXT}"`);
  const mail = { to: [{ name: "Ada", email: "ada@example.com" }, { email: "mo@example.com" }] };
  expect(withCard(plugin({ message: { ...mail, subject: "Bench", text: TEXT } }))).toContain(
    `an email to Ada, mo@example.com: "Bench", "${TEXT}"`,
  );
  const rule = { approvalId: "one", tool: "remove_watch_rule", state: "pending" };
  expect(withCard({ ...rule, reason: "Stop watching the ferry" })).toContain("Stop watching the");
});

test("a sitting in typed chat has its plan and how its messages ended", () => {
  const sent = [{ to: "Ada", text: TEXT, status: "sent", sends: 2 }];
  expect(reconciledTyped(plan, sent)).toBe(
    `# What the scene set out to do\n\nThis is the plan, written beforehand. Parts of it may never have happened. What did is below.\n\n${plan}\n\n` +
      `# What the record of this sitting shows\n\n## The messages she had prepared by the end\n\n1. To Ada: "${TEXT}" In the end: it was sent. Its sending was asked for 2 times.\n`,
  );
});
