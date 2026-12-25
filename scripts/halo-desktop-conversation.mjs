// The desktop app's side of the one conversation: a stand-in for its bridge, and what only a
// computer does.
import assert from "node:assert/strict";
import { MAC, OWN, PHONE, sampleConversation } from "./halo-one-conversation.mjs";

/**
 * Runs in the page. The conversation comes from `serveConversation`. Everything the page asks for
 * beyond these records is unavailable, as when the service is offline.
 */
export function installDesktop(data) {
  const available = {
    "settings.capabilities": data.getSettingsCapabilities,
    "settings.defaults": data.getDefaultSettings,
    "settings.phoneLine": data.getPhoneLineSettings,
    "history.page": data.getSessionCatalogPage,
    "history.status": data.getSessionCatalogStatus,
  };
  const listeners = {};
  let epoch = 0;
  let isUp = false;
  let connected;
  const [{ persona }] = data.getSessionCatalogPage.sessions;
  const away = { available: false, reason: "Overseer is unreachable." };
  const qa = (window.qaCall = {
    sent: [],
    connects: [],
    offline: false,
    /** What the phone inbox has from now on. */
    setInbox(snapshot) {
      qa.inbox = snapshot;
      qa.receive({ type: "phone_inbox.changed" });
    },
    /** The connection ends, and no other one opens before `restore`. */
    drop(code) {
      qa.offline = code === undefined;
      isUp = false;
      listeners["control.onStatus"](JSON.stringify({ connected: false, code }));
    },
    restore() {
      qa.offline = false;
      window.dispatchEvent(new Event("focus"));
    },
    openAlert: (target) => listeners["alerts.onOpen"](target),
    /** The computer sleeps, and wakes up again. */
    background: () => qa.drop(),
    foreground: () => qa.restore(),
    receive: (message) => listeners["control.onMessage"](JSON.stringify(message)),
    /** Something of this computer's own leg, which the daemon numbers and keeps. */
    async event(type, payload, extra) {
      const event = await window.addToConversation(connected, type, payload, extra);
      if (isUp && !qa.losesAnswers)
        qa.receive({ type: "event", event: { ...event, connectionEpoch: epoch } });
    },
  });
  const read = async (kind, request) => {
    if (qa.offline) return away;
    if (qa.outdated) return { available: false, reason: "Not found", status: 404 };
    const { code, answer } = await window.readConversation(kind, request);
    if (code)
      return { available: false, reason: "Refused", status: Number(code.replace("HTTP_", "")) };
    return { available: true, body: answer };
  };
  const answers = {
    "app.version": () => "1.2.3",
    "service.health": () => ({ online: !qa.offline }),
    "updates.reportIdleState": (state) => void (qa.idle = state),
    "appearance.set": (value) => void (window.chosenAppearance = value),
    "conversation.page": (request) => read("page", request),
    "conversation.updates": (after) => read("updates", after),
    "control.disconnect": () => void (isUp = false),
    async "control.connect"({ sessionId, provider, mode, afterSequence }) {
      if (qa.offline) return away;
      qa.connects.push({ sessionId, mode, afterSequence });
      if (qa.callElsewhere) {
        const message = "Another computer is in a call";
        qa.receive({ type: "error", error: { code: "call_elsewhere", message } });
        return { available: true };
      }
      isUp = true;
      connected = sessionId;
      qa.receive({
        type: "session",
        sessionId,
        provider,
        connectionEpoch: ++epoch,
        recipientId: "desktop",
        owner: "desktop",
        threadGeneration: 1,
        contextEpoch: 1,
        persona,
        livePersona: { provider: "openai", voice: "marin" },
      });
      await qa.event("SessionReady", { owner: "desktop", resumed: true });
      return { available: true };
    },
    async "control.send"(message) {
      if (!isUp) return { sent: false, code: "disconnected", reason: "The connection is gone." };
      qa.sent.push(message);
      const command = message.command ?? message;
      if (command.type !== "TaskSteer") return { sent: true };
      const { taskId, payload } = command;
      const taken =
        payload.instruction === qa.refuses
          ? { error: { message: "This message is too long." } }
          : await window.takeCommand(command, connected, Boolean(message.command));
      await qa.slowAnswer;
      if (taken.error) return { sent: false, code: "invalid_message", reason: taken.error.message };
      if (!taken.duplicate) {
        const submission = { text: payload.instruction, attachments: [] };
        await qa.event("TaskAccepted", { title: payload.instruction, submission }, { taskId });
      }
      // The app is closed before the bridge gives up.
      if (qa.losesAnswers) await new Promise(() => {});
      return { sent: true, duplicate: taken.duplicate };
    },
  };
  const bridge = (path) =>
    new Proxy(() => {}, {
      get: (_target, key) =>
        typeof key === "symbol" || key === "then" ? undefined : bridge([...path, key]),
      apply(_target, _self, [value]) {
        const name = path.join(".");
        if (answers[name]) return Promise.resolve(answers[name](value));
        if (/^on[A-Z]/.test(path.at(-1))) {
          listeners[name] = value;
          return () => {};
        }
        const body = name === "phoneInbox.getSnapshot" ? qa.inbox : available[name];
        return Promise.resolve(
          body
            ? { available: true, body: structuredClone(body) }
            : { available: false, reason: "Unavailable in this check" },
        );
      },
    });
  window.overseer = bridge([]);
}

/** Another computer takes the conversation over, and this one goes on when it is used again. */
export async function proveTakeover(page, { served, theme, picture }) {
  const daemon = sampleConversation(MAC, PHONE);
  daemon.ask(OWN, "Ask the harbour office about bikes", undefined);
  served.serve(daemon);
  await page.reload();
  await page.locator('#connection-status[data-online="true"]').waitFor({ state: "attached" });
  // An update waits for the requests that are still open, also those from before a restart.
  await page.waitForFunction(() => window.qaCall.idle?.busyReason === "operator-task");
  const chat = page.locator(".chat-timeline").first();
  const connects = () => page.evaluate(() => window.qaCall.connects.length);
  const notice = chat.getByText("Your other computer has the conversation now.");
  const before = await connects();
  await page.evaluate(() => window.qaCall.drop(4009));
  await notice.waitFor();
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`taken-over-${mode}`);
  }

  // What is said there arrives here, also after a restart, and nothing takes the conversation back.
  daemon.add(OWN, "UserTurnFinal", { turnId: "there", text: "Typed on the other computer" });
  await chat.getByText("Typed on the other computer").waitFor({ timeout: 20_000 });
  assert.equal(await connects(), before, "It leaves the other computer alone");
  assert(await notice.isVisible());

  await page.locator("#task-form textarea").click();
  await notice.waitFor({ state: "detached" });
  await page.waitForFunction((count) => window.qaCall.connects.length > count, before);
}

const inHours = (hours) => new Date(Date.now() + hours * 60 * 60_000).toISOString();

/** A notification of a job goes to its place in the chat, however far back that is. */
export async function proveJobOpensInChat(page, { served, picture }) {
  const day = 3;
  const asked = (await served.daemon.updates("1:0")).events.find(
    ({ payload }) => payload.title === `When is low water on day ${day}?`,
  );
  const job = {
    itemId: "tide",
    kind: "job_result",
    priority: "normal",
    state: "unread",
    sessionId: asked.sessionId,
    title: "The tide table is ready",
    summary: "Low water is at ten past four.",
    lockScreenSummary: "A job is done",
    job: { status: "finished", eventSequence: asked.sequence + 1 },
    actions: [],
    deepLink: "overseer://phone-inbox/tide",
    createdAt: asked.createdAt,
    updatedAt: asked.createdAt,
    expiresAt: inHours(10),
    dedupeKey: "tide",
  };
  await page.reload();
  await page.locator(".chat-timeline").first().getByText("Nine o'clock").last().waitFor();
  assert.equal(await page.getByText(`on day ${day} is at`).count(), 0, "It is not loaded yet");
  await page.waitForFunction(() => window.qaCall.idle?.idle === true);
  await page.evaluate((snapshot) => window.qaCall.setInbox(snapshot), {
    items: [job],
    pendingDecisions: [],
    unreadCount: 1,
    updatedAt: inHours(0),
    recordCalls: false,
  });
  await page.evaluate(() => window.qaCall.openAlert({ itemId: "tide" }));
  await page.getByRole("button", { name: "Show in conversation" }).click();
  const answer = page.getByText(`Low water on day ${day} is at`);
  await answer.waitFor();
  await page.waitForFunction((text) => {
    const row = Array.from(document.querySelectorAll(".chat-timeline [data-row-id]")).find(
      (element) => element.textContent.includes(text),
    );
    const { top, bottom } = row.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  }, `Low water on day ${day} is at`);
  await picture("job-in-chat");
  await page.evaluate(() => window.qaCall.setInbox(null));
}

/** While another computer is in a call, this one waits with what is written, and then goes on. */
export async function proveCallElsewhere(page, { served, theme, picture }) {
  const { daemon } = served;
  const chat = page.locator(".chat-timeline").first();
  const notice = chat.getByText("Your other computer is in a call.");
  const call = {
    callId: "there",
    legs: ["there-1"],
    startedAt: inHours(-0.1),
    endedAt: null,
    brief: { state: "none" },
  };
  await page.locator("#jump-latest").click();
  await page.evaluate(() => {
    window.qaCall.callElsewhere = true;
    window.qaCall.drop(4009);
  });
  daemon.call(OWN, call);
  await page.locator("#task-form textarea").click();
  await notice.waitFor();
  await page.locator("#task-form textarea").fill("Is the late ferry full?");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Cancel" }).waitFor();
  assert(await notice.isVisible());
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`call-elsewhere-${mode}`);
  }

  // The end of the call is what brings this one back.
  await page.evaluate(() => (window.qaCall.callElsewhere = false));
  daemon.call(OWN, { ...call, endedAt: inHours(0), brief: { state: "missing" } });
  await notice.waitFor({ state: "detached", timeout: 35_000 });
  await page.waitForFunction(() =>
    window.qaCall.sent.some(({ payload }) => payload?.instruction === "Is the late ferry full?"),
  );
}
