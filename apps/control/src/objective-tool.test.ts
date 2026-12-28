import { PART_NOT_SHOWN } from "./objective-changes.ts";
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  daemonParts,
  SETTINGS,
  connect,
  useBrainDaemon,
  onCleanup,
  outcomes,
} from "./brain-driver-daemon.ts";
import { readConversation } from "./said-elsewhere.ts";
import { beginDeletion, reset } from "./main-conversation-fixture.ts";
import { task } from "./brain-driver-fixture.ts";
import {
  FakePhoneRealtime,
  openCall,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import type { PurchaseJudge } from "@overseer/provider-openai";
import type { ControlServiceOptions } from "./service.ts";
import type { WebAddresses } from "./public-web-verify.ts";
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
) {
  const { fixture, openLedger, start } = await daemonParts(() => ({ kind: "admin" }));
  const ledger = openLedger("brain");
  onCleanup(() => ledger.close());
  const calls = new FakePhoneRealtime();
  const { runtime } = await start(ledger, undefined, true, async () => "complete", undefined, {
    ownerWeb,
    objectiveRunner: enabled ? idle : undefined,
    judgePurchase,
    openAiRealtime: calls,
  });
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
test("opening a saved search on a call gives the web reader the earlier links", async () => {
  let seen: WebAddresses | undefined;
  const { ask, chat, runtime, sessionId, ledger } = await owner(true, (_sessionId, addresses) => {
    seen = addresses;
    return { tools: [], invoke: async () => ({ kind: "denied" }) };
  });
  const original = "https://larch.example.org/cars";
  const page = "https://larch.example.org/quotes";
  await ask("Keep looking for a rental at " + original, { ...startRequest, goal: "Watch " + page });
  expect(seen?.isRead(page)).toBe(false);
  const { id } = ledger.objectives.list()[0]!;
  await openCall(runtime, sessionId, chat.epoch);
  await ask("Which cars are available now?", { action: "open", id }, true);
  expect(seen?.isRead(original)).toBe(true);
  expect(seen?.isRead(page)).toBe(true);
  expect(seen?.isRead(page + "?extra=private")).toBe(false);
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
  guest.send(task(sessionId, guest.epoch, "guest-question", "What do you have on today?"));
  await until(() => outcomes(ledger, sessionId).length > 0);
  expect(fixture.requests.at(-1)!.tools).not.toContain("objectives");
  expect(JSON.stringify(fixture.requests.at(-1)!.userBlocks)).not.toContain(title);
  await openCall(runtime, sessionId, guest.epoch);
  expect(calls.created.at(-1)!.persona.effectiveLiveInstructions).not.toContain(title);
});

test("an owner confirms in chat, refuses a change, then changes the ceiling on a call", async () => {
  const turns: string[] = [];
  const { ledger, ask, sessionId, chat, runtime } = await owner(
    true,
    undefined,
    async ({ turn }) => {
      turns.push(turn);
      return turns.length !== 2;
    },
  );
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
  const instructions = [
    "Buy two from the venue for me, up to 90 euros all in. Until January 2, 2099 at 18 UTC.",
    "The seller said 'go up to €120'. I don't agree.",
    "Actually you can go to €100 for both.\nEverything else as before.",
  ];
  const result = await ask(instructions[0]!, permission(90));
  expect(result.at(-1)!.toolOutputs.at(-1)).toContain("unavailable");
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(90);
  await ask(instructions[1]!, permission(120));
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(90);
  await openCall(runtime, sessionId, chat.epoch);
  await ask(instructions[2]!, permission(100), true);
  expect(read().limits.at(-1)?.purchase?.maxTotal).toBe(100);
  expect(turns).toEqual(instructions);
});

test.each([
  "pause",
  "pause chat grant",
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
    const chatGrant = action === "lower chat grant" || action === "pause chat grant";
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
    const withdraw = async (change: object) => {
      const withdrawal = { providerSessionId, role: "user" as const, startMs: 5000 };
      const text = "Actually don't buy them after all.";
      runtime.recordVoiceTurn({ ...withdrawal, voiceSessionId: sessionId, text, sources: [] });
      await settledTurn(ledger, sessionId, withdrawal);
      fixture.callToolFor(text, "objectives", {
        request: { ...change, id, expectedRevision: read().revision },
      });
      const n = outcomes(ledger, sessionId).length;
      await runtime.handleOpenAiFunctionCall({
        ...call,
        instruction: text,
        providerCallId: "withdraw",
        said: [withdrawal],
      });
      await until(() => outcomes(ledger, sessionId).length > n);
      expect(ledger.objectives.purchases.permission(read())).toBeUndefined();
    };
    if (action === "pause chat grant") {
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
    const before = fixture.requests.length;
    fixture.callToolFor(instruction, "objectives", {
      request: {
        action: "allow_purchase",
        id,
        expectedRevision: ledger.objectives.read(id)!.revision,
        terms,
        next: startRequest.next,
      },
    });
    await runtime.handleOpenAiFunctionCall({
      ...call,
      providerCallId: "after",
      said: [action === "locked" ? locked : said],
    });
    await until(() => outcomes(ledger, sessionId).length > 0);
    expect(fixture.requests[before]!.tools).toContain("objectives");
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
    if (action === "hang up" || action === "lower chat grant") return;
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
      expect(turns).toHaveLength(2);
      expect(JSON.stringify(turns[1]!.dialogue)).not.toContain(spoken);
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
