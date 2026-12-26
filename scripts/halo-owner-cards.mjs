// The cards of the owner's other devices, in the built clients. A stand-in daemon says what waits.
import assert from "node:assert/strict";
import { PURCHASE_CARD_TOOL } from "../packages/protocol/src/index.ts";
import { resizeTo } from "./halo-page.mjs";

const MAC = { sessionId: "mac", kind: "desktop", name: "Studio Mac" };
/** The same card of another device. */
export const cardFrom = (device, card) => ({ ...card, sessionId: device.sessionId, device });
const later = () => Date.now() + 3_600_000;
const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
const waits = (kind, cardId, card) => ({
  sessionId: MAC.sessionId,
  device: MAC,
  taskId: "errand",
  connectionEpoch: 3,
  kind,
  cardId,
  card,
});
const pending = (of) => ({ state: "pending", taskId: "errand", expiresAt: later(), ...of });
export const purchase = (last = "1") => {
  const approvalId = `daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d1${last}`;
  return waits(
    "action",
    approvalId,
    pending({
      approvalId,
      tool: "plugin_mcp_call",
      reason: "This places an order and pays for it.",
      args: {
        plugin: "lumen-and-oak",
        server: "shop",
        mcpTool: "place_order",
        summary: [
          "Item: 2 desk lamps, brass",
          "Shop: Lumen & Oak",
          "Total: 84.50 EUR with delivery",
          "To: 12 Harbour Lane, Port Ellen",
          "Pay with: card ending in 4242",
        ].join("\n"),
        destructive: true,
      },
    }),
  );
};
/** The question before the last click of a purchase, asked a second time. */
const buyThis = waits(
  "action",
  "daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d19",
  pending({
    approvalId: "daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d19",
    tool: "plugin_mcp_call",
    reason:
      "You already approved EUR 25.40 at Paper & Twine in the same request. If that went through, this is another order. An order is about to be placed: EUR 27.80 at Paper & Twine. If you approve, the last button is clicked once. If you do not, nothing is bought.",
    args: {
      plugin: "Overseer",
      server: "overseer",
      mcpTool: PURCHASE_CARD_TOOL,
      summary: [
        "Shop: Paper & Twine",
        "Items:",
        "  2 × Blue notebook, A5, dotted",
        "  1 × Pencils, HB, box of 12",
        "Total: EUR 27.80",
        "Delivery: Standard, 2 to 4 working days, to 4 Invented Lane, Port Sample",
        "Paid with: the saved test card",
        "Since the last question: Delivery went up by EUR 2.40. That click was not made.",
      ].join("\n"),
      destructive: false,
    },
  }),
);
/** The same with as much to read as a shop can make of it. */
const buyMuch = {
  ...buyThis.card,
  reason: buyThis.card.reason.replaceAll(
    "Paper & Twine",
    "Paper & Twine, the Stationery Department of the Port Sample Trading House (paper-and-twine.example)",
  ),
  args: {
    ...buyThis.card.args,
    summary: [
      buyThis.card.args.summary,
      ...Array.from({ length: 30 }, (_, item) => `Note ${item + 1}: Gift wrap in brown paper`),
    ].join("\n"),
  },
};
const lampQuestion = waits("question", "which-lamp", {
  questionId: "which-lamp",
  prompt: "Which lamp do you want?",
  questions: [
    {
      header: "Lamp",
      question: "Which lamp do you want?",
      options: [
        { label: "Brass", description: "Warm light, arrives on Tuesday" },
        { label: "Steel", description: "Cold light, arrives tomorrow" },
      ],
    },
  ],
});
const draft = (revision, body) =>
  waits(
    "draft",
    "daemon:draft:lunch",
    pending({
      draftId: "daemon:draft:lunch",
      revision,
      revisionHash: String(revision).repeat(64),
      recipient: { name: "Mina Sol", address: "+1 555 010 1234" },
      channel: "Chat",
      body,
    }),
  );
const decided = ({ sessionId, cardId }, outcome, device) => ({
  sessionId,
  cardId,
  outcome,
  ...(device && { device }),
});

/** What the daemon sends about cards, and what the page answered. */
export const cardLine = (page) => ({
  show: (open, more = {}) =>
    page.evaluate((message) => window.qaCall.receive(message), {
      type: "conversation.cards",
      open,
      withheld: [],
      decided: [],
      ...more,
    }),
  /** The newest answer of the page, once there are this many. */
  async answer(count) {
    const sent = await page.waitForFunction((wanted) => {
      const answers = window.qaCall.sent.filter(({ type }) => type === "conversation.answer");
      return answers.length >= wanted && answers.at(-1).command;
    }, count);
    return sent.jsonValue();
  },
  receipt: ({ commandId }) =>
    page.evaluate((id) => window.qaCall.receive({ type: "command", commandId: id }), commandId),
});

/** Has the daemon put this device's own approval card up, or take it down, and says whose it is. */
const showOwnCard = (page, approval) =>
  page.evaluate((card) => {
    const { sessionId } = window.qaCall.connects.at(-1);
    const own = { sessionId, connectionEpoch: window.qaCall.connects.length };
    window.qaCall.receive({ type: "action.approval", ...own, approval: card });
    return own;
  }, approval);

/** The button can be pressed as it is, without scrolling to it first. */
async function inReach(page, button) {
  await button.waitFor();
  await page.waitForFunction(
    (element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return [top + 2, bottom - 2].every((y) =>
        element.contains(document.elementFromPoint((left + right) / 2, y)),
      );
    },
    await button.elementHandle(),
  );
}

/** What the owner has to know before the button is read on the same screen as it, wherever it scrolls. */
async function warnsAtTheButton(page, root) {
  const reason = root.getByText("You already approved EUR 25.40");
  const lines = () =>
    reason.evaluate((element) => {
      const { left, top, bottom } = element.getBoundingClientRect();
      const text = document.createRange();
      const end = element.textContent.indexOf("in the same request");
      text.setStart(element.firstChild, 0);
      text.setEnd(element.firstChild, end);
      return [...text.getClientRects()].every((line) => {
        const hit = document.elementFromPoint(left + 4, (line.top + line.bottom) / 2);
        return line.top >= top - 1 && line.bottom <= bottom + 1 && element.contains(hit);
      });
    });
  for (const [text, block] of [
    ["Buy this?", "start"],
    ["Note 30:", "center"],
  ]) {
    await root.getByText(text).evaluate((element, to) => {
      element.scrollIntoView({ block: to });
    }, block);
    for (const name of ["Buy", "Don't buy"])
      await inReach(page, root.getByRole("button", { name, exact: true }));
    assert(await lines(), `The warning is hidden with "${text}" on the screen`);
  }
}

/** The app has its connection, and has told the daemon what is in front of the owner. */
async function isConnected(page) {
  await page.waitForFunction(() => window.qaCall.connects.length > 0);
  await page.waitForFunction(() =>
    window.qaCall.sent.some(({ type }) => type === "conversation.attention"),
  );
}

/** A card can be answered on every device, and closes on all of them with what was decided. */
export async function proveCardsAnywhere(
  page,
  { theme, picture, name, own = "sample", elsewhere = MAC },
) {
  const on = `on ${elsewhere.name}`;
  const line = cardLine(page);
  const root = page.locator("#owner-cards-root");
  const button = (text) => root.getByRole("button", { name: text, exact: true });
  const says = (text) => root.getByText(text).waitFor();
  const shot = async (what) => {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(500);
      await picture([name, "card", what, mode].filter(Boolean).join("-"));
    }
  };
  await isConnected(page);

  const lamps = cardFrom(elsewhere, purchase());
  await line.show([lamps]);
  for (const text of [`Asked ${on}`, "84.50 EUR", "12 Harbour Lane", "ending in 4242"])
    await says(text);
  await button("Allow once").waitFor();
  await page.waitForFunction(
    (cardId) =>
      window.qaCall.sent.some(
        ({ type, here, cards }) =>
          type === "conversation.attention" && here && cards.includes(cardId),
      ),
    lamps.cardId,
  );
  await shot("purchase");
  await button("Allow once").click();
  const approval = await line.answer(1);
  assert.equal(approval.sessionId, elsewhere.sessionId);
  assert.equal(approval.connectionEpoch, 3);
  assert.deepEqual(approval.payload, { approvalId: lamps.cardId, decision: "approve" });
  await line.receipt(approval);
  await line.show([], { decided: [decided(lamps, "approved", { sessionId: own })] });
  await says(/^Approved\.$/u);

  // Answered there while it was on this screen.
  const second = cardFrom(elsewhere, purchase("2"));
  await line.show([second]);
  await button("Allow once").waitFor();
  await line.show([], { decided: [decided(second, "approved", elsewhere)] });
  await says(`Approved ${on}.`);
  assert.equal(await button("Allow once").count(), 0);
  await button("Close").first().click();
  await shot("answered");
  await button("Close").click();
  await root.waitFor({ state: "hidden" });

  const which = cardFrom(elsewhere, lampQuestion);
  await line.show([which]);
  assert(await button("Send answer").isDisabled());
  await root.getByRole("textbox", { name: "Other answer" }).fill("The green one");
  await root.getByRole("radio", { name: "Brass" }).check();
  await shot("question");
  await button("Send answer").click();
  assert.deepEqual((await line.answer(2)).payload.answers, [["Brass"]]);
  await line.show([], { decided: [decided(which, "answered", elsewhere)] });
  await says(`Answered ${on}.`);
  await button("Close").click();

  const order = cardFrom(elsewhere, buyThis);
  await line.show([order]);
  for (const text of ["Buy this?", "Total: EUR 27.80", "this is another order"]) await says(text);
  for (const text of ["Buy", "Don't buy"]) await inReach(page, button(text));
  await shot("buy");
  await button("Don't buy").click();
  const refusal = await line.answer(3);
  assert.deepEqual(refusal.payload, { approvalId: order.cardId, decision: "deny" });
  await line.receipt(refusal);
  await line.show([], { decided: [decided(order, "declined", { sessionId: own })] });
  await says(/^Declined\.$/u);
  await button("Close").click();
  await root.waitFor({ state: "hidden" });

  // The same question, asked on this device.
  const ownRoot = page.locator("#action-approval-root");
  await showOwnCard(page, buyThis.card);
  for (const text of ["Buy", "Don't buy"])
    await inReach(page, ownRoot.getByRole("button", { name: text, exact: true }));
  await shot("buy-here");
  // Much to read, on this screen and on one as narrow as a small phone.
  const { width, height } = page.viewportSize();
  for (const wide of [width, 320]) {
    await resizeTo(page, { width: wide, height: Math.min(height, 640) });
    await showOwnCard(page, buyMuch);
    await warnsAtTheButton(page, ownRoot);
    await shot(`buy-much-${wide}`);
    await showOwnCard(page, null);
    await ownRoot.getByText("Buy this?").waitFor({ state: "hidden" });
    await line.show([{ ...order, card: buyMuch }]);
    await warnsAtTheButton(page, root);
    await shot(`buy-much-there-${wide}`);
    await line.show([]);
    await root.waitFor({ state: "hidden" });
  }
  await resizeTo(page, { width, height });
  await showOwnCard(page, null);
  await ownRoot.getByText("Buy this?").waitFor({ state: "hidden" });

  // What is typed here outlasts a change from another device, and the end of the draft.
  const lunch = (revision, body) => cardFrom(elsewhere, draft(revision, body));
  await line.show([lunch(1, "Lunch at noon?")]);
  await button("Edit").click();
  await root.getByLabel("Message", { exact: true }).fill("Lunch at one, at my place?");
  await line.show([lunch(2, "Lunch at two?")]);
  await says("The draft was changed while you were typing.");
  await shot("draft");
  await line.show([], { decided: [decided(lunch(2, ""), "sent", elsewhere)] });
  await says(`Approved ${on} and sent.`);
  assert.equal(
    await root.getByLabel("What you typed here").inputValue(),
    "Lunch at one, at my place?",
  );
  await button("Discard text").click();
  await button("Close").click();
  await root.waitFor({ state: "hidden" });

  // Its text can repeat a secret, so it is only said where it waits.
  await line.show([], {
    withheld: [
      { sessionId: elsewhere.sessionId, cardId: "bank", device: elsewhere, isConnected: false },
    ],
  });
  await says("Overseer is not open there now.");
  assert.equal(await root.getByRole("button").count(), 0);
  await shot("withheld");
  await line.show([]);

  // This device's own question, answered elsewhere.
  await page.evaluate(
    ([payload, taskId]) => window.qaCall.event("TaskQuestion", payload, { taskId }),
    [lampQuestion.card, "own-errand"],
  );
  const form = page.locator("#question");
  await form.waitFor();
  await line.show([], {
    decided: [decided({ sessionId: own, cardId: "which-lamp" }, "answered", elsewhere)],
  });
  await form.waitFor({ state: "hidden" });
  await says(`Answered ${on}.`);
}

/** What went wrong with an answer is said once: on its card, or in the app if that has gone. */
export async function proveRefusedAnswer(page, { theme, picture, name }) {
  const refusal = "Nothing was done, and the card stays open. Try again in a moment.";
  const root = page.locator("#action-approval-root");
  const yes = root.getByRole("button", { name: "Allow once", exact: true });
  await isConnected(page);
  await page.evaluate((text) => (window.qaCall.refusesAnswers = text), refusal);
  await showOwnCard(page, purchase().card);
  await yes.click();
  await root.getByRole("alert").getByText(refusal).waitFor();
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture([name, "card", "refused", mode].filter(Boolean).join("-"));
  }
  assert.equal(await page.getByText(refusal).count(), 1, "Only the card says it");

  // The connection goes while the answer is under way, and takes the card with it.
  await page.evaluate(() => {
    window.qaCall.slowAnswer = new Promise((resolve) => (window.qaCall.answer = resolve));
  });
  await yes.click();
  await page.waitForFunction(
    () => window.qaCall.sent.filter(({ type }) => type === "ApprovalRespond").length === 2,
  );
  await page.evaluate(() => window.qaCall.drop());
  await root.waitFor({ state: "hidden" });
  await page.evaluate(() => window.qaCall.answer());
  await page.locator("#result, .chat-timeline").getByText(refusal).first().waitFor();
}

/** A computer leads a notification to its card, and says when the owner turns to something else. */
export async function proveCardAlert(page, { elsewhere }) {
  const line = cardLine(page);
  const root = page.locator("#owner-cards-root");
  const attends = (here, cardId) =>
    page.waitForFunction(
      (wanted) => {
        const last = window.qaCall.sent.findLast(({ type }) => type === "conversation.attention");
        return last?.here === wanted[0] && last.cards.includes(wanted[1]) === wanted[0];
      },
      [here, cardId],
    );
  const [first, second] = ["1", "2"].map((last) => cardFrom(elsewhere, purchase(last)));
  await page.locator('#connection-status[data-online="true"]').waitFor({ state: "attached" });
  await page.waitForFunction(() => window.qaCall.idle?.idle === true);
  await line.show([first, { ...second, card: { ...second.card, reason: "The second order." } }]);
  await attends(true, second.cardId);
  // An update that restarts the app waits for the answer.
  await page.waitForFunction(() => window.qaCall.idle.busyReason === "operator-task");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await attends(false, second.cardId);

  const alert = {
    itemId: "second-order",
    kind: "job_result",
    priority: "high",
    state: "unread",
    sessionId: elsewhere.sessionId,
    title: "Order a lamp",
    summary: "Open the conversation to answer.",
    lockScreenSummary: "A job needs your decision",
    job: { status: "needs_decision" },
    actions: [],
    deepLink: "overseer://phone-inbox/second-order",
    createdAt: at(0),
    updatedAt: at(0),
    expiresAt: at(10),
    dedupeKey: `job:errand:card:${second.cardId}`,
  };
  await page.evaluate((snapshot) => window.qaCall.setInbox(snapshot), {
    items: [alert],
    pendingDecisions: [],
    unreadCount: 1,
    updatedAt: at(0),
    recordCalls: false,
  });
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.qaCall.openAlert({ itemId: "second-order" });
  });
  await root.locator(".owner-card").first().getByText("The second order.").waitFor();
  await attends(true, second.cardId);
  assert.equal(await page.getByText("Open the conversation to answer.").count(), 0);
  assert(
    await page.evaluate(() =>
      window.qaCall.sent.every(({ type }) => type !== "conversation.answer"),
    ),
  );
}

/**
 * What a computer counts as seen, and what holds an update back: only cards that the owner can
 * have in front of them there, and only as long as they can answer them there.
 */
export async function proveCardsInView(page, { elsewhere, closeSettings }) {
  const line = cardLine(page);
  const root = page.locator("#owner-cards-root");
  const lamps = cardFrom(elsewhere, purchase());
  const attends = (here, ...cards) =>
    page.waitForFunction(
      (wanted) => {
        const last = window.qaCall.sent.findLast(({ type }) => type === "conversation.attention");
        return last && JSON.stringify([last.here, last.cards]) === wanted;
      },
      JSON.stringify([here, cards]),
    );
  const isBusy = (reason) =>
    page.waitForFunction(
      (wanted) => window.qaCall.idle && window.qaCall.idle.busyReason === wanted,
      reason,
    );
  const isOnline = () =>
    page.locator('#connection-status[data-online="true"]').waitFor({ state: "attached" });
  await page.clock.install();
  await page.reload();
  await isOnline();
  await isBusy(undefined);

  // Settings and dialogs lie over the cards.
  await line.show([lamps]);
  await attends(true, lamps.cardId);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await attends(true);
  await closeSettings();
  await attends(true, lamps.cardId);
  const contacts = page.locator("#contact-dialog");
  await contacts.evaluate((dialog) => dialog.showModal());
  await attends(true);
  await contacts.evaluate((dialog) => dialog.close());
  await attends(true, lamps.cardId);

  // Nobody touches the computer.
  await page.clock.fastForward(61_000);
  await attends(false);
  await page.mouse.move(300, 300);
  await page.mouse.move(320, 320);
  await attends(true, lamps.cardId);

  // Without a connection nobody can answer here, and the card says so until there is one.
  await isBusy("operator-task");
  const away = root.getByText("Not connected right now.");
  await page.evaluate(() => window.qaCall.drop());
  await away.waitFor();
  await isBusy(undefined);
  await page.evaluate(() => window.qaCall.restore());
  await away.waitFor({ state: "detached" });
  await isBusy("operator-task");

  // It was answered elsewhere, and nobody is here to close it.
  await line.show([], { decided: [decided(lamps, "approved", elsewhere)] });
  await root.getByText(`Approved on ${elsewhere.name}.`).waitFor();
  await isBusy(undefined);
  await root.getByRole("button", { name: "Close", exact: true }).click();

  // This computer's own card, which the phone answers.
  const { card } = purchase("2");
  const ownRoot = page.locator("#action-approval-root");
  const own = await showOwnCard(page, card);
  await ownRoot.getByRole("button", { name: "Allow once" }).waitFor();
  await attends(true, card.approvalId);
  await line.show([], {
    decided: [
      decided({ sessionId: own.sessionId, cardId: card.approvalId }, "approved", elsewhere),
    ],
  });
  await ownRoot.waitFor({ state: "hidden" });
  await root.getByText(`Approved on ${elsewhere.name}.`).waitFor();
  await root.getByRole("button", { name: "Close", exact: true }).click();

  // The daemon sends its own approvals as cards, so the prompt of the request shows none.
  const ask = (approvalId, taskId) =>
    page.evaluate(
      ([payload, extra]) => window.qaCall.event("TaskApprovalRequired", payload, extra),
      [{ approvalId, prompt: "Order two desk lamps?" }, { taskId }],
    );
  const prompt = page.locator('#approval[data-visible="true"]');
  await ask(card.approvalId, "own-errand");
  assert.equal(await prompt.count(), 0);
  await ask("lamps", "older-errand");
  await prompt.waitFor();
  await attends(true, "lamps");

  // Another computer has the conversation now, and can answer that.
  await isBusy("operator-task");
  await page.evaluate(() => window.qaCall.drop(4009));
  await isBusy(undefined);
}
