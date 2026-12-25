// Opens a built client on the owner's one conversation, which a stand-in daemon in this process
// serves as the contract says.
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";

export const OWN = "sample";
const OTHER = "other";
export const PHONE = { kind: "phone", name: "Pixel" };
export const MAC = { kind: "desktop", name: "Studio Mac" };

/** A conversation of some days on this device and on another one. */
export function sampleConversation(own = PHONE, other = MAC) {
  const daemon = createFakeConversation({
    leg: { sessionId: OWN },
    now: Date.now() - 26 * 60 * 60_000,
  });
  daemon.device({ sessionId: OWN, ...own });
  daemon.device({ sessionId: OTHER, ...other });
  for (let day = 1; day <= 45; day++)
    daemon.ask(
      day % 3 ? OWN : OTHER,
      `When is low water on day ${day}?`,
      `Low water on day ${day} is at ten past four.`,
    );
  daemon.ask(
    OTHER,
    "Compare the two ferries to Islay",
    "The one to **Port Ellen** is faster by car.",
  );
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

const inBothModes = (page, { theme, picture, name }) =>
  async function shot(what) {
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await page.waitForTimeout(500);
      await picture(`${name}-${what}-${mode}`);
    }
  };

/** One conversation: at its newest message, without a choice, on a good and on a bad connection. */
export async function proveOneConversation(
  page,
  { served, theme, picture, name, elsewhere = MAC },
) {
  const { daemon } = served;
  const chat = page.locator(".chat-timeline").first();
  const input = page.locator("#task-form textarea");
  const set = (values) => page.evaluate((next) => Object.assign(window.qaCall, next), values);
  const connects = () => page.evaluate(() => window.qaCall.connects);
  const says = (text) => chat.getByText(text).last().waitFor();
  const shot = inBothModes(page, { theme, picture, name });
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
  await shot("newest");

  // What the other device adds comes in, and what waits there has no buttons here.
  daemon.ask(OTHER, "Book the car on the nine o'clock", undefined);
  daemon.add(
    OTHER,
    "TaskApprovalRequired",
    {
      approvalId: "pay",
      prompt: "Pay 38 pounds for the car on the ferry?",
      actions: ["approve", "deny"],
    },
    { taskId: "Book the car on the nine o'clock" },
  );
  await says("Pay 38 pounds for the car");
  await page.getByText(`on ${elsewhere.name}`).first().waitFor();
  assert(!(await page.locator("#approve").isVisible()), "The other device has the buttons");
  await shot("elsewhere");

  // Reading further back.
  await page.waitForFunction(() => {
    const element = document.querySelector(".chat-timeline");
    element.scrollTop = 0;
    return element.textContent.includes("When is low water on day 1?");
  });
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
  daemon.ask(OTHER, "Said while this device was away", "And answered there.");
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
  daemon.delete(OTHER);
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
}

/** A removed device keeps nothing, neither what waits nor what was typed. */
export async function proveRemoval(page, look) {
  const input = page.locator("#task-form textarea");
  await page
    .getByRole("button", { name: /^(?:Back|Call)$/ })
    .first()
    .click();

  const queued = { title: "Private and waiting", queued: true };
  await page.evaluate(
    (payload) => window.qaCall.event("TaskAccepted", payload, { taskId: "queued" }),
    queued,
  );
  await page.locator(".waiting-message, .waiting-messages li").first().waitFor();
  await input.fill("Private and typed");
  await page.evaluate(() => {
    window.qaCall.revoked = true;
    window.qaCall.background();
    window.qaCall.foreground();
  });
  await page.getByText("was removed from Overseer").waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.getByText("Private and").count(), 0);
  assert.equal(await page.getByText("Kennacraig").count(), 0);
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }]));
  assert(!stored.includes("Private and"), "Nothing private is stored");
  await inBothModes(page, look)("removed");
}
