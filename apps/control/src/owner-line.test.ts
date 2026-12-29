import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { FIREWORKS_BRAIN_MODEL, FIREWORKS_GLM_MODEL } from "@overseer/operator-contract";
import {
  type OperatorSettings,
  PURCHASE_CARD_TOOL,
  withBrainChoice,
  withChatChoice,
  withOperatorOption,
} from "@overseer/protocol";
import { cardScreen } from "./card-screen-fixture.ts";
import { working } from "./chat-lane-fixture.ts";
import { exchange } from "./main-conversation-fixture.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { task } from "./brain-driver-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import {
  FakePhoneRealtime,
  openCall,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import { PhoneReadings } from "./phone-readings.ts";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { codingLane, startTypedWork, type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const passphrase = "copper maple lantern";
const sessionId = "phone-line-fixture";
const line = {
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};
async function setup({
  unlock = true,
  hangBeforeWork = false,
  gateway,
  extra,
}: {
  unlock?: boolean;
  hangBeforeWork?: boolean;
  gateway?: OpenAiLiveGateway;
  extra?: Parameters<typeof startTypedWork>[0];
} = {}) {
  const calls = new FakePhoneRealtime();
  const work = await startTypedWork(
    (ledger) => ({
      openAiRealtime: gateway ?? calls,
      ...(typeof extra === "function" ? extra(ledger) : extra),
    }),
    { isOn: true },
  );
  const { runtime, ledger } = work;
  enrollPhone(ledger, "pocket");
  const { socket } = await work.owner("chat", "pocket", {
    codingApprovalCards: 1,
    draftCards: 1,
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  const screen = cardScreen(socket, "chat", "android");

  await putPhoneLineSettings(runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    ownerPassphrase: passphrase,
  });
  const phone = await connect(runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    codingApprovalCards: 1,
    draftCards: 1,
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
    ...line,
  });
  onCleanup(() => phone.close());
  await openCall(runtime, sessionId, phone.epoch, line);
  const providerSessionId = "rtc_" + sessionId;
  let time = 0;
  async function say(text: string) {
    const turn = { providerSessionId, role: "user" as const, startMs: (time += 1000) };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources: [] });
    await settledTurn(ledger, sessionId, turn);
    return turn;
  }
  if (unlock) {
    await say(passphrase);
    expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  }
  const hang = async () =>
    expect(
      (await openAiCall(runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
    ).toBe(true);
  const ask = async (instruction: string, steps: Step[], follow = work.follow) => {
    follow(steps);
    const said = [await say(instruction)];
    if (hangBeforeWork) await hang();
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
      said,
      ...(hangBeforeWork && { afterHangUp: true }),
    });
  };
  const finished = () => outcomes(ledger, sessionId).length;
  return {
    work,
    ledger,
    say,
    ask,
    hang,
    finished,
    socket,
    screen,
    phone,
    calls,
    providerSessionId,
  };
}

function resultOf(work: Awaited<ReturnType<typeof startTypedWork>>, tool: string) {
  const index = work.requests.findIndex(({ got }) => got.startsWith(tool + " "));
  expect(index).toBeGreaterThanOrEqual(0);
  const callId = `call_${index + 1}`;
  for (const { text } of work.requests.slice(index + 1)) {
    const result = (
      JSON.parse(text) as { role: string; tool_call_id?: string; content: unknown }[]
    ).find((m) => m.role === "tool" && m.tool_call_id === callId);
    if (result)
      return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  }
  throw new Error(`No result for ${tool}`);
}

test("the verified owner reads shared pointers without adding the phone line to chat", async () => {
  const { work, ledger, ask, finished } = await setup();
  expect(ledger.conversation.has("chat")).toBe(true);
  expect(ledger.conversation.has(sessionId)).toBe(false);
  const { pointerId } = ledger.contextPointers.upsertPointer({
    kind: "episode",
    parentSessionId: "chat",
    refId: "trip",
    title: "Rail tickets",
    summary: "Trip to Violet Harbour",
    state: "completed",
  });
  await ask("What was the harbour called?", [
    ["search_pointers", { query: "Harbour" }],
    ["peek_context", { pointerId }],
  ]);
  await until(() => finished() === 1);
  expect(work.requests[1]!.text).toContain("Violet Harbour");
  expect(JSON.parse(work.requests[2]!.text).at(-1).content).toContain("Violet Harbour");
  ledger.conversation.withhold("chat");
  await ask("Look again.", [["peek_context", { pointerId }]]);
  await until(() => finished() === 2);
  expect(JSON.parse(work.requests.at(-1)!.text).at(-1).content).not.toContain("Violet Harbour");
  expect(ledger.contextPointers.getVisiblePointer(sessionId, pointerId)).toBeUndefined();
  expect(ledger.conversation.has(sessionId)).toBe(false);
});

for (const left of [false, true])
  test(`the verified owner can stop work only while its device belongs to the conversation (left: ${left})`, async () => {
    const { work, ledger, ask, finished, socket } = await setup();
    const release = work.holdWorkers();
    try {
      work.followInChat([write("Check the tide")]);
      socket.send({
        ...task("chat", socket.epoch, "tide", "Check the tide table"),
        source: "android",
      });
      await until(() => work.workers.length === 1);
      if (left) ledger.conversation.leave("chat");
      await ask("Stop checking the tide.", [["stop_other_work", { work_id: "task-tide" }]]);
      await until(() => finished() === 1);
      if (left) {
        expect(resultOf(work, "stop_other_work")).toContain("No such work");
        expect(work.state("tide")).not.toBe("cancelled");
        return;
      }
      const request = work.requests.find(({ got }) => got.startsWith("stop_other_work "));
      expect(request?.text).toContain("Check the tide table");
      expect(request?.text).toContain("task-tide");
      expect(work.state("tide")).toBe("cancelled");
    } finally {
      release();
    }
  });

const order = {
  shop: "Gallery, gallery.example",
  items: [{ name: "Poster", quantity: 1 }],
  total: 12,
  currency: "EUR",
};
for (const decision of ["approve", "deny"] as const)
  test.each(["purchase", "message"] as const)(
    `the owner's app can ${decision} the %s card from the unlocked line`,
    async (kind) => {
      const { work, screen, ask, finished, phone } = await setup();
      await ask(kind === "purchase" ? "Buy the gallery poster." : "Send the directions.", [
        kind === "purchase" ? [PURCHASE_CARD_TOOL, order] : write("Take the ferry"),
      ]);
      await until(() => screen.shown().open.length > 0 || finished() > 0);
      const card = screen.shown().open.at(0);

      expect(card?.sessionId).toBe(sessionId);
      expect(work.notes).toEqual([]);
      expect(phone.messages.filter((m) => m.type === "action.approval" && m.approval)).toEqual([]);
      const reply = screen.approval(card!, decision);
      screen.elsewhere(reply);
      expect(await screen.reply(reply)).toMatchObject({ type: "command" });
      await until(() => finished() === 1);
      expect(work.notes).toEqual(
        kind === "message" && decision === "approve" ? ["send_message Take the ferry"] : [],
      );
      await screen.noneOpen();
      expect(screen.shown().decided).toMatchObject([
        { cardId: card!.cardId, outcome: decision === "approve" ? "approved" : "declined" },
      ]);
    },
  );

test("the app can answer after the line has hung up", async () => {
  const { work, screen, ask, hang, finished, phone } = await setup();
  await ask("Send the directions and check the plan.", [
    write("Take the ferry"),
    ["session_plan_read", {}],
  ]);
  const card = await screen.sees();
  await hang();
  phone.close();
  await until(() => !work.runtime.appConnected(sessionId));
  const reply = screen.approval(card);
  screen.elsewhere(reply);
  expect(await screen.reply(reply)).toMatchObject({ type: "command" });
  await until(() => finished() === 1);
  expect(work.notes).toEqual(["send_message Take the ferry"]);
  expect(resultOf(work, "session_plan_read")).toContain("session-plan");
});

test("an owner who opens their app later gets the pending card", async () => {
  const { work, ask, finished, socket } = await setup();
  socket.close();
  await until(() => !work.runtime.appConnected("chat"));
  await ask("Buy a poster.", [[PURCHASE_CARD_TOOL, order]]);
  await until(() => work.runtime.waitingCards(sessionId).length > 0 || finished() > 0);
  expect(finished()).toBe(0);
  const owner = await work.owner("chat", "pocket", {
    codingApprovalCards: 1,
    draftCards: 1,
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  const back = cardScreen(owner.socket, "chat", "android");
  const card = await back.sees();
  const reply = back.approval(card, "deny");
  back.elsewhere(reply);
  expect(await back.reply(reply)).toMatchObject({ type: "command" });
  await until(() => finished() === 1);
});

for (const ending of [true, false])
  test(`words with the passphrase are kept private and the owner is told (hanging up: ${ending})`, async () => {
    const { work, ledger, phone, calls, providerSessionId } = await setup({ unlock: false });
    const turn = {
      voiceSessionId: sessionId,
      providerSessionId,
      startMs: 1000,
      role: "user" as const,
      text: passphrase + ". Cancel the ferry.",
      sources: [],
    };
    const record = () => work.runtime.recordPhoneTurn(turn);
    if (ending) {
      let saving: Promise<void> | undefined;
      const close = calls.closeCall.bind(calls);
      calls.closeCall = (id) => {
        saving = record();
        close(id);
      };
      expect(
        (await openAiCall(work.runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
      ).toBe(true);
      expect(saving).toBeDefined();
      await saving;
    } else {
      await record();
      expect(work.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
    }
    const notice = ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    expect(notice).toMatchObject([{ summary: expect.stringContaining("again") }]);
    const saved = JSON.stringify([notice, await settledTurn(ledger, sessionId, turn)]);
    expect(saved).not.toContain("maple");
    expect(saved).not.toContain("ferry");
    expect(work.requests).toEqual([]);
  });

test("no request notice for a failed attempt or just the passphrase", async () => {
  const { work, ledger, providerSessionId } = await setup({ unlock: false });
  for (const [idx, text] of ["Please cancel the ferry.", passphrase + "!"].entries())
    await work.runtime.recordPhoneTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      startMs: idx * 1000,
      role: "user",
      text,
      sources: [],
    });
  expect(work.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  expect(ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toEqual([]);
});

async function incoming(extra?: Parameters<typeof startTypedWork>[0]) {
  let receive!: (data: string) => void;
  let created = 0;
  let runtime!: Awaited<ReturnType<typeof startTypedWork>>["runtime"];
  const errors: unknown[] = [];
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: { userTurnGapMs: 1, missedDelegationMs: 1 },
    fetch: async () =>
      Response.json({
        session: { id: created++ ? "rtc_studio" : "rtc_" + sessionId },
        transport: { sdp: "v=0\r\nanswer" },
      }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message" && created === 1) receive = callback;
      },
      send() {},
      close() {},
    }),
    activeTask: (id) => runtime.activeTaskInstruction(id),
    classify: async ({ activeTask }) => (activeTask === undefined ? "delegate" : "steer"),
    isPhoneAuthLocked: (id) => runtime?.sessionAuthState(id) === "owner_locked",
    isExternalPhoneSession: (id) => runtime?.sessionTrustTier(id) === "external_phone",
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    onFunctionCall: (call) => runtime.handleOpenAiFunctionCall(call),
    onError: (error) => errors.push(error),
  });
  const result = await setup({ unlock: false, gateway, extra });
  runtime = result.work.runtime;
  const hear = (delta: string, start_ms = 1000) =>
    receive(
      JSON.stringify({
        type: "session.input_transcript.delta",
        event_id: crypto.randomUUID(),
        delta,
        start_ms,
        end_ms: start_ms + 500,
      }),
    );
  return { ...result, hear, errors };
}

for (const [kind, hangBeforeWork] of [
  ["coding", false],
  ["draft", false],
  ["coding", true],
  ["draft", true],
] as const)
  test(`the owner's app can approve ${kind} work from a call (ended: ${hangBeforeWork})`, async () => {
    const jobs: string[] = [];
    const { ask, phone, screen, finished } = await setup({
      hangBeforeWork,
      extra: (ledger) => ({
        codingWorkers: codingLane(ledger, jobs),
        draftTransport: {
          channel: "Post",
          async send(message) {
            jobs.push(message.body);
            return { status: "sent", messageRef: "post" };
          },
        },
      }),
    });
    const body = "Check the window.";
    await ask("Pass this on.", [
      kind === "coding"
        ? ["delegate_coding", { task: body }]
        : [
            "draft_message",
            { recipient: { name: "Pat", address: "pat@example.test" }, subject: "Hi", body },
          ],
    ]);
    await until(() => screen.shown().open.length > 0 || finished() > 0);
    const card = screen.shown().open[0]!;
    expect(card?.sessionId).toBe(sessionId);
    expect(jobs).toEqual([]);
    expect(
      phone.messages.filter(
        (m) => (m.type === "action.approval" && m.approval) || (m.type === "draft.card" && m.draft),
      ),
    ).toEqual([]);
    const answer =
      card.kind === "draft" && card.card.state === "pending"
        ? screen.respond(
            card,
            "DraftRespond",
            {
              action: "send",
              draftId: card.cardId,
              revision: card.card.revision,
              revisionHash: card.card.revisionHash,
            },
            "send",
          )
        : screen.approval(card);
    screen.elsewhere(answer);
    expect(await screen.reply(answer)).toMatchObject({ type: "command" });
    await until(() => finished() === 1);
    expect(jobs).toEqual([body]);
  });

test("nearby places and weather use the owner's paired phone, and a place can go back to it", async () => {
  const here = { latitude: 35, longitude: 10 },
    there = { latitude: 51, longitude: 7 };
  const fixes: unknown[] = [],
    weather: unknown[] = [];
  const now = Date.now();
  let readings!: PhoneReadings;
  const { work, ledger, ask, finished, phone } = await setup({
    extra: (store) => ({
      phoneReadings: (readings = new PhoneReadings(
        store.database,
        (id) => id === "pocket",
        async () => {
          readings.accept("pocket", {
            kind: "location",
            revision: 2,
            canRefresh: true,
            requested: true,
            reading: { ...here, observedAt: new Date(now).toISOString() },
          });
        },
        () => now,
      )),
      findPlaces: async (_query, center) => {
        fixes.push(center);
        return [{ ...center, name: "Blue Pharmacy", address: "19 Quay" }];
      },
      resolveArea: async () => there,
      fetchLocalWeather: async (point) => {
        weather.push(point);
        return {
          brief: "Fair",
          observedAt: now,
          readings: { temperatureC: 27, apparentTemperatureC: 26, wmoCode: 1 },
        };
      },
    }),
  });
  const handoffs = new AndroidHandoffs(ledger.database);
  handoffs.register("pocket", "fixture");
  readings.accept("pocket", { kind: "location", revision: 1, canRefresh: true });
  await ask("Find a pharmacy and check the weather.", [
    ["find_nearby_place", { query: "Pharmacy" }],
    ["get_call_weather", {}],
  ]);
  await until(() => finished() === 1);
  expect(fixes).toEqual([here]);
  expect(weather).toEqual([here]);
  const answer = JSON.parse(work.requests[1]!.text).at(-1).content;
  const placeId = answer.match(/"placeId":"([^"]+)"/)?.[1];
  expect(placeId).toBeTruthy();
  await ask("Send directions, then check there.", [
    ["send_walking_directions_to_phone", { placeId }],
    ["find_nearby_place", { query: "Pharmacy", center: there }],
    ["get_call_weather", { area: "Winding Quay" }],
  ]);
  await until(() => finished() === 2);
  expect(fixes).toEqual([here, there]);
  expect(weather).toEqual([here, there]);
  expect(handoffs.pending("pocket")).toHaveLength(1);
  expect(phone.messages.filter((m) => m.type === "phone.action")).toEqual([]);
});

test("after hang-up a verified request can still use places, weather and the session plan", async () => {
  const center = { latitude: 45, longitude: 10 };
  const calls: unknown[] = [];
  const { work, say, hear, hang, finished, errors } = await incoming({
    resolveArea: async () => center,
    findPlaces: async (_query, point) => {
      calls.push(point);
      return [];
    },
    fetchLocalWeather: async (point) => {
      calls.push(point);
      return {
        brief: "Fair",
        observedAt: Date.now(),
        readings: { temperatureC: 27, apparentTemperatureC: 26, wmoCode: 1 },
      };
    },
  });
  work.follow([
    ["find_nearby_place", { query: "Pharmacy", center }],
    ["get_call_weather", { area: "Winding Quay" }],
    ["session_plan_read", {}],
  ]);
  await say(passphrase);
  hear("Check the pharmacy and weather.", 2000);
  await hang();
  await until(() => finished() === 1 || errors.length > 0);
  expect(errors).toEqual([]);
  expect(calls).toEqual([center, center]);
  expect(resultOf(work, "session_plan_read")).toContain("session-plan");
  expect(work.requests[0]!.tools).toContain("search_pointers");
});

test("without a paired location the owner can still name a center", async () => {
  const center = { latitude: 45, longitude: 10 };
  const calls: unknown[] = [];
  const { work, ask, finished } = await setup({
    extra: {
      findPlaces: async (_query, point) => {
        calls.push(point);
        return [];
      },
    },
  });
  await ask("Is there a chemist nearby?", [
    ["find_nearby_place", { query: "Pharmacy" }],
    ["find_nearby_place", { query: "Pharmacy", center }],
  ]);
  await until(() => finished() === 1);
  expect(work.requests[1]!.text).toContain("No fresh location");
  expect(calls).toEqual([center]);
});

async function whileDesktopCallWorks(call?: Awaited<ReturnType<typeof setup>>) {
  const active =
    call ??
    (await setup({
      extra: {
        objectiveRunner: {
          offers: () => [],
          run: async () => {
            throw new Error("Nothing is due");
          },
        },
      },
    }));
  const { work } = active;
  const desktop = "studio";
  const { socket } = await work.owner(desktop);
  await openCall(work.runtime, desktop, socket.epoch);
  const release = work.holdWorkers();
  onCleanup(release);
  work.follow([working("Check the tide")]);
  await work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: desktop,
    providerSessionId: "rtc_" + desktop,
    providerCallId: crypto.randomUUID(),
    name: "delegate_to_operator",
    instruction: "Check the tide table",
  });
  await until(() => work.workers.length === 1);
  const job = { id: work.runtime.foregroundTasks(desktop)[0]!.taskId };
  return { ...active, release, desktop, job };
}

for (const ended of [true, false])
  test(`a correction steers phone work beside a desktop call (ended: ${ended})`, async () => {
    const call = await incoming();
    await call.say(passphrase);
    const { work, ledger, ask, release, finished } = await whileDesktopCallWorks(call);
    const original = "Book a ferry table for two.";
    await ask(original, [working("ferry table")], work.followInChat);
    await until(() => work.workers.length === 2);
    expect(work.runtime.activeTaskInstruction(sessionId)).toBe(original);
    const phoneJob = work.runtime.foregroundTasks(sessionId)[0]!.taskId;
    const correction = "Make it four, not two.";
    call.hear(correction, 3000);
    if (ended) await call.hang();
    await until(() => ledger.delegationSteers().length > 0 || call.errors.length > 0);
    expect(ledger.delegationSteers()).toMatchObject([
      { sessionId, taskId: phoneJob, instruction: correction },
    ]);
    release();
    await until(() => finished() === 1);
    expect(
      work.requests.some(
        ({ tools, text }) => tools.includes("add_to_other_work") && text.includes(correction),
      ),
    ).toBe(true);
    expect(call.errors).toEqual([]);
  });

test("watch news is spoken only while the owner has the line unlocked", async () => {
  using clock = stoppedClock();
  const { work, ledger, say, calls, hang } = await clock.through(
    setup({
      unlock: false,
      extra: {
        t3Inspector: {
          listThreads: async () => ({ threads: [] }),
          readThreadActivity: async (threadId) => ({
            thread: { threadId, title: threadId, status: "running" },
            items: [],
          }),
          listPendingQuestions: async () => ({ requestIds: [] }),
          readPendingQuestion: async () => ({}),
        },
      },
    }),
  );
  const inbox = () =>
    ledger.phoneErrands
      .listInboxItems({ kind: "job_result" })
      .map(({ title }) => title)
      .toSorted();
  const nudges: Parameters<OpenAiLiveGateway["enqueueIdleNudge"]>[0][] = [];
  Object.assign(calls, {
    enqueueIdleNudge: (item: (typeof nudges)[number]) => {
      nudges.push(item);
      return true;
    },
  });
  const news = (title: string) =>
    work.runtime.watchRules.ingest({
      eventId: crypto.randomUUID(),
      source: "t3",
      subjectId: title,
      kind: "completed",
      title,
      summary: "Finished",
      thread: { threadId: title, runId: "run" },
      preferredDelivery: "nudge",
    });
  await news("Locked");
  await clock.pass(5_000);
  expect(nudges).toHaveLength(0);
  expect(inbox()).toEqual(["Locked"]);

  await clock.through(say(passphrase));
  await news("Harbour map");
  await news("Tide table");
  await clock.pass(5_000);
  expect(inbox()).toEqual(["Locked"]);
  expect(nudges.map((n) => n.voiceSessionId)).toEqual([sessionId, sessionId]);
  const [spoken, waiting] = nudges.map((n) => n.content);
  if (typeof spoken !== "function" || typeof waiting !== "function")
    throw new Error("Missing check at delivery");
  expect(spoken()).toContain("Harbour map");
  nudges[0]!.onSent?.();
  expect(waiting()).toContain("Tide table");
  work.runtime.unregisterPhoneTrustGate(sessionId);
  expect(waiting()).toBeFalsy();
  await clock.through(hang());
  await clock.pass(10_000);
  expect(inbox()).toEqual(["Locked", "Tide table"]);
});

for (const [which, change, brain, chat] of [
  [
    "the chat has another",
    (at) => withChatChoice(at, FIREWORKS_GLM_MODEL, "high"),
    [FIREWORKS_BRAIN_MODEL, "max"],
    [FIREWORKS_GLM_MODEL, "high"],
  ],
  [
    "the Brain has another",
    (at) => withBrainChoice(at, FIREWORKS_GLM_MODEL, undefined),
    [FIREWORKS_GLM_MODEL, "max"],
    [FIREWORKS_BRAIN_MODEL, "low"],
  ],
] as [string, (operator: OperatorSettings) => OperatorSettings, string[], string[]][])
  test(`what a phone call asks for beside a desktop call runs as the Brain while ${which}`, async () => {
    const { work, ask, say, finished, hang, release } = await whileDesktopCallWorks(
      await setup({
        extra(ledger) {
          const { revision, settings } = ledger.defaultSettings();
          const operator = change(withOperatorOption(settings.operator, "reasoningEffort", "max"));
          ledger.updateDefaultSettings(revision, { ...settings, operator });
          return {};
        },
      }),
    );
    onCleanup(release);
    /** The model and effort of the first request with these words. */
    const ranOn = (words: string) =>
      work.askedOf()[work.requests.findIndex(({ text }) => text.includes(words))];

    await ask("Is the ferry late?", [{ says: "It is on time." }], work.followInChat);
    await until(() => finished() === 1);
    expect(ranOn("Is the ferry late?")).toEqual(brain);

    // The thread that the call began is the chat's again.
    await hang();
    const typing = await work.owner(sessionId);
    const type = async (words: string) => {
      const [first] = await typing.say(crypto.randomUUID(), words, [], [{ says: "Yes." }]);
      return first!.text;
    };
    expect(await type("And tomorrow?")).toContain("It is on time.");
    expect(ranOn("And tomorrow?")).toEqual(chat);

    // The next call borrows it, and gives it back.
    await openCall(work.runtime, sessionId, typing.socket.epoch, line);
    await say(passphrase);
    await ask("Is there a bus?", [{ says: "At nine." }], work.followInChat);
    await until(() => finished() === 3);
    expect(ranOn("Is there a bus?")).toEqual(brain);
    await openAiCall(work.runtime, "DELETE", {
      sessionId,
      connectionEpoch: typing.socket.epoch,
    });
    expect(await type("Thank you")).toContain("At nine.");
    expect(ranOn("Thank you")).toEqual(chat);
  });

for (const tool of ["add_to_other_work", "stop_other_work"] as const)
  test(`a verified caller can use ${tool} during work on a desktop call`, async () => {
    const { work, ledger, desktop, ask, finished, release, job } = await whileDesktopCallWorks();
    const correction = "Check the north side instead.";
    try {
      await ask(correction, [[tool, { work_id: job.id }]], work.followInChat);
      await until(() => finished() === 1);
      const request = work.requests.find(
        ({ text, tools }) => tools.includes(tool) && text.includes(job.id),
      );
      expect(request?.text).toContain("Check the tide table");
      expect(resultOf(work, tool)).toContain(
        tool === "add_to_other_work" ? '"status":"added"' : '"status":"stopped"',
      );
    } finally {
      release();
    }
    if (tool === "add_to_other_work") {
      await until(() => outcomes(ledger, desktop).some((item) => item.taskId === job.id));
      expect(
        work.requests.some(
          ({ tools, text }) => !tools.includes(tool) && text.includes(`Owner: ${correction}`),
        ),
      ).toBe(true);
    }
  });

for (const forgotten of [false, true])
  test(`an owner correction from the line can pause an objective when the desktop job starts (forgotten: ${forgotten})`, async () => {
    const { work, ledger, desktop, release, ask, finished } = await whileDesktopCallWorks();
    const made = ledger.objectives.create(
      {
        title: "Ferry",
        goal: "Watch the ferry",
        next: { kind: "waiting", for: "person", text: "A sailing is announced" },
        seenOpen: [],
      },
      {
        by: "kate",
        turn: { sessionId: "chat", id: exchange(ledger, "chat", "Watch the ferry", "I will.") },
        sources: [],
      },
    );
    if (!made.ok) throw new Error(made.reason);
    const { id, revision } = made.objective;
    const instruction = "Update my ferry objective.";
    const said = { providerSessionId: "rtc_" + desktop, role: "user" as const, startMs: 8400 };
    work.runtime.recordVoiceTurn({
      ...said,
      voiceSessionId: desktop,
      text: instruction,
      sources: [],
    });
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: desktop,
      providerSessionId: said.providerSessionId,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
      isLasting: true,
      said: [said],
    });
    const queued = ledger.queuedTaskDispatches().find((item) => item.sessionId === desktop)!;
    expect(queued).toBeDefined();
    const correction = "Pause the ferry objective instead.";
    await ask(correction, [["add_to_other_work", { work_id: queued.taskId }]], work.followInChat);
    await until(() => finished() === 1);
    expect(resultOf(work, "add_to_other_work")).toContain('"status":"kept"');
    if (forgotten) {
      const event = ledger.replay(sessionId, 0).events.findLast((e) => e.type === "UserTurnFinal")!;
      ledger.setEventIngestionPolicy(event.eventId, "exclude");
    }
    let action = false;
    const pause: Step = (text) => {
      if (action || !text.includes(correction)) return;
      action = true;
      return ["objectives", { request: { action: "pause", id, expectedRevision: revision } }];
    };
    work.follow([pause, pause, pause]);
    release();
    await until(() => outcomes(ledger, desktop).some((item) => item.taskId === queued.taskId));
    expect(action).toBe(true);
    expect(!!ledger.objectives.read(id)?.isPaused).toBe(!forgotten);
    if (forgotten) expect(resultOf(work, "objectives")).toContain("source_unavailable");
  });

test("the bridge cannot answer the line's card directly or fetch its attachment", async () => {
  const { ask, screen, phone, finished } = await setup();
  await ask("Buy a poster.", [[PURCHASE_CARD_TOOL, order]]);
  const card = await screen.sees();
  const bridge = cardScreen(phone, sessionId, "desktop");
  const answer = bridge.approval(card);
  phone.send(answer);
  await until(() => phone.errors.length > 0 || finished() > 0);
  expect(phone.errors).toContain("No such card is available");
  expect(finished()).toBe(0);
  const files = spyOn(PluginApprovals.prototype, "file").mockReturnValue(Uint8Array.of(1));
  try {
    const read = {
      type: "approval.file.request",
      requestId: "file",
      sessionId,
      approvalId: card.cardId,
      index: 0,
      offset: 0,
    };
    phone.send(read);
    await until(() => phone.messages.some((m) => m.type === "approval.file.response"));
    expect(files).not.toHaveBeenCalled();
    expect(phone.messages.find((m) => m.type === "approval.file.response")).toMatchObject({
      reason: "This file is no longer waiting for approval.",
    });
  } finally {
    files.mockRestore();
  }
  const decline = screen.approval(card, "deny");
  screen.elsewhere(decline);
  expect(await screen.reply(decline)).toMatchObject({ type: "command" });
});

test("a request handed over at hang-up shows its card only in the owner's app", async () => {
  const { work, say, hear, hang, finished, screen, phone, errors } = await incoming();
  await say(passphrase);
  work.follow([[PURCHASE_CARD_TOOL, order]]);
  hear("Buy a poster.", 2000);
  await hang();
  const shownOnBridge = () =>
    phone.messages.some((m) => m.type === "action.approval" && m.approval);
  await until(
    () => screen.shown().open.length > 0 || shownOnBridge() || finished() > 0 || errors.length > 0,
  );
  expect(errors).toEqual([]);
  const card = screen.shown().open[0]!;
  expect(card?.sessionId).toBe(sessionId);
  expect(shownOnBridge()).toBe(false);
  const answer = screen.approval(card);
  screen.elsewhere(answer);
  expect(await screen.reply(answer)).toMatchObject({ type: "command" });
  await until(() => finished() === 1);
});

test("only a currently unlocked phone line qualifies to read shared context", async () => {
  const { work, say } = await setup({ unlock: false });
  expect(work.runtime.canPeekContext(sessionId, true)).toBe(false);
  await say(passphrase);
  expect(work.runtime.canPeekContext(sessionId, true)).toBe(true);
  expect(work.runtime.canPeekContext(sessionId)).toBe(false);
});
