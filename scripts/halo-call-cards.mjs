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

/** Runs in the page: fills the stand-in daemon before the session opens. */
async function fill(page) {
  const { typed, spoken, call } = conversation();
  const turns = (leg, count, from, step) =>
    Array.from({ length: count }, (_, index) =>
      spoken(leg, index, from + index * step, LINES[index % LINES.length]),
    );
  const history = [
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
  await page.evaluate((items) => (window.qaCall.history = items), history);
}

export async function proveCallCards(page, { open, press, picture, theme }) {
  const shot = async (name) => {
    // Slides, theme colors and entrance animations all end well within this.
    await page.waitForTimeout(500);
    await picture(name);
  };
  await fill(page);
  await open();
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

/** The desktop app keeps one connection, and moves it between conversations. */
export async function proveCallsStayInTheirConversation(page) {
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
  assert.equal(await cards.count(), 0);
  await page.evaluate(() => window.qaCall.release());
  await page.waitForTimeout(300);
  assert.equal(await cards.count(), 0, "Calls of another conversation stay out of a new one");
  assert.equal(await page.locator(".chat-timeline [data-row-id]").count(), 0);

  // Coming back for its results fetches the whole conversation, not only what is new.
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: "Check results", exact: true }).click();
  await cards.first().waitFor({ state: "attached" });
  assert.equal(await page.evaluate(() => window.qaCall.connects.at(-1).afterSequence), 0);
}
