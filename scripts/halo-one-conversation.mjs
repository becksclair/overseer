// Opens the built phone and iPad client on the owner's one conversation, which a stand-in daemon in
// this process serves as the contract says.
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";

export const OWN = "sample";
const MAC = "mac";

/** Nine in the morning, that many days ago. */
const morning = (daysAgo) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 9).getTime();
};

/** A conversation of some days on a phone and a computer, which goes on today. */
export function sampleConversation() {
  const daemon = createFakeConversation({ leg: { sessionId: OWN }, now: morning(400) });
  daemon.device({ sessionId: OWN, kind: "phone", name: "Pixel" });
  daemon.device({ sessionId: MAC, kind: "desktop", name: "Studio Mac" });
  for (let day = 1; day <= 45; day++) {
    if (day === 10) daemon.clock = morning(3);
    daemon.ask(
      day % 3 ? OWN : MAC,
      `When is low water on day ${day}?`,
      `Low water on day ${day} is at ten past four.`,
    );
  }
  daemon.clock = morning(1);
  daemon.ask(
    MAC,
    "Compare the two ferries to Islay",
    "The one to **Port Ellen** is faster by car.",
  );
  daemon.clock = Date.now() - 5 * 60_000;
  daemon.ask(OWN, "And the first one on Friday?", "Nine o'clock from Kennacraig, back at six.");
  return daemon;
}

/** Runs in the page after `installCalls`: what an Android phone has and an iPad lacks. */
export function installAndroid() {
  window.androidBridge = {};
  const native = {
    SecureCredential: {
      firstScreenReady: {},
      consumeAssistantLaunch: { invoked: false, launch: false },
      callMotion: { enabled: false, permission: "off" },
      musicPlaybackAccess: { enabled: false },
      defaultAssistantAccess: { available: false, enabled: false },
      beginPhoneInboxRead: { read: 1 },
      syncPhoneInboxNotifications: { synced: true },
      clearPhoneInboxNotifications: {},
    },
    AssistantScreen: { status: { enabled: false, available: false }, clear: {} },
    PhoneLineControl: {},
  };
  const bridge = window.Capacitor;
  bridge.PluginHeaders = [
    ...bridge.PluginHeaders.filter(({ name }) => !Object.hasOwn(native, name)),
    ...Object.entries(native).map(([name, answers]) => ({
      name,
      methods: [
        ...bridge.PluginHeaders[0].methods,
        ...Object.keys(answers).map((method) => ({ name: method, rtype: "promise" })),
      ],
    })),
  ];
  const shared = bridge.nativePromise;
  bridge.nativePromise = async (plugin, method, options) =>
    native[plugin]?.[method] ?? shared(plugin, method, options);
}

/** Answers the page from `daemon`, which a test can replace. */
export async function serveConversation(page, daemon) {
  const served = { daemon: undefined };
  let stop;
  const serve = (next) => {
    stop?.();
    served.daemon = next;
    stop = next.listen((message) => {
      void page.evaluate((item) => window.qaCall?.receive(item), message);
    });
  };
  served.serve = serve;
  serve(daemon);
  await page.exposeFunction("readConversation", (kind, request) => served.daemon[kind](request));
  await page.exposeFunction("addToConversation", (type, payload, extra) =>
    served.daemon.add(OWN, type, payload, { source: "system", ...extra }),
  );
  return served;
}

/** One conversation: at its newest message, without a choice, on a good and on a bad connection. */
export async function proveOneConversation(page, { served, theme, picture, name }) {
  const { daemon } = served;
  const chat = page.locator(".chat-timeline").first();
  const input = page.locator("#task-form textarea");
  const set = (values) => page.evaluate((next) => Object.assign(window.qaCall, next), values);
  const connects = () => page.evaluate(() => window.qaCall.connects);
  const says = (text) => chat.getByText(text).last().waitFor();
  const shot = async (what) => {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(500);
      await picture(`${name}-${what}-${mode}`);
    }
  };
  const sentTasks = () =>
    page.evaluate(() =>
      window.qaCall.sent
        .filter(({ type }) => type === "TaskSteer")
        .map(({ payload }) => payload.instruction),
    );

  await says("Nine o'clock from Kennacraig");
  assert(await input.isVisible(), "The app opens on the conversation");
  await page.waitForFunction(() => window.qaCall.connects.length === 1);
  // Everything but the event that says that the connection is ready.
  const afterSequence = daemon.lastSequence(OWN) - 1;
  assert.deepEqual(await connects(), [{ sessionId: OWN, mode: "resume", afterSequence }]);
  for (const gone of ["New", "Resume", "Sessions"])
    assert.equal(await page.getByRole("button", { name: gone }).count(), 0, `${gone} is gone`);
  const days = () => chat.getByRole("heading", { level: 3 }).allTextContents();
  const names = (await days()).map((day) => day.split(" · ")[0]);
  assert.deepEqual(names.slice(-2), ["Yesterday", "Today"]);
  await shot("newest");

  // The time of a message comes with a long press.
  const answer = chat.locator(".chat-row--assistant").last();
  assert.match(await answer.locator("time").textContent(), /\d:\d\d/u);
  const touch = { bubbles: true, pointerId: 7, pointerType: "touch" };
  await answer.dispatchEvent("pointerdown", touch);
  await chat.locator("[data-actions-visible]").waitFor();
  await answer.dispatchEvent("pointerup", touch);
  await shot("time");
  await answer.dispatchEvent("pointerdown", touch);
  await answer.dispatchEvent("pointerup", touch);
  await answer.dispatchEvent("click");
  await chat.locator("[data-actions-visible]").waitFor({ state: "detached" });

  // One sign that a request runs, and only the answer once it is there.
  const event = (type, payload) =>
    page.evaluate((said) => window.qaCall.event(...said, { taskId: "tide" }), [type, payload]);
  const asked = "And is there a tide table for Port Ellen?";
  await event("TaskAccepted", { title: asked, submission: { text: asked, attachments: [] } });
  await event("TaskProgress", { message: "Reading the tide tables" });
  const live = chat.locator(".chat-thinking");
  await live.waitFor();
  await says(asked);
  await shot("running");
  await event("AssistantTurnFinal", { turnId: "tide", text: "Yes, the harbour posts one a week." });
  await event("TaskCompleted", {});
  await says("Yes, the harbour posts one a week.");
  await live.waitFor({ state: "detached" });
  assert.equal(await chat.getByText(/^(?:Started working|Completed)$/u).count(), 0);

  // What the computer adds comes in, and what waits there has no buttons here.
  daemon.ask(MAC, "Book the car on the nine o'clock", undefined);
  daemon.add(
    MAC,
    "TaskApprovalRequired",
    {
      approvalId: "pay",
      prompt: "Pay 38 pounds for the car on the ferry?",
      actions: ["approve", "deny"],
    },
    { taskId: "Book the car on the nine o'clock" },
  );
  await says("Pay 38 pounds for the car");
  await page.getByText("on Studio Mac").first().waitFor();
  assert(!(await page.locator("#approve").isVisible()), "The other device has the buttons");
  await shot("elsewhere");

  // Reading further back.
  await page.waitForFunction(() => {
    const element = document.querySelector(".chat-timeline");
    element.scrollTop = 0;
    return element.textContent.includes("When is low water on day 1?");
  });
  assert.match((await days())[0], new RegExp(String(new Date(morning(400)).getFullYear()), "u"));
  assert(daemon.requests.some((request) => request.startsWith("older")));
  await page.locator("#jump-latest").click();

  // Written without a connection, it waits in sight, and goes once by itself.
  await page.evaluate(() => window.qaCall.drop());
  await says("Offline. New messages appear");
  await input.fill("Does the dog need a ticket?");
  await input.press("Control+Enter");
  await page.getByText("Does the dog need a ticket?").waitFor();
  assert.equal(await input.inputValue(), "");
  await input.fill("Half a thou");
  await shot("offline");
  assert.deepEqual(await sentTasks(), []);
  daemon.ask(MAC, "Said while the phone was away", "And answered there.");
  await page.evaluate(() => window.qaCall.restore());
  await says("And answered there.");
  await page.getByRole("button", { name: "Cancel" }).waitFor({ state: "detached" });
  assert.deepEqual(await sentTasks(), ["Does the dog need a ticket?"]);

  // The app opens without a connection. It says so, keeps what was typed, and goes on by itself.
  await page.addInitScript(() => {
    if (localStorage.getItem("qa-offline")) window.qaCall.offline = true;
  });
  await page.evaluate(() => localStorage.setItem("qa-offline", "1"));
  await page.reload();
  await says("Overseer is out of reach right now.");
  assert.equal(await input.inputValue(), "Half a thou");
  await input.fill("Half a thought, now whole");
  await input.press("Control+Enter");
  await page.getByText("Half a thought, now whole").waitFor();
  await shot("out-of-reach");
  await page.evaluate(() => localStorage.removeItem("qa-offline"));
  await set({ offline: false });
  await says("And answered there.");
  await says("Half a thought, now whole");
  assert.deepEqual(await sentTasks(), ["Half a thought, now whole"]);

  // A leg is deleted elsewhere. The chat goes on without it.
  daemon.delete(MAC);
  await chat.getByText("And answered there.").waitFor({ state: "detached" });
  await says("Nine o'clock from Kennacraig");

  // The history section, which has no way back into an old conversation.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const history = page.locator("[data-open-history]");
  if (await history.isVisible()) await history.click();
  else {
    await page.getByRole("button", { name: /^Settings section, / }).click();
    await page
      .getByRole("menuitem", { name: "History" })
      .or(page.getByRole("option", { name: "History" }))
      .first()
      .click();
  }
  await page.locator(".history-panel").waitFor();
  await shot("history");
  await page
    .getByRole("button", { name: /^(?:Back|Call)$/ })
    .first()
    .click();

  // The device is removed. It keeps nothing, neither what waits nor what was typed.
  const queued = { title: "Private and waiting", queued: true };
  await page.evaluate(
    (payload) => window.qaCall.event("TaskAccepted", payload, { taskId: "queued" }),
    queued,
  );
  await page.locator(".waiting-message, .waiting-messages li").first().waitFor();
  await input.fill("Private and typed");
  await set({ revoked: true });
  await page.evaluate(() => {
    window.qaCall.background();
    window.qaCall.foreground();
  });
  await page.getByText("was removed from Overseer").waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.getByText("Private and").count(), 0);
  assert.equal(await page.getByText("Kennacraig").count(), 0);
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }]));
  assert(!stored.includes("Private and"), "Nothing private is stored");
  await shot("removed");
}
