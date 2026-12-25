// What can come between the owner and the one conversation: another voice, a break, a restart. The
// app and the control service are the real ones. Calls have a stand-in for the voice provider.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installPageStandIns } from "./analysis.mjs";
import { openConversation } from "./conversation.mjs";

function installMainStandIns({ ipcMain }) {
  const calls = (globalThis.qaCalls = { started: 0, ended: [] });
  ipcMain.removeHandler("openai-create-call");
  ipcMain.handle("openai-create-call", () => {
    calls.started++;
    return { available: true, answerSdp: "v=0\r\n" };
  });
  ipcMain.removeHandler("openai-end-call");
  ipcMain.handle("openai-end-call", (_event, target) => {
    calls.ended.push(target.sessionId);
    return { available: true, body: { closed: true } };
  });
}
/** Notes the parts that this window connects to, and where a side question was answered. */
function watchParts() {
  window.qaParts = [];
  window.qaAsides = [];
  window.overseer.control.onMessage((raw) => {
    const { type, sessionId } = JSON.parse(raw);
    if (type === "session") window.qaParts.push(sessionId);
    if (type === "btw.result" || type === "btw.error") window.qaAsides.push(sessionId);
  });
}

export async function proveCarryOn({ open, close, home, daemon, useTheme, pick }) {
  let app;
  let page;
  const found = {};
  const restart = async (isOnline = true) => {
    await close();
    ({ app, page } = await open());
    await app.evaluate(installMainStandIns);
    await page.evaluate(installPageStandIns);
    await page.evaluate(watchParts);
    if (isOnline) await openConversation(page);
  };
  const input = () => page.locator("#task-input");
  const chat = () => page.locator("#timeline");
  const says = (text) => chat().getByText(text).last().waitFor({ timeout: 30_000 });
  const files = () => chat().locator(".chat-attachment").count();
  const chips = (state, count) =>
    page.waitForFunction(
      (wanted) =>
        document.querySelectorAll(`.attachment-chip[data-state="${wanted.state}"]`).length ===
        wanted.count,
      { state, count },
      { timeout: 30_000 },
    );
  const send = async (text) => {
    await input().fill(text);
    await input().press("Enter");
  };
  const add = async (path) => {
    await writeFile(path, `Synthetic ${path}\n`);
    await pick([path]);
    await page.locator("#add-attachment").click();
  };
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `test-results/carry-on-${name}-${theme}.png` });
    }
  };
  /** Another device chooses another voice. Nobody tells this app. Returns the part named since. */
  const changeVoice = async () => {
    const before = await page.evaluate(() => window.qaParts.at(-1));
    await daemon.changeVoice();
    const { leg } = await daemon.page();
    assert.notEqual(leg.sessionId, before, "Another voice needs another part");
    return leg.sessionId;
  };
  const isIn = async (part, count = 1) => {
    await page.waitForFunction((least) => window.qaParts.length >= least, count);
    assert.equal(await page.evaluate(() => window.qaParts.at(-1)), part);
  };
  const connects = () => page.evaluate(() => window.qaParts.length);

  await restart();
  for (const folder of ["front", "back"]) await mkdir(join(home, folder));

  // Two files of one name are with a draft when the app closes. Each is missed, and asked for.
  await add(join(home, "front/notes.txt"));
  await chips("ready", 1);
  await add(join(home, "back/notes.txt"));
  await chips("ready", 2);
  await input().fill("Which side is up?");
  await restart();
  await chips("missing", 2);
  assert.equal(await input().inputValue(), "Which side is up?");
  assert(await page.locator("#send-task").isDisabled(), "Nothing goes without its files unnoticed");
  await shot("two-missing");
  await add(join(home, "back/notes.txt"));
  await chips("ready", 1);
  await chips("missing", 1);
  await page.locator('.attachment-chip[data-state="missing"]').getByRole("button").click();
  await input().press("Enter");
  await says("Noted: Which side is up?");
  assert.equal(await files(), 1);

  // A message with a file waits for the daemon while the window opens again, and goes with it.
  await add(join(home, "map.txt"));
  await chips("ready", 1);
  await daemon.stop();
  await says("Offline. New messages appear");
  await send("Here is the map");
  await page.getByRole("button", { name: "Cancel" }).waitFor();
  await page.reload();
  await page.evaluate(watchParts);
  await page.locator("#waiting-messages").getByText("Here is the map").waitFor();
  await daemon.start();
  await says("Noted: Here is the map");
  assert.equal(await files(), 2);

  // After the whole app was closed the file cannot be read any more. The message says so.
  await openConversation(page);
  await add(join(home, "plan.txt"));
  await chips("ready", 1);
  await daemon.stop();
  await says("Offline. New messages appear");
  await send("Here is the plan");
  await page.getByRole("button", { name: "Cancel" }).waitFor();
  await restart(false);
  await page.locator("#waiting-messages").getByText("Here is the plan").waitFor();
  await daemon.start();
  await chips("missing", 1);
  assert.equal(await input().inputValue(), "Here is the plan");
  await shot("file-missing");
  await page.locator('.attachment-chip[data-state="missing"]').getByRole("button").click();
  await input().press("Enter");
  await says("Noted: Here is the plan");
  assert.equal(await chat().getByText("Here is the plan", { exact: true }).count(), 1);

  // Another voice right before a call. The call begins in its part, and stays there over a break.
  const calls = () => app.evaluate(() => globalThis.qaCalls);
  const until = async (isDone, what) => {
    for (const since = Date.now(); !(await isDone()); await page.waitForTimeout(100))
      assert(Date.now() - since < 30_000, what);
  };
  await openConversation(page);
  const part = await changeVoice();
  await page.locator("#start-session").click();
  await until(async () => (await calls()).started === 1, "The call did not start");
  await isIn(part);
  const before = await connects();
  await daemon.stop();
  await page.getByText("Reconnecting…").waitFor({ state: "attached", timeout: 30_000 });
  await shot("call-break");
  await daemon.start();
  await daemon.changeVoice();
  await isIn(part, before + 1);
  await page.getByText("Reconnecting…").waitFor({ state: "detached", timeout: 30_000 });
  assert.deepEqual((await calls()).ended, [], "The break ended the call");
  await page.locator("#start-session").click();
  await until(async () => (await calls()).ended.length === 1, "The call did not end");
  assert.deepEqual((await calls()).ended, [part]);
  found.call = part;

  // A side question goes to the part that the daemon names now, and so does the one after it.
  await until(async () => (await connects()) > before + 1, "The chat did not go on after the call");
  await openConversation(page);
  const aside = page.getByRole("dialog", { name: "Side question" });
  const asides = [];
  for (const question of ["Is it far?", "And by bike?"]) {
    asides.push(await changeVoice());
    if (asides.length === 1) await send(`/btw ${question}`);
    else {
      await aside.getByLabel("Ask another side question").fill(question);
      await aside.getByRole("button", { name: "Ask", exact: true }).click();
    }
    await page.waitForFunction((count) => window.qaAsides.length === count, asides.length);
    assert.deepEqual(await page.evaluate(() => window.qaAsides), asides);
    await isIn(asides.at(-1));
  }
  found.asides = asides;
  await writeFile("test-results/carry-on.json", JSON.stringify(found));
}
