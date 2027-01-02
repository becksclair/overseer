// The desktop app's side of the one conversation: a stand-in for its bridge, and what only a
// computer does.
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";
import { MAC, openHistory, OWN, PHONE, sampleConversation } from "./halo-one-conversation.mjs";

/**
 * Runs in the page. The conversation comes from `serveConversation`. Everything the page asks for
 * beyond these records is unavailable, as when the service is offline.
 */
export function installDesktop(data) {
  const available = {
    "settings.capabilities": data.getSettingsCapabilities,
    "settings.defaults": data.getDefaultSettings,
    "settings.ownWriting": data.getOwnWriting,
    "settings.memoryCheck": data.memoryCheck,
    "settings.learnedSkills": data.getLearnedSkills,
    "settings.phoneLine": data.getPhoneLineSettings,
    "history.status": data.getSessionCatalogStatus,
  };
  const listeners = {};
  let epoch = 0;
  let isUp = false;
  let connected;
  const [{ persona }] = data.getSessionCatalogPage.sessions;
  const away = { available: false, reason: "Overseer is unreachable." };
  // Chromium does not serve the files of the app to an audio worklet. WebKit does, but there a page
  // without its CSP cannot load one from a data URL.
  const { addModule } = AudioWorklet.prototype;
  AudioWorklet.prototype.addModule = async function (url) {
    return addModule.call(this, url).catch(async () => {
      const code = await (await fetch(url)).text();
      return addModule.call(this, `data:text/javascript,${encodeURIComponent(code)}`);
    });
  };
  // WebKit reports a pointer that rests when something changes beneath it. The app runs on Chromium,
  // which reports only what a hand moved, and takes it as a sign that the owner is there.
  let pointer;
  const onlyMoved = (event) => {
    const at = `${event.clientX} ${event.clientY}`;
    if (at === pointer) event.stopImmediatePropagation();
    pointer = at;
  };
  window.addEventListener("pointermove", onlyMoved, { capture: true });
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
    closeToTray: () => listeners["conversation.onCloseToTray"](),
    openAlert: (target) => listeners["alerts.onOpen"](target),
    /** The owner locks the computer, or unlocks it. The window keeps the focus. */
    lock: (isLocked) => listeners["screen.onLockChange"](isLocked),
    /** What the computer says of its owner from now on, also after a reload. */
    setPresence: (presence) => localStorage.setItem("qa-presence", JSON.stringify(presence)),
    /** The computer sleeps, and wakes up again. */
    background: () => qa.drop(),
    foreground: () => qa.restore(),
    receive(message) {
      // The daemon tells this only of other legs than the connected one, which sends its own.
      const isTwice =
        message.type === "conversation.event" && message.event.sessionId === connected;
      if (!isUp || !isTwice) listeners["control.onMessage"](JSON.stringify(message));
    },
    /** The owner picks a file, which is uploaded on the connection of now. */
    attach: (filename, uploadId = filename) =>
      listeners["attachments.onUpdate"]({ ...upload(filename), uploadId }),
    /** Files that are no longer on the computer. */
    gone: [],
    /** Files that were asked for again, for another connection. */
    uploads: [],
    hangUps: [],
    /** What the history section lists. */
    parts: data.getSessionCatalogPage.sessions,
    /** Something of this computer's own leg, which the daemon numbers and keeps. */
    async event(type, payload, extra, more) {
      const event = await window.addToConversation(connected, type, payload, extra);
      if (isUp && !qa.losesAnswers)
        qa.receive({ type: "event", event: { ...event, connectionEpoch: epoch }, ...more });
    },
  });
  const upload = (filename) =>
    qa.gone.includes(filename)
      ? { uploadId: filename, filename, state: "missing" }
      : {
          uploadId: filename,
          sessionId: connected,
          connectionEpoch: epoch,
          filename,
          sizeBytes: 9,
          state: "ready",
          attachment: { id: `${filename} for ${epoch}` },
        };
  const read = async (kind, request) => {
    if (qa.offline) return away;
    if (qa.outdated) return { available: false, reason: "Not found", status: 404 };
    if (qa.refusesReads === "all" || (qa.refusesReads && request.limit !== 1))
      return { available: false, reason: "Broken", status: 500 };
    const { code, answer } = await window.readConversation(kind, request);
    if (code)
      return { available: false, reason: "Refused", status: Number(code.replace("HTTP_", "")) };
    return { available: true, body: answer };
  };
  const answers = {
    "app.version": () => "1.2.3",
    "service.health": () => ({ online: !qa.offline }),
    "service.address": () => localStorage.getItem("qa-overseer") ?? "home",
    "screen.presence": () =>
      JSON.parse(localStorage.getItem("qa-presence")) ?? {
        idleSeconds: 0,
        isLocked: false,
        uptimeSeconds: 3_600,
      },
    "attachments.remove": () => ({ available: true }),
    async "attachments.upload"(filename) {
      qa.uploads.push(filename);
      await qa.slowUpload;
      return upload(filename);
    },
    "voice.microphoneAccess": () => qa.micAccess?.promise ?? { granted: true, synthetic: true },
    "conversation.transcribeDictation": () => qa.transcript.promise,
    async createCall(sdp) {
      const provider = (qa.provider = new RTCPeerConnection());
      await provider.setRemoteDescription({ type: "offer", sdp });
      await provider.setLocalDescription(await provider.createAnswer());
      return { available: true, answerSdp: provider.localDescription.sdp };
    },
    endCall: (target) => {
      qa.hangUps.push(target);
      return { available: true, body: { closed: true } };
    },
    "updates.reportIdleState": (state) => void (qa.idle = state),
    "appearance.set": (value) => void (window.chosenAppearance = value),
    "history.page": () => ({
      available: true,
      body: { ...data.getSessionCatalogPage, sessions: qa.parts },
    }),
    objectives: async (request) => ({
      available: true,
      body: await window.qaObjectives?.(request),
    }),
    "conversation.page": (request) => read("page", request),
    "conversation.updates": (after) => read("updates", after),
    async "conversation.readAloud"(request) {
      const { chunk, status } = await window.answerReading(request);
      return chunk ? { available: true, body: chunk } : { available: false, reason: "", status };
    },
    "control.disconnect": () => void (isUp = false),
    async "control.connect"({ sessionId, provider, mode, afterSequence, visit }) {
      if (qa.offline) return away;
      qa.connects.push({ sessionId, mode, afterSequence, ...(visit && { visit }) });
      if (qa.refusesConnections) return away;
      if (qa.callElsewhere) {
        const message = "Another computer is in a call";
        qa.receive({ type: "error", error: { code: "call_elsewhere", message } });
        return { available: true };
      }
      isUp = true;
      connected = sessionId;
      // The daemon goes on with the leg that was connected last, but not with one that was visited.
      if (!visit) await window.followLeg(sessionId);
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
      const pendingPrompt = await window.openPrompt(sessionId);
      await qa.event("SessionReady", { owner: "desktop", resumed: true }, undefined, {
        pendingPrompt,
      });
      return { available: true };
    },
    async "control.send"(message) {
      if (!isUp) return { sent: false, code: "disconnected", reason: "The connection is gone." };
      qa.sent.push(message);
      const command = message.command ?? message;
      if (message.type === "SessionReset") qa.resetIn = connected;
      if (command.type === "TaskCancel" && (await qa.slowReceipt) === "lost")
        return { sent: false, uncertain: true, reason: "Nobody answered." };
      if (command.type === "ApprovalRespond" && qa.refusesAnswers) {
        await qa.slowAnswer;
        return { sent: false, code: "invalid_message", reason: qa.refusesAnswers };
      }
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

async function startDictation(page) {
  await page.evaluate(() => {
    const qa = window.qaCall;
    qa.micAccess = Promise.withResolvers();
    qa.transcript = Promise.withResolvers();
    // Closing before the first sample would test an empty take.
    qa.hasAudio = false;
    window.MediaRecorder = class extends MediaRecorder {
      start(interval) {
        this.addEventListener("dataavailable", ({ data }) => {
          if (data.size) qa.hasAudio = true;
        });
        super.start(interval);
      }
    };
  });
  await page.getByRole("button", { name: "Dictate", exact: true }).click();
}

async function grantMicrophone(page) {
  await page.evaluate(() => window.qaCall.micAccess.resolve({ granted: true, synthetic: true }));
  await page.locator(".dictate[data-recording]").waitFor();
  await page.waitForFunction(() => window.qaCall.hasAudio);
}

export async function proveDictationUpdate(page) {
  await page.waitForFunction(() => window.qaCall.idle?.idle);
  const busy = async () =>
    assert.deepEqual(await page.evaluate(() => window.qaCall.idle), {
      idle: false,
      panelOpen: false,
      busyReason: "dictation",
    });
  await startDictation(page);
  await busy();
  await grantMicrophone(page);
  await busy();
  await page.getByRole("button", { name: "Stop dictation" }).click();
  await page.locator(".dictation").getByText("Transcribing…").waitFor();
  await busy();
  await page.evaluate(() => window.qaCall.transcript.resolve({ available: false }));
  await page.locator(".dictation .retry").waitFor();
  assert.equal(await page.evaluate(() => window.qaCall.idle.idle), true);
}

export async function proveDictationClose(page) {
  await startDictation(page);
  await grantMicrophone(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(await page.evaluate(() => window.overseerSyntheticMic.stream.active), true);
  await page.evaluate(() => {
    window.qaCall.closeToTray();
    window.qaCall.transcript.resolve({ available: true, body: { text: "Ciao" } });
  });
  await page.getByText("Recording stopped", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.overseerSyntheticMic.stream.active), false);
  assert.equal(await page.locator("#task-form textarea").inputValue(), "Ciao");
  assert.deepEqual(
    await page.evaluate(() => window.qaCall.sent.filter((m) => m.type === "TaskSteer")),
    [],
  );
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
  await chat.getByText("Typed on the other computer").waitFor();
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
  await notice.waitFor({ state: "detached" });
  await page.waitForFunction(() =>
    window.qaCall.sent.some(({ payload }) => payload?.instruction === "Is the late ferry full?"),
  );
}

const connects = (page) => page.evaluate(() => window.qaCall.connects);
const connectsIn = (page, count) =>
  page.waitForFunction((wanted) => window.qaCall.connects.length >= wanted, count);

const isAtEnd = () => {
  const { scrollHeight, scrollTop, clientHeight } = document.querySelector("#timeline");
  return scrollHeight - scrollTop - clientHeight < 2;
};
/** The chat ends above the composer and still shows its newest message. */
const endsAbove = () => {
  const timeline = document.querySelector("#timeline");
  const { bottom } = timeline.getBoundingClientRect();
  const { top } = document.querySelector(".composer").getBoundingClientRect();
  const below = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  return bottom <= top + 1 && bottom > top - 20 && below < 2;
};

/** The daemon names the leg for each call and message, and a break never ends a call. */
export async function proveLegs(page, { served, theme, picture, closeSettings }) {
  const NEW = "with-new-settings";
  const daemon = sampleConversation(MAC, PHONE);
  daemon.device({ sessionId: NEW, ...MAC });
  served.serve(daemon);
  await page.reload();
  await connectsIn(page, 1);
  const chat = page.locator(".chat-timeline").first();
  const last = async () => (await connects(page)).at(-1).sessionId;
  /** Lets the daemon name this leg from now on, as with a new voice. */
  const name = (sessionId) => (daemon.leg = { sessionId });
  const event = (type, payload, taskId = "tide") =>
    page.evaluate((said) => window.qaCall.event(...said), [type, payload, { taskId }]);

  const online = () =>
    page.locator('#connection-status[data-online="true"]').waitFor({ state: "attached" });
  const input = page.locator("#task-form textarea");
  const write = async (text) => {
    await input.fill(text);
    await page.keyboard.press("Enter");
  };
  const isSent = (text) =>
    page.evaluate(
      (wanted) => window.qaCall.sent.some(({ payload }) => payload?.instruction === wanted),
      text,
    );
  const sent = async (text) => {
    const found = await page.waitForFunction(
      (wanted) => window.qaCall.sent.find(({ payload }) => payload?.instruction === wanted),
      text,
    );
    return found.jsonValue();
  };
  const attach = async (filename) => {
    await page.evaluate((picked) => window.qaCall.attach(picked), filename);
    await page.waitForFunction(() => window.qaCall.idle.busyReason === "composer-attachments");
  };

  // An earlier part is reset. The conversation goes on where it was.
  const [item] = await page.evaluate(() => window.qaCall.parts);
  await page.evaluate((part) => (window.qaCall.parts = [part]), { ...item, sessionId: "earlier" });
  await openHistory(page);
  await page.getByText("those from your computers").waitFor();
  await page.locator('[data-opens="reset-earlier"]').click();
  await page.getByRole("group", { name: "Reset" }).getByRole("button", { name: "Reset" }).click();
  await page.getByText("Your assistant starts fresh.").waitFor();
  await connectsIn(page, 3);
  assert.equal(await page.evaluate(() => window.qaCall.resetIn), "earlier");
  const [, visit, back] = await connects(page);
  assert.deepEqual([visit.sessionId, visit.visit], ["earlier", true]);
  assert.deepEqual([back.sessionId, back.visit], [OWN, undefined]);
  await closeSettings();

  // What she still works on holds the leg. After that a message goes to the next.
  await event("TaskAccepted", { title: "Look up the tide" });
  name(NEW);
  await event("TaskCompleted", {});
  await write("Which pier is it?");
  const { sessionId, taskId } = await sent("Which pier is it?");
  assert.equal(sessionId, NEW);
  await chat.getByText("Which pier is it?").waitFor();
  await event("TaskCompleted", {}, taskId);
  assert.equal(await last(), NEW);
  await online();

  // A file goes with its message, also to another leg than the one it was picked in.
  await attach("map.pdf");
  name(OWN);
  await write("Here is the map");
  const map = await sent("Here is the map");
  assert.equal(map.sessionId, OWN);
  assert.deepEqual(map.payload.attachmentIds, ["map.pdf for 5"]);
  await connectsIn(page, 5);
  await event("TaskCompleted", {}, map.taskId);

  // If it is not there any more, the message comes back and says so.
  await attach("plan.pdf");
  await page.evaluate(() => {
    window.qaCall.gone = ["plan.pdf"];
    window.qaCall.drop();
    window.qaCall.restore();
  });
  await connectsIn(page, 6);
  await online();
  await write("Here is the plan");
  await page.locator('.attachment-chip[data-state="missing"]').getByText("plan.pdf").waitFor();
  assert.equal(await input.inputValue(), "Here is the plan");
  assert.equal(await isSent("Here is the plan"), false);
  // However high the composer is, and while a long draft is written.
  await page.waitForFunction(endsAbove);
  await input.fill("Bring\nthe\nplan\nfor\nthe");
  await input.press("End");
  await input.pressSequentially(" pier");
  await page.waitForFunction(endsAbove);
  await input.fill("Here is the plan");
  await page.waitForFunction(endsAbove);
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`file-missing-${mode}`);
  }
  await page.getByRole("button", { name: "Remove plan.pdf" }).click();
  await input.fill("");
  await page.waitForFunction(() => window.qaCall.idle.busyReason !== "composer-attachments");

  // A question that was answered does not open again with an event that comes late.
  await event("TaskAccepted", { title: "Look up the tide" }, "late");
  await event(
    "TaskQuestion",
    {
      questionId: "pier",
      prompt: "Which pier?",
      questions: [{ header: "Pier", question: "Which pier?", options: [], custom: true }],
    },
    "late",
  );
  const question = page.locator('#question[data-visible="true"]');
  await question.waitFor();
  const old = daemon.eventsOf(OWN, 0).findLast(({ type }) => type === "TaskQuestion");
  await event("TaskCompleted", {}, "late");
  await question.waitFor({ state: "detached" });
  await page.evaluate((late) => {
    window.qaCall.questions = 0;
    new MutationObserver(() => {
      if (document.querySelector('#question[data-visible="true"]')) window.qaCall.questions++;
    }).observe(document.querySelector("#question"), { attributes: true });
    window.qaCall.receive({ type: "event", event: late });
  }, old);

  // A request ends while the conversation is read anew. That frees this leg, too.
  await event("TaskAccepted", { title: "Look up the moon" }, "moon");
  name(NEW);
  daemon.add(OWN, "TaskCompleted", {}, { taskId: "moon" });
  daemon.delete("nobody");
  await connectsIn(page, 7);
  assert.equal(await last(), NEW);
  await online();

  // A message needs only the name of the leg. Without that it waits in sight, and then goes there.
  await event("TaskAccepted", { title: "Look up the wind" }, "wind");
  await page.evaluate(() => (window.qaCall.refusesReads = "all but the leg"));
  await event("TaskCompleted", {}, "wind");
  await write("Is it windy?");
  const windy = await sent("Is it windy?");
  assert.equal(windy.sessionId, NEW);
  assert.equal(await page.evaluate(() => window.qaCall.questions), 0);
  await page.evaluate(() => (window.qaCall.refusesReads = "all"));
  name(OWN);
  await event("TaskCompleted", {}, windy.taskId);
  await write("Is it raining?");
  await page.locator("#waiting-messages").getByText("Is it raining?").waitFor();
  assert.equal(await isSent("Is it raining?"), false);
  await page.evaluate(() => (window.qaCall.refusesReads = undefined));
  const rainy = await sent("Is it raining?");
  assert.equal(rainy.sessionId, OWN);
  await event("TaskCompleted", {}, rainy.taskId);

  // The conversation moves on while a message waits for the receipt of a Stop.
  await event("TaskAccepted", { title: "Look up the ice" }, "ice");
  await page.evaluate(() => {
    window.qaCall.slowReceipt = new Promise((resolve) => (window.qaCall.giveReceipt = resolve));
  });
  await page.locator("#cancel-task").click();
  await page.waitForFunction(() => window.qaCall.sent.some(({ type }) => type === "TaskCancel"));
  await write("Is there a later boat?");
  await page.waitForTimeout(500);
  name(NEW);
  daemon.delete("nobody");
  await page.waitForTimeout(500);
  assert.equal(await isSent("Is there a later boat?"), false);
  await page.evaluate(() => window.qaCall.giveReceipt());
  const later = await sent("Is there a later boat?");
  assert.equal(later.sessionId, NEW);
  daemon.add(OWN, "TaskCancelled", { reason: "Cancelled from desktop" }, { taskId: "ice" });
  await event("TaskCompleted", {}, later.taskId);

  // A Stop worked, but its answer was lost. The app goes back to its part to ask, though another one
  // is next by now. That is no way for a side question.
  await event("TaskAccepted", { title: "Look up the fog" }, "fog");
  await page.evaluate(() => (window.qaCall.slowReceipt = Promise.resolve("lost")));
  name(OWN);
  daemon.hasNewSettings = true;
  await page.evaluate(() => (window.qaCall.refusesReads = "all"));
  const before = (await connects(page)).length;
  await page.locator("#cancel-task").click();
  await page.locator('#connection-status[data-online="false"]').waitFor({ state: "attached" });
  await write("/btw Is it foggy there?");
  const dialog = page.getByRole("dialog", { name: "Side question" });
  await dialog.getByText("Thinking…").waitFor();
  daemon.add(NEW, "TaskCancelled", { reason: "Cancelled from desktop" }, { taskId: "fog" });
  await page.evaluate(() => {
    window.qaCall.slowReceipt = undefined;
    window.qaCall.refusesReads = undefined;
  });
  await dialog.getByRole("alert").getByText("Try again in a moment.").waitFor();
  assert.equal((await connects(page))[before].sessionId, NEW);
  assert.equal(await input.inputValue(), "/btw Is it foggy there?");
  daemon.hasNewSettings = false;
  await input.fill("");
  await page.getByRole("button", { name: "Dismiss side question" }).click();

  // What does not go through the outbox asks as well, and the lookup does so before its dialog.
  const aside = page.getByRole("dialog", { name: "Side question" });
  /** Answers the side question, which was asked in this leg. */
  const answer = async (text, leg, reply) => {
    const asked = await page.waitForFunction(
      (wanted) => window.qaCall.sent.find((message) => message.question === wanted),
      text,
    );
    const { requestId, sessionId: askedIn } = await asked.jsonValue();
    assert.equal(askedIn, leg);
    await page.evaluate((result) => window.qaCall.receive(result), {
      type: "btw.result",
      sessionId: leg,
      requestId,
      question: text,
      answer: reply,
      durationMs: 900,
    });
    await aside.getByText(reply).waitFor();
  };
  const followUp = async (text) => {
    await aside.getByLabel("Ask another side question").fill(text);
    await aside.getByRole("button", { name: "Ask", exact: true }).click();
  };
  name(OWN);
  await write("/btw Is it cold there?");
  await answer("Is it cold there?", OWN, "A little.");
  assert.equal(await input.inputValue(), "");
  name(NEW);
  await followUp("And at night?");
  await answer("And at night?", NEW, "Yes, very.");

  // One that waits for its connection stays over a break.
  await page.evaluate(() => (window.qaCall.refusesReads = "all"));
  await followUp("And in autumn?");
  await aside.getByText("Thinking…").waitFor();
  await page.evaluate(() => {
    window.qaCall.drop();
    window.qaCall.restore();
    window.qaCall.refusesReads = undefined;
  });
  await answer("And in autumn?", NEW, "Windy.");

  // One that was cancelled before it went out does not go out later.
  await page.evaluate(() => (window.qaCall.refusesReads = "all"));
  await followUp("And in summer?");
  await aside.getByRole("button", { name: "Cancel" }).click();
  await aside.getByText("Side question cancelled.").waitFor();
  await page.evaluate(() => (window.qaCall.refusesReads = undefined));
  await followUp("And in spring?");
  await answer("And in spring?", NEW, "Less so.");
  const questions = await page.evaluate(() =>
    window.qaCall.sent.filter(({ type }) => type === "btw.ask").map((message) => message.question),
  );
  assert.deepEqual(questions, [
    "Is it cold there?",
    "And at night?",
    "And in autumn?",
    "And in spring?",
  ]);
  await page.getByRole("button", { name: "Dismiss side question" }).click();

  // A side question does not wait for a message whose file takes long. A lookup says at once that
  // it cannot, and opens nothing.
  await attach("timetable.pdf");
  await page.evaluate(() => {
    window.qaCall.slowUpload = new Promise((resolve) => (window.qaCall.endUpload = resolve));
  });
  name(OWN);
  await write("Here is the timetable");
  await page.waitForFunction(() => window.qaCall.uploads.includes("timetable.pdf"));
  await write("/contact");
  await chat.getByText("Send /contact again once she is done. It cannot wait.").waitFor();
  assert.equal(await page.locator("#contact-dialog").isVisible(), false);
  assert.equal(await input.inputValue(), "/contact");
  await write("/btw Is there a bus?");
  await answer("Is there a bus?", OWN, "Every hour.");
  assert.equal(await isSent("Here is the timetable"), false);
  await page.evaluate(() => window.qaCall.endUpload());
  const timetable = await sent("Here is the timetable");
  assert.equal(timetable.sessionId, OWN);
  await event("TaskCompleted", {}, timetable.taskId);
  await page.getByRole("button", { name: "Dismiss side question" }).click();

  for (const [command, leg] of [
    ["drive", NEW],
    ["look", OWN],
    ["contact", NEW],
  ]) {
    name(leg);
    await write(`/${command}`);
    await page.locator(`#${command}-dialog`).waitFor();
    assert.equal(await last(), leg);
    if (command === "contact") break;
    await page.keyboard.press("Escape");
    await page.locator(`#${command}-dialog`).waitFor({ state: "hidden" });
  }
  await page.locator("#contact-prefix").fill("Al");
  await page.locator("#contact-find").click();
  const found = await page.waitForFunction(() =>
    window.qaCall.sent.find(({ payload }) => payload?.contactNamePrefix === "Al"),
  );
  const lookup = await found.jsonValue();
  assert.equal(lookup.sessionId, NEW);
  await event("TaskCompleted", {}, lookup.taskId);
  name(OWN);

  // Only Chromium can make calls here. WebKit loads no audio worklet from the `data:` address of the
  // stand-in and may have no audio output, and the desktop app runs on Chromium only.
  if (page.context().browser().browserType().name() === "webkit") return;

  // A call asks as well, also with a file that was not sent, and keeps its leg over a break.
  await attach("chart.pdf");
  name(NEW);
  const press = () => page.locator("#start-session").evaluate((button) => button.click());

  // A side question that waits while the call begins goes nowhere, and then to the part of the call.
  await page.evaluate(() => (window.qaCall.refusesReads = "all"));
  await write("/btw Is there snow?");
  await aside.getByText("Thinking…").waitFor();
  await press();
  await aside.getByText("A call is starting. Try again in a moment.").waitFor();
  await page.evaluate(() => (window.qaCall.refusesReads = undefined));
  await page.waitForFunction(() => window.qaCall.provider);
  assert.equal(await last(), NEW);
  assert.equal(await input.inputValue(), "/btw Is there snow?");
  await input.press("Enter");
  await answer("Is there snow?", NEW, "Not yet.");
  await page.getByRole("button", { name: "Dismiss side question" }).click();

  await page.locator('.attachment-chip[data-state="ready"]').getByText("chart.pdf").waitFor();
  const calls = (await connects(page)).length;
  name(OWN);
  await page.evaluate(() => window.qaCall.drop());
  await page.getByText("Reconnecting…").waitFor({ state: "attached" });
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`call-break-${mode}`);
  }
  await page.evaluate(() => window.qaCall.restore());
  await connectsIn(page, calls + 1);
  assert.equal(await last(), NEW);
  await page.getByText("Reconnecting…").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.qaCall.hangUps), []);
  await event("AssistantTurnFinal", { turnId: "after", text: "Said after the break" });
  await chat.getByText("Said after the break").waitFor({ state: "attached" });
  await press();
  await page.waitForFunction(() => window.qaCall.hangUps.length === 1);
  const [target] = await page.evaluate(() => window.qaCall.hangUps);
  assert.deepEqual([target.sessionId, target.connectionEpoch], [NEW, calls]);
  assert(target.desktopAttemptId);
}

/**
 * The composer shrinks when a long draft is sent, while the chat lays out its rows anew. That is not
 * the reader going up, whichever comes first, so the chat stays at its end each time. Both come
 * together when the newest rows fill the window about three times, as such short ones do at 760.
 */
export async function proveFollowing(page, { served }) {
  const daemon = sampleConversation(MAC, PHONE);
  for (let day = 1; day <= 80; day++) daemon.ask(OWN, `Day ${day}?`, "Nine.");
  served.serve(daemon);
  // Chromium tells only the page when a change of size has to wait for the next frame.
  await page.addInitScript(() => {
    window.lateSizes = 0;
    window.addEventListener("error", ({ message }) => {
      if (message.startsWith("ResizeObserver loop")) window.lateSizes++;
    });
  });
  await page.reload();
  await connectsIn(page, 1);
  const input = page.locator("#task-form textarea");
  for (let time = 1; time <= 20; time++) {
    await input.fill(`Bring\nthe\nplan\nfor\npier ${time}`);
    await input.press("Enter");
    const found = await page.waitForFunction(
      (end) => window.qaCall.sent.find(({ payload }) => payload?.instruction?.endsWith(end)),
      `pier ${time}`,
    );
    const { taskId } = await found.jsonValue();
    await page.evaluate((id) => window.qaCall.event("TaskCompleted", {}, { taskId: id }), taskId);
    await page.waitForFunction(isAtEnd).catch((cause) => {
      throw new Error(`The chat lost its end with message ${time}`, { cause });
    });
  }
  assert.equal(await page.evaluate(() => window.lateSizes), 0);
}

/** What is written comes back after a restart, and goes to no other Overseer. */
export async function proveUnsent(page, { served }) {
  const input = page.locator("#task-form textarea");
  const holds = (text) =>
    page.waitForFunction(
      (wanted) => document.querySelector("#task-form textarea").value === wanted,
      text,
    );
  const isIdle = (reason) =>
    page.waitForFunction(
      (wanted) => window.qaCall.idle && window.qaCall.idle.busyReason === wanted,
      reason,
    );
  await page.evaluate(() => {
    localStorage.removeItem("overseer.desktop.unsent.home");
    localStorage.setItem("overseer.desktop.draft", "Typed in the earlier version");
  });
  await page.reload();
  await holds("Typed in the earlier version");
  await input.fill("Typed in this one");
  await page.reload();
  await holds("Typed in this one");
  // An update can restart the app, since nothing is lost by that.
  await isIdle(undefined);

  // Files are lost by it. Each one is named until it is there again, also if two have one name.
  const chips = (state) => page.locator(`.attachment-chip[data-state="${state}"]`);
  const has = async (missing, ready) => {
    await page.waitForFunction(
      (wanted) =>
        ["missing", "ready"].every(
          (state, index) =>
            document.querySelectorAll(`.attachment-chip[data-state="${state}"]`).length ===
            wanted[index],
        ),
      [missing, ready],
    );
  };
  await page.evaluate(() => {
    window.qaCall.attach("scan.pdf", "front");
    window.qaCall.attach("scan.pdf", "back");
  });
  await isIdle("composer-attachments");
  await page.reload();
  await has(2, 0);
  await isIdle(undefined);
  await page.evaluate(() => window.qaCall.attach("scan.pdf"));
  await has(1, 1);
  // The other one moves when the first is gone, so a click has to wait for that.
  await chips("missing").getByRole("button").click();
  await has(0, 1);
  await chips("ready").getByRole("button").click();
  await has(0, 0);
  await page.evaluate(() => {
    const { setItem } = Storage.prototype;
    window.fillStorage = (isFull) => {
      Storage.prototype.setItem = isFull
        ? () => {
            throw new DOMException("Full", "QuotaExceededError");
          }
        : setItem;
    };
    window.fillStorage(true);
  });
  await input.fill("Typed without room for it");
  await isIdle("composer-draft");
  await page.evaluate(() => window.fillStorage(false));
  await input.fill("For this Overseer only");
  await isIdle(undefined);

  // The database takes nothing. The draft keeps the message and knows its file again, so both wait
  // also when the window has opened again, and an update of the app waits for them.
  await page.addInitScript(() => {
    if (localStorage.getItem("qa-offline")) window.qaCall.offline = true;
  });
  await page.evaluate(() => window.qaCall.attach("map.txt"));
  await has(0, 1);
  await page.evaluate(() => {
    localStorage.setItem("qa-offline", "1");
    IDBObjectStore.prototype.put = function () {
      const request = this.count();
      this.transaction.abort();
      return request;
    };
    window.qaCall.drop();
  });
  const waiting = page.locator("#waiting-messages").getByText("Kept by the draft");
  await input.fill("Kept by the draft");
  await input.press("Control+Enter");
  await waiting.waitFor();
  await isIdle("composer-attachments");
  await page.reload();
  await waiting.waitFor();
  await holds("");
  await isIdle("composer-attachments");
  await page.evaluate(() => {
    localStorage.removeItem("qa-offline");
    window.qaCall.offline = false;
  });
  await waiting.waitFor({ state: "detached" });
  await page.locator(".chat-timeline").getByText("Kept by the draft").first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.qaCall.uploads), ["map.txt"]);
  await has(0, 0);

  // A question still waits after a restart, whatever she did since.
  const event = (type, payload) =>
    page.evaluate((said) => window.qaCall.event(...said, { taskId: "seat" }), [type, payload]);
  await connectsIn(page, 1);
  await event("TaskAccepted", { title: "Book a seat" });
  await event("TaskQuestion", {
    questionId: "which",
    prompt: "Window or aisle?",
    questions: [{ header: "Seat", question: "Window or aisle?", options: [], custom: true }],
  });
  await event("TaskProgress", { message: "Looking at the seats" });
  await page.reload();
  await page.locator('#question[data-visible="true"]').getByText("Window or aisle?").waitFor();
  await page.waitForFunction(() => window.qaCall.connects.length === 1);
  await event("TaskCompleted", {});
  await page.locator('#question[data-visible="false"]').waitFor({ state: "attached" });

  // Another Overseer gets nothing of it, and all is there again for the first one. That holds also
  // if it has a new address, which only its conversation can tell.
  const home = served.daemon;
  const cabin = createFakeConversation({ leg: { sessionId: "cabin" } });
  cabin.ask("cabin", "Is the sauna warm?", "In an hour.");
  const pointAt = async (overseer, isOffline) => {
    served.serve(overseer === "cabin" ? cabin : home);
    await page.evaluate(
      (values) => {
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
      },
      { "qa-overseer": overseer, "qa-offline": isOffline ? "1" : "" },
    );
    await page.reload();
    if (!isOffline) await page.waitForFunction(() => window.qaCall.connects.length === 1);
  };
  const forHome = page.locator("#waiting-messages").getByText("Waits for the first one");
  await pointAt("home", true);
  await input.fill("Waits for the first one");
  await input.press("Control+Enter");
  await forHome.waitFor();
  await input.fill("Typed for the first one");
  await pointAt("cabin");
  await page.locator(".chat-timeline").getByText("In an hour.").first().waitFor();
  await holds("");
  assert.equal(await forHome.count(), 0);
  await input.fill("Typed for the other one");
  await pointAt("home", true);
  await holds("Typed for the first one");
  await forHome.waitFor();
  await pointAt("home, with a new address");
  await holds("Typed for the first one");
  await forHome.waitFor({ state: "detached" });
  await page.locator(".chat-timeline").getByText("Waits for the first one").first().waitFor();
  await pointAt("cabin");
  await holds("Typed for the other one");
}

/** The service is there but takes no connection. The app tries more and more rarely. */
export async function provePatience(page) {
  await page.clock.install();
  await page.reload();
  await page.waitForFunction(() => window.qaCall.connects.length === 1);
  await page.evaluate(() => {
    window.qaCall.refusesConnections = true;
    window.qaCall.connects.length = 0;
    window.qaCall.drop(1006);
  });
  for (let second = 0; second < 60; second++) {
    await page.clock.runFor(1_000);
    await page.evaluate(() => window.readConversation("page", { limit: 1 }));
  }
  const { length } = await connects(page);
  // At once and after 1, 2, 4, 8, 16 and 30 seconds.
  assert(length >= 3 && length <= 7, `It connects ${length} times in a minute`);

  // Without a word on where a call belongs, there is none.
  await page.evaluate(() => {
    window.qaCall.refusesConnections = false;
    window.qaCall.refusesReads = "all";
  });
  await page.locator("#start-session").evaluate((button) => button.click());
  await page.getByText("Connecting…").first().waitFor({ state: "attached" });
  for (let second = 0; second < 16; second++) await page.clock.runFor(1_000);
  const unreachable = page.getByText("Overseer is out of reach right now.");
  await unreachable.first().waitFor();
  assert.equal(await page.evaluate(() => window.qaCall.provider), undefined);
  assert.deepEqual(
    await page.evaluate(() =>
      window.overseerSyntheticMic.stream.getTracks().map((track) => track.readyState),
    ),
    ["ended"],
    "The microphone is released",
  );

  // A lookup opens no dialog then.
  const said = await unreachable.count();
  await page.locator("#task-form textarea").fill("/contact");
  await page.keyboard.press("Enter");
  for (let second = 0; second < 11; second++) await page.clock.runFor(1_000);
  await unreachable.nth(said).waitFor();
  assert.equal(await page.locator("#contact-dialog").isVisible(), false);

  // A side question says so where it was asked, and stays written.
  await page.locator("#task-form textarea").fill("/btw Is it far?");
  await page.keyboard.press("Enter");
  const aside = page.getByRole("dialog", { name: "Side question" });
  await aside.getByText("Thinking…").waitFor();
  for (let second = 0; second < 11; second++) await page.clock.runFor(1_000);
  await aside.getByText("Overseer is out of reach right now.").waitFor();
  assert.equal(await page.locator("#task-form textarea").inputValue(), "/btw Is it far?");
}

/**
 * The app says that the owner saw a result only if it was in front of them. Otherwise their other
 * devices would stay silent about it. What came meanwhile counts once they are back.
 */
export async function proveSeen(page, { closeSettings }) {
  await page.clock.install();
  await page.reload();
  await connectsIn(page, 1);
  const passes = (ms = 200) => page.clock.runFor(ms);
  const isSeen = async (sequence) => {
    await passes();
    return page.evaluate(
      (wanted) =>
        window.qaCall.sent.some(
          ({ type, payload }) =>
            type === "ClientAck" && payload.seen && payload.throughSequence >= wanted,
        ),
      sequence,
    );
  };
  const arrives = async (text) => {
    const sequence = await page.evaluate(async (said) => {
      let arrived;
      const { receive } = window.qaCall;
      window.qaCall.receive = (message) => {
        arrived = message.event?.sequence ?? arrived;
        receive(message);
      };
      await window.qaCall.event("AssistantTurnFinal", { turnId: said, text: said });
      window.qaCall.receive = receive;
      return arrived;
    }, text);
    const row = page.locator(".chat-timeline").getByText(text.slice(0, 24)).first();
    await row.waitFor({ state: "attached" });
    return sequence;
  };
  await page.mouse.move(300, 300);
  assert(await isSeen(await arrives("In front of the owner")), "What is in view is seen");

  const tell = (type) => page.evaluate((name) => window.dispatchEvent(new Event(name)), type);
  const away = {
    "another app is in front": [() => tell("blur"), () => tell("focus")],
    "Settings covers the chat": [
      () => page.getByRole("button", { name: "Settings", exact: true }).click(),
      closeSettings,
    ],
    "nobody touches the computer": [() => passes(61_000), () => page.mouse.move(310, 310)],
    "the screen is locked": [
      () => page.evaluate(() => window.qaCall.lock(true)),
      () => page.evaluate(() => window.qaCall.lock(false)),
    ],
  };
  for (const [what, [leave, comeBack]] of Object.entries(away)) {
    await leave();
    await passes();
    const sequence = await arrives(`Came while ${what}`);
    assert.equal(await isSeen(sequence), false, `Not seen while ${what}`);
    await comeBack();
    assert(await isSeen(sequence), `Seen after ${what}`);
  }

  // Away from the end of the chat a result is seen once some of it is in view.
  const wheel = async (by) => {
    // Loading older messages scrolls as well, but leaves the distance to the end as it is.
    const scroll = await page.evaluateHandle((distance) => {
      const chat = document.querySelector("#timeline");
      const highest = chat.scrollHeight - chat.clientHeight;
      const toEnd = () => chat.scrollHeight - chat.clientHeight - chat.scrollTop;
      const goal = Math.min(Math.max(toEnd() - distance, 0), highest);
      const arrived = new Promise((resolve) => {
        chat.addEventListener("scroll", function arrive() {
          if (Math.abs(toEnd() - goal) > 1) return;
          chat.removeEventListener("scroll", arrive);
          resolve();
        });
      });
      return { arrived };
    }, by);
    await page.mouse.wheel(0, by);
    await scroll.evaluate(({ arrived }) => arrived);
  };
  await page.locator(".chat-timeline").first().hover();
  await wheel(-900);
  await page.locator("#jump-latest").waitFor();
  const below = await arrives(`Came below what they read. ${"It is a long answer. ".repeat(400)}`);
  assert.equal(await isSeen(below), false, "Not seen by somebody who reads further up");
  await wheel(-100);
  assert.equal(await isSeen(below), false, "Not seen while they go on reading there");
  await wheel(1_300);
  assert(await isSeen(below), "Seen once its beginning is in view");
  assert(await page.locator("#jump-latest").isVisible(), "The end of it is still further down");
  const last = await arrives("Came below its end");
  assert.equal(await isSeen(last), false, "Not seen below the long answer");
  await wheel(100_000);
  assert(await isSeen(last), "Seen at the end of the chat");

  // The app also starts again by itself, as after an update, and its window gets the focus.
  for (const presence of [
    { idleSeconds: 0, isLocked: true, uptimeSeconds: 3_600 },
    { idleSeconds: 600, isLocked: false, uptimeSeconds: 3_600 },
    // Locked just before the app started, which it cannot know.
    { idleSeconds: 30, isLocked: false, uptimeSeconds: 2 },
  ]) {
    const what = JSON.stringify(presence);
    await page.evaluate((now) => window.qaCall.setPresence(now), presence);
    await page.reload();
    await connectsIn(page, 1);
    const sequence = await arrives(`Came with ${what}`);
    await tell("focus");
    assert.equal(await isSeen(sequence), false, `Not seen after a restart with ${what}`);
    await page.mouse.move(320, 320 + presence.idleSeconds / 100);
    assert(await isSeen(sequence), `Seen after input that follows ${what}`);
  }

  // A call needs no hands, but somebody who left the room says nothing for long.
  await page.getByRole("button", { name: "Start voice", exact: true }).click();
  await page.waitForFunction(() => window.qaCall.provider);
  await passes(2 * 60_000);
  assert(await isSeen(await arrives("Came during the call")), "Seen on a call without input");
  await passes(4 * 60_000);
  const later = await arrives("Came to an empty room");
  assert.equal(await isSeen(later), false, "Not seen once nobody has said anything for long");
  await page.evaluate(() =>
    window.qaCall.event("UserTurnFinal", { turnId: "back", text: "I'm back" }),
  );
  assert(await isSeen(later), "Seen once they speak");
}
