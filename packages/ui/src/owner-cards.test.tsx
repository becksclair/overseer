import {
  ANSWER_NOT_TAKEN,
  codingQuestionKey,
  type CardDecision,
  type ConversationAnswer,
  type ConversationCard,
  SUPPORTED_VOICE_LOCALES,
  type WithheldCard,
} from "@overseer/protocol";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { cardTexts } from "./card-texts.ts";
import { elementTree, mountComponent, recordRoots, settle } from "./component-fixture.ts";

const roots = recordRoots();
const { mountOwnerCards } = await import("./owner-cards.tsx");
beforeEach(() => roots.reset());
afterEach(() => void jest.useRealTimers());

const mac = { sessionId: "mac", kind: "desktop" as const, name: "Studio Mac" };
const phone = { sessionId: "phone", kind: "phone" as const };
const pending = { state: "pending" as const, taskId: "task", expiresAt: Date.now() + 3_600_000 };
const place = { sessionId: "mac", device: mac, taskId: "task", connectionEpoch: 7 };
const summary = "Order 2 desk lamps at Lumen & Oak for 84.50 EUR, delivered to 12 Harbour Lane";
const purchase: ConversationCard = {
  ...place,
  cardId: "daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d11",
  kind: "action",
  card: {
    ...pending,
    approvalId: "daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d11",
    tool: "plugin_mcp_call",
    reason: "This spends money.",
    args: { plugin: "shop", server: "shop", mcpTool: "place_order", summary, destructive: false },
  } as Extract<ConversationCard, { kind: "action" }>["card"],
};
const draft: Extract<ConversationCard, { kind: "draft" }> = {
  ...place,
  cardId: "daemon:draft:lunch",
  kind: "draft",
  card: {
    ...pending,
    draftId: "daemon:draft:lunch",
    revision: 1,
    revisionHash: "a".repeat(64),
    recipient: { name: "Mina Sol", address: "+1 555 010 1234" },
    channel: "Chat",
    body: "Lunch at noon?",
  },
};
const question: ConversationCard = {
  ...place,
  cardId: "which-lamp",
  kind: "question",
  card: {
    questionId: "which-lamp",
    prompt: "Which lamp?",
    questions: [
      {
        header: "Lamp",
        question: "Which lamp?",
        options: [
          { label: "Brass", description: "Warm" },
          { label: "Steel", description: "" },
        ],
      },
    ],
  },
};
const others = [
  {
    ...place,
    cardId: "daemon:reminder-create:framer",
    kind: "reminder.create",
    card: {
      ...pending,
      approvalId: "daemon:reminder-create:framer",
      title: "Call the framer",
      timezone: "Europe/Lisbon",
      dueAt: "2030-01-03T14:30:00.000Z",
    },
  },
  {
    ...place,
    cardId: "may-i",
    kind: "approval",
    card: { approvalId: "may-i", prompt: "May I run the export?" },
  },
] as ConversationCard[];
const decision = (
  { cardId, sessionId }: ConversationCard,
  outcome: CardDecision["outcome"],
  device?: CardDecision["device"],
): CardDecision => ({ sessionId, cardId, outcome, ...(device && { device }) });

/** Of the first card on the screen. Another key makes a new form. */
const keyOf = () => (roots.lastElement().props.children as [{ key: string }[]])[0][0]!.key;

/** An app that shows the cards of the owner's other devices. */
function app(connection: { sent: boolean; uncertain?: boolean } = { sent: true }) {
  const host = { hidden: true, dataset: {} } as HTMLElement;
  const sent: ConversationAnswer[] = [];
  const told: string[] = [];
  const cards = mountOwnerCards(host, {
    source: "android",
    files: {
      load: async (...asked) => {
        told.push(`file ${asked.join(" ")}`);
        return new Uint8Array();
      },
      handleMessage: () => false,
    },
    async send(message) {
      sent.push(message);
      return connection;
    },
    onNew: () => told.push("new"),
    onDecidedElsewhere: (cardId) => told.push(`elsewhere ${cardId}`),
    onLateAnswer: (commandId) => told.push(`late ${commandId}`),
    onUntold: (error) => told.push(`untold ${(error as Error).message}`),
  });
  cards.connected("phone");
  let screen = mountComponent(
    ({ node }: { node: React.ReactNode }) => node,
    { node: roots.lastElement() as React.ReactNode },
    { nested: true, effects: true },
  );
  const look = () => {
    screen.setProps({ node: roots.lastElement() });
    screen.setProps({ node: roots.lastElement() });
    return screen;
  };
  const button = (text: string) =>
    [...elementTree(look().tree())].find(
      ({ props }) => props.children === text && ("onClick" in props || props.type === "submit"),
    );
  return {
    host,
    sent,
    told,
    cards,
    look,
    button,
    html: () => look().markup(),
    /** What the daemon says about the other parts. */
    snapshot(
      open: ConversationCard[],
      decided: CardDecision[] = [],
      withheld: WithheldCard[] = [],
      more?: true,
    ) {
      cards.handleMessage({
        type: "conversation.cards",
        open,
        decided,
        withheld,
        ...(more && { more }),
      });
    },
    press(text: string) {
      const found = button(text);
      if (!found) throw new Error(`No button ${text}`);
      if (found.props.type === "submit") {
        const form = [...elementTree(screen.tree())].find(({ type }) => type === "form")!;
        screen.fire(form, "onSubmit", { preventDefault() {} });
      } else screen.fire(found, "onClick");
    },
    type(rows: number, value: string) {
      const field = [...elementTree(look().tree())].find(
        ({ type, props }) => type === "textarea" && props.rows === rows,
      )!;
      screen.fire(field, "onChange", { target: { value } });
      look();
    },
  };
}

test("a purchase that the Mac asked for shows all of it here, and the answer names that request", async () => {
  const { snapshot, html, press, sent, host, told } = app();
  expect(host.hidden).toBe(true);
  snapshot([purchase]);
  expect(host.hidden).toBe(false);
  expect(told).toEqual(["new"]);
  expect(html()).toContain("Asked on Studio Mac");
  expect(html()).toContain(summary.replace("&", "&amp;"));

  press("Allow once");
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    type: "conversation.answer",
    command: {
      type: "ApprovalRespond",
      sessionId: "mac",
      connectionEpoch: 7,
      taskId: "task",
      source: "android",
      payload: { approvalId: purchase.cardId, decision: "approve" },
    },
  });
  snapshot([], [decision(purchase, "approved", phone)]);
  expect(html()).toContain('<p role="status">Approved.</p>');
});

function chooseBrass({ look, press }: ReturnType<typeof app>, sendAnswer = "Send answer") {
  const option = [...elementTree(look().tree())].find(({ props }) => props.type === "radio");
  look().fire(option!, "onChange", { target: { checked: true } });
  press(sendAnswer);
}
/** A card of Overseer's own for a purchase, and one for a message. */
const ownPurchase = {
  ...purchase,
  card: {
    ...purchase.card,
    args: { ...purchase.card.args, plugin: "Overseer", server: "overseer", mcpTool: "ask_to_buy" },
  },
} as ConversationCard;
const message = {
  ...purchase,
  card: {
    ...purchase.card,
    args: {
      ...purchase.card.args,
      message: {
        kind: "chat",
        service: "Chat",
        recipient: { kind: "person", name: "Mina Sol" },
        text: "Lunch at noon?",
        attachments: [],
        hiddenCharacters: false,
      },
    },
  } as typeof purchase.card,
} satisfies ConversationCard;

test.each(SUPPORTED_VOICE_LOCALES)(
  "each button of a card in %s does what it says",
  async (language) => {
    const { buttons, buying, sending, draft: draftTexts, sendAnswer } = cardTexts(language);
    // A no to these is the word for yes with a not before it, so the two cannot have changed places.
    for (const { deny, approve } of [buying, sending])
      expect(deny.toLowerCase()).toMatch(new RegExp(`^\\S+ ${approve.toLowerCase()}`));
    expect(buttons.approve).toMatch(/ (once|una vez|una volta)$/);
    expect(draftTexts.send).toBe(sending.approve);

    for (const [card, labels] of [
      [purchase, buttons],
      [ownPurchase, buying],
      [message, sending],
      [others[0]!, buttons],
      [others[1]!, buttons],
    ] as const)
      for (const decided of ["deny", "approve"] as const) {
        const { snapshot, press, sent } = app();
        snapshot([{ ...card, language }]);
        press(labels[decided]);
        await settle();
        expect(sent.map(({ command }) => [command.type, command.payload])).toEqual([
          ["ApprovalRespond", { approvalId: card.cardId, decision: decided }],
        ]);
      }
    for (const action of ["cancel", "send"] as const) {
      const { snapshot, press, sent } = app();
      snapshot([{ ...draft, language }]);
      press(draftTexts[action]);
      await settle();
      expect(sent.map(({ command }) => command)).toMatchObject([
        { type: "DraftRespond", payload: { action } },
      ]);
    }

    const it = app();
    it.snapshot([{ ...question, language }]);
    chooseBrass(it, sendAnswer);
    await settle();
    expect(it.sent[0]!.command).toMatchObject({
      type: "QuestionRespond",
      payload: { questionId: "which-lamp", answers: [["Brass"]] },
    });
  },
);

test("a card that is answered on another device says there what was decided and has no buttons", () => {
  const { snapshot, html, button, press, host, cards } = app();
  snapshot([purchase]);
  snapshot([], [decision(purchase, "declined", mac)]);
  expect(html()).toContain("Declined on Studio Mac.");
  expect(html()).toContain("Order 2 desk lamps");
  expect(button("Allow once")).toBeUndefined();
  expect(cards.shown().cards).toEqual([]);
  expect(host.dataset.visible).toBe("false");

  press("Close");
  expect(host.hidden).toBe(true);
  // The daemon tells it again with the next change of any card.
  snapshot([], [decision(purchase, "declined", mac)]);
  expect(host.hidden).toBe(true);
});

test("where a card was asked for and what was decided are told in the language of the card", () => {
  const { snapshot, html, button } = app();
  const card: ConversationCard = { ...purchase, language: "it-IT" };
  snapshot([card]);
  expect(html()).toContain("Chiesto su Studio Mac");
  snapshot([], [decision(card, "declined", mac)]);
  expect(html()).toContain("Rifiutato su Studio Mac.");
  expect(button("Chiudi")).toBeDefined();
});

test("a decision about a card that was never on this screen says nothing", () => {
  const { snapshot, host } = app();
  snapshot([], [decision(purchase, "approved", mac)]);
  expect(host.hidden).toBe(true);
});

test("an answer that comes too late shows what was decided, and no error", async () => {
  const { snapshot, press, html, sent, cards } = app();
  snapshot([purchase]);
  press("Allow once");
  await settle();
  cards.handleMessage({
    type: "conversation.decided",
    commandId: sent[0]!.command.commandId,
    decision: decision(purchase, "declined", mac),
  });
  await settle();
  expect(html()).toContain("Declined on Studio Mac.");
  expect(html()).not.toContain('role="alert"');
});

test("a card that closed without its message going out says why, also after an answer to it", async () => {
  const { snapshot, press, html, sent, cards } = app();
  const reason = "A newer card for this message took its place. Nothing was sent on this one.";
  const closed = { ...decision(purchase, "closed"), reason };
  snapshot([purchase]);
  snapshot([], [closed]);
  expect(html()).toContain(reason);
  press("Close");

  snapshot([{ ...purchase, cardId: "later" }]);
  press("Allow once");
  await settle();
  const answer = { ...closed, cardId: "later" };
  cards.handleMessage({
    type: "conversation.decided",
    commandId: sent[0]!.command.commandId,
    decision: answer,
  });
  // The list that no longer has it can come right after.
  snapshot([], [answer]);
  await settle();
  expect(html()).toContain(reason);
  expect(html()).not.toContain('role="alert"');
});

test("after a lost connection it asks what became of the same answer, and says if it did not arrive", async () => {
  const { snapshot, press, html, sent, cards, button } = app({ sent: false, uncertain: true });
  snapshot([purchase]);
  press("Allow once");
  await settle();
  cards.disconnected();
  expect(html()).toContain("Not connected right now.");
  expect(button("Allow once")!.props.disabled).toBe(true);

  cards.connected("phone");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({ ...sent[0]!, lookup: true });
  expect(button("Allow once")!.props.disabled).toBe(true);
  cards.handleMessage({
    type: "error",
    commandId: sent[0]!.command.commandId,
    error: { message: "No committed receipt yet." },
  });
  await settle();
  expect(html()).toContain("Your answer did not arrive. Please answer again.");
  expect(button("Allow once")!.props.disabled).toBe(false);
});

test("without a reply on a good connection it asks what became of the answer, and then says that it does not know", async () => {
  jest.useFakeTimers();
  const { snapshot, press, html, sent, button, cards } = app();
  snapshot([purchase]);
  press("Allow once");
  jest.advanceTimersByTime(9_999);
  expect(sent).toHaveLength(1);
  jest.advanceTimersByTime(1);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({ ...sent[0]!, lookup: true });
  expect(button("Allow once")!.props.disabled).toBe(true);

  jest.advanceTimersByTime(10_000);
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  expect(html()).toContain("Overseer has not confirmed your answer.");
  expect(button("Allow once")!.props.disabled).toBe(false);
  press("Allow once");
  expect(sent[2]!.command.commandId).not.toBe(sent[0]!.command.commandId);
  expect(sent[2]!.lookup).toBeUndefined();

  // The daemon refuses the first after all. Its card has said what matters.
  const late = (commandId: string) =>
    cards.handleMessage({ type: "error", commandId, error: { message: "Too late" } });
  expect(late(sent[0]!.command.commandId)).toBe(true);
  expect(late("another-command")).toBe(false);
});

test("an answer that was surely not sent can be given again", async () => {
  const { snapshot, press, html, button } = app({ sent: false });
  snapshot([purchase]);
  press("Allow once");
  await settle();
  expect(html()).toContain('<p role="alert">Your answer did not arrive.');
  expect(button("Allow once")!.props.disabled).toBe(false);
});

test("without a connection nothing is sent, and what is typed stays", async () => {
  const { snapshot, press, type, html, sent, cards } = app();
  snapshot([draft]);
  press("Edit");
  cards.disconnected();
  type(6, "Lunch at one, my place?");
  press("Save edits");
  await settle();
  expect(sent).toEqual([]);
  expect(html().split("Not connected right now.")).toHaveLength(2);
  cards.connected("phone");
  snapshot([draft]);
  expect(html()).not.toContain("Not connected right now.");
  expect(html()).toContain("Lunch at one, my place?");
  press("Save edits");
  await settle();
  expect(sent).toHaveLength(1);
});

test("cards that come in parts are shown together", () => {
  const { snapshot, html, host } = app();
  snapshot([purchase], [], [], true);
  expect(host.hidden).toBe(true);
  snapshot([others[1]!]);
  expect(html()).toContain("Order 2 desk lamps");
  expect(html()).toContain("May I run the export?");
});

test("the card that a notification leads to comes first", () => {
  const { cards, snapshot, html } = app();
  snapshot([purchase, others[1]!]);
  expect(html().indexOf("May I run")).toBeGreaterThan(html().indexOf("desk lamps"));
  expect(cards.focus("may-i")).toBe(true);
  expect(html().indexOf("May I run")).toBeLessThan(html().indexOf("desk lamps"));
  expect(cards.focus("gone")).toBe(false);
});

test("a card of this device that was answered on another one says so once", () => {
  const { cards, snapshot, html, told } = app();
  const own = { ...purchase, sessionId: "phone", device: phone };
  cards.own(own as never);
  snapshot([], [decision(own, "approved", mac)]);
  expect(told).toEqual([`elsewhere ${purchase.cardId}`]);
  expect(html()).toContain("Approved on Studio Mac.");
  expect(html()).not.toContain("Asked on");
});

test("a question of this device that is asked again is not called answered any more", () => {
  const { snapshot, cards, html, host } = app();
  cards.own(question as never);
  snapshot([], [decision({ ...question, sessionId: "phone" }, "answered", mac)]);
  expect(html()).toContain("Answered on Studio Mac.");
  cards.own(question as never);
  expect(host.hidden).toBe(true);
  expect(cards.tells(question.cardId)).toBe(false);
});

test("what this device answered of its own is not told a second time", () => {
  const { cards, snapshot, host } = app();
  const own = { ...purchase, sessionId: "phone", device: phone };
  cards.own(own as never);
  snapshot([], [decision(own, "approved", phone)]);
  expect(host.hidden).toBe(true);
});

test("a late answer to a card of this device's own part ends without an error", () => {
  const { cards, told } = app();
  const taken = cards.handleMessage({
    type: "conversation.decided",
    commandId: "own-answer",
    decision: decision(purchase, "approved", mac),
  });
  expect(taken).toBe(true);
  expect(told).toEqual(["late own-answer"]);
});

test("a card that can repeat a secret has no buttons and says where it can be answered", () => {
  const { snapshot, html, look } = app();
  snapshot([], [], [{ sessionId: "mac", cardId: "x", device: mac, isConnected: false }]);
  expect(html()).toContain("Waiting for your answer on Studio Mac");
  expect(html()).toContain("Overseer is not open there now.");
  expect([...elementTree(look().tree())].some(({ props }) => "onClick" in props)).toBe(false);
  snapshot([], [], [{ sessionId: "mac", cardId: "x", device: mac, isConnected: true }]);
  expect(html()).not.toContain("not open there");
});

test("a question that is asked again can be answered again", async () => {
  const { snapshot, look, press, sent, cards } = app();
  const pick = () => {
    const option = [...elementTree(look().tree())].find(({ props }) => props.type === "radio");
    look().fire(option!, "onChange", { target: { checked: true } });
  };
  snapshot([question]);
  const first = keyOf();
  pick();
  press("Send answer");
  await settle();
  cards.handleMessage({ type: "command", commandId: sent[0]!.command.commandId });
  snapshot([], [decision(question, "answered", phone)]);
  expect(keyOf()).toBe(first);
  // The work could not take it. A form with the same key would stay locked.
  snapshot([question]);
  expect(keyOf()).not.toBe(first);
});

test("a question can be answered in the inbox, by what the card itself does", async () => {
  const it = app();
  it.snapshot([question, others[1]!]);
  expect(it.cards.question("may-i")).toBeUndefined();
  expect(it.cards.question("elsewhere")).toBeUndefined();
  const asked = it.cards.question("which-lamp")!;
  expect(asked).toMatchObject({ question: question.card, notice: undefined });

  expect(it.cards.decisionOf("which-lamp")).toBeUndefined();

  const answered = asked.answer([["Steel"]]);
  // The card in the chat has the same question.
  const again = it.cards.question("which-lamp")!.answer([["Brass"]]);
  expect(again).rejects.toThrow("on its way");
  expect(it.sent).toHaveLength(1);
  const { command } = it.sent[0]!;
  expect(command).toMatchObject({
    type: "QuestionRespond",
    sessionId: "mac",
    connectionEpoch: 7,
    taskId: "task",
    payload: { questionId: "which-lamp", answers: [["Steel"]] },
  });
  it.cards.handleMessage({ type: "command", commandId: command.commandId });
  await answered;
  it.snapshot([], [decision(question, "answered", mac)]);
  expect(it.cards.question("which-lamp")).toBeUndefined();
  expect(it.html()).toContain("Answered.");
  expect(it.cards.decisionOf("which-lamp")).toBe("Answered.");

  // It was not taken after all, so there is a new form for it.
  it.snapshot([question]);
  expect(it.cards.question("which-lamp")!.key).not.toBe(asked.key);
  it.cards.disconnected();
  expect(it.cards.question("which-lamp")!.notice).toContain("Not connected");
});

test("text typed for a draft stays when another device changes or answers it", async () => {
  const { snapshot, press, type, html, sent, button, host, cards } = app();
  snapshot([draft]);
  press("Edit");
  type(6, "Lunch at one, my place?");
  const changed = {
    ...draft,
    card: { ...draft.card, revision: 2, revisionHash: "b".repeat(64), body: "Lunch at two?" },
  } as typeof draft;
  snapshot([changed]);
  expect(html()).toContain("Lunch at one, my place?");
  expect(html()).toContain("The draft was changed while you were typing.");
  expect(html()).toContain("Lunch at two?");
  expect(button("Send")).toBeUndefined();

  press("Save edits");
  await settle();
  expect(sent[0]!.command).toMatchObject({
    type: "DraftEdit",
    payload: { baseRevision: 2, revisionHash: "b".repeat(64), body: "Lunch at one, my place?" },
  });

  snapshot([], [decision(draft, "sent", mac)]);
  cards.settle();
  expect(html()).toContain("Approved on Studio Mac and sent.");
  expect(html()).toContain("Lunch at one, my place?");
  press("Discard text");
  expect(html()).not.toContain("Lunch at one, my place?");
  press("Close");
  expect(host.hidden).toBe(true);
});

test("text typed for a draft stays when the draft closes and opens again, and Send works again", async () => {
  const { snapshot, press, type, html, sent, button } = app();
  snapshot([draft]);
  press("Edit");
  type(6, "Lunch at one, my place?");
  snapshot([]);
  expect(html()).toContain("What you typed here was not in it");
  snapshot([draft]);
  expect(html()).toContain("Lunch at one, my place?");
  press("Discard edits");

  // This answer was not taken after all.
  press("Send");
  await settle();
  snapshot([], [decision(draft, "sending", phone)]);
  snapshot([draft]);
  expect(button("Send")!.props.disabled).toBe(false);
  press("Send");
  await settle();
  expect(sent).toHaveLength(2);
});

/** Types into the draft of another device and saves that. `refuse` is the daemon's answer to it. */
async function savedDraft() {
  const it = app();
  it.snapshot([draft]);
  it.press("Edit");
  it.type(6, "Lunch at one, my place?");
  it.press("Save edits");
  await settle();
  it.told.length = 0;
  const [{ command }] = it.sent as [ConversationAnswer];
  return {
    ...it,
    async refuse(commandId = command.commandId) {
      it.cards.handleMessage({ type: "error", commandId, error: { message: "Not saved" } });
      await settle();
    },
  };
}
const revisedDraft = {
  ...draft,
  card: { ...draft.card, revision: 2, revisionHash: "b".repeat(64) },
};
const restoredDraft = { ...draft, card: { ...draft.card, revision: 3 } };
test.each<[string, ConversationCard[][]]>([
  ["is closed", [[]]],
  ["was closed and is open again", [[], [draft]]],
  ["was changed by another device", [[revisedDraft]]],
  ["was changed there and back", [[revisedDraft], [restoredDraft]]],
])("the app tells once what went wrong with a draft that %s", async (_, snapshots) => {
  const { snapshot, look, told, html, refuse } = await savedDraft();
  for (const open of snapshots) {
    snapshot(open);
    look();
  }
  told.length = 0;
  await refuse();
  expect(told).toEqual(["untold Not saved"]);
  for (const open of [snapshots.at(-1)!, [restoredDraft]]) {
    snapshot(open);
    look();
    expect(html()).not.toContain("Not saved");
  }
  expect(html()).toContain("Lunch at one, my place?");
});

const presses = (label: string) => (it: ReturnType<typeof app>) => it.press(label);
test.each<[string, ConversationCard, (it: ReturnType<typeof app>) => void]>([
  ["an action", purchase, presses("Allow once")],
  ["a draft", draft, presses("Send")],
  ["a reminder", others[0]!, presses("Allow once")],
  ["a request", others[1]!, presses("Deny")],
  ["a question", question, chooseBrass],
])("a refusal is told once for %s, by the card or else by the app", async (_, card, answer) => {
  /** Answers the card, has this happen, and then the refusal come. */
  const refusedAfter = async (happens: (it: ReturnType<typeof app>) => void) => {
    const it = app();
    it.snapshot([card]);
    answer(it);
    await settle();
    it.told.length = 0;
    const key = keyOf();
    happens(it);
    it.look();
    const { commandId } = it.sent[0]!.command;
    it.cards.handleMessage({ type: "error", commandId, error: { message: "Refused" } });
    await settle();
    const isFresh = it.host.hidden || keyOf() !== key;
    return { ...it, isFresh, told: it.told.filter((line) => line !== "new") };
  };
  const stays = await refusedAfter(({ snapshot }) => snapshot([card]));
  expect(stays.told).toEqual([]);
  expect(stays.html()).toContain('<p role="alert">Refused</p>');

  const closes = await refusedAfter(({ snapshot }) => snapshot([]));
  expect(closes.told).toEqual(["untold Refused"]);

  const comesBack = [
    ({ snapshot }: ReturnType<typeof app>) => snapshot([]),
    ({ snapshot }: ReturnType<typeof app>) => snapshot([], [decision(card, "approved", mac)]),
  ];
  for (const goes of comesBack) {
    const back = await refusedAfter((it) => {
      goes(it);
      it.snapshot([card]);
    });
    expect(back.told).toEqual(["untold Refused"]);
    // A draft keeps its form for the text, and leaves the refusal aside itself.
    if (card.kind === "draft") expect(back.html()).not.toContain("Refused");
    else expect(back.isFresh).toBe(true);
  }

  const decided = await refusedAfter(({ snapshot }) =>
    snapshot([], [decision(card, "approved", mac)]),
  );
  expect(decided.told).toEqual([]);
  expect(decided.html()).toContain("Approved on Studio Mac.");
});

test("a refused Send is told once although the draft was changed there and back", async () => {
  const { snapshot, look, press, told, html, sent, cards, button } = app();
  snapshot([draft]);
  press("Send");
  await settle();
  for (const card of [revisedDraft, restoredDraft]) {
    snapshot([card]);
    look();
  }
  const { commandId } = sent[0]!.command;
  cards.handleMessage({ type: "error", commandId, error: { message: "Not sent" } });
  await settle();
  expect(told).toEqual(["new", "untold Not sent"]);
  expect(html()).not.toContain("Not sent");
  expect(button("Send")!.props.disabled).toBe(false);
});

test("a refusal from before leaves the answer that is under way now alone", async () => {
  const { snapshot, look, press, told, html, sent, button, refuse } = await savedDraft();
  snapshot([]);
  look();
  snapshot([draft]);
  press("Save edits");
  await settle();
  told.length = 0;
  await refuse();
  expect(told).toEqual(["untold Not saved"]);
  expect(button("Save edits")!.props.disabled).toBe(true);

  await refuse(sent[1]!.command.commandId);
  expect(told).toEqual(["untold Not saved"]);
  expect(html()).toContain("Not saved");
  expect(button("Save edits")!.props.disabled).toBe(false);
});

test("the app says nothing of a draft that says it itself, is decided or is gone with a reset", async () => {
  const stays = await savedDraft();
  await stays.refuse();
  expect(stays.html()).toContain("Not saved");
  const decided = await savedDraft();
  decided.snapshot([], [decision(draft, "sent", mac)]);
  await decided.refuse();
  expect(decided.html()).toContain("Approved on Studio Mac and sent.");
  const reset = await savedDraft();
  reset.cards.reset();
  await settle();
  for (const { told } of [stays, decided, reset]) expect(told).toEqual([]);
});

test("an edit that was saved is not mistaken for new text when another device changes the draft", () => {
  const { snapshot, press, type, html } = app();
  const revised = (revision: number, body: string) =>
    ({
      ...draft,
      card: { ...draft.card, revision, revisionHash: String(revision).repeat(64), body },
    }) as typeof draft;
  snapshot([draft]);
  press("Edit");
  type(6, "Lunch at one, my place?");
  press("Save edits");
  snapshot([revised(2, "Lunch at one, my place?")]);
  expect(html()).toContain(">Send</button>");
  snapshot([revised(3, "Lunch at two?")]);
  expect(html()).toContain("Lunch at two?");
  expect(html()).not.toContain("my place");
});

test("Send takes the revision that is on this screen", async () => {
  const { snapshot, press, sent } = app();
  snapshot([draft]);
  press("Send");
  await settle();
  expect(sent[0]!.command).toMatchObject({
    type: "DraftRespond",
    payload: { revision: 1, revisionHash: "a".repeat(64), action: "send" },
  });
});

test("an app may restart unless the owner can answer here or has typed something", () => {
  jest.useFakeTimers();
  const { snapshot, press, type, cards } = app();
  expect(cards.holdsApp()).toBe(false);
  snapshot([purchase]);
  expect(cards.holdsApp()).toBe(true);
  // Another computer has the conversation now, and the card with it.
  cards.disconnected();
  expect(cards.holdsApp()).toBe(false);
  cards.connected("phone");
  expect(cards.holdsApp()).toBe(true);
  // What was decided stays to be read, and asks for nothing.
  snapshot([], [decision(purchase, "approved", place.device)]);
  expect(cards.holdsApp()).toBe(false);

  // One that stays open is there again after the restart.
  const expiresAt = Date.now() + 14 * 24 * 60 * 60_000;
  const stays = { ...purchase, card: { ...purchase.card, expiresAt } } as ConversationCard;
  snapshot([stays]);
  expect(cards.holdsApp()).toBe(false);
  snapshot([stays, { ...purchase, cardId: "other" }]);
  expect(cards.holdsApp()).toBe(true);

  const bank = { sessionId: "ipad", cardId: "bank", isConnected: true };
  snapshot([], [], [bank]);
  jest.advanceTimersByTime(59 * 60_000);
  snapshot([], [], [{ ...bank, isConnected: false }]);
  expect(cards.holdsApp()).toBe(true);
  jest.advanceTimersByTime(60_000);
  expect(cards.holdsApp()).toBe(false);

  snapshot([draft]);
  press("Edit");
  type(6, "Lunch at one, my place?");
  cards.disconnected();
  expect(cards.holdsApp()).toBe(true);
});

test("a question of a coding job is only for the inbox, and is answered from there", async () => {
  jest.useFakeTimers();
  const { cards, sent, host, told } = app();
  const cardId = codingQuestionKey("job-1", "1a2b");
  const asked = { ...question, cardId, card: { ...question.card, questionId: cardId } };
  const tell = (inbox: ConversationCard[]) =>
    cards.handleMessage({
      type: "conversation.cards",
      open: [],
      decided: [],
      withheld: [],
      inbox,
    });
  tell([asked as ConversationCard]);
  expect(host.hidden).toBe(true);
  expect(told).toEqual([]);
  expect(cards.shown().cards).toEqual([]);
  expect(cards.holdsApp()).toBe(false);

  const refusal = cards
    .question(cardId)!
    .answer([["Brass"]])
    .catch((error: Error) => error.message);
  expect(sent[0]!.command).toMatchObject({
    type: "QuestionRespond",
    sessionId: "mac",
    payload: { questionId: cardId, answers: [["Brass"]] },
  });
  // No reply came, so it asks. The daemon can tell more than that nothing arrived.
  jest.advanceTimersByTime(10_000);
  expect(sent[1]).toEqual({ ...sent[0]!, lookup: true });
  cards.handleMessage({
    type: "error",
    commandId: sent[0]!.command.commandId,
    error: { code: ANSWER_NOT_TAKEN, message: "This was answered in T3 Code already." },
  });
  expect(await refusal).toBe("This was answered in T3 Code already.");

  tell([]);
  expect(cards.question(cardId)).toBeUndefined();
  tell([asked as ConversationCard]);
  cards.reset();
  expect(cards.question(cardId)).toBeUndefined();
});
