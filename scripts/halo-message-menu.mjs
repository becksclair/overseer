// Presses messages in the built clients: the menu, reading aloud, and what ends either of them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MAC, OTHER } from "./halo-one-conversation.mjs";

const CLIP = new URL("../packages/ui/src/media/voices/marin.mp3", import.meta.url);
const LEAST = 12_000;
const IN_ITALIAN = "Alle nove da **Kennacraig**, e di ritorno alle sei.";

/** Holds a finger on a point for longer than a long press, as the system reports it. */
async function hold(page, { x, y }) {
  const session = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints });
  await touch("touchStart", [{ x, y }]);
  await page.getByRole("menu").waitFor();
  // The system selects a word after half a second, if it is allowed to.
  await page.waitForTimeout(700);
  await touch("touchEnd", []);
  await session.detach();
}

const middle = async (row) => {
  const prose = row.locator(".chat-prose").first();
  // Waits until the message has stopped moving and nothing covers it.
  await prose.click({ trial: true });
  const { x, y, width, height } = await prose.boundingBox();
  return { x: x + Math.min(width / 2, 60), y: y + height / 2 };
};

/** The app plays from an element that is not in the page. */
const watchAudio = () => {
  window.qaAudio = [];
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function () {
    if (!window.qaAudio.includes(this)) window.qaAudio.push(this);
    return play.call(this);
  };
};

export async function proveMessageMenu(page, { served, theme, picture, name, reads = true }) {
  const { daemon } = served;
  const byTouch = name !== "desktop";
  const chat = page.locator(".chat-timeline").first();
  const menu = page.getByRole("menu", { name: "Message actions" });
  const item = (label) => menu.getByRole("menuitem", { name: label });
  const pill = page.getByRole("group", { name: "Reading aloud" });
  const reply = chat.locator(".chat-row--assistant").last();
  const asked = chat.locator(".chat-row--user").last();
  const shot = async (what) => {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(300);
      await picture(`${name}-${what}-${mode}`);
    }
  };
  const open = async (row) => {
    const at = await middle(row);
    if (byTouch) await hold(page, at);
    else await page.mouse.click(at.x, at.y, { button: "right" });
    await menu.waitFor();
    return at;
  };
  const closed = () => menu.waitFor({ state: "detached" });
  const selection = () => page.evaluate(() => window.getSelection().toString());

  const clip = await readFile(CLIP);
  const requests = [];
  let answer;
  /** Like the daemon: the clip comes in parts, as if it was being said. */
  const speak = (request) => {
    const from = request.from === "start" ? 0 : request.from;
    const next = Math.min(clip.length, from + LEAST);
    const audio = clip.subarray(from, next).toString("base64");
    const chunk = { audio, next, done: next === clip.length, leftOut: false };
    if (request.personaId)
      chunk.translation = { text: IN_ITALIAN.slice(request.translated), done: true };
    return { chunk };
  };
  answer = speak;
  await page.exposeFunction("answerReading", (request) => {
    requests.push(request);
    return request.stop
      ? { chunk: { audio: "", next: request.from, done: true, leftOut: false } }
      : answer(request);
  });
  await page.addInitScript(watchAudio);
  daemon.device({ sessionId: OTHER, ...MAC, personaId: "renata" });
  await page.reload();
  await reply.getByText("Nine o'clock from Kennacraig").waitFor();
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => void (window.copied = text);
  });

  // The stand-in lacks some of the phone, which the app says over the last messages.
  const notice = page.locator("#dismiss-result");
  if (await notice.isVisible().catch(() => false)) await notice.click();

  // It opens beside the finger or the pointer, with the time, inside the window.
  const at = await open(reply);
  assert.match(await menu.locator("time").textContent(), /\d:\d\d/u);
  const box = await menu.boundingBox();
  const view = page.viewportSize();
  assert(box.x >= 0 && box.y >= 0, "The menu is in view");
  assert(box.x + box.width <= view.width && box.y + box.height <= view.height);
  assert(Math.min(Math.abs(box.y - at.y), Math.abs(box.y + box.height - at.y)) < 60);
  assert.equal(await selection(), "", "The press selects nothing under the menu");
  const readings = ["Read aloud", "Read in Spanish\nMarta", "Read in Italian\nRenata"];
  const labels = [...(reads ? readings : []), "Copy", ...(byTouch ? ["Select text"] : [])];
  assert.deepEqual(await menu.getByRole("menuitem").allInnerTexts(), labels);
  for (const target of await menu.getByRole("menuitem").all())
    assert((await target.boundingBox()).height >= (byTouch ? 44 : 32));
  await shot("menu");

  // Escape, a press elsewhere and, on Android, Back close it, and nothing else happens.
  await page.keyboard.press("Escape");
  await closed();
  await open(asked);
  if (byTouch) await page.touchscreen.tap(view.width / 2, 4);
  else await page.mouse.click(view.width / 2, 4);
  await closed();
  if (byTouch && reads) {
    await open(reply);
    assert(await page.evaluate(() => window.takesBack));
    await page.evaluate(() => window.dispatchEvent(new Event("overseer-back")));
    await closed();
    await page.waitForFunction(() => window.takesBack === false);
  }

  if (byTouch) {
    // A finger that moved away opens nothing, also if the system calls it a long press.
    await reply.locator(".chat-prose").evaluate((prose) => {
      const send = (type, clientX) => {
        const touch = { pointerType: "touch", pointerId: 7, clientX, clientY: 0 };
        prose.dispatchEvent(new PointerEvent(type, { ...touch, bubbles: true, cancelable: true }));
      };
      send("pointerdown", 0);
      send("pointermove", 30);
      send("contextmenu", 30);
    });
    await page.waitForTimeout(100);
    assert.equal(await menu.count(), 0);
    // A link or a button keeps what the system does with a long press on it.
    const touched = await reply.evaluate((row) => {
      const press = (element) => {
        const touch = { pointerType: "touch", pointerId: 8, bubbles: true };
        element.dispatchEvent(new PointerEvent("pointerdown", touch));
        element.dispatchEvent(new PointerEvent("pointerup", touch));
        return row.hasAttribute("data-touched");
      };
      return [press(row.querySelector(".chat-prose")), press(row.querySelector("button"))];
    });
    assert.deepEqual(touched, [true, false]);
  }

  await open(reply);
  await item("Copy").click();
  await closed();
  assert.equal(
    await page.evaluate(() => window.copied),
    "Nine o'clock from Kennacraig, back at six.",
  );

  if (byTouch) {
    await open(reply);
    await item("Select text").click();
    await closed();
    assert.match(await selection(), /^Nine o'clock from Kennacraig, back at six\.\s*$/u);
    await asked.click();
    assert.equal(await selection(), "");
  } else {
    // What was selected before stays, and can be copied alone.
    await reply
      .locator(".chat-prose")
      .getByText("Nine")
      .dblclick({ position: { x: 5, y: 8 } });
    const word = await selection();
    assert.notEqual(word, "");
    const { x, y } = await reply.locator(".chat-prose").boundingBox();
    await page.mouse.click(x + 5, y + 10, { button: "right" });
    await menu.waitFor();
    assert.equal(await selection(), word);
    await item("Copy selection").click();
    await closed();
    assert.equal(await page.evaluate(() => window.copied), word);

    // A keyboard gets there, and back to where it was.
    const button = reply.getByRole("button", { name: "Message actions" });
    await button.focus();
    await page.keyboard.press("Enter");
    await menu.waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await closed();
    await page.waitForFunction(
      (element) => element === document.activeElement,
      await button.elementHandle(),
    );
    // It opens again at once, also while the last one is still going.
    await page.keyboard.press("Enter");
    await menu.waitFor();
    await menu.evaluate((element) => element.setAttribute("data-last", ""));
    await button.evaluate((element) => {
      const escape = { key: "Escape", bubbles: true, cancelable: true };
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", escape));
      setTimeout(() => element.click());
    });
    await page.locator('[role="menu"]:not([data-last])').waitFor();
    await page.keyboard.press("Escape");
    await closed();
  }

  /** A long translation comes in pieces: it is in view from its beginning, and then left alone. */
  const proveItGrows = async () => {
    const panel = chat.getByRole("region", { name: "Spanish · Marta" });
    const pieces = Array.from(
      { length: 24 },
      (_, index) => `${index + 1}. Una línea larga de la traducción que se lee en la calle.\n`,
    );
    /** How many lines are there after each answer, and when it comes. */
    const counts = [2, 4, 18, 24];
    const steps = counts.map(() => Promise.withResolvers());
    let [answers, sent] = [0, 0];
    answer = async ({ translated }) => {
      const count = counts[answers];
      if (!count) return new Promise(() => {});
      assert.equal(translated, pieces.slice(0, sent).join("").length);
      await steps[answers++].promise;
      const text = pieces.slice(sent, count).join("");
      sent = count;
      const translation = { text, done: sent === pieces.length };
      return { chunk: { audio: "", next: 0, done: false, leftOut: false, translation } };
    };
    /** Where the panel is in the part of the chat that nothing covers. */
    const place = () =>
      panel.evaluate((element) => {
        const scroller = element.closest(".chat-timeline");
        const { top, bottom } = element.getBoundingClientRect();
        const area = scroller.getBoundingClientRect();
        const covered = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0;
        return { top: top - area.top, under: bottom - (area.bottom - covered) };
      });
    await open(reply);
    await item("Read in Spanish").click();
    steps[0].resolve();
    // No sound has come yet.
    await panel.getByText("Una línea larga").nth(1).waitFor();
    assert((await place()).under <= 1, JSON.stringify(await place()));
    steps[1].resolve();
    await panel.getByText("Una línea larga").nth(3).waitFor();
    await page.waitForTimeout(100);
    assert((await place()).under <= 1, JSON.stringify(await place()));
    steps[2].resolve();
    await panel.getByText("Una línea larga").nth(17).waitFor();
    await page.waitForTimeout(100);
    const long = await place();
    assert(long.top > 40 && (long.top < 80 || long.under <= 1), JSON.stringify(long));

    const scrolled = await chat.evaluate((element) => (element.scrollTop -= 200));
    steps[3].resolve();
    await panel.getByText("Una línea larga").nth(23).waitFor();
    await page.waitForTimeout(100);
    assert.equal(await chat.evaluate((element) => element.scrollTop), scrolled);
    await panel.getByRole("button", { name: "Close translation" }).click();
    await page
      .getByRole("group", { name: "Reading in Spanish" })
      .getByRole("button", { name: "Stop reading" })
      .click();
    await chat.evaluate((element) => (element.scrollTop = element.scrollHeight));
  };

  /** The menu is about its message as it is now, and goes with it. */
  const proveItsMessage = async () => {
    const ferry = "Compare the two ferries to Islay";
    const compared = chat.locator(".chat-row--assistant").filter({ hasText: "Port Ellen" });
    await open(compared);
    const text = "The one to Port Ellen is faster by bus.";
    const { type, taskId, eventId } = daemon
      .eventsOf(OTHER, 0)
      .find((event) => event.type === "AssistantTurnFinal" && event.taskId === ferry);
    daemon.add(OTHER, type, { turnId: ferry, text }, { taskId, eventId });
    await compared.getByText("faster by bus").waitFor();
    await item("Copy").click();
    await closed();
    assert.equal(await page.evaluate(() => window.copied), text);

    await open(compared);
    daemon.delete(OTHER);
    await closed();
    await compared.waitFor({ state: "detached" });
    await open(reply);
    await page.keyboard.press("Escape");
    await closed();
  };
  if (!reads) return proveItsMessage();

  // The whole message is played from the first part on, and the way to stop is in view.
  const waiting = Promise.withResolvers();
  answer = async (request) => {
    if (request.from !== "start") await waiting.promise;
    return speak(request);
  };
  await open(reply);
  await item("Read aloud").click();
  await pill.getByText("Reading aloud").waitFor();
  assert.deepEqual(Object.keys(requests[0]).toSorted(), ["from", "reading", "sessionId", "text"]);
  assert.equal(requests[0].from, "start");
  assert.equal(requests[0].text, "Nine o'clock from Kennacraig, back at six.");
  const stopButton = pill.getByRole("button", { name: "Stop reading" });
  const target = await stopButton.boundingBox();
  assert(target.width >= 44 && target.height >= 44, JSON.stringify(target));
  await shot("reading");
  waiting.resolve();
  await pill.waitFor({ state: "detached" });
  const [played] = await page.evaluate(() =>
    window.qaAudio.map(({ currentTime, ended }) => ({ currentTime, ended })),
  );
  assert(played.ended && played.currentTime > 4, `All of it was played: ${played.currentTime}`);
  assert(!requests.some(({ stop }) => stop), "A finished reading has nothing to stop");

  // Another message replaces the first one. Its own menu, and the pill, end it.
  answer = (request) => (request.from !== "start" ? new Promise(() => {}) : speak(request));
  await open(reply);
  await item("Read aloud").click();
  await pill.getByText("Reading aloud").waitFor();
  await open(asked);
  await item("Read aloud").click();
  await page.waitForFunction(() => window.qaAudio.length === 3 && !window.qaAudio[2].paused);
  assert(await page.evaluate(() => window.qaAudio[1].paused));
  assert(requests.some(({ stop, text }) => stop && text.startsWith("Nine")));
  await open(asked);
  await item("Stop reading").click();
  await pill.waitFor({ state: "detached" });
  assert(await page.evaluate(() => window.qaAudio.every(({ paused }) => paused)));

  // Somebody else can hear it in their language, from the persona who speaks it.
  const translated = page.getByRole("group", { name: "Reading in Italian" });
  await open(reply);
  await item("Read in Italian").click();
  await translated.getByText("Reading in Italian").waitFor();
  await translated.getByText("Renata", { exact: true }).waitFor();
  const { personaId, text: original } = requests.at(-1);
  assert.deepEqual([personaId, original], ["renata", "Nine o'clock from Kennacraig, back at six."]);
  const panel = chat.getByRole("region", { name: "Italian · Renata" });
  await panel.getByText("Alle nove").waitFor();
  assert.equal(await reply.getByRole("region").count(), 1);
  const sizes = await reply
    .locator(".chat-prose")
    .evaluateAll((all) => all.map((prose) => Number.parseFloat(getComputedStyle(prose).fontSize)));
  assert(sizes[1] >= sizes[0], `It is as large as the message: ${sizes}`);
  assert.equal(await panel.locator("[lang]").getAttribute("lang"), "it-IT");
  const { bottom } = await chat.evaluate((element) => ({
    bottom: element.scrollHeight - element.clientHeight - element.scrollTop,
  }));
  assert(bottom <= 32, `The end of the chat is still followed: ${bottom}`);
  assert.equal(await page.getByRole("button", { name: /^Jump to/u }).count(), 0);
  await shot("reading-translated");
  // Its own entry ends it, and the others begin another reading.
  await open(reply);
  assert.deepEqual((await menu.getByRole("menuitem").allInnerTexts()).slice(0, 3), [
    ...readings.slice(0, 2),
    "Stop reading\nRenata",
  ]);
  await item("Stop reading").click();
  await translated.waitFor({ state: "detached" });
  // The voice is over, and the words stay until they are put away.
  await shot("translation");
  await panel.getByRole("button", { name: "Copy translation" }).click();
  assert.match(await page.evaluate(() => window.copied), /^Alle nove da \*\*Kennacraig\*\*/u);
  await panel.getByRole("button", { name: "Close translation" }).click();
  await panel.waitFor({ state: "detached" });
  await proveItGrows();
  // A message that Renata wrote is read by the two others.
  await open(chat.locator(".chat-row--assistant").filter({ hasText: "Port Ellen" }));
  assert.deepEqual((await menu.getByRole("menuitem").allInnerTexts()).slice(0, 3), [
    "Read aloud",
    "Read in English\nKate",
    "Read in Spanish\nMarta",
  ]);
  await page.keyboard.press("Escape");
  await closed();
  answer = () => ({ status: 424 });
  await open(reply);
  await item("Read in Italian").click();
  await translated.getByText("Could not translate this message.").waitFor();
  await shot("reading-not-translated");
  answer = (request) => (request.from !== "start" ? new Promise(() => {}) : speak(request));
  await translated.getByRole("button", { name: "Try again" }).click();
  await translated.getByText("Reading in Italian").waitFor();
  assert.equal(requests.at(-1).personaId, "renata");

  // A failure says why, and can be tried again.
  answer = () => ({ status: 402 });
  await open(reply);
  await item("Read aloud").click();
  await pill.getByText("Your OpenAI account is out of credits.").waitFor();
  await shot("reading-failed");
  answer = (request) => (request.from !== "start" ? new Promise(() => {}) : speak(request));
  await pill.getByRole("button", { name: "Try again" }).click();
  await pill.getByText("Reading aloud").waitFor();

  // A misreading is cut off and told, and can be tried again as well.
  answer = (request) => (request.from !== "start" ? { status: 409 } : speak(request));
  await open(asked);
  await item("Read aloud").click();
  await pill.getByText("The voice misread this message.").waitFor();
  assert(await page.evaluate(() => window.qaAudio.every(({ paused }) => paused)));
  await shot("reading-misread");
  answer = (request) => (request.from !== "start" ? new Promise(() => {}) : speak(request));
  await pill.getByRole("button", { name: "Try again" }).click();
  await pill.getByText("Reading aloud").waitFor();

  // It ends when the conversation is read anew.
  daemon.delete("nobody");
  await pill.waitFor({ state: "detached" });
  assert.equal(await chat.getByRole("region", { name: "Italian · Renata" }).count(), 0);
  await proveItsMessage();
  await open(reply);
  await item("Read aloud").click();
  await pill.getByText("Reading aloud").waitFor();

  // A call ends it, and nothing is read into the call.
  await page.getByRole("button", { name: "Start voice", exact: true }).click();
  await pill.waitFor({ state: "detached" });
  // The call covers the chat on a phone.
  if (byTouch) await page.locator("#chat-drawer-toggle").click();
  await reply.locator(".chat-prose").click({ trial: true });
  await open(reply);
  assert.equal(await item("Read aloud").getAttribute("aria-disabled"), "true");
  await menu.getByText("Not during a call").waitFor();
  await shot("menu-on-call");
  await page.keyboard.press("Escape");
  await closed();
}
