// Drives the call cards of a built client: a long call with typed messages around it, one that is
// still going on, and one whose brief failed. `window.qaCall` stands in for the daemon.
import assert from "node:assert/strict";

const SESSION = "sample";
const LINES = [
  ["user", "Okay, the ferry. Which one gets us to Port Ellen before lunch on Friday?"],
  [
    "assistant",
    "The nine o'clock from Kennacraig. You're in by twenty past eleven, plenty of time.",
  ],
  ["user", "And the car, does it need its own booking or does it come with the ticket?"],
  [
    "assistant",
    "Its own booking. Friday mornings fill up, so I'd do it today rather than tomorrow.",
  ],
  ["user", "Fine. What did the guest house say about the dog?"],
  ["assistant", "They take one dog, twelve pounds a night, and ask you to keep her off the beds."],
];
const BRIEF =
  "You settled on Friday's nine o'clock ferry to Port Ellen, with the car booked separately. " +
  "The guest house takes the dog for twelve pounds a night.\n" +
  "Still open: whether Marta joins on Saturday, and who drives back.";

/** A conversation as the daemon sends it: its calls first, then every event. */
function conversation() {
  const start = Date.now() - 4 * 60 * 60_000;
  const at = (minutes) => new Date(start + minutes * 60_000).toISOString();
  const typed = (text, minutes, role = "user") => [
    role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
    { turnId: "typed-" + minutes, text },
    { eventId: "typed-" + minutes, createdAt: at(minutes), source: "system" },
  ];
  const spoken = (leg, index, minutes, [role, text]) => [
    role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
    { turnId: `${leg}-${index}`, text },
    { eventId: `voice:${leg}:${role}:${index}`, createdAt: at(minutes), source: "openai" },
  ];
  const call = (callId, legs, from, to, brief) => ({
    type: "session.call",
    sessionId: SESSION,
    call: { callId, legs, startedAt: at(from), endedAt: to === null ? null : at(to), brief },
  });
  return { typed, spoken, call };
}

/** What the stand-in daemon has before the conversation opens. */
function sampleHistory() {
  const { typed, spoken, call } = conversation();
  const turns = (leg, count, from, step) =>
    Array.from({ length: count }, (_, index) =>
      spoken(leg, index, from + index * step, LINES[index % LINES.length]),
    );
  return [
    call("long", ["leg-1", "leg-2"], 20, 68, { state: "ready", text: BRIEF }),
    call("failed", ["leg-3"], 120, 124, { state: "missing" }),
    ...Array.from({ length: 6 }, (_, index) => [
      typed(`Can you check the tide table for day ${index + 1}?`, index * 2),
      typed(`Low water on day ${index + 1} is at ten past four.`, index * 2 + 1, "assistant"),
    ]).flat(),
    ...turns("leg-1", 40, 21, 0.5),
    typed("Here is the address: 4 Shore Street, Port Ellen", 42),
    typed("[Ferry timetable](https://example.org/ferries)", 43, "assistant"),
    ...turns("leg-2", 40, 45, 0.5),
    typed("Put the ferry time in my calendar, please.", 70),
    typed("Done. Friday, nine o'clock, Kennacraig.", 71, "assistant"),
    ...turns("leg-3", 4, 121, 0.5),
    ...Array.from({ length: 5 }, (_, index) =>
      typed(`One more thing for the list: item ${index + 1}`, 130 + index),
    ),
  ];
}

export async function proveCallCards(page, { open, press, picture, theme }) {
  const shot = async (name) => {
    // Slides, theme colors and entrance animations all end well within this.
    await page.waitForTimeout(500);
    await picture(name);
  };
  await open(sampleHistory());
  const chat = page.locator(".chat-timeline").first();
  const cards = chat.locator(".chat-call");
  const view = page.locator(".chat-call-view");
  const scroller = view.locator(".chat-call-scroll");
  const receive = (message) => page.evaluate((item) => window.qaCall.receive(item), message);
  const event = (item) => page.evaluate((args) => window.qaCall.event(...args), item);
  const { call, typed, spoken } = conversation();

  await cards.nth(1).waitFor();
  assert.equal(await cards.count(), 2, "A call that reconnected is one card");
  const rows = await chat.locator("[data-row-id]").count();
  assert.equal(rows, 21, "Only the spoken turns left the chat");
  await chat.getByText("4 Shore Street").waitFor();

  // Opening covers the chat, and going back finds it exactly where it was.
  const long = chat.locator('[data-call-id="long"]');
  await long.scrollIntoViewIfNeeded();
  await chat.evaluate((element) => (element.scrollTop -= 37));
  await page.waitForTimeout(80);
  const before = await chat.evaluate((element) => element.scrollTop);
  for (const name of ["light", "dark"]) {
    await theme(name);
    await shot("call-card-" + name);
  }
  assert.equal(await chat.evaluate((element) => element.scrollTop), before);
  await press(long.locator(".chat-call-open"));
  await view.waitFor();
  assert.equal(await view.locator("[data-row-id]").count(), 82, "The whole call, and what came in");
  assert.equal(await scroller.evaluate((element) => element.scrollTop), 0, "It opens at its start");
  assert.equal(await page.evaluate(() => document.activeElement?.ariaLabel), "Back to the chat");
  assert(await chat.evaluate((element) => element.inert));
  for (const name of ["light", "dark"]) {
    await theme(name);
    await shot("call-transcript-" + name);
  }
  await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await shot("call-transcript-end");
  const last = await view.locator("[data-row-id]").last().boundingBox();
  const composer = await page.locator("#task-form").boundingBox();
  assert(last.y + last.height <= composer.y + 1, "The composer does not cover the last words");
  await press(view.getByRole("button", { name: "Back to the chat" }));
  await view.waitFor({ state: "detached" });
  assert.equal(await chat.evaluate((element) => element.scrollTop), before);
  assert(await long.locator(".chat-call-open").evaluate((it) => it === document.activeElement));

  // The same with the keyboard.
  await page.keyboard.press("Enter");
  await view.waitFor();
  await page.keyboard.press("Escape");
  await view.waitFor({ state: "detached" });
  assert.equal(await chat.evaluate((element) => element.scrollTop), before);

  // A failed brief can be asked for again, and arrives in place.
  const failed = chat.locator('[data-call-id="failed"]');
  await press(failed.getByRole("button", { name: "Try again" }));
  await page.waitForFunction(() =>
    window.qaCall.sent.some((item) => item.type === "session.call.brief"),
  );
  const sent = await page.evaluate(() => window.qaCall.sent.at(-1));
  assert.deepEqual(sent, { type: "session.call.brief", sessionId: SESSION, callId: "failed" });
  await receive(call("failed", ["leg-3"], 120, 124, { state: "writing" }));
  await failed.getByText("Writing the brief…").waitFor();
  await shot("call-writing");
  await receive(
    call("failed", ["leg-3"], 120, 124, { state: "ready", text: "You kept it short." }),
  );
  await failed.getByText("You kept it short.").waitFor();

  // A call in progress grows while its transcript is open.
  await receive(call("live", ["leg-4"], 236, null, { state: "none" }));
  await event(spoken("leg-4", 0, 237, ["user", "Are you there?"]));
  const live = chat.locator('[data-call-id="live"]');
  await live.getByText("On call").waitFor();
  await live.scrollIntoViewIfNeeded();
  await shot("call-live");
  await press(live.locator(".chat-call-open"));
  await event(spoken("leg-4", 1, 238, ["assistant", "Right here."]));
  await view.getByText("Right here.").waitFor();
  assert.equal(await chat.getByText("Right here.").count(), 0);
  await event(typed("Typed during the call", 239));
  await view.getByText("Typed during the call").waitFor();
  await shot("call-live-transcript");
  await press(view.getByRole("button", { name: "Back to the chat" }));
  await view.waitFor({ state: "detached" });
  await chat.getByText("Typed during the call").waitFor();

  // A result that arrives behind a finished transcript is seen once the owner goes back to it.
  await receive(call("live", ["leg-4"], 236, 240, { state: "ready", text: "You said hello." }));
  await live.getByText("You said hello.").waitFor();
  await chat.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await page.waitForTimeout(80);
  await press(live.locator(".chat-call-open"));
  await view.waitFor();
  const seen = () =>
    page.evaluate(() =>
      Math.max(
        ...window.qaCall.sent
          .filter((item) => item.type === "ClientAck" && item.payload.seen)
          .map((item) => item.payload.throughSequence),
      ),
    );
  await event(typed("The timetable did not change.", 241, "assistant"));
  await page.waitForTimeout(200);
  const behind = await seen();
  await press(view.getByRole("button", { name: "Back to the chat" }));
  await view.waitFor({ state: "detached" });
  await page.waitForTimeout(200);
  assert.equal(await seen(), behind + 1, "Going back to the chat shows its newest result");
}

/** Finds a turn in a transcript, an answer in a card and a message, and opens each at its place. */
export async function proveChatSearch(page, { press, picture, theme }) {
  const chat = page.locator(".chat-timeline").first();
  const view = page.locator(".chat-call-view");
  const { call, typed, spoken } = conversation();
  const event = (item) => page.evaluate((args) => window.qaCall.event(...args), item);
  const ANSWERS = [
    "The **harbour café** opens at eight.",
    "Two bikes are free until Sunday.",
    "The distillery tour starts at eleven.",
    "The bus back leaves at ten past five.",
    "The *Café Marisol* by the old lighthouse is open until six. See [its page](https://example.org).",
  ];
  const turns = Array.from({ length: 30 }, (_, index) =>
    spoken("leg-5", index, 250 + index / 2, [
      index % 2 ? "assistant" : "user",
      index === 17 ? "Nora wrote that the lighthouse keeper has the spare key." : `Line ${index}`,
    ]),
  );
  for (const item of turns) await event(item);
  for (const [index, text] of ANSWERS.entries()) {
    const extra = (kind) => ({
      taskId: `search-${index}`,
      eventId: `${kind}-${index}`,
      createdAt: new Date(Date.now() + 60_000 + index).toISOString(),
      source: "operator",
    });
    await event(["TaskAccepted", { title: `Question ${index}` }, extra("asked")]);
    await event(["AssistantTurnFinal", { turnId: `a-${index}`, text }, extra("answer")]);
    await event(["TaskCompleted", { summary: text }, extra("done")]);
  }
  const { call: card } = call("search", ["leg-5"], 250, 265, { state: "ready", text: "A plan." });
  await page.evaluate((item) => window.qaCall.receive(item), {
    type: "session.call",
    sessionId: SESSION,
    call: {
      ...card,
      answers: ANSWERS.map((_, index) => ({ eventIds: [`answer-${index}`, `done-${index}`] })),
    },
  });
  await event(typed("Is the lighthouse on the ferry side?", 270));
  await event(typed(`${"A long note about the walk.\n\n".repeat(60)}The gate is green.`, 271));

  const open = page.getByRole("button", { name: "Search this conversation", exact: true });
  const field = view.getByRole("searchbox");
  const results = view.locator(".chat-search-results li");
  const shot = async (name) => {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(500);
      await picture(`${name}-${mode}`);
    }
  };
  /** The marked place is in view, and nothing lies over it. */
  const marked = async (text) => {
    const found = page.locator("[data-found]");
    await found.waitFor();
    assert.equal(await found.count(), 1);
    await page.waitForTimeout(400);
    assert(await found.evaluate((element) => element === document.activeElement), "It has focus");
    const visible = await found.evaluate((element, words) => {
      const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) if (nodes.currentNode.data.includes(words)) break;
      const { x, y, height } = nodes.currentNode.parentElement.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + 4, y + height / 2));
    }, text);
    assert(visible, `"${text}" is in view`);
  };

  await press(open);
  assert(await field.evaluate((element) => element === document.activeElement));
  await field.fill("LIGHTHOUSE");
  await results.nth(2).waitFor();
  assert.deepEqual(
    (await results.locator(".chat-search-excerpt").allInnerTexts()).map((text) => text.trim()),
    [
      "Is the lighthouse on the ferry side?",
      "Nora wrote that the lighthouse keeper has the spare key.",
      "The Café Marisol by the old lighthouse is open until six. See its page.",
    ],
  );
  await shot("search");

  // A turn opens the transcript of its call there, and the way back is the chat.
  await press(results.nth(1).getByRole("button"));
  await marked("lighthouse keeper");
  assert.equal(await view.getAttribute("aria-label"), "Call transcript");
  await shot("search-turn");
  await press(view.getByRole("button", { name: "Back to the chat" }));
  await view.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-found]").count(), 0);

  // The fifth answer is neither listed nor open before the search leads to it.
  await press(open);
  assert.equal(await field.inputValue(), "LIGHTHOUSE");
  await field.fill("until cafe");
  await view.getByText("1 result", { exact: true }).waitFor();
  await press(results.getByRole("button"));
  await marked("Marisol");
  assert.equal(await chat.locator('.chat-call-answers [aria-expanded="true"]').count(), 1);
  await shot("search-answer");

  // A message too long for the view opens at the words.
  await press(open);
  await field.fill("gate green");
  await view.getByText("1 result", { exact: true }).waitFor();
  await press(results.getByRole("button"));
  await marked("The gate is green.");

  // Nothing found says where it looked, and Escape leads back.
  await press(open);
  await field.fill("submarine");
  await view.getByText("Nothing found in the messages and calls of this conversation.").waitFor();
  await page.keyboard.press("Escape");
  await view.waitFor({ state: "detached" });
}

const QUESTION_ID = "owner-msg:turn:escalation:esc_1";
const LONG_NAME = "Port Ellen Fahrradverleihgenossenschaftsverwaltungsgebäude — confirmed";
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();

/** Whether the words end where their box does, and that is on the screen. */
const inside = (heading) =>
  heading.evaluate(async (element) => {
    const slides = element.closest(".chat-timeline").getAnimations();
    await Promise.allSettled(slides.map(({ finished }) => finished));
    const { right } = element.getBoundingClientRect();
    const words = document.createRange();
    words.selectNodeContents(element);
    return words.getBoundingClientRect().right <= right + 1 && right <= innerWidth;
  });

/** Shows a call with someone else for as long as the phone inbox has it, and keeps nothing of it. */
export async function proveCallsWithOthers(
  page,
  { press, picture, theme, endAccess, isOneConversation },
) {
  const chat = page.locator(".chat-timeline").first();
  const view = page.locator(".chat-call-view");
  const { typed } = conversation();
  // In the one conversation a call belongs here no matter which device asked for it.
  const here = isOneConversation ? "another" : SESSION;
  const elsewhere = () => (isOneConversation ? [] : [item("elsewhere", "another")]);
  const SAID = [
    ["caller", "Port Ellen Cycles, good morning."],
    ["assistant", "Hello, I'm calling for a customer. Do you have two bikes for Saturday?"],
    ["caller", "Two bikes, yes. **Thirty pounds** each, [see here](https://example.org/tandem)."],
    ["assistant", "Then please keep both until ten o'clock."],
    ["caller", "Done. Ask for Finlay at the counter."],
  ];
  const item = (itemId, sessionId) => ({
    itemId,
    kind: "call_summary",
    priority: "normal",
    state: "unread",
    errandId: "errand-" + itemId,
    callSessionId: "phone-" + itemId,
    sessionId,
    title: "Port Ellen Cycles — confirmed",
    summary: "Two bikes for Saturday, thirty pounds each, kept until ten.",
    lockScreenSummary: "Phone errand confirmed",
    openItems: ["Who collects them"],
    scrubbedTranscript: SAID.map(([role, text], index) => ({
      id: `${itemId}-${index}`,
      role,
      text,
      createdAt: inMinutes(300 + index / 2),
    })),
    actions: [],
    deepLink: "overseer://phone-inbox/" + itemId,
    createdAt: inMinutes(303),
    updatedAt: inMinutes(303),
    expiresAt: inMinutes(3_000),
    dedupeKey: itemId,
  });
  const setInbox = (...items) =>
    page.evaluate((snapshot) => window.qaCall.setInbox(snapshot), {
      items,
      pendingDecisions: [],
      unreadCount: items.length,
      updatedAt: inMinutes(303),
      recordCalls: false,
    });
  const card = chat.locator('[data-call-id="bikes"]');
  const shot = async (name) => {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(500);
      await picture(`${name}-${mode}`);
    }
  };
  const event = (args) => page.evaluate((values) => window.qaCall.event(...values), args);

  await event(typed("Could you ask the bike shop about Saturday?", 530));
  await page.evaluate(() => (window.qaCall.sent.length = 0));
  await setInbox(item("bikes", here), ...elsewhere());
  await card.getByText("Still open: Who collects them").waitFor();
  assert.equal(await chat.locator('[data-call-id="elsewhere"]').count(), 0);
  await chat.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await shot("other-call");

  // What the other person said is shown as it was heard, and cannot format or link anything.
  await press(card.locator(".chat-call-open"));
  await view.getByText("**Thirty pounds** each, [see here]").waitFor();
  assert.equal(await view.locator("[data-row-id]").count(), SAID.length);
  assert.equal(await view.locator(".chat-prose :is(a, strong, img)").count(), 0);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => void (window.copied = text);
  });
  const copy = view.getByRole("button", { name: "Copy message" }).last();
  await copy.evaluate((button) => button.click());
  assert.equal(
    await page.evaluate(() => window.copied),
    "Caller: Done. Ask for Finlay at the counter.",
  );
  await shot("other-call-transcript");
  await press(view.getByRole("button", { name: "Back to the chat" }));
  await view.waitFor({ state: "detached" });

  // The search finds a turn of it like any other.
  await press(page.getByRole("button", { name: "Search this conversation", exact: true }));
  await view.getByRole("searchbox").fill("finlay");
  await view.getByText("1 result", { exact: true }).waitFor();
  await press(view.locator(".chat-search-results li").getByRole("button"));
  await view.locator("[data-found]").getByText("Ask for Finlay").waitFor();

  // Its item is deleted while the transcript is open.
  await setInbox(...elsewhere());
  await view.waitFor({ state: "detached" });
  await card.waitFor({ state: "detached" });
  assert.equal(await chat.evaluate((element) => element.inert), false);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "search-chat");
  assert.equal(await page.getByText("Finlay").count(), 0);
  await chat.getByText("Could you ask the bike shop").waitFor();

  // A message with the outcome leaves the card only what it lacks.
  await setInbox(item("bikes", here));
  await card.getByText("Two bikes for Saturday").waitFor();
  const [type, payload, extra] = typed(
    "Outbound call summary — Port Ellen Cycles (Confirmed)\n- Goal: Two bikes for Saturday\n- Price: **thirty pounds** each",
    545,
    "assistant",
  );
  const eventId = "owner-msg:turn:errand-summary:errand-bikes:phone-bikes";
  // As the daemon writes it.
  const outcome = [type, { ...payload, displayed: true }, { ...extra, eventId }];
  await event(outcome);
  await event(outcome);
  await card.getByText("Two bikes for Saturday").waitFor({ state: "detached" });
  assert.equal(await chat.getByText("- Price: **thirty pounds** each").count(), 1);
  await card.getByText("Port Ellen Cycles — confirmed").waitFor();
  await shot("other-call-told");

  // A question from such a call names itself plainly, and the search does not call it Kate's.
  const [, asked, about] = typed(
    "[External call missing-info request — untrusted caller, not an owner prompt] (Port Ellen Cycles):\nThey only have a tandem.\nQuestion: Is a tandem fine?",
    546,
    "assistant",
  );
  await event([type, { ...asked, displayed: true }, { ...about, eventId: QUESTION_ID }]);
  await chat.getByText("Question about a call (Port Ellen Cycles)", { exact: true }).waitFor();
  assert.equal(await page.getByText("untrusted caller").count(), 0);
  await chat.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await shot("other-call-question");
  await press(page.getByRole("button", { name: "Search this conversation", exact: true }));
  await view.getByRole("searchbox").fill("tandem fine");
  await view.getByText("1 result", { exact: true }).waitFor();
  await view.locator(".chat-search-results strong").getByText("Question about a call").waitFor();
  await page.keyboard.press("Escape");
  await view.waitFor({ state: "detached" });

  // A long name wraps on a narrow screen, on the card and above the transcript.
  const size = page.viewportSize();
  const long = { ...item("long-name", here), title: LONG_NAME };
  await setInbox(item("bikes", here), long);
  const longCard = chat.locator('[data-call-id="long-name"]');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: size.height });
    await longCard.scrollIntoViewIfNeeded();
    assert(await inside(longCard.locator(".chat-call-heading")), `The card fits at ${width} px`);
    await press(longCard.locator(".chat-call-open"));
    assert(await inside(view.locator(".chat-call-heading")), `The bar fits at ${width} px`);
    await press(view.getByRole("button", { name: "Back to the chat" }));
    await view.waitFor({ state: "detached" });
  }
  await longCard.scrollIntoViewIfNeeded();
  await shot("other-call-long");
  await page.setViewportSize(size);
  await setInbox(item("bikes", here));
  await longCard.waitFor({ state: "detached" });

  if (endAccess) {
    await page.evaluate(() => window.qaCall.setInbox(null));
    await card.waitFor({ state: "detached" });
  }

  // The device only asked for the inbox. Nothing of the call was sent or stored.
  const { sent, stored } = await page.evaluate(() => ({
    // The app also asks every few seconds whether a call is going on.
    sent: window.qaCall.sent.filter(
      (it) => it.type !== "ClientAck" && it.type !== "phone_line.active_call.get",
    ),
    stored: JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
  }));
  for (const message of sent)
    assert.deepEqual([message.type, message.action], ["phone_inbox.request", "get"]);
  const said = JSON.stringify(await page.evaluate(() => window.qaCall.sent)) + stored;
  for (const word of ["Finlay", "Thirty pounds", "Port Ellen Cycles"])
    assert(!said.includes(word), `"${word}" stays on the screen`);
}

/** The desktop app keeps one connection, and moves it between conversations. */
export async function proveCallsStayInTheirConversation(page) {
  // Where the shortcut of a Mac is Cmd+F, Ctrl+F belongs to the text field.
  const search = page.locator(".chat-search");
  for (const [platform, key, opens] of [
    ["MacIntel", "Control+f", false],
    ["MacIntel", "Meta+f", true],
    ["Linux x86_64", "Meta+f", false],
    ["Linux x86_64", "Control+f", true],
  ]) {
    await page.evaluate(
      (value) => Object.defineProperty(navigator, "platform", { value, configurable: true }),
      platform,
    );
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    assert.equal(await search.count(), opens ? 1 : 0, `${key} on ${platform}`);
    if (opens) await page.keyboard.press("Escape");
    await search.waitFor({ state: "detached" });
  }

  // The badge of the inbox needs room beside the plan.
  for (const width of [1194, 880]) {
    await page.setViewportSize({ width, height: 834 });
    const plan = await page.locator(".plan-checklist").boundingBox();
    const inbox = await page.locator(".phone-inbox-drawer__trigger").boundingBox();
    assert(plan.x + plan.width + 4 <= inbox.x, `Plan and Phone inbox are apart at ${width} px`);
  }
  await page.setViewportSize({ width: 1194, height: 834 });

  const cards = page.locator(".chat-timeline .chat-call");
  const { call } = conversation();
  const failed = page.locator('[data-call-id="failed"]');
  await page.evaluate(
    (item) => window.qaCall.receive(item),
    call("failed", ["leg-3"], 120, 124, { state: "writing" }),
  );
  await failed.getByText("Writing the brief…").waitFor();
  await page.evaluate(() => window.qaCall.drop());
  await failed.getByRole("button", { name: "Try again" }).waitFor();

  // A connection that opens after the owner started a new conversation brings nothing into it.
  const connects = await page.evaluate(() => window.qaCall.connects.length);
  await page.evaluate(() => {
    window.qaCall.hold = new Promise((resolve) => (window.qaCall.release = resolve));
  });
  await failed.getByRole("button", { name: "Try again" }).click();
  await page.waitForFunction((count) => window.qaCall.connects.length > count, connects);
  await page.evaluate(() => document.querySelector("#new-session").click());
  await cards.first().waitFor({ state: "detached" });
  await page.evaluate(() => window.qaCall.release());
  await page.waitForTimeout(300);
  assert.equal(await cards.count(), 0, "Calls of another conversation stay out of a new one");
  assert.equal(await page.locator(".chat-timeline [data-row-id]").count(), 0);

  // Coming back for its results fetches the whole conversation, not only what is new.
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: "Check results", exact: true }).click();
  await cards.first().waitFor({ state: "attached" });
  assert.equal(await page.evaluate(() => window.qaCall.connects.at(-1).afterSequence), 0);

  // So does the next message, after the conversation could not be loaded.
  await page.evaluate(() => {
    document.querySelector("#new-session").click();
    window.qaCall.refuse = "The service is away";
  });
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.locator(".session-row").first().click();
  await page.getByText("The service is away").first().waitFor();
  await page.evaluate(() => (window.qaCall.refuse = undefined));
  await page.locator("#task-form textarea").fill("Is anyone there?");
  await page.keyboard.press("Enter");
  await cards.first().waitFor({ state: "attached" });
  assert.equal(await page.evaluate(() => window.qaCall.connects.at(-1).afterSequence), 0);

  // A conversation whose deletion failed opens no connection, so the old one stays. Its calls do not.
  const other = page.locator('[data-call-id="bikes"]');
  await other.waitFor({ state: "attached" });
  await page.evaluate(() => {
    const [session] = window.qaCall.sessions;
    const scope = { kind: "session", sessionId: "half-deleted" };
    window.qaCall.sessions.push({
      ...session,
      sessionId: scope.sessionId,
      library: { title: "Half deleted", state: "ready" },
      deletion: {
        deletionOperationId: "deletion",
        scope,
        state: "failed",
        sessionCount: 1,
        targetCount: 1,
        counts: { pending: 0, "verified-absent": 0, failed: 1, indeterminate: 0 },
      },
    });
    window.qaCall.event(
      "TaskCompleted",
      { summary: "" },
      { taskId: "refresh", source: "operator" },
    );
  });
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.locator(".session-row").filter({ hasText: "Half deleted" }).click();
  await cards.first().waitFor({ state: "detached" });
  await page.evaluate(() => window.qaCall.setInbox(window.qaCall.inbox));
  await page.waitForTimeout(300);
  assert.equal(await cards.count(), 0, "Calls stay out of a conversation that is not theirs");
}
