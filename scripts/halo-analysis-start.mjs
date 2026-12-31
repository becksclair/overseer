// Drives the built iPad client through calls on a stand-in bridge, starting from the idle Analysis button.
import assert from "node:assert/strict";

/** Runs in the page after `installBridge`. Tests steer it through `window.qaCall`. */
export function installCalls(catalogItem) {
  const listeners = [];
  const emit = (plugin, event, data) => {
    for (const item of listeners)
      if (item.plugin === plugin && item.event === event) item.callback(structuredClone(data));
  };
  /** Tests can make the storage of the page fail. */
  const keep = localStorage.setItem.bind(localStorage);
  let epoch = 0;
  const qa = (window.qaCall = {
    microphone: "granted",
    catalogItem,
    refuseAnalysis: false,
    requests: [],
    calls: 0,
    hold: undefined,
    background: () => emit("SecureCredential", "foregroundLost", {}),
    foreground: () => emit("SecureCredential", "foregroundReady", { resuming: true }),
    connects: [],
    uploads: [],
    /** The enrolment of each request to take the connection down. */
    disconnects: [],
    sent: [],
    receive: (message) => control(message),
    /** The network goes, and the native side finds it again. */
    drop() {
      qa.offline = true;
      const { sessionId, provider } = session;
      emit("SecureCredential", "controlStatus", { state: "reconnecting", sessionId, provider });
    },
    restore() {
      qa.offline = false;
      open();
    },
    /** What the phone inbox has from now on. `null` ends this device's access to it. */
    setInbox(snapshot) {
      qa.inbox = snapshot;
      control({ type: "phone_inbox.changed" });
    },
    /** The connection cannot come back, for example because its leg is gone. */
    refuseConnection: () =>
      emit("SecureCredential", "controlStatus", { state: "closed", code: 1008, terminal: true }),
    /** The computer took the enrolment of this device back. */
    revoke() {
      qa.revoked = true;
      emit("SecureCredential", "controlStatus", { state: "closed", code: 4003, terminal: true });
    },
    dropMedia: () => emit("NativeOpenAiMedia", "state", { id: qa.peer, state: "failed" }),
  });
  const control = (message) =>
    emit("SecureCredential", "controlMessage", { message: JSON.stringify(message) });
  let session;
  /** Something of this device's own leg, which the daemon numbers and keeps. */
  const event = async (type, payload, extra) => {
    const added = await window.addToConversation(session.sessionId, type, payload, extra);
    if (!qa.losesAnswers) control({ type: "event", event: { ...added, connectionEpoch: epoch } });
  };
  qa.event = event;
  /** What the daemon answers, or the code of its refusal. */
  const read = async (kind, request) => {
    reach();
    const { holdRead } = qa;
    if (holdRead) {
      qa.holdRead = undefined;
      await holdRead;
      throw Object.assign(new Error("Unauthorized"), { code: "HTTP_401" });
    }
    if (kind === "updates" && qa.refusesUpdates)
      throw Object.assign(new Error("Gone"), { code: "HTTP_409" });
    if (qa.outdated) throw Object.assign(new Error("Not found"), { code: "HTTP_404" });
    const { code, answer } = await window.readConversation(kind, request);
    await qa.slowRead?.(kind, request);
    if (code) throw Object.assign(new Error("Refused"), { code });
    return answer;
  };
  const reach = () => {
    if (qa.offline) throw Object.assign(new Error("Overseer is unreachable."), { code: "OFFLINE" });
    if (qa.revoked) throw Object.assign(new Error("Unauthorized"), { code: "HTTP_403" });
  };
  const open = () => {
    session = { ...session, connectionEpoch: ++epoch };
    control(session);
    return event("SessionReady", { owner: "android", resumed: true });
  };
  const native = {
    async status(options) {
      const status = await fixed("SecureCredential", "status", options);
      if (localStorage.getItem("qa-unenrolled")) return { enrolled: false };
      return { ...status, deviceId: localStorage.getItem("qa-device") ?? status.deviceId };
    },
    scanEnrollment() {
      localStorage.removeItem("qa-unenrolled");
      keep("qa-device", "device-" + Date.now());
      qa.revoked = false;
      return {};
    },
    /** The health of the service, which the app asks for without the native side. */
    get(options) {
      reach();
      return fixed("CapacitorHttp", "get", options);
    },
    getConversationPage: (request) => read("page", request),
    getConversationUpdates: ({ after }) => read("updates", after),
    checkPermissions: () => ({ microphone: qa.microphone }),
    requestPermissions: () => ({ microphone: qa.microphone }),
    async connectControl({ sessionId, provider, mode, afterSequence, visit }) {
      reach();
      qa.connects.push({ sessionId, mode, afterSequence, ...(visit && { visit }) });
      if (qa.goneLeg === sessionId) {
        control({ type: "error", error: { code: "invalid_session", message: "It is gone." } });
        return {};
      }
      // The daemon goes on with the leg that was connected last, but not with one that was visited.
      if (!visit) await window.followLeg(sessionId);
      session = {
        type: "session",
        sessionId,
        provider,
        recipientId: "android:test",
        owner: "android",
        threadGeneration: 1,
        contextEpoch: 1,
        persona: catalogItem.persona,
        livePersona: { provider: "openai", voice: "marin" },
      };
      await open();
      return {};
    },
    getSessionCatalogItem: ({ sessionId }) => ({ ...qa.catalogItem, sessionId }),
    async disconnectControl() {
      qa.disconnects.push(localStorage.getItem("qa-device"));
      const { holdDisconnect } = qa;
      qa.holdDisconnect = undefined;
      await holdDisconnect;
      return { closed: true };
    },
    prepareChatPhoto({ base64 }) {
      return { preview: base64 };
    },
    async uploadChatAttachment({ filename, connectionEpoch }) {
      qa.uploads.push({ filename, sessionId: session.sessionId, connectionEpoch });
      await qa.holdUpload?.promise;
      return { attachment: { id: `upload-${filename}` } };
    },
    async sendControl({ message }) {
      const request = JSON.parse(message);
      qa.sent.push(request);
      if (request.type === "TaskSteer" || request.type === "client.command.lookup") {
        const command = request.command ?? request;
        const { commandId, taskId, payload } = command;
        const taken =
          payload.instruction === qa.refuses
            ? { error: { message: "This message is too long." } }
            : await window.takeCommand(command, session.sessionId, Boolean(request.command));
        await qa.slowAnswer;
        if (taken.error) {
          control({ type: "error", commandId, error: { code: "invalid_message", ...taken.error } });
          return { sent: true };
        }
        if (!taken.duplicate) {
          const submission = { text: payload.instruction, attachments: [] };
          await event("TaskAccepted", { title: payload.instruction, submission }, { taskId });
        }
        if (!qa.losesAnswers) control({ type: "command", commandId, duplicate: taken.duplicate });
      }
      if (request.type === "ApprovalRespond" && qa.refusesAnswers) {
        const { commandId } = request;
        await qa.slowAnswer;
        control({
          type: "error",
          commandId,
          error: { code: "invalid_message", message: qa.refusesAnswers },
        });
      }
      if (request.type === "SessionReset") {
        await qa.holdReset;
        const { commandId } = request;
        control({ type: "command", commandId, outcome: { status: "succeeded" } });
      }
      if (request.type === "phone_inbox.request" && request.action === "get")
        control({
          type: "phone_inbox.response",
          requestId: request.requestId,
          ...(qa.inbox
            ? { ok: true, action: "get", snapshot: qa.inbox }
            : { ok: false, reason: "Not available on this device." }),
        });
      if (request.type === "analysis-mode.set") {
        qa.requests.push(request.active);
        await qa.holdAnalysis;
        const { requestId, active } = request;
        control({
          type: "analysis-mode.result",
          requestId,
          ...(qa.refuseAnalysis
            ? { ok: false, reason: "Private analysis needs recording off." }
            : { ok: true, active }),
        });
        if (qa.failSwap)
          event("VoiceAnalysisModeChanged", { active, swap: "enter", swapGeneration: 1 });
      }
      return { sent: true };
    },
    async createOpenAiCall({ analysisSwap }) {
      if (analysisSwap && qa.failSwap) throw new Error("The voice provider is busy.");
      qa.calls += 1;
      await qa.hold;
      return { answerSdp: "v=0\r\n" };
    },
    endOpenAiCall: () => ({ closed: true }),
    offer({ id }) {
      qa.peer = id;
      return { sdp: "v=0\r\n" };
    },
    answer: ({ id }) =>
      emit("NativeOpenAiMedia", "event", {
        id,
        message: JSON.stringify({ type: "session.started", session: { id: "qa-session" } }),
      }),
    /** Only what the app holds is gone afterwards, whatever the daemon can be told. */
    revoke({ local } = {}) {
      if (!local) reach();
      keep("qa-unenrolled", "1");
      return { revoked: true };
    },
    setAudio: () => ({}),
    send: () => ({}),
    close: () => ({}),
    stats: () => ({ inputLevel: 0, outputLevel: 0 }),
    start: ({ id }) => ({ id, interrupted: false, routes: [], selection: "" }),
    stop: () => ({}),
    removeListener: () => ({}),
    offerNotifications: () => ({}),
    consumePhoneInboxAction: () => ({ target: null }),
  };
  const bridge = window.Capacitor;
  const methods = [
    ...bridge.PluginHeaders[0].methods,
    ...Object.keys(native).map((name) => ({ name, rtype: "promise" })),
  ];
  bridge.PluginHeaders = [
    "SecureCredential",
    "SystemBars",
    "CapacitorHttp",
    "NativeOpenAiMedia",
    "CallAudio",
  ].map((name) => ({ name, methods }));
  const fixed = bridge.nativePromise;
  bridge.nativePromise = async (plugin, method, options) =>
    Object.hasOwn(native, method) ? native[method](options) : fixed(plugin, method, options);
  bridge.nativeCallback = (plugin, method, options, callback) => {
    if (method === "addListener") listeners.push({ plugin, event: options.eventName, callback });
    return String(listeners.length);
  };
}

export async function proveAnalysisStart(page, { shot }) {
  const toggle = page.locator("#analysis-mode-toggle");
  const voice = page.locator("#voice-toggle");
  const message = page.locator("#feedback");
  const set = (values) => page.evaluate((next) => Object.assign(window.qaCall, next), values);
  const state = () =>
    page.evaluate(() => ({
      analysis: document.documentElement.dataset.analysisMode === "true",
      requests: window.qaCall.requests.slice(),
      calls: window.qaCall.calls,
    }));
  const holdCall = () =>
    page.evaluate(() => {
      window.qaCall.hold = new Promise((resolve) => {
        window.qaCall.connect = resolve;
      });
    });
  const connect = () => page.evaluate(() => window.qaCall.connect());
  const idle = () => page.locator("#analysis-mode-toggle[data-idle]:enabled").waitFor();
  const label = (text) => voice.filter({ hasText: text }).waitFor();
  const hangUp = async () => {
    await voice.click();
    await label("Start voice");
    await idle();
  };
  /** An ordinary call after a dropped request must stay ordinary. */
  const ordinaryCall = async (sent) => {
    await voice.click();
    await label("End voice");
    await page.waitForTimeout(150);
    const now = await state();
    assert.equal(now.analysis, false, "An old tap opened Analysis in a later call");
    assert.equal(now.requests.length, sent);
    await hangUp();
  };

  await idle();
  await set({ microphone: "denied" });
  await toggle.tap();
  await message.filter({ hasText: "Allow microphone access" }).waitFor();
  await idle();
  await set({ microphone: "granted" });
  await ordinaryCall(0);

  await set({ offline: true });
  await toggle.tap();
  // The call asks for 15 seconds where it belongs before it gives up.
  await label("Connecting");
  await message.filter({ hasText: "Overseer is out of reach" }).waitFor();
  await idle();
  await set({ offline: false });
  await ordinaryCall(0);

  await holdCall();
  await toggle.tap();
  await label("Connecting");
  await page.evaluate(() => window.qaCall.background());
  await idle();
  await page.evaluate(() => window.qaCall.foreground());
  await connect();
  await ordinaryCall(0);

  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await holdCall();
  const before = (await state()).calls;
  await toggle.tap();
  assert.equal(await toggle.getAttribute("aria-busy"), "true");
  assert(await toggle.isDisabled(), "A second tap while connecting does nothing");
  await label("Connecting");
  assert(await page.locator("#voice").isVisible(), "The call is in view while it connects");
  for (const theme of ["light", "dark"]) {
    await page.getByRole("button", { name: `Switch to ${theme} mode`, exact: true }).tap();
    await shot("analysis-connecting-" + theme);
  }
  assert.equal((await state()).analysis, false);
  await connect();
  await page.locator('html[data-analysis-mode="true"]').waitFor();
  assert.deepEqual((await state()).requests, [true]);
  assert.equal((await state()).calls, before + 1, "One tap starts one call");
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.equal(await toggle.getAttribute("aria-busy"), null);
  for (const theme of ["light", "dark"]) {
    await page.getByRole("button", { name: `Switch to ${theme} mode`, exact: true }).tap();
    await shot("analysis-open-" + theme);
  }
  await toggle.tap();
  await page.locator('html:not([data-analysis-mode="true"])').waitFor();
  assert.deepEqual((await state()).requests, [true, false]);
  await toggle.tap();
  await page.locator('html[data-analysis-mode="true"]').waitFor();
  assert.deepEqual((await state()).requests, [true, false, true], "Analysis still opens in a call");
  await page.locator("#analysis-mode-exit").tap();
  await page.locator('html:not([data-analysis-mode="true"])').waitFor();
  assert(await toggle.evaluate((it) => it === document.activeElement), "The focus stays near");

  // What the owner begins to write before the answer comes arrives whole, spaces included.
  await toggle.tap();
  await page.locator('html[data-analysis-mode="true"]').waitFor();
  await page.evaluate(() => {
    window.qaCall.holdAnalysis = new Promise((resolve) => (window.qaCall.answerAnalysis = resolve));
  });
  await page.locator("#analysis-mode-exit").tap();
  const input = page.locator("#task-form textarea");
  await input.tap();
  await page.keyboard.type("Is the");
  assert.equal((await state()).analysis, true, "The answer is still to come");
  await page.evaluate(() => window.qaCall.answerAnalysis());
  await page.locator('html:not([data-analysis-mode="true"])').waitFor();
  await page.keyboard.type(" late ferry full?");
  assert.equal(await input.inputValue(), "Is the late ferry full?");
  assert.deepEqual((await state()).requests, [true, false, true, false, true, false]);
  await input.fill("");
  await hangUp();
  await ordinaryCall(6);

  await holdCall();
  await voice.click();
  await label("Connecting");
  await toggle.tap();
  await connect();
  await page.locator('html[data-analysis-mode="true"]').waitFor();
  assert.equal((await state()).requests.length, 7, "A tap joins the call that is connecting");
  await hangUp();

  await set({ refuseAnalysis: true });
  await toggle.tap();
  await message.filter({ hasText: "Private analysis needs recording off." }).waitFor();
  assert.equal((await state()).analysis, false);
  await label("End voice");
  assert(await toggle.isEnabled(), "The call stays, and Analysis can be tried again");
  await shot("analysis-refused");
  await hangUp();
  await set({ refuseAnalysis: false });
  await ordinaryCall(8);

  await set({ failSwap: true });
  await toggle.tap();
  await message.filter({ hasText: "The voice provider is busy." }).waitFor();
  await page.locator('html:not([data-analysis-mode="true"])').waitFor();
  await label("End voice");
  await page.locator("#analysis-mode-toggle:not([data-idle]):enabled").waitFor();
  assert(await message.isVisible(), "The recovered call still says why Analysis closed");
  await set({ failSwap: false });
  await hangUp();
  await ordinaryCall(9);
}
