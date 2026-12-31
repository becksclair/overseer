import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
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
import { itemAlert } from "./job-alerts.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import type { PluginManager } from "./plugin-manager.ts";
import { task } from "./brain-driver-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { openCall, putPhoneLineSettings, settledTurn } from "./phone-runtime-fixture.ts";
import { clockIn } from "./owner-clock.ts";
import { PhoneReadings } from "./phone-readings.ts";
import { AndroidHandoffs } from "./android-handoffs.ts";
import {
  dayWith,
  incoming,
  line,
  lineSession as sessionId,
  passphrase,
  RULE,
  saveRule,
  setup,
} from "./owner-line-fixture.ts";
import { codingLane, startTypedWork, type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

/** An open line is the same line, whichever way it was opened. */
const OPENED = [
  ["by the passphrase", true],
  ["by the owner's number", false],
] as const;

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

test.each(OPENED)(
  "on a line opened %s, the owner reads shared pointers without adding the line to chat",
  async (_how, asks) => {
    const { work, ledger, ask, finished } = await setup({ asks });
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
  },
);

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
      const [tide] = ledger.requests.of({ kind: "task", id: "task-tide", sessionId: "chat" });
      await ask("Stop checking the tide.", [["stop_request", { request_id: tide!.id }]]);
      await until(() => finished() === 1);
      if (left) {
        expect(resultOf(work, "stop_request")).toContain("There is no such request");
        expect(work.state("tide")).not.toBe("cancelled");
        return;
      }
      const request = work.requests.find(({ got }) => got.startsWith("stop_request "));
      expect(request?.text).toContain("Check the tide table");
      expect(request?.text).toContain(tide!.id);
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

test.each(OPENED)("the app can answer after a line opened %s has hung up", async (_how, asks) => {
  const { work, screen, ask, hang, finished, phone } = await setup({ asks });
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

test.each(["chat", "phone line"])(
  "the owner can follow and stop a job from %s on the other surface",
  async (from) => {
    const jobs: string[] = [];
    const { work, ledger, ask, screen, finished, socket } = await setup({
      extra: (store) => ({ codingWorkers: codingLane(store, jobs) }),
    });
    const first = from === "chat";
    const chat = async (id: string, steps: Step[]) => {
      work.followInChat(steps);
      socket.send({
        ...task("chat", socket.epoch, id, "Manage the parser checks."),
        source: "android",
      });
      await until(() => work.state(id) === "completed" || screen.shown().open.length > 0);
    };
    const start: Step = ["delegate_coding", { task: "Test the parser." }];
    if (first) await chat("start", [start]);
    else {
      await ask("Check the parser.", [start]);
      await until(() => finished() === 1 || screen.shown().open.length > 0);
    }
    expect(jobs).toEqual(["Test the parser."]);
    const { jobId } = ledger.database
      .query<{ jobId: string }, []>("SELECT job_id AS jobId FROM coding_worker_jobs")
      .get()!;
    const steps: Step[] = [
      ["coding_status", {}],
      ["coding_steer", { jobId, message: "Include the lexer." }],
      ["coding_cancel", { jobId }],
    ];
    if (first) {
      await ask("Include the lexer and then stop.", steps);
      await until(() => finished() === 1 || screen.shown().open.length > 0);
    } else await chat("follow", steps);
    expect(screen.shown().open).toEqual([]);
    expect(resultOf(work, "coding_status")).toContain(from);
    expect(jobs).toEqual(["Test the parser.", "Include the lexer.", "stopped"]);
  },
);

test("a question from an unlocked line job goes to the owner's chat after hang-up", async () => {
  let lane: ReturnType<typeof codingLane> | undefined;
  const { work, ledger, ask, hang, finished, screen } = await setup({
    extra: (store) => ({
      codingWorkers: (lane = codingLane(
        store,
        [],
        async () => ({
          status: "waiting",
          running: true,
          questions: [
            { requestId: "req", questions: [{ id: "format", question: "Which format?" }] },
          ],
        }),
        (id) => work.runtime.codingJobEnded(id),
      )),
    }),
  });
  await ask("Check the parser.", [["delegate_coding", { task: "Test the parser." }]]);
  await until(() => finished() === 1 || screen.shown().open.length > 0);
  expect(screen.shown().open).toEqual([]);
  await hang();
  work.follow([
    () => {
      const item = ledger.phoneErrands
        .listInboxItems()
        .find((i) => i.dedupeKey.startsWith("coding:"))!;
      return ["write_to_owner", { message: "Which format?", covers: [itemAlert(item.dedupeKey)] }];
    },
  ]);
  await lane!.start();
  const posts = () =>
    ledger.replay("chat", 0).events.filter(({ eventId }) => eventId.startsWith("own-post:"));
  await until(
    () =>
      posts().length > 0 ||
      ledger.phoneErrands
        .listInboxItems()
        .some(
          (i) => i.dedupeKey.startsWith("coding:") && (i.priority === "high" || i.state === "read"),
        ),
  );
  expect(posts()).toMatchObject([{ payload: { text: "Which format?" } }]);
  expect(screen.shown().open).toEqual([]);
});

for (const hangBeforeWork of [false, true]) {
  test.each(OPENED)(
    `a call opened %s starts coding without a card (ended: ${hangBeforeWork})`,
    async (_how, asks) => {
      const jobs: string[] = [];
      const { ask, screen, finished } = await setup({
        asks,
        hangBeforeWork,
        extra: (ledger) => ({ codingWorkers: codingLane(ledger, jobs) }),
      });
      await ask("Look into the window issue.", [
        ["delegate_coding", { task: "Check the window." }],
      ]);
      await until(() => finished() === 1 || screen.shown().open.length > 0);
      expect(screen.shown().open).toEqual([]);
      expect(jobs).toEqual(["Check the window."]);
    },
  );
  test(`the owner's app can approve a draft from a call (ended: ${hangBeforeWork})`, async () => {
    const jobs: string[] = [];
    const { ask, phone, screen, finished } = await setup({
      hangBeforeWork,
      extra: () => ({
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
      [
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
}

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
        return [{ ...center!, name: "Blue Pharmacy", address: "19 Quay" }];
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

test("a link asked for on the line opens on the paired phone", async () => {
  const { work, ask, finished } = await setup();
  const { socket } = await work.owner("app", "pocket", { phoneActions: 1, intentActions: 1 });
  const asked = ask("Open the timetable at https://example.com/ferry.", [
    ["open_link", { url: "https://example.com/ferry" }],
  ]);
  const sent = () => socket.messages.find(({ type }) => type === "phone.action");
  await until(() => sent() !== undefined);
  const { requestId, action } = sent()!;
  expect(action).toMatchObject({ url: "https://example.com/ferry" });
  socket.send({
    type: "phone.result",
    requestId,
    sessionId: "app",
    connectionEpoch: socket.epoch,
    result: { status: "opened" },
  });
  await asked;
  await until(() => finished() === 1);
  expect(work.requests[1]!.text).toContain("paired_phone");
});

test("a link asked for on the line is left in the chat while no phone can open it", async () => {
  const { work, ledger, ask, finished } = await setup();
  await ask("Open the timetable at https://example.com/ferry.", [
    ["open_link", { url: "https://example.com/ferry" }],
  ]);
  await until(() => finished() === 1);
  expect(work.requests[1]!.text).toContain("in_chat");
  const chat = JSON.stringify(ledger.replay("chat", 0).events);
  expect(chat).toContain("https://example.com/ferry");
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

test("without a paired location a search goes by its words alone, or by a center that the owner names", async () => {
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
  expect(calls).toEqual([undefined, center]);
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
  const requestOf = (id: string) =>
    active.ledger.requests.of({ kind: "task", id, sessionId: desktop })[0]!.id;
  return { ...active, release, desktop, job, requestOf };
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
    expect(work.requests.some(({ isChat, text }) => isChat && text.includes(correction))).toBe(
      true,
    );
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
  // She was given the map as well, and hung up on before she said a word of it.
  expect(inbox()).toEqual(["Harbour map", "Locked", "Tide table"]);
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
    await ask("Is there a bus?", [{ says: "At nine." }]);
    await until(() => finished() === 3);
    expect(ranOn("Is there a bus?")).toEqual(brain);
    await openAiCall(work.runtime, "DELETE", {
      sessionId,
      connectionEpoch: typing.socket.epoch,
    });
    expect(await type("Thank you")).toContain("At nine.");
    expect(ranOn("Thank you")).toEqual(chat);
  });

for (const tool of ["change_request", "stop_request"] as const)
  test(`a verified caller can use ${tool} during work on a desktop call`, async () => {
    const { work, ledger, desktop, ask, finished, release, job, requestOf } =
      await whileDesktopCallWorks();
    const id = requestOf(job.id);
    const correction = "Check the north side instead.";
    try {
      await ask(correction, [[tool, { request_id: id }]], work.followInChat);
      await until(() => finished() === 1);
      const request = work.requests.find(
        ({ text, tools }) => tools.includes(tool) && text.includes(id),
      );
      expect(request?.text).toContain("Check the tide table");
      expect(resultOf(work, tool)).toContain(
        tool === "change_request" ? '"status":"added"' : '"status":"stopped"',
      );
    } finally {
      release();
    }
    if (tool === "change_request") {
      await until(() => outcomes(ledger, desktop).some((item) => item.taskId === job.id));
      expect(
        work.requests.some(({ isChat, text }) => !isChat && text.includes(`Owner: ${correction}`)),
      ).toBe(true);
    }
  });

for (const forgotten of [false, true])
  test(`an owner correction from the line can pause an objective when the desktop job starts (forgotten: ${forgotten})`, async () => {
    const { work, ledger, desktop, release, ask, finished, requestOf } =
      await whileDesktopCallWorks();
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
    const change = { request_id: requestOf(queued.taskId) };
    await ask(correction, [["change_request", change]], work.followInChat);
    await until(() => finished() === 1);
    expect(resultOf(work, "change_request")).toContain('"status":"kept"');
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

test.each(OPENED)(
  "a request handed over as a line opened %s hangs up shows its card only in the owner's app",
  async (_how, asks) => {
    const { work, say, hear, hang, finished, screen, phone, errors } = await incoming(
      undefined,
      false,
      undefined,
      { asks },
    );
    if (asks) await say(passphrase);
    work.follow([[PURCHASE_CARD_TOOL, order]]);
    hear("Buy a poster.", 2000);
    await hang();
    const shownOnBridge = () =>
      phone.messages.some((m) => m.type === "action.approval" && m.approval);
    await until(
      () =>
        screen.shown().open.length > 0 || shownOnBridge() || finished() > 0 || errors.length > 0,
    );
    expect(errors).toEqual([]);
    const card = screen.shown().open[0]!;
    expect(card?.sessionId).toBe(sessionId);
    expect(shownOnBridge()).toBe(false);
    const answer = screen.approval(card);
    screen.elsewhere(answer);
    expect(await screen.reply(answer)).toMatchObject({ type: "command" });
    await until(() => finished() === 1);
  },
);

test("only a currently unlocked phone line qualifies to read shared context", async () => {
  const { work, say } = await setup({ unlock: false });
  expect(work.runtime.canPeekContext(sessionId, true)).toBe(false);
  await say(passphrase);
  expect(work.runtime.canPeekContext(sessionId, true)).toBe(true);
  expect(work.runtime.canPeekContext(sessionId)).toBe(false);
});

/** All that a call was given so far, one after the other. */
function listenTo({ calls }: Pick<Awaited<ReturnType<typeof setup>>, "calls">) {
  type Given = { sources?: unknown; heldTo?: string };
  const updates: (Given & { text: string })[] = [];
  Object.assign(calls, {
    updateSessionInstructions: (_: string, text: string, { sources, heldTo }: Given = {}) =>
      updates.push({ text, sources, ...(heldTo !== undefined && { heldTo }) }) > 0,
  });
  const given = () => JSON.stringify([calls.created, calls.backgrounds, updates]);
  return { updates, given };
}

test.each([
  ["in the app", true],
  ["on the unlocked line", false],
])(
  "she goes by the owner's standing rules %s, and by each change of them",
  async (_where, onApp) => {
    const at = await setup({
      onApp,
      unlock: false,
      before: (started) => saveRule(started, RULE),
    });
    const { calls, work, say, ask, finished, phone, sessionId: id } = at;
    const { updates, given } = listenTo(at);
    if (!onApp) {
      expect(given()).not.toContain(RULE);
      await say(passphrase);
      expect(updates).toMatchObject([{ text: expect.stringContaining(RULE), sources: [] }]);
    }
    expect(given()).toContain(RULE);

    await ask("When does the ferry leave?", []);
    await until(() => finished() === 1);
    expect(work.requests[0]!.text).toContain(RULE);

    // A line that drops comes back with them.
    await openCall(work.runtime, id, phone.epoch, onApp ? undefined : line);
    expect(calls.created).toHaveLength(2);
    expect(JSON.stringify(calls.created[1])).toContain(RULE);

    const newer = RULE.replace("departure", "arrival");
    await saveRule(work, newer);
    expect(updates.at(-1)).toEqual({ text: expect.stringContaining(newer), sources: [] });
  },
);

test("on an unlocked line, the call and its work read the rules in the same time zone", async () => {
  const phoneTimeZone = "Pacific/Kiritimati";
  const at = await setup({
    unlock: false,
    extra: { phoneTimeZone },
    before: (started) => saveRule(started, RULE),
  });
  const { updates } = listenTo(at);
  const [rule] = at.ledger.standingInstructions.list();
  const saved = clockIn(phoneTimeZone).full(rule!.updatedAt);
  await at.say(passphrase);
  expect(updates[0]!.text).toContain(saved);
  // More of her persona would go while she greets them, and make her stumble.
  expect(updates[0]!.heldTo).toContain(RULE);
  expect(updates[0]!.text).toContain(updates[0]!.heldTo!);
  await at.ask("When does the ferry leave?", []);
  await until(() => at.finished() === 1);
  expect(at.work.requests[0]!.text).toContain(saved);
});

test("on another caller's line the voice and the work get the current list, even when cleared", async () => {
  const { calls, work, ask, finished } = await setup({
    from: "+12025550177",
    unlock: false,
    before: (started) => saveRule(started, RULE),
  });
  const { updates } = listenTo({ calls });
  expect(calls.created[0]!.persona.effectiveLiveInstructions).toContain(RULE);
  const checkWork = async () => {
    const before = finished();
    await ask("Check the crossing.", []);
    await until(() => finished() > before);
    return work.requests.at(-1)!.text;
  };
  expect(await checkWork()).toContain(RULE);

  const newer = "Give ferry times by arrival.";
  await saveRule(work, newer);
  expect(updates.at(-1)!.text).toContain(newer);
  expect(updates.at(-1)!.text).not.toContain(RULE);
  const next = await checkWork();
  expect(next).toContain(newer);
  expect(next).not.toContain(RULE);

  const { id, revision } = work.ledger.standingInstructions.list()[0]!;
  const response = await fetch(
    `http://127.0.0.1:${work.runtime.port}/v1/settings/standing-instructions`,
    {
      method: "PUT",
      body: JSON.stringify({ action: "delete", id, revision }),
    },
  );
  expect(response.ok).toBe(true);
  expect(updates.at(-1)!.text).toEndWith("Esta lista sustituye a la anterior.\n[]");
  expect(await checkWork()).not.toContain(newer);
});

test("a line that is still locked gets no standing rules", async () => {
  const { calls, work, say } = await setup({
    unlock: false,
    before: (started) => saveRule(started, RULE),
  });
  const { given } = listenTo({ calls });
  await say("What are the rules here?");
  const newer = RULE.replace("departure", "arrival");
  await saveRule(work, newer);
  for (const text of [RULE, newer, "standing instructions. This complete"])
    expect(given()).not.toContain(text);
});

test.each(OPENED)(
  "as the line is opened %s, she hears whether a screen can show the card of a message",
  async (_how, asks) => {
    const { noted, say, work } = await setup({
      asks,
      unlock: false,
      extra: {
        plugins: {
          approvedSenders: async () => [{ name: "WhatsApp", draftsFreely: false }],
          enabledVoiceBrief: async () => ({ hasEnabled: true, brief: "WhatsApp is enabled" }),
          onChange: () => () => {},
        } as unknown as PluginManager,
      },
    });
    if (asks) {
      expect(noted).toEqual([]);
      await say(passphrase);
    }
    await until(() => noted.length > 0, "the note");
    expect(noted).toMatchObject([{ brief: expect.stringContaining("WhatsApp") }]);
    expect(work.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  },
);

test("as the line opens, the owner's day reaches the call, and so does each change of it", async () => {
  const { day, extra } = dayWith("Choir rehearsal");
  const at = await setup({ unlock: false, extra, personaId: "marta" });
  const { calls, work, say, phone, sessionId: id } = at;
  const covered: string[][] = [];
  Object.assign(calls, {
    setOwnerBriefingCoverage: (_: unknown, areas: string[]) => covered.push(areas),
  });
  const told = (text: string) => calls.backgrounds.findLast(({ brief }) => brief.includes(text));
  await say("Who is this?");
  expect(day.looks).toBe(0);

  await say(passphrase);
  await until(() => told("Choir rehearsal"), "the day");
  const first = told("Choir rehearsal")!;
  expect(first).toMatchObject({ volatile: true, sources: [{ kind: "calendar" }] });
  // Six in the evening there is the next morning.
  expect(first.brief).toContain("mié, 6:00: Choir rehearsal");
  expect(first.isCurrent!()).toBe(true);
  first.onSent!();
  expect(covered.at(-1)).toContain("calendar");

  day.start = "2030-05-14T17:30:00Z";
  await putPhoneLineSettings(work.runtime, {});
  await until(() => told("7:30: Choir"), "the change");
  expect(told("7:30: Choir")!.brief).toContain("Ha cambiado desde la última vez");
  told("7:30: Choir")!.onSent!();

  // A line that drops comes back with it.
  await openCall(work.runtime, id, phone.epoch, line);
  expect(JSON.stringify(calls.created[1])).toContain("Choir rehearsal");
  await at.hang();
  expect(told("7:30: Choir")!.isCurrent!()).toBe(false);
});

test.each([
  ["a line that is still locked", line.callerNumber],
  ["another caller", "+12025550177"],
])("%s has nothing looked up or told of the owner's day", async (_who, from) => {
  const { day, extra } = dayWith("Choir rehearsal");
  const { calls, work, say } = await setup({ unlock: false, from, extra });
  const { given } = listenTo({ calls });
  await say("What is on today?");
  await putPhoneLineSettings(work.runtime, {});
  expect(given()).not.toContain("Choir rehearsal");
  expect(day.looks).toBe(0);
});
