// The real renderer, main process and control service on the owner's one conversation, which began
// on a phone and on this computer. Only the answers are synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";

/** The app is in its conversation and connected, so the Brain of the leg can be chosen. */
export async function openConversation(page) {
  await page.locator('#chat-drawer[data-open="true"]').waitFor();
  await page.locator("#plan-checklist-root .plan-checklist").waitFor({ timeout: 20_000 });
}

/** Another computer of the owner, which holds the conversation until this app is used again. */
export async function otherComputer({ port, token, sessionId }) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: { authorization: `Bearer ${token}`, "x-client-id": "other-computer" },
  });
  const closed = once(socket, "close").then(([event]) => event.code);
  await once(socket, "open");
  const ready = Promise.withResolvers();
  let epoch;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "session") epoch = message.connectionEpoch;
    if (message.type === "error") ready.reject(new Error(message.error.message));
    if (message.event?.type === "SessionReady" && !message.replay) ready.resolve();
  });
  const start = { sessionId, provider: "openai", owner: "desktop", afterSequence: 0 };
  socket.send(JSON.stringify({ type: "resume", ...start }));
  await ready.promise;
  return {
    closed,
    say: (instruction) =>
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId,
          provider: "openai",
          connectionEpoch: epoch,
          eventId: randomUUID(),
          commandId: randomUUID(),
          taskId: randomUUID(),
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction, attachmentIds: [] },
        }),
      ),
  };
}

export async function proveConversation({ page, daemon, marker, useTheme, resize }) {
  const chat = page.locator("#timeline");
  const input = page.locator("#task-input");
  const says = (text) => chat.getByText(text).last().waitFor({ timeout: 20_000 });
  const count = (text) => chat.getByText(text, { exact: true }).count();
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `test-results/conversation-${name}-${theme}.png` });
    }
  };
  const send = async (text) => {
    await input.fill(text);
    await input.press("Enter");
  };

  // It opens at the newest message, with the card of the phone and no way to choose a part.
  await says(`Run ${marker}.`);
  assert(await page.locator("#jump-latest").isHidden(), "The app opens at the newest message");
  const card = page.locator("#owner-cards-root .action-approval-card");
  await card.getByText("38.00 GBP").waitFor();
  for (const name of ["New", "Resume", "Sessions"])
    assert.equal(await page.getByRole("button", { name, exact: true }).count(), 0);
  // The screen of a macOS guest has 792 points left for a window.
  await resize(1194, 760);
  await shot("wide");
  await resize(520, 720);
  await shot("newest");

  // The phone asked and is gone. The owner approves here, and the car is booked once.
  await card.getByRole("button", { name: "Allow once" }).click();
  await card.getByText("Approved.").waitFor();
  await says("The car is booked.");
  assert.deepEqual(daemon.bookings, [true]);
  await shot("approved");
  await page.locator("#owner-cards-root").getByRole("button", { name: "Close" }).click();
  await card.waitFor({ state: "hidden" });

  await send("Is there a dog fee?");
  await says("Noted: Is there a dog fee?");
  // What was read here is no longer new on the phone.
  for (const leg of [marker, "qa-phone-leg"])
    for (const since = Date.now(); !daemon.seenLegs.has(leg); await page.waitForTimeout(100))
      assert(Date.now() - since < 10_000, `The daemon was not told that ${leg} was read`);

  // Older messages of both devices come as the reader gets there.
  await page.waitForFunction(() => {
    const element = document.querySelector("#timeline");
    element.scrollTop = 0;
    return element.textContent.includes("When does the ferry go on day 1?");
  });
  await page.locator("#jump-latest").click();

  // The daemon stops. What is written waits in sight, and goes once by itself.
  await daemon.stop();
  await says("Offline. New messages appear");
  await send("Written while it was away");
  await page.getByRole("button", { name: "Cancel" }).waitFor();
  await input.fill("Half a thought");
  await shot("offline");

  // The window opens again without the daemon. Nothing looks lost, and nothing is.
  await page.reload();
  await says("Overseer is out of reach right now.");
  assert.equal(await input.inputValue(), "Half a thought");
  await page.getByText("Written while it was away").waitFor();
  await shot("out-of-reach");
  await daemon.start();
  await says("Noted: Written while it was away");
  assert.equal(await count("Written while it was away"), 1);
  assert.equal(await input.inputValue(), "Half a thought");
  await input.fill("");

  // Another computer goes on with it. This one follows, and takes it back when it is used.
  const other = await otherComputer(daemon.address());
  await says("Your other computer has the conversation now.");
  other.say("Said on the other computer");
  await says("Noted: Said on the other computer");
  await shot("taken-over");
  await input.click();
  assert.equal(await other.closed, 4009);
  await openConversation(page);
  await send("And back here");
  await says("Noted: And back here");

  // A call on the other computer keeps the conversation there until it ends.
  const caller = await otherComputer(daemon.address());
  daemon.toggleCall();
  await says("Your other computer has the conversation now.");
  await input.click();
  await says("Your other computer is in a call.");
  await send("Sent after the call");
  await page.getByRole("button", { name: "Cancel" }).waitFor();
  await shot("call-elsewhere");
  daemon.toggleCall();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await says("Noted: Sent after the call");
  assert.equal(await caller.closed, 4009);

  // The parts are in Settings, without a way to go on with one of them.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-picker-trigger").click();
  await page.getByRole("menuitem", { name: "History", exact: true }).click();
  const history = page.locator(".history-panel");
  await history.getByRole("button", { name: "Reset" }).first().waitFor();
  assert.equal(await history.getByRole("button", { name: /Resume|Continue|Open/ }).count(), 0);
  // The daemon takes the parts of all devices for this computer, so the question says so.
  await history.getByRole("button", { name: "Delete everything from all your devices" }).waitFor();
  await shot("history");

  // An earlier part is reset. That is no reason to go on in it.
  await history.locator('[data-opens="reset-qa-earlier-leg"]').click();
  await history
    .getByRole("group", { name: "Reset" })
    .getByRole("button", { name: "Reset" })
    .click();
  await history.getByText("Your assistant starts fresh.").waitFor({ timeout: 20_000 });
  await page
    .getByRole("button", { name: /^(?:Call|Close settings)$/ })
    .filter({ visible: true })
    .first()
    .click();
  await openConversation(page);
  await send("And after the reset");
  await says("Noted: And after the reset");

  const { leg } = await daemon.page();
  assert.equal(leg.sessionId, marker, "Everything went to the one leg of this computer");
  await writeFile("test-results/conversation.json", JSON.stringify({ marker, leg }));
}
