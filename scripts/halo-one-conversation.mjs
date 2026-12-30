// Opens a built client on the owner's one conversation, which a stand-in daemon in this process
// serves as the contract says.
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";

export const OWN = "sample";
export const OTHER = "other";
const NEXT = "sample-2";
export const PHONE = { kind: "phone", name: "Pixel" };
export const MAC = { kind: "desktop", name: "Studio Mac" };

/** Nine in the morning, that many days ago. */
const morning = (daysAgo) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 9).getTime();
};

/** A conversation of some days on this device and on another one, which goes on today. */
export function sampleConversation(own = PHONE, other = MAC) {
  const daemon = createFakeConversation({ leg: { sessionId: OWN }, now: morning(400) });
  daemon.device({ sessionId: OWN, ...own });
  daemon.device({ sessionId: OTHER, ...other });
  for (let day = 1; day <= 45; day++) {
    if (day === 10) daemon.clock = morning(3);
    daemon.ask(
      day % 3 ? OWN : OTHER,
      `When is low water on day ${day}?`,
      `Low water on day ${day} is at ten past four.`,
    );
  }
  daemon.clock = morning(1);
  daemon.ask(
    OTHER,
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
      /** What is uncovered first has to be the conversation, also after a slow start. */
      firstScreenReady() {
        window.qaCall.opensOnChat =
          document.querySelector("#conversation-panel").dataset.open === "true";
        return {};
      },
      async consumeAssistantLaunch() {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { invoked: false, launch: false };
      },
      callMotion: { enabled: false, permission: "off" },
      phoneMessages: { texts: "off", contacts: "off", codesHeldBack: false },
      phoneFiles: { photos: "off", files: "off" },
      musicPlaybackAccess: { enabled: false },
      defaultAssistantAccess: { available: false, enabled: false },
      beginPhoneInboxRead: { read: 1 },
      async readAloud(request) {
        const { chunk, status } = await window.answerReading(request);
        if (!chunk) throw { code: `HTTP_${status}` };
        return chunk;
      },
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
  bridge.nativePromise = async (plugin, method, options) => {
    const answer = native[plugin]?.[method];
    if (typeof answer === "function") return answer(options);
    return answer ?? shared(plugin, method, options);
  };
}

const refuse = (message) => ({ error: { message } });

/** Answers the page from `daemon`, which a test can replace. */
export async function serveConversation(page, daemon) {
  const served = { daemon: undefined, commands: new Map() };
  let stop;
  const serve = (next) => {
    stop?.();
    served.daemon = next;
    stop = next.listen((message) => {
      // A page that is loading has no connection, and asks for it afterwards.
      page.evaluate((item) => window.qaCall?.receive(item), message).catch(() => {});
    });
  };
  served.serve = serve;
  serve(daemon);
  await page.exposeFunction("readConversation", (kind, request) =>
    served.daemon[kind](request).then(
      (answer) => ({ answer }),
      ({ code }) => ({ code: code ?? "FAILED" }),
    ),
  );
  await page.exposeFunction("addToConversation", (sessionId, type, payload, extra) =>
    served.daemon.add(sessionId, type, payload, { source: "system", ...extra }),
  );
  await page.exposeFunction("followLeg", (sessionId) => {
    // With another voice it still names the next leg, whoever asks for something in an earlier one.
    if (!served.daemon.hasNewSettings) served.daemon.leg = { sessionId };
  });
  /** What of this leg still waits for the owner, which the daemon says with each connection. */
  await page.exposeFunction("openPrompt", (sessionId) => {
    const events = served.daemon.eventsOf(sessionId, 0);
    const asked = events.findLast(({ type }) =>
      ["TaskQuestion", "TaskApprovalRequired"].includes(type),
    );
    const isOver = events.some(
      ({ type, taskId, sequence }) =>
        taskId === asked?.taskId &&
        sequence > asked?.sequence &&
        ["TaskAccepted", "TaskCompleted", "TaskFailed", "TaskCancelled"].includes(type),
    );
    return asked && !isOver ? asked : null;
  });
  // Takes each command once, and knows it again only over its own leg and as it was.
  await page.exposeFunction("takeCommand", (command, sessionId, isLookup) => {
    const { commands } = served;
    const known = commands.get(command.commandId);
    if (command.sessionId !== sessionId) return refuse("Session mismatch");
    if (known)
      return known === JSON.stringify(command)
        ? { duplicate: true }
        : refuse(`command_id_reuse: ${command.commandId}`);
    if (isLookup) return refuse("No committed receipt yet");
    commands.set(command.commandId, JSON.stringify(command));
    return { duplicate: false };
  });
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

/** Shows the history section, which has no way back into an old conversation. */
export async function openHistory(page) {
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
}

/** One conversation: at its newest message, without a choice, on a good and on a bad connection. */
export async function proveOneConversation(
  page,
  { served, theme, picture, name, own = PHONE, elsewhere = MAC, connection = "#connection" },
) {
  const { daemon } = served;
  const chat = page.locator(".chat-timeline").first();
  const input = page.locator("#task-form textarea");
  const set = (values) => page.evaluate((next) => Object.assign(window.qaCall, next), values);
  const connects = () => page.evaluate(() => window.qaCall.connects);
  const says = (text) => chat.getByText(text).last().waitFor();
  /** The open chat covers it on a phone. */
  const headerSays = (text) =>
    page.locator(connection).filter({ hasText: text }).waitFor({ state: "attached" });
  const shot = inBothModes(page, { theme, picture, name });
  const sentTasks = () =>
    page.evaluate(() =>
      window.qaCall.sent
        .filter(({ type }) => type === "TaskSteer")
        .map(({ payload }) => payload.instruction),
    );

  await says("Nine o'clock from Kennacraig");
  assert(await input.isVisible(), "The app opens on the conversation");
  if (name.endsWith("phone")) await page.waitForFunction(() => window.qaCall.opensOnChat === true);
  await headerSays("Online");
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

  // The time of a message comes with its menu.
  const reply = chat.locator(".chat-row--assistant").last();
  assert.match(await reply.locator("time").textContent(), /\d:\d\d/u);
  const touch = { bubbles: true, pointerId: 7, pointerType: "touch" };
  await reply.dispatchEvent("pointerdown", touch);
  const menu = page.getByRole("menu");
  assert.match(await menu.locator("time").textContent(), /\d:\d\d/u);
  await reply.dispatchEvent("pointerup", touch);
  await shot("time");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });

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

  // What ended while the app was away is over here, too.
  await event("TaskAccepted", { title: asked, submission: { text: asked, attachments: [] } });
  await live.waitFor();
  await page.evaluate(() => window.qaCall.background());
  daemon.add(OWN, "TaskCompleted", {}, { taskId: "tide" });
  await page.evaluate(() => window.qaCall.foreground());
  await page.waitForFunction(() => window.qaCall.connects.length === 2);
  await headerSays("Online");
  await page.waitForTimeout(300);
  assert.equal(await live.count(), 0);
  assert(!(await page.locator("#cancel").isVisible()), "Nothing is left to stop");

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
  assert.match((await days())[0], new RegExp(String(new Date(morning(400)).getFullYear()), "u"));
  assert(daemon.requests.some((request) => request.startsWith("older")));
  await page.locator("#jump-latest").click();

  // Written without a connection, it waits in sight, and goes once by itself.
  await page.evaluate(() => window.qaCall.drop());
  await says("Offline. Messages will send when you reconnect.");
  await headerSays("Offline");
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
  await headerSays("Online");
  await page.getByRole("button", { name: "Cancel" }).waitFor({ state: "detached" });
  assert.deepEqual(await sentTasks(), ["Does the dog need a ticket?"]);

  // The app opens without a connection. It says so, keeps what was typed, and goes on by itself.
  await page.addInitScript(() => {
    if (localStorage.getItem("qa-offline")) window.qaCall.offline = true;
  });
  await page.evaluate(() => localStorage.setItem("qa-offline", "1"));
  await page.reload();
  await says("Offline. Messages will send when you reconnect.");
  await says("And answered there.");
  await page.getByRole("button", { name: "Search this conversation", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search this conversation" });
  await search.fill("When is low water on day 1?");
  await page.locator(".chat-search-results li").first().waitFor();
  await page.getByRole("button", { name: "Back to the chat" }).click();
  await search.waitFor({ state: "hidden" });
  await headerSays("Offline");
  assert.equal(await input.inputValue(), "Half a thou");
  await input.fill("Half a thought, now whole");
  await input.press("Control+Enter");
  const queued = ["Half a thought, now whole", "Which pier should we go to?"];
  const waiting = page.locator("#waiting-messages");
  for (const text of ["Wrong boat", queued[1]]) {
    await input.fill(text);
    await input.press("Control+Enter");
    await waiting.getByText(text).waitFor();
  }
  await waiting.getByRole("button", { name: "Cancel waiting message: Wrong boat" }).click();
  await waiting.getByText("Wrong boat").waitFor({ state: "detached" });
  await page.reload();
  await says("And answered there.");
  await waiting.getByText(queued[1]).waitFor();
  assert.deepEqual(await waiting.locator("bdi").allTextContents(), queued);
  await shot("out-of-reach");
  await page.evaluate(() => localStorage.removeItem("qa-offline"));
  await set({ offline: false });
  await headerSays("Online");
  await waiting.waitFor({ state: "hidden" });
  await says("And answered there.");
  for (const text of queued) await says(text);
  assert.deepEqual(await sentTasks(), queued);
  await shot("reconnected");

  // The daemon is one from before the shared conversation, until it is updated.
  await page.addInitScript(() => {
    if (localStorage.getItem("qa-outdated")) window.qaCall.outdated = true;
  });
  await page.evaluate(() => localStorage.setItem("qa-outdated", "1"));
  await page.reload();
  await says("needs an update on the computer it runs on");
  await headerSays("Needs update");
  await input.fill("Written before the update");
  await input.press("Control+Enter");
  await page.locator("#waiting-messages").getByText("Written before the update").waitFor();
  await shot("outdated");
  await page.evaluate(() => localStorage.removeItem("qa-outdated"));
  await set({ outdated: false });
  await says("Written before the update");
  assert.deepEqual(await sentTasks(), ["Written before the update"]);
  await headerSays("Online");

  // A leg is deleted elsewhere while the transcript of its call is read. The chat goes on.
  const startedAt = new Date(daemon.clock + 1_000).toISOString();
  const endedAt = new Date(daemon.clock + 120_000).toISOString();
  const brief = { state: "ready", text: "The harbour office was asked about the tide." };
  daemon.call(OTHER, { callId: "tide-call", legs: ["tide-voice"], startedAt, endedAt, brief });
  await chat.locator('[data-call-id="tide-call"] .chat-call-open').click();
  await page.locator(".chat-call-view").waitFor();
  daemon.delete(OTHER);
  await page.locator(".chat-call-view").waitFor({ state: "detached" });
  assert.equal(await chat.evaluate((element) => element.inert), false);
  await chat.getByText("And answered there.").waitFor({ state: "detached" });
  await says("Nine o'clock from Kennacraig");

  // The next message can be written while the last one is on its way. A refusal keeps both.
  const draft = (text) =>
    page.waitForFunction(
      (want) => document.querySelector("#task-form textarea").value === want,
      text,
    );
  const holdAnswers = () =>
    page.evaluate(() => {
      window.qaCall.slowAnswer = new Promise((resolve) => (window.qaCall.answer = resolve));
    });
  const answer = () => page.evaluate(() => window.qaCall.answer());
  await holdAnswers();
  await input.fill("Is there a café on board?");
  await input.press("Control+Enter");
  await draft("");
  await input.fill("And a shop");
  await page.locator("#waiting-messages").getByText("Is there a café on board?").waitFor();
  await answer();
  await chat.getByText("Is there a café on board?").waitFor();
  await draft("And a shop");
  await holdAnswers();
  await set({ refuses: "A very long story" });
  await input.fill("A very long story");
  await input.press("Control+Enter");
  await input.fill("And a shop");
  await answer();
  await draft("A very long story\n\nAnd a shop");
  await page.getByText("This message is too long.").waitFor();
  // A computer says it in the chat.
  const dismiss = page.locator("#dismiss-result");
  if (await dismiss.isVisible()) await dismiss.click();
  await input.fill("");

  // The answer to a message is lost, the app is closed, and the conversation goes on elsewhere and
  // then in another leg. The message is not worked on twice.
  const once = "Book two seats on the bus";
  const worked = () =>
    Array.from(served.commands.values(), (command) => JSON.parse(command)).filter(
      ({ payload }) => payload.instruction === once,
    );
  await set({ losesAnswers: true });
  await input.fill(once);
  await input.press("Control+Enter");
  await page.locator("#waiting-messages").getByText(once).waitFor();
  assert.equal(worked().length, 1);
  const [{ taskId }] = worked();
  daemon.add(OWN, "AssistantTurnFinal", { turnId: taskId, text: "Both are booked." }, { taskId });
  daemon.add(OWN, "TaskCompleted", {}, { taskId });
  daemon.device({ sessionId: NEXT, ...own });
  daemon.leg = { sessionId: NEXT };
  for (let bus = 1; bus <= 60; bus++) daemon.ask(NEXT, `When does bus ${bus} go?`, "At noon.");
  await page.reload();
  await says("When does bus 60 go?");
  const legs = async () => (await connects()).map(({ sessionId }) => sessionId);
  await page.waitForFunction(() => window.qaCall.connects.length === 3);
  assert.deepEqual(await legs(), [NEXT, OWN, NEXT]);
  assert.deepEqual(
    (await connects()).map(({ visit }) => visit),
    [undefined, true, undefined],
  );
  await page.locator("#waiting-messages").getByText(once).waitFor({ state: "detached" });
  assert.equal(worked().length, 1);

  // What the reader sees stays where it is when the app comes back to many long messages.
  const long = (from, to) => {
    for (let part = from; part <= to; part++)
      daemon.ask(
        "tablet",
        `Part ${part}?`,
        `Part ${part}. ${"The road follows the shore. ".repeat(90)}`,
      );
  };
  long(1, 45);
  await page.reload();
  await says("Part 45.");
  await page.waitForFunction(() => window.qaCall.connects.length > 0);
  const placeOf = (id) =>
    chat.evaluate((element, wanted) => {
      const { top } = element.getBoundingClientRect();
      const rows = Array.from(element.querySelectorAll("[data-row-id]"));
      const row = wanted
        ? rows.find(({ dataset }) => dataset.rowId === wanted)
        : rows.find((candidate) => candidate.getBoundingClientRect().bottom > top);
      return row && { id: row.dataset.rowId, top: row.getBoundingClientRect().top - top };
    }, id);
  await chat.evaluate((element) => {
    element.scrollTop -= 1.5 * element.clientHeight;
  });
  await page.locator("#jump-latest").waitFor();
  await page.waitForTimeout(300);
  const seen = await placeOf();
  await page.evaluate(() => window.qaCall.background());
  long(46, 90);
  await page.evaluate(() => window.qaCall.foreground());
  await page.waitForFunction(() => window.qaCall.connects.length > 1);
  await page.waitForTimeout(500);
  const now = await placeOf(seen.id);
  assert(
    now && Math.abs(now.top - seen.top) < 3,
    `The reader stays: ${JSON.stringify([seen, now])}`,
  );
  await page.locator("#jump-latest").click();
  await says("Part 90.");

  await openHistory(page);
  await shot("history");
}

/**
 * The device is removed, once with a request that is refused and once with its connection. It
 * keeps nothing, neither what waits nor what was typed, and shows only how to pair it again.
 */
export async function proveRemoval(page, look) {
  const input = page.locator("#task-form textarea");
  const chat = page.locator(".chat-timeline").first();
  await page
    .getByRole("button", { name: /^(?:Back|Call)$/ })
    .first()
    .click();
  const isForgotten = async () => {
    // Android starts the page again, and with it goes what it said.
    if (look.name === "phone") await page.waitForFunction(() => !window.isStillPaired);
    else await page.getByText("was removed from Overseer").waitFor();
    await page.locator("#scan").waitFor();
    for (const hidden of [input, page.locator(".history-panel"), page.locator("#search-chat")])
      await hidden.waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), "");
    // The rows go with the next drawing, and do not come back.
    const gone = page.getByText(/Private and|The road follows/u);
    await gone.first().waitFor({ state: "detached" });
    const stored = await page.evaluate(async () => {
      const databases = await new Promise((resolve, reject) => {
        const open = indexedDB.open("overseer-unsent", 1);
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const all = open.result.transaction("unsent").objectStore("unsent").getAll();
          all.addEventListener("error", () => reject(all.error));
          all.addEventListener("success", () => resolve(all.result));
        });
      });
      return JSON.stringify([{ ...localStorage }, databases]);
    });
    assert(!stored.includes("Private and"), "Nothing private is stored");
    await page.waitForTimeout(500);
    assert.equal(await gone.count(), 0);
  };
  const writePrivately = async () => {
    await page.evaluate(() => {
      window.isStillPaired = true;
      window.qaCall.drop();
    });
    await input.fill("Private and waiting");
    await input.press("Control+Enter");
    await page.locator("#waiting-messages").getByText("Private and waiting").waitFor();
    await input.fill("Private and typed");
  };
  await writePrivately();
  await openHistory(page);
  await page.evaluate(() => {
    Object.assign(window.qaCall, { offline: false, revoked: true });
    window.qaCall.background();
    window.qaCall.foreground();
  });
  await isForgotten();
  await inBothModes(page, look)("removed");
  await page.reload();
  await page.locator("#scan").waitFor();

  await page.locator("#scan").click();
  await chat.getByText("Part 90.").last().waitFor();
  assert.equal(await input.inputValue(), "");
  await writePrivately();
  await page.evaluate(() => window.qaCall.revoke());
  await isForgotten();
  // Without its credential gone, a restart without a connection does not bring it back either.
  await page.evaluate(() => {
    localStorage.removeItem("qa-unenrolled");
    localStorage.setItem("qa-offline", "1");
  });
  await page.reload();
  await page.locator("#scan").waitFor();
  assert(!(await input.isVisible()));
}
