// A locked Mac is not in use, however short that is, also if the app only started behind the lock
// screen. The screen of the guest is really locked and unlocked. The app, the control service and
// how long it waits are the real ones. The phone is only woken in name.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { openConversation } from "./conversation.mjs";

/** The password of a disposable guest. `screen-lock.js` types it. */
const PASSWORD = "admin";
const lockAfterSleep = (when) =>
  execFileSync("/usr/sbin/sysadminctl", ["-screenLock", when, "-password", PASSWORD]);
/** Does this with the screen, and returns whether it is locked then. */
const screen = (action) =>
  execFileSync("/usr/bin/osascript", [
    "-l",
    "JavaScript",
    "scripts/desktop-qa/screen-lock.js",
    action,
  ])
    .toString()
    .trim() === "true";
const unlock = () => assert.equal(screen("unlock"), false, "The screen did not unlock");
const lock = () => assert.equal(screen("lock"), true, "The screen did not lock");

export async function proveLock({ page: first, noted, reopen, finishTyped }) {
  let page = first;
  const found = {};
  const next = async (what, isIt, since = noted.length) => {
    for (const start = Date.now(); ; await delay(50)) {
      const entry = noted.slice(since).find(isIt);
      if (entry) return entry;
      assert(Date.now() - start < 60_000, `${what}: ${JSON.stringify(noted.slice(since))}`);
    }
  };
  /** What the app says of the Mac now. One request may already be on its way. */
  const says = async (name) => {
    await next("a request for alerts", (entry) => entry.asks);
    const { asks } = await next("another request for alerts", (entry) => entry.asks);
    found[name] = asks;
    return new URLSearchParams(asks);
  };
  const type = async (text) => {
    const since = noted.length;
    await page.locator("#task-input").fill(text);
    await page.locator("#task-input").press("Enter");
    await next("the typed request", (entry) => entry.typed, since);
  };
  /** Ends what was typed, and waits until the phone is woken for its result. */
  const alertsPhone = async (name) => {
    const since = noted.length;
    finishTyped();
    const saved = await next("the result", (entry) => entry.saved, since);
    const push = await next("the phone", (entry) => entry.push, since);
    const sequence = Number(saved.saved.split(":").at(-1));
    const isRead = (entry) => entry.read >= sequence;
    found[name] = { seconds: (push.at - saved.at) / 1_000, isRead: noted.some(isRead) };
    return { ...found[name], read: () => next("that it was read", isRead, since) };
  };

  // A display that sleeps takes no input.
  const awake = spawn("/usr/bin/caffeinate", ["-d", "-u", "-t", "3600"], { stdio: "ignore" });
  try {
    lockAfterSleep("immediate");
    if (screen("status")) unlock();
    await openConversation(page);

    // In use, with the settings over the chat: the Mac has the result alone for a while.
    await type("Water the plants");
    screen("move");
    const inUse = await says("in use");
    assert(Number(inUse.get("idle")) < 60 && !inUse.has("locked"), String(inUse));
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const late = await alertsPhone("the result in use");
    assert(late.seconds > 19 && !late.isRead, JSON.stringify(late));
    await page
      .getByRole("button", { name: /^(?:Call|Close settings)$/ })
      .filter({ visible: true })
      .first()
      .click();
    await late.read();

    await type("Count the chairs");
    lock();
    assert.equal(String(await says("locked")), "cards=1&locked=1");
    const atOnce = await alertsPhone("the result while locked");
    assert(atOnce.seconds < 10 && !atOnce.isRead, JSON.stringify(atOnce));
    unlock();
    const unlocked = await says("unlocked");
    assert(Number(unlocked.get("idle")) < 60 && !unlocked.has("locked"), String(unlocked));
    await atOnce.read();

    // The app starts again by itself, as after an update. Then somebody touches the mouse.
    await type("Fold the maps");
    lock();
    page = await reopen();
    await openConversation(page);
    const started = await says("started while locked");
    screen("move");
    const touched = await says("started while locked, then touched");
    const behind = await alertsPhone("the result after a start while locked");
    for (const asks of [started, touched]) assert.equal(String(asks), "cards=1&locked=1");
    assert(behind.seconds < 10 && !behind.isRead, JSON.stringify(behind));
    unlock();
    const after = await says("unlocked after a start while locked");
    assert(Number(after.get("idle")) < 60 && !after.has("locked"), String(after));
    await behind.read();
  } finally {
    await writeFile("test-results/lock.json", JSON.stringify(found, null, 2));
    if (screen("status")) screen("unlock");
    lockAfterSleep("off");
    awake.kill();
  }
}
