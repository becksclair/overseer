// The cards of the owner's other devices, in the built clients. A stand-in daemon says what waits.
import assert from "node:assert/strict";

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
  await page.waitForFunction(() => window.qaCall.connects.length > 0);
  await page.waitForFunction(() =>
    window.qaCall.sent.some(({ type }) => type === "conversation.attention"),
  );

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
