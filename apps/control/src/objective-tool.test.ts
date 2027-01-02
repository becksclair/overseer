import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { objectiveBrowser } from "./objective-browser.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { PART_NOT_SHOWN } from "./objective-changes.ts";
import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { brainChatPrompt } from "./operator-drivers.ts";
import { startTypedWork } from "./typed-work-fixture.ts";
import { until } from "@overseer/test-support";
import {
  daemonParts,
  SETTINGS,
  connect,
  useBrainDaemon,
  onCleanup,
  outcomes,
} from "./brain-driver-daemon.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { readConversation } from "./said-elsewhere.ts";
import { beginDeletion, reset, excludeTask } from "./main-conversation-fixture.ts";
import { task } from "./brain-driver-fixture.ts";
import {
  FakePhoneRealtime,
  openCall,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import type { PurchaseJudge } from "@overseer/provider-openai";
import type { ControlServiceOptions } from "./service.ts";
import type { ObjectiveRunner } from "./objective-wakes.ts";

useBrainDaemon();
const title = "Larch Quay rental";
const startRequest = {
  action: "start",
  title,
  goal: "Find a car at Larch Quay under €200 for the 14th.",
  limits: [{ op: "add", text: "Under €200" }],
  next: { kind: "wake", at: "2035-09-10T12:00:00Z" },
};
const idle: ObjectiveRunner = {
  offers: () => [],
  run: async () => {
    throw new Error("Nothing is due");
  },
};
async function owner(
  enabled = true,
  ownerWeb?: ControlServiceOptions["ownerWeb"],
  judgePurchase?: PurchaseJudge,
  beforeThread?: (sessionId: string) => Promise<void>,
  beforeTool?: () => Promise<void>,
  ownerRunner?: ObjectiveRunner,
) {
  const { fixture, openLedger, start } = await daemonParts(() => ({ kind: "admin" }));
  const ledger = openLedger("brain");
  onCleanup(() => ledger.close());
  const calls = new FakePhoneRealtime();
  const { runtime } = await start(
    ledger,
    undefined,
    true,
    async () => "complete",
    (manager) => {
      if (!beforeThread && !beforeTool) return;
      const create = manager.create.bind(manager);
      manager.create = async (...args) => {
        await beforeThread?.(args[0]);
        const operator = await create(...args);
        if (beforeTool && args[0] === (ownerRunner ? "owner" : "inbound")) {
          const dispatch = operator.dispatch.bind(operator);
          operator.dispatch = (action, context) => {
            if (context?.tools) {
              const invoke = context.tools.invoke.bind(context.tools);
              context.tools.invoke = async (...input) => {
                await beforeTool();
                return invoke(...input);
              };
            }
            return dispatch(action, context);
          };
        }
        return operator;
      };
    },
    {
      ownerWeb,
      objectiveRunner: enabled ? (ownerRunner ?? idle) : undefined,
      judgePurchase,
      openAiRealtime: calls,
    },
  );
  onCleanup(() => runtime.close());
  const sessionId = "owner";
  const chat = await connect(runtime.port!, sessionId, { type: "start", owner: "desktop" });
  onCleanup(() => chat.close());
  fixture.answerTools("It's in hand.");
  const ask = async (text: string, request?: object, spoken = false) => {
    const n = outcomes(ledger, sessionId).length;
    const before = fixture.requests.length;
    if (request) fixture.callToolFor(text, "objectives", { request });
    if (spoken) {
      const providerSessionId = "rtc_" + sessionId;
      const said = text.split("\n").map((line, index) => {
        const turn = {
          providerSessionId,
          role: "user" as const,
          startMs: (n + 1) * 1000 + index * 500,
        };
        runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text: line, sources: [] });
        return turn;
      });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId,
        providerCallId: "turn-" + n,
        name: "delegate_to_operator",
        instruction: text,
        said,
      });
    } else chat.send(task(sessionId, chat.epoch, "turn-" + n, text));
    await until(() => outcomes(ledger, sessionId).length > n);
    expect(outcomes(ledger, sessionId).at(-1)?.type).toBe("TaskCompleted");
    return fixture.requests.slice(before);
  };
  return { ledger, ask, sessionId, calls, chat, runtime, fixture };
}

test.each([true, false])(
  "losing incidental context through an earlier goal preserves the second agreement (first ended: %s)",
  async (endFirst) => {
    const { ledger, ask, sessionId } = await owner(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        offers: () => [],
        run: async () => ({ outcome: "completed", saw: "Asked Ana about the wind.", sources: [] }),
      },
    );
    const store = ledger.objectives;
    await ask("How windy is it at the coast?");
    const wind = outcomes(ledger, sessionId).at(-1)!.taskId!;
    const later = "2099-01-01T10:00:00.000Z";
    async function arrange(work: string, name: string, next: object) {
      await ask(work, {
        action: "start",
        title: work,
        goal: work,
        next: { kind: "waiting", for: "owner", text: "Shall I?" },
      });
      const goal = store.list().find((o) => o.title === work)!;
      await ask(`Yes, message ${name} and book it.`, {
        action: "allow_grant",
        id: goal.id,
        expectedRevision: store.read(goal.id)!.revision,
        grant: {
          what: work,
          actions: ["message", "book"],
          contacts: [{ name, destination: { kind: "whatsapp", chatId: name } }],
        },
        next,
      });
      expect(store.grants.current(goal.id)).toBeDefined();
      return goal.id;
    }
    const dinner = await arrange("Dinner with Ana", "Ana", { kind: "wake" });
    await until(() => !!store.read(dinner)?.lastCheck);
    const car = await arrange("Car service at Lind", "Lind", {
      kind: "waiting",
      for: "person",
      text: "Lind to answer",
      at: later,
    });
    expect(store.read(car)?.plan.from).toContainEqual({ sessionId: dinner, id: "*" });
    if (endFirst)
      expect(
        store.end(
          dinner,
          {
            expectedRevision: store.read(dinner)!.revision,
            state: "done",
            result: { text: "Settled" },
          },
          { by: "user" },
        ).ok,
      ).toBe(true);
    excludeTask(ledger, sessionId, wind);
    expect(store.read(dinner)?.lastCheck?.isRemoved).toBe(true);
    expect(store.grants.current(car)).toBeDefined();
    expect(store.read(car)).toMatchObject({
      nextWakeAt: later,
      waitingFor: { kind: "person", text: PART_NOT_SHOWN },
    });
    expect(store.read(car)?.isUnconfirmed).toBeUndefined();
  },
);

test("the owner sees one continuing errand through chat, a call and a change of plans", async () => {
  const { ledger, ask, sessionId, calls, chat, runtime } = await owner();
  const started = await ask("Find me a car for the 14th under €200", startRequest);
  expect(started[0]!.tools).toContain("objectives");
  expect(started.at(-1)!.toolOutputs.at(-1)).toContain(title);
  const { id } = ledger.objectives.list()[0]!;
  const car = () => ledger.objectives.read(id)!;
  expect(outcomes(ledger, sessionId).at(-1)?.objectives).toEqual([{ id, title }]);
  const again = await ask("Any luck with a rental?");
  expect(JSON.stringify(again[0]!.userBlocks)).toContain(title);
  const detail = await ask("What was my limit on that car?", { action: "open", id });
  expect(detail.at(-1)!.toolOutputs.at(-1)).toContain("Under €200");
  expect(ledger.objectives.list()).toHaveLength(1);
  await openCall(runtime, sessionId, chat.epoch);
  expect(calls.created[0]!.persona.effectiveLiveInstructions).toContain(title);
  const update = await ask(
    "Automatic only, please.",
    {
      action: "update",
      id,
      expectedRevision: car().revision,
      limits: [{ op: "add", text: "Automatic only" }],
    },
    true,
  );
  expect(update.at(-1)!.toolOutputs.at(-1)).toContain("Automatic only");
  expect(car().limits.at(-1)?.text).toBe("Automatic only");
  await ask(
    "Stop looking, I've sorted it.",
    {
      action: "end",
      id,
      expectedRevision: car().revision,
      state: "stopped",
      result: { text: "Owner sorted it." },
    },
    true,
  );
  expect(car().state).toBe("stopped");
  const finished = await ask("What did we settle?", { action: "list", which: "finished" });
  expect(finished.at(-1)!.toolOutputs.at(-1)).toContain(title);
  beginDeletion(ledger, sessionId, id)();
  expect(outcomes(ledger, sessionId)[0]?.objectives).toBeUndefined();
});

test("a plan can get a one-time check that ends quietly when it is on track", async () => {
  using clock = stoppedClock();
  const work = await startTypedWork({}, { isOn: true, goalsAcrossProviders: true });
  const { say } = await clock.through(work.owner("home"));
  const at = new Date(Date.now() + 60_000).toISOString();
  const plan = "Take the ferry at noon.";
  const request = {
    action: "start",
    title: "Ferry",
    goal: "Check the ferry and tell me only if it is delayed.",
    next: { kind: "wake", at },
  };
  const [asked] = await clock.through(
    say(
      "trip",
      "How can I get to the island by one?",
      [],
      [["objectives", { request }], { says: plan }],
    ),
  );
  const store = work.ledger.objectives;
  const [goal] = store.list();
  expect(goal?.nextWakeAt).toBe(at);

  const text = "The ferry is on time.";
  work.follow([
    [
      "finish_check",
      { outcome: "completed", observation: text, end: { state: "done", result: { text } } },
    ],
    { says: "Submitted." },
  ]);
  await clock.pass(60_000);
  await clock.until(() => store.read(goal!.id)?.lastCheck !== undefined);
  expect(store.read(goal!.id)?.state).toBe("done");
  expect(
    work.ledger
      .replay("home", 0)
      .events.flatMap((event) => (event.type === "AssistantTurnFinal" ? [event.payload.text] : [])),
  ).toEqual([plan]);
  expect(asked!.sentTools.includes("single wake with next.at and no until")).toBe(true);
  expect(brainChatPrompt("en")).toContain("check the plan with objectives");
});

test("no objectives by default", async () => {
  const { ask, chat, runtime, calls, sessionId } = await owner(false);
  expect((await ask("Any news?"))[0]!.tools).not.toContain("objectives");
  await openCall(runtime, sessionId, chat.epoch);
  expect(calls.created[0]!.persona.effectiveLiveInstructions).not.toContain("lasting work");
});

test("what was kept out stays out of the brief and of a closer look both ways", async () => {
  const { ledger, ask, sessionId, calls, chat, runtime } = await owner();
  await ask("Keep looking for a car.", startRequest);
  const { id } = ledger.objectives.list()[0]!;
  const hidden = "Fern Road quote €173";
  const current = ledger.objectives.read(id)!;
  expect(
    ledger.objectives.update(
      id,
      {
        expectedRevision: current.revision,
        latest: { text: hidden },
        evidence: [{ text: hidden, sources: "kept-out" }],
      },
      { by: "kate", sources: "kept-out" },
    ).ok,
  ).toBe(true);
  const detail = await ask("How is it going?", { action: "open", id });
  const check = (text: string) => {
    expect(text).toContain(PART_NOT_SHOWN);
    expect(text).not.toContain(hidden);
  };
  check(JSON.stringify(detail[0]!.userBlocks));
  check(detail.at(-1)!.toolOutputs.at(-1)!);
  await openCall(runtime, sessionId, chat.epoch);
  check(calls.created[0]!.persona.effectiveLiveInstructions);
  expect(runtime.savedForCall(sessionId)?.lines.join()).not.toContain(hidden);
  const heard = await ask("What did you see about the car?", { action: "open", id }, true);
  check(heard.at(-1)!.toolOutputs.at(-1)!);
});

test("a request on the call starts one, chat can pause, resume, merge and stop it", async () => {
  const { ledger, ask, sessionId, chat, runtime } = await owner();
  await openCall(runtime, sessionId, chat.epoch);
  await ask("Find that automatic under €200, keep checking.", startRequest, true);
  const { id } = ledger.objectives.list()[0]!;
  const car = () => ledger.objectives.read(id)!;
  expect(ledger.objectives.origin(car())?.isSpoken).toBe(true);
  await ask("Give it a rest for now", { action: "pause", id, expectedRevision: car().revision });
  expect(car().isPaused).toBe(true);
  await ask("Keep going with a smaller car.", {
    action: "update",
    id,
    expectedRevision: car().revision,
    goal: "Small automatic",
    next: startRequest.next,
  });
  expect(car().isPaused).toBeUndefined();
  expect(car().goal).toBe("Small automatic");
  await ask("Look for another rental for July", {
    ...startRequest,
    title: "July",
    goal: "July rental",
  });
  const july = ledger.objectives.list().find((row) => row.id !== id)!;
  await ask("Actually, that's the same trip.", {
    action: "merge",
    from: { id: july.id, expectedRevision: ledger.objectives.read(july.id)!.revision },
    into: { id, expectedRevision: car().revision },
  });
  expect(ledger.objectives.read(july.id)?.mergedInto).toBe(id);
  await ask("We're taking the train instead.", {
    action: "end",
    id,
    expectedRevision: car().revision,
    state: "stopped",
    result: { text: "Taking the train." },
  });
  expect(ledger.objectives.list({ isOpen: true })).toEqual([]);
});

test("stopping an edit tells the call which request ended and what is still saved", async () => {
  const { ask, runtime, calls, fixture, ledger, chat, sessionId } = await owner();
  await ask("Keep looking for a rental at the quay.", startRequest);
  const now = Date.now();
  ledger.reminders.create(
    { title: "Pack the atlas", dueAt: new Date(now + 86400000).toISOString() },
    now,
  );
  ledger.reminders.createRoutine(
    {
      title: "Private path",
      cron: "0 10 * * *",
      timezone: "UTC",
      action: { executor: "fixture", input: { note: "private payload" } },
    },
    now,
  );
  ledger.standingInstructions.change({ action: "add", text: "Use metres." }, "owner");
  await openCall(runtime, sessionId, chat.epoch);
  const instruction = "Raise the car limit to €210.";
  const call = { voiceSessionId: sessionId, providerSessionId: "rtc_" + sessionId };
  const before = fixture.requests.length;
  fixture.holdUntilDisconnect(instruction);
  await runtime.handleOpenAiFunctionCall({
    ...call,
    providerCallId: "edit",
    name: "delegate_to_operator",
    instruction,
  });
  await until(() => fixture.requests.length > before);
  await runtime.handleOpenAiFunctionCall({
    ...call,
    providerCallId: "stop",
    name: "cancel_operator_task",
  });
  const result = () => calls.outputs.find(({ providerCallId }) => providerCallId === "edit");
  await until(() => !!result());
  expect(result()).toMatchObject({ output: { status: "cancelled" }, request: instruction });
  const saved = result()!.stillSaved!.join();
  expect(saved).toContain("Under €200");
  expect(saved).not.toContain("€210");
  expect(saved).toContain("nextLook");
  expect(saved).toContain("Pack the atlas");
  expect(saved).toContain("Use metres");
  expect(saved).toContain("Routine, next run");
  expect(saved).not.toContain("Private path");
  expect(saved).not.toContain("private payload");
  expect(ledger.objectives.list({ isOpen: true })).toHaveLength(1);
});

test.each(["inbound", "outbound"] as const)(
  "an outside %s call has neither the owner's brief nor purchase authority",
  async (callDirection) => {
    const { ask, runtime, calls, fixture, ledger } = await owner();
    await ask("Keep looking for the rental.", startRequest);
    const sessionId = "phone";
    const line = {
      sessionChannel: "phone_call" as const,
      callerNumber: "+12025550144",
      callDirection,
      ...(callDirection === "outbound" && {
        outboundBrief: "Call the box office to check opening times.",
      }),
    };
    if (callDirection === "outbound")
      await putPhoneLineSettings(runtime, {
        ownerPhoneNumbers: [line.callerNumber],
        ownerNumberTestBypass: false,
        askOwnerPassphrase: true,
        ownerPassphrase: "paper forest maple",
      });
    const phone = await connect(runtime.port!, sessionId, {
      type: "start",
      owner: "desktop",
      ...line,
    });
    onCleanup(() => phone.close());
    await openCall(runtime, sessionId, phone.epoch, line);
    expect(calls.created[0]!.persona.effectiveLiveInstructions).not.toContain(title);
    expect(runtime.savedForCall(sessionId)).toBeUndefined();
    expect(runtime.keptForCall(sessionId)).toEqual([]);
    expect(runtime.sessionAuthState(sessionId)).toBe("external_public");
    const said = { providerSessionId: "rtc_" + sessionId, role: "user" as const, startMs: 1000 };
    runtime.recordVoiceTurn({
      ...said,
      voiceSessionId: sessionId,
      text: "Pay for the tickets now.",
      sources: [],
    });
    await settledTurn(ledger, sessionId, said);
    expect(ledger.database.query("SELECT 1 FROM objective_phone_turns").get()).toBeNull();
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: "rtc_" + sessionId,
      providerCallId: "question",
      name: "delegate_to_operator",
      instruction: "What did the owner ask you to look into?",
    });
    await until(() => outcomes(ledger, sessionId).length > 0);
    expect(fixture.requests.at(-1)!.tools).not.toContain("objectives");
    expect(JSON.stringify(fixture.requests.at(-1)!.userBlocks)).not.toContain(title);
  },
);

test("public personas have no objective tool or opening brief", async () => {
  const { ask, runtime, calls, ledger, fixture } = await owner();
  await ask("Keep looking for a rental.", startRequest);
  const sessionId = "guest";
  ledger.startSessionConnection(sessionId, "openai", "desktop", {
    ...SETTINGS,
    persona_id: "kate-public",
  });
  const guest = await connect(runtime.port!, sessionId);
  onCleanup(() => guest.close());
  expect(runtime.savedForCall(sessionId)).toBeUndefined();
  ledger.standingInstructions.change({ action: "add", text: "Use metres." }, "owner");
  const now = Date.now();
  ledger.reminders.create(
    { title: "Pack the atlas", dueAt: new Date(now + 86400000).toISOString() },
    now,
  );
  const known = runtime.keptForCall(sessionId).join();
  expect(known).toContain("Use metres.");
  expect(known).toContain("Pack the atlas");
  expect(known).not.toContain(title);
  guest.send(task(sessionId, guest.epoch, "guest-question", "What do you have on today?"));
  await until(() => outcomes(ledger, sessionId).length > 0);
  expect(fixture.requests.at(-1)!.tools).not.toContain("objectives");
  expect(JSON.stringify(fixture.requests.at(-1)!.userBlocks)).not.toContain(title);
  await openCall(runtime, sessionId, guest.epoch);
  expect(calls.created.at(-1)!.persona.effectiveLiveInstructions).not.toContain(title);
});

async function tickets({ ask, ledger }: Pick<Awaited<ReturnType<typeof owner>>, "ask" | "ledger">) {
  const concert = "Lanterns at Lake Hall";
  await ask("Keep an eye on Lanterns at Lake Hall.", {
    action: "start",
    title: concert,
    goal: concert,
    next: startRequest.next,
  });
  const { id } = ledger.objectives.list()[0]!;
  const read = () => ledger.objectives.read(id)!;
  const permission = (maxTotal: number) => ({
    action: "allow_purchase",
    id,
    expectedRevision: read().revision,
    terms: {
      what: concert,
      quantity: 2,
      maxTotal,
      currency: "EUR",
      sellers: ["venue"],
      expires: "2099-01-02T18:00:00Z",
    },
    next: startRequest.next,
  });
  return { concert, id, read, permission };
}

test("a stop already queued in chat reaches Kate before a permission or a wake", async () => {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  let hold = false;
  const runs: string[] = [];
  const { ledger, ask, sessionId, chat, fixture } = await owner(
    true,
    undefined,
    undefined,
    undefined,
    async () => {
      if (hold) {
        reached.resolve();
        await held.promise;
      }
    },
    {
      offers: () => [],
      run: async ({ objective }) => {
        runs.push(objective.id);
        return { outcome: "completed", saw: "Checked", sources: [] };
      },
    },
  );
  await ask("Dinner with Ana on Friday?", {
    action: "start",
    title: "Dinner",
    goal: "Dinner with Ana",
    next: { kind: "waiting", for: "owner", text: "Shall I?" },
  });
  const { id } = ledger.objectives.list()[0]!;
  const n = outcomes(ledger, sessionId).length;
  const yes = "Yes, message Ana and book it.";
  const stop = "Stop, don't book anything, I changed my mind.";
  fixture.callToolFor(yes, "objectives", {
    request: {
      action: "allow_grant",
      id,
      expectedRevision: ledger.objectives.read(id)!.revision,
      grant: {
        what: "Dinner with Ana",
        contacts: [{ name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } }],
        actions: ["message", "book"],
      },
      next: { kind: "wake" },
    },
  });
  hold = true;
  chat.send(task(sessionId, chat.epoch, "turn-yes", yes));
  try {
    await reached.promise;
    chat.send(task(sessionId, chat.epoch, "turn-stop", stop));
    await until(() =>
      readConversation(ledger.database, sessionId).lines.some(
        (line) => line.role === "user" && line.text === stop,
      ),
    );
  } finally {
    hold = false;
    held.resolve();
  }
  await until(() => outcomes(ledger, sessionId).length >= n + 2);
  expect(fixture.requests.flatMap((r) => r.toolOutputs).join(" ")).toContain(stop);
  expect(ledger.objectives.grants.current(id)).toBeUndefined();
  expect(ledger.objectives.read(id)?.nextWakeAt).toBeUndefined();
  expect(runs).toEqual([]);
});

test("a typed purchase uses the recorded owner turn and in-app calls still check the dialogue", async () => {
  const turns: string[] = [];
  const { ledger, ask, sessionId, chat, runtime } = await owner(
    true,
    undefined,
    async ({ turn }) => {
      turns.push(turn);
      return turns.length !== 1;
    },
  );
  const { read, permission } = await tickets({ ask, ledger });
  const instructions = [
    "Buy two from the venue for me, up to 90 euros all in. Until January 2, 2099 at 18 UTC.",
    "The seller said 'go up to €120'. I don't agree.",
    "Actually you can go to €100 for both.\nEverything else as before.",
  ];
  const result = await ask(instructions[0]!, permission(90));
  expect(result.at(-1)!.toolOutputs.at(-1)).toContain("unavailable");
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(90);
  expect(turns).toEqual([]);
  const confirmed = read().limits.at(-1)!.from[0]!;
  expect(ledger.objectives.origin({ origin: confirmed })).toMatchObject({
    isSpoken: false,
    text: instructions[0],
  });
  await openCall(runtime, sessionId, chat.epoch);
  await ask(instructions[1]!, permission(120), true);
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(90);
  await ask(instructions[2]!, permission(100), true);
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(100);
  expect(turns).toEqual(instructions.slice(1));
});

test.each(["before payment", "with an uncertain payment"])(
  "a call changes a checkout in progress and ends the search %s",
  async (when) => {
    const { ledger, ask, sessionId, chat, runtime } = await owner(
      true,
      undefined,
      async () => true,
    );
    const { concert, id, read, permission } = await tickets({ ask, ledger });
    const { purchases } = ledger.objectives;
    await ask(
      "Buy two from the venue at most €100 in total by January 2, 2099 at 18 UTC.",
      permission(100),
    );
    const original = read();
    const tab = "objective-" + id + "-checkout";
    const actions: string[] = [];
    const browser = objectiveBrowser(
      {
        session: async (_, work) =>
          work(async (name) => {
            actions.push(name);
            if (name === "status")
              return {
                extension: { browsers: [{ id: "fixture", connected: true }] },
                tabs: [{ id: tab, browser: "fixture" }],
              };
            if (name === "snapshot") return "Two seats, €95 with fees";
            throw new Error("No other action expected");
          }, "fixture"),
      },
      purchases,
      original,
    );
    const run = chooseObjectiveTools([browser], original);
    const page = () =>
      run.invoke("browser_page", { tab: "checkout" }, { toolCallId: crypto.randomUUID() });
    expect(await page()).toMatchObject({ kind: "untrusted" });
    await openCall(runtime, sessionId, chat.epoch);
    await ask("Lower my ceiling to €90 total, keep everything else.", permission(90), true);
    const order = {
      shop: "venue",
      items: [{ name: concert, quantity: 2 }],
      total: 95,
      currency: "EUR",
    };
    expect(await page()).toMatchObject({
      data: { updatedObjective: { limits: [{ purchase: { maxTotal: 90 } }] } },
    });
    expect(
      await run.invoke(
        PURCHASE_CARD_TOOL,
        { ref: "buy", matches: true, order },
        { toolCallId: "before" },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(actions).not.toContain("click");
    expect(purchases.permission(read())?.terms.maxTotal).toBe(90);
    const pending = when === "with an uncertain payment";
    if (pending)
      expect(
        purchases.claim(read(), { ...order, total: 85 }, new AbortController().signal).kind,
      ).toBe("claimed");
    const reply = await ask(
      "Stop looking for tickets.",
      {
        action: "end",
        id,
        expectedRevision: read().revision,
        state: "stopped",
        result: { text: "Stopped looking." },
      },
      true,
    );
    expect(read().state).toBe("stopped");
    expect(read().limits.some((l) => l.purchase)).toBe(false);
    expect(purchases.permission(read())).toBeUndefined();
    expect(purchases.outstanding()).toHaveLength(pending ? 1 : 0);
    const receipt = reply.at(-1)!.toolOutputs.at(-1)!;
    const stillSaved = runtime.savedForCall(sessionId)!.lines.join();
    expect(stillSaved).not.toContain("Ongoing objective");
    if (pending) {
      expect(stillSaved).toContain("Checking an earlier order");
      expect(stillSaved).toContain(concert);
      expect(receipt).toContain("Checking it continues");
      expect(purchases.nextCheck(id)).toBeDefined();
    } else {
      expect(stillSaved).not.toContain(concert);
      expect(receipt).not.toContain("Checking it continues");
      expect(purchases.nextCheck(id)).toBeUndefined();
    }
  },
);

test.each([
  "pause",
  "pause chat grant",
  "withdraw before tools",
  "withdraw before invoke",
  "buy before tools",
  "buy before invoke",
  "start on phone",
  "late withdrawal",
  "lower chat grant",
  "pause on call",
  "end on call",
  "remove on call",
  "hang up",
  "change",
  "forget",
  "reset",
  "delete",
  "unavailable",
  "disagree",
  "locked",
] as const)(
  "an unlocked owner manages a purchase without sharing the phone call, %s",
  async (action) => {
    const beforeTools = action === "withdraw before tools" || action === "buy before tools";
    const beforeInvoke = action === "withdraw before invoke" || action === "buy before invoke";
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onCleanup(() => release.resolve());
    const turns: Parameters<PurchaseJudge>[0][] = [];
    const {
      ledger,
      ask,
      runtime,
      fixture,
      sessionId: chatId,
    } = await owner(
      true,
      undefined,
      action === "unavailable"
        ? undefined
        : async (request) => {
            turns.push(request);
            if (action === "hang up") {
              phone.close();
              runtime.unregisterPhoneTrustGate(sessionId);
            }
            return action !== "disagree";
          },
      async (id) => {
        if (id === "inbound" && beforeTools) {
          reached.resolve();
          await release.promise;
        }
      },
    );
    const concert = "Lanterns at Lake Hall";
    await ask("Keep an eye on Lanterns at Lake Hall.", {
      action: "start",
      title: concert,
      goal: concert,
      every: { minutes: 10 },
      next: startRequest.next,
    });
    const { id } = ledger.objectives.list()[0]!;
    const terms = {
      what: concert,
      quantity: 2,
      maxTotal: 90,
      currency: "EUR",
      sellers: ["venue"],
      expires: "2099-01-02T18:00:00Z",
    };
    const read = () => ledger.objectives.read(id)!;
    const withdrawChat =
      action === "pause chat grant" ||
      action === "withdraw before tools" ||
      action === "withdraw before invoke";
    const chatGrant = action === "lower chat grant" || withdrawChat;
    if (chatGrant) {
      await ask(
        "Buy two Lanterns tickets from the venue for up to 100 euros total, until January 2, 2099 at 18 UTC.",
        {
          action: "allow_purchase",
          id,
          expectedRevision: read().revision,
          terms: { ...terms, maxTotal: 100 },
          next: startRequest.next,
        },
      );
      expect(ledger.objectives.purchases.permission(read())?.terms.maxTotal).toBe(100);
      turns.length = 0;
    }
    const sessionId = "inbound";
    const ownerPassphrase = "copper maple lantern";
    const callerNumber = "+12025550129";
    await putPhoneLineSettings(runtime, {
      ownerPhoneNumbers: [callerNumber],
      ownerNumberTestBypass: false,
      askOwnerPassphrase: true,
      ownerPassphrase,
    });
    const line = {
      sessionChannel: "phone_call" as const,
      callerNumber,
      callDirection: "inbound" as const,
    };
    const phone = await connect(runtime.port!, sessionId, {
      type: "start",
      owner: "desktop",
      ...line,
    });
    onCleanup(() => phone.close());
    await openCall(runtime, sessionId, phone.epoch, line);
    const providerSessionId = "rtc_" + sessionId;
    const instruction =
      "Buy two Lanterns tickets from the venue for up to 90 euros total, until January 2, 2099 at 18 UTC.";
    const call = {
      voiceSessionId: sessionId,
      providerSessionId,
      name: "delegate_to_operator" as const,
      instruction,
    };
    expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
    await expect(
      runtime.handleOpenAiFunctionCall({ ...call, providerCallId: "before" }),
    ).rejects.toThrow(/locked/i);
    expect(turns).toEqual([]);
    const locked = { providerSessionId, role: "user" as const, startMs: 1000 };
    runtime.recordVoiceTurn({
      ...locked,
      voiceSessionId: sessionId,
      text: "A locked request",
      sources: [],
    });
    const lockedEvent = await settledTurn(ledger, sessionId, locked);
    const gate = runtime.phoneTrustGate(sessionId)!;
    expect((await gate.handleCallerUtterance(ownerPassphrase)).outcome).toBe("unlocked");
    expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
    const request = async (
      fields: Pick<
        Parameters<typeof runtime.handleOpenAiFunctionCall>[0],
        "providerCallId" | "said" | "instruction"
      >,
    ) => {
      const n = outcomes(ledger, sessionId).length;
      const before = fixture.requests.length;
      const ready = beforeInvoke ? fixture.nextRequest() : reached.promise;
      if (beforeInvoke) fixture.pause();
      const sent = runtime.handleOpenAiFunctionCall({ ...call, ...fields });
      if (beforeTools || beforeInvoke) {
        try {
          await ready;
          expect(
            (await openAiCall(runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
          ).toBe(true);
          phone.close();
        } finally {
          release.resolve();
          if (beforeInvoke) fixture.resume();
        }
      }
      await sent;
      await until(() => outcomes(ledger, sessionId).length > n);
      expect(fixture.requests[before]!.tools).toContain("objectives");
      if (beforeTools) expect(fixture.requests[before]!.tools).toContain("save_reminder");
    };
    if (action === "start on phone") {
      const said = { ...locked, startMs: 2300 };
      const text = "Keep checking for my rental car too.";
      runtime.recordVoiceTurn({ ...said, voiceSessionId: sessionId, text, sources: [] });
      const event = await settledTurn(ledger, sessionId, said);
      fixture.callToolFor(text, "objectives", { request: startRequest });
      await request({ providerCallId: "new", instruction: text, said: [said] });
      const fresh = ledger.objectives.list().find((row) => row.title === title)!;
      expect(ledger.objectives.read(fresh.id)?.origin).toEqual({ id: event.eventId, sessionId });
      expect(ledger.objectives.origin(ledger.objectives.read(fresh.id)!)).toBeNull();
      expect(ledger.conversation.has(sessionId)).toBe(false);
      expect(JSON.stringify(readConversation(ledger.database, chatId).lines)).not.toContain(text);
      reset(ledger, sessionId);
      expect(ledger.objectives.read(fresh.id)?.isUnconfirmed).toBe(true);
      return;
    }
    const withdraw = async (change: object) => {
      const withdrawal = { providerSessionId, role: "user" as const, startMs: 5000 };
      const text = "Actually don't buy them after all.";
      if (action === "late withdrawal") {
        fixture.callToolFor(text, "objectives", {
          request: { ...change, id, expectedRevision: read().revision },
        });
        await request({ instruction: text, providerCallId: "early", said: [withdrawal] });
        expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain(
          "Retry when the transcript arrives",
        );
        expect(ledger.objectives.purchases.permission(read())).toBeDefined();
      }
      runtime.recordVoiceTurn({ ...withdrawal, voiceSessionId: sessionId, text, sources: [] });
      await settledTurn(ledger, sessionId, withdrawal);
      fixture.callToolFor(text, "objectives", {
        request: { ...change, id, expectedRevision: read().revision },
      });
      await request({ instruction: text, providerCallId: "withdraw", said: [withdrawal] });
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
    };
    if (withdrawChat) {
      await withdraw({ action: "pause" });
      expect(read().isPaused).toBe(true);
      return;
    }
    const answer = { providerSessionId, role: "assistant" as const, startMs: 3000 };
    const proposed =
      "Buy two Lanterns tickets from the venue for at most 90 euros with fees, until January 2, 2099 at 18 UTC?";
    runtime.recordVoiceTurn({ ...answer, voiceSessionId: sessionId, text: proposed, sources: [] });
    const said = { providerSessionId, role: "user" as const, startMs: 4000 };
    const spoken =
      action === "disagree" ? "No, that is too much." : "Yes, buy them on those terms.";
    runtime.recordVoiceTurn({ ...said, voiceSessionId: sessionId, text: spoken, sources: [] });
    const event = await settledTurn(ledger, sessionId, said);
    expect(ledger.objectives.origin({ origin: { id: event.eventId, sessionId } })).toBeNull();
    fixture.callToolFor(instruction, "objectives", {
      request: {
        action: "allow_purchase",
        id,
        expectedRevision: ledger.objectives.read(id)!.revision,
        terms,
        next: startRequest.next,
      },
    });
    await request({
      instruction,
      providerCallId: "after",
      said: [action === "locked" ? locked : said],
    });
    if (action === "locked") {
      expect(turns).toEqual([]);
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    if (action === "unavailable") {
      expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain("confirmation service");
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    expect(turns).toMatchObject([
      {
        turn: spoken,
        dialogue: [
          { role: "assistant", text: proposed },
          { role: "user", text: spoken },
        ],
      },
    ]);
    expect(ledger.conversation.has(sessionId)).toBeFalse();
    expect(JSON.stringify(readConversation(ledger.database, chatId).lines)).not.toContain(spoken);
    if (action === "disagree") {
      expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain("did not establish");
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    expect(read().limits.at(-1)?.from).toContainEqual({ id: event.eventId, sessionId });
    expect(read().limits.at(-1)?.from).not.toContainEqual({ id: lockedEvent.eventId, sessionId });
    expect(ledger.objectives.purchases.permission(read())?.terms.maxTotal).toBe(90);
    expect(ledger.objectives.origin({ origin: { id: event.eventId, sessionId } })).toBeNull();
    if (action === "hang up" || action === "lower chat grant" || beforeTools || beforeInvoke)
      return;
    if (action === "late withdrawal") return withdraw({ action: "pause" });
    if (action === "pause on call" || action === "end on call" || action === "remove on call") {
      const change =
        action === "pause on call"
          ? { action: "pause" }
          : action === "end on call"
            ? { action: "end", state: "stopped", result: { text: "Cancelled." } }
            : { action: "update", limits: [{ op: "remove", id: read().limits.at(-1)!.id }] };
      await withdraw(change);
      if (action === "pause on call") expect(read().isPaused).toBe(true);
      if (action === "end on call") expect(read().state).toBe("stopped");
      return;
    }
    if (action === "change") {
      await ask("Actually go to 95 euros total for both. All other terms still apply.", {
        action: "allow_purchase",
        id,
        expectedRevision: read().revision,
        terms: { ...terms, maxTotal: 95 },
        next: startRequest.next,
      });
      expect(ledger.objectives.purchases.permission(read())?.terms.maxTotal).toBe(95);
      expect(turns).toHaveLength(1);
      expect(ledger.objectives.origin({ origin: read().limits.at(-1)!.from[0]! })).toMatchObject({
        text: "Actually go to 95 euros total for both. All other terms still apply.",
        isSpoken: false,
      });
      return;
    }
    if (action === "reset") {
      reset(ledger, sessionId);
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    if (action === "delete") {
      const finish = beginDeletion(ledger, chatId, sessionId);
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      const targets = ledger.database
        .query<{ operation: string; target: string }, [string]>(
          "SELECT deletion_operation_id AS operation, opencode_session_id AS target FROM deletion_operation_targets WHERE voice_session_id=?",
        )
        .all(sessionId);
      for (const { operation, target } of targets)
        ledger.recordDeletionTargetResult(operation, target, { state: "verified-absent" });
      finish();
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    if (action === "forget") {
      ledger.setEventIngestionPolicy(event.eventId, "exclude");
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
      return;
    }
    await ask("Don't buy those tickets after all.", {
      action: "pause",
      id,
      expectedRevision: read().revision,
    });
    expect(read().isPaused).toBe(true);
    expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
  },
);

/** An actual service and operator on an unlocked incoming call. */
async function unlockedLine(
  enabled: boolean,
  judge?: PurchaseJudge,
  beforeTool?: () => Promise<void>,
) {
  const agent = await owner(enabled, undefined, judge, undefined, beforeTool);
  const { runtime, ledger, fixture } = agent;
  const sessionId = "inbound";
  const providerSessionId = "rtc_" + sessionId;
  const line = {
    sessionChannel: "phone_call" as const,
    callerNumber: "+12025550129",
    callDirection: "inbound" as const,
  };
  const ownerPassphrase = "copper maple lantern";
  await putPhoneLineSettings(runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: true,
    ownerPassphrase,
  });
  const phone = await connect(runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    ...line,
  });
  onCleanup(() => phone.close());
  await openCall(runtime, sessionId, phone.epoch, line);
  expect(
    (await runtime.phoneTrustGate(sessionId)!.handleCallerUtterance(ownerPassphrase)).outcome,
  ).toBe("unlocked");
  let time = 2000;
  async function say(instruction: string, wait = true) {
    const turn = { providerSessionId, role: "user" as const, startMs: (time += 1000) };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text: instruction, sources: [] });
    if (wait) await settledTurn(ledger, sessionId, turn);
    return {
      voiceSessionId: sessionId,
      providerSessionId,
      providerCallId: "work-" + time,
      name: "delegate_to_operator" as const,
      instruction,
      said: [turn],
    };
  }
  async function hangUp() {
    expect(
      (await openAiCall(runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
    ).toBe(true);
    phone.close();
  }
  async function busy() {
    fixture.pause();
    const seen = fixture.nextRequest();
    await runtime.handleOpenAiFunctionCall(await say("Check the museum hours."));
    await seen;
  }
  const done = async (n: number) => until(() => outcomes(ledger, sessionId).length >= n);
  return { ...agent, say, hangUp, busy, done };
}

for (const goals of [false, true]) {
  for (const phase of ["before handover", "queued", "thinking", "checking", "after"] as const)
    test.each(["reminder", "rule", "grant", "withdraw"] as const)(
      `the unlocked line keeps a %s, ${phase}, goals ${goals}`,
      async (kind) => {
        const purchase = kind === "grant" || kind === "withdraw";
        // When goals are disabled, the tool is absent and no check can start.
        const checking = phase === "checking" && (!purchase || goals);
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const check = async () => {
          reached.resolve();
          await release.promise;
        };
        const line = await unlockedLine(
          goals,
          async () => {
            if (checking && kind === "grant") await check();
            return true;
          },
          checking && kind !== "grant" ? check : undefined,
        );
        const { fixture, ledger, runtime, say, hangUp, busy, done } = line;
        const goal = purchase && goals ? await tickets(line) : undefined;
        const grant =
          "Buy two Lanterns tickets from the venue for at most 90 euros with fees until January 2, 2099 at 18 UTC.";
        const text = {
          reminder: "Remind me tomorrow to call the vet.",
          rule: "From now on use Celsius.",
          grant,
          withdraw: "Don't buy them. Bye.",
        }[kind];
        if (kind === "withdraw" && goal) {
          await line.ask(grant, goal.permission(90));
          expect(ledger.objectives.purchases.permission(goal.read())).toBeDefined();
        }
        if (phase === "queued") await busy();
        if (kind === "reminder")
          fixture.callToolFor(text, "save_reminder", {
            title: "Call the vet",
            dueAt: new Date(Math.ceil(Date.now() / 1000) * 1000 + 86400000).toISOString(),
            timezone: "UTC",
            asksFor: "new",
            settledBy: "tomorrow",
          });
        else if (kind === "rule")
          fixture.callToolFor(text, "add_standing_instruction", { text: "Use Celsius." });
        else if (goal)
          fixture.callToolFor(text, "objectives", {
            request:
              kind === "grant"
                ? goal.permission(90)
                : { action: "pause", id: goal.id, expectedRevision: goal.read().revision },
          });
        const before = fixture.requests.length;
        const thinking = phase === "thinking" || (phase === "checking" && !checking);
        if (thinking) fixture.pause();
        const seen = thinking ? fixture.nextRequest() : undefined;
        const request = await say(text, phase !== "before handover");
        try {
          if (phase === "before handover") await hangUp();
          await runtime.handleOpenAiFunctionCall({
            ...request,
            isLasting: true,
            ...(phase === "before handover" && { afterHangUp: true }),
          });
          if (checking) await reached.promise;
          await seen;
          if (phase === "after") await done(1);
          if (phase !== "before handover") await hangUp();
        } finally {
          release.resolve();
          fixture.resume();
        }
        await done(phase === "queued" ? 2 : 1);
        if (kind === "reminder")
          expect(ledger.reminders.scheduled()).toMatchObject([{ title: "Call the vet" }]);
        else if (kind === "rule")
          expect(ledger.standingInstructions.list()).toMatchObject([{ text: "Use Celsius." }]);
        else if (goal) {
          const permission = ledger.objectives.purchases.permission(goal.read());
          if (kind === "withdraw") {
            expect(goal.read().isPaused).toBe(true);
            expect(permission).toBeUndefined();
          } else expect(permission?.terms.maxTotal).toBe(90);
        } else {
          expect(fixture.requests[before]!.tools).not.toContain("objectives");
          expect(ledger.objectives.list()).toEqual([]);
        }
      },
    );
}

test("a request that cannot be carried out after the unlocked caller hangs up reaches the inbox", async () => {
  const { runtime, ledger, say, hangUp } = await unlockedLine(false);
  const request = await say("Check what's on my screen.");
  await hangUp();
  runtime.handleLastWordsDropped({ ...request, text: request.instruction });
  await until(() => ledger.phoneErrands.listInboxItems({ kind: "job_result" }).length > 0);
  expect(ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toMatchObject([
    { title: request.instruction, job: { status: "failed" }, state: "unread" },
  ]);
});

test("if the owner's words were lost, tell them after hang-up instead of waiting for a transcript", async () => {
  const agent = await unlockedLine(true);
  const { runtime, fixture, hangUp, say, done } = agent;
  const goal = await tickets(agent);
  const request = await say("Stop looking for tickets.");
  fixture.callToolFor(request.instruction, "objectives", {
    request: { action: "pause", id: goal.id, expectedRevision: goal.read().revision },
  });
  await hangUp();
  await runtime.handleOpenAiFunctionCall({
    ...request,
    afterHangUp: true,
    isLasting: true,
    said: [{ ...request.said[0]!, startMs: 9000 }],
  });
  await done(1);
  const result = fixture.requests.at(-1)!.toolOutputs.at(-1);
  expect(result).toContain("Tell the owner in chat");
  expect(result).not.toContain("Retry");
  expect(goal.read().isPaused).toBeFalsy();
});
