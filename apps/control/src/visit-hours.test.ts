/**
 * A plan told in passing on a call is held against the opening hours of the place. The owner hears of
 * it only if it changes the plan. Whatever comes of it, the voice gets to know.
 */
import { personaContracts } from "@overseer/personas";
import { until } from "@overseer/test-support";
import { afterEach, expect, test } from "bun:test";
import { brainBackgroundReads } from "./brain-background-reads.ts";
import type { NamedPlaceSearch } from "./phone-places.ts";
import { controlPrompts } from "./prompts/index.ts";
import {
  createT3OperatorRuntime,
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  resetCommand,
} from "./runtime-fixture.ts";
import { setup } from "./owner-line-fixture.ts";
import { visitFinding, visitHoursTools } from "./visit-hours.ts";

const { visitChanged, visitHolds, visitUnknown } = controlPrompts("en");
const PLAN = "Her: I'll drop by Fernhollow Books tomorrow around seven.";
const CLOSED = "Fernhollow Books closes at 2 PM tomorrow.";
const OPEN = "Fernhollow Books is open from 9 to 8 tomorrow.";
const nowhere: NamedPlaceSearch = async () => [];

let close: () => Promise<void> = async () => {};
afterEach(() => close());

/** A call on which each look into a visit is a helper of its own. */
async function call({
  visits = true,
  checks = true,
  persona,
  patienceMs,
}: { visits?: boolean; checks?: boolean; persona?: string; patienceMs?: number } = {}) {
  const helpers: { helper: FakeOperator; signal: AbortSignal; isClosed: boolean }[] = [];
  const kinds: string[] = [];
  /** Holds up whoever puts a helper away. */
  let putAway = Promise.resolve();
  const openAiRealtime = new FakeOpenAiRealtime();
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new FakeOperator()),
    openAiRealtime,
    backgroundChecksEnabled: checks,
    ...(patienceMs && { quietPrepTimeoutMs: patienceMs }),
    backgroundReads: {
      unread: false,
      weather: false,
      visits,
      async open({ kind, signal }) {
        kinds.push(kind);
        const opened = { helper: new FakeOperator(), signal, isClosed: false };
        helpers.push(opened);
        return {
          operator: opened.helper,
          close: async () => {
            opened.isClosed = true;
            await putAway;
          },
        };
      },
    },
  });
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  close = async () => {
    inbox.socket.close();
    await runtime.close();
  };
  inbox.socket.send(
    JSON.stringify({ type: "start", sessionId: "voice-1", provider: "openai", owner: "desktop" }),
  );
  const { connectionEpoch } = await inbox.type("session");
  await openAiCall(runtime, "POST", { connectionEpoch });
  if (persona)
    runtime.ledger.database.run("UPDATE session_persona_snapshots SET persona_id = ?", [persona]);
  const hangsUp = () => openAiCall(runtime, "DELETE", { connectionEpoch });
  const told = () => openAiRealtime.watched.filter(({ key }) => key.startsWith("visit:"));
  return {
    helpers,
    kinds,
    instructions: openAiRealtime.created[0]!.persona.effectiveLiveInstructions,
    hangsUp,
    /** The line dropped, and the app is back for the same call. */
    async reconnects() {
      await openAiCall(runtime, "DELETE", { connectionEpoch, reason: "media-recovery" });
      openAiRealtime.providerSessionId = "rtc_voice_2";
      expect((await openAiCall(runtime, "POST", { connectionEpoch })).ok).toBe(true);
    },
    entersAnalysis: () =>
      runtime.recordVoiceAnalysisMode({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        eventId: "enter",
        active: true,
        forget: false,
        source: "voice",
      }),
    keepsHelpers: (held: Promise<void>) => void (putAway = held),
    resets: () => inbox.socket.send(JSON.stringify(resetCommand("voice-1", connectionEpoch))),
    generation: () => runtime.ledger.operatorGeneration("voice-1")?.threadGeneration,
    prepares: (providerCallId: string) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId,
        name: "prepare_context",
        instruction: PLAN,
      }),
    told,
    toldOn: (key: string) => openAiRealtime.watchedOn.get(key),
    tells: (conversation: string) =>
      runtime.handleOpenAiVisit({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        conversation: () => conversation,
        said: conversation,
      }),
    /** The helper has got its prompt, and answers. */
    async finds(at: number, text: string) {
      await until(() => helpers[at]?.helper.actions.length === 1);
      operatorReply(helpers[at]!.helper, `reply-${at}`, text);
      operatorFinish(helpers[at]!.helper, `done-${at}`);
    },
    promptOf: (at: number) => (helpers[at]!.helper.actions[0] as { text: string }).text,
  };
}

test("hours that change the plan are given to her to say", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await c.finds(0, CLOSED);
  await looked;
  expect(c.told()).toMatchObject([{ brief: visitChanged(CLOSED) }]);
  expect(c.told()[0]!.toSay!()).toBe(visitChanged(CLOSED, "to say"));
  expect(c.promptOf(0)).toContain(PLAN);
  expect(c.kinds).toEqual(["visit"]);
  expect(c.helpers[0]!.isClosed).toBe(true);
});

test.each([
  [`Plan holds: ${OPEN}`, visitHolds(OPEN)],
  ["Not known: Google Maps has no hours for it.", visitUnknown("Google Maps has no hours for it.")],
])("she gets to know, and is given nothing to say, of %p", async (reply, brief) => {
  const c = await call();
  const looked = c.tells(PLAN);
  await c.finds(0, reply);
  await looked;
  expect(c.told()).toMatchObject([{ brief }]);
  expect(c.told()[0]!.toSay).toBeUndefined();
});

test.each([
  [CLOSED, visitChanged(CLOSED)],
  [`Plan holds: ${OPEN}`, visitHolds(OPEN)],
])("she gets to know on the next connection of %p", async (reply, brief) => {
  const c = await call();
  const looked = c.tells(PLAN);
  await until(() => c.helpers[0]?.helper.actions.length === 1);
  await c.reconnects();
  await c.finds(0, reply);
  await looked;
  expect(c.told()).toMatchObject([{ brief }]);
  expect(c.toldOn("visit:1")).toBe("rtc_voice_2");
});

test("hours still to be told wait for the next connection", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await c.finds(0, CLOSED);
  await looked;
  await c.reconnects();
  expect(c.told()[0]!.toSay!()).toBeDefined();
  c.resets();
  await until(() => c.generation() === 2);
  expect(c.told()[0]!.toSay!()).toBeUndefined();
});

test("she hears nothing of a look that had nothing to find", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await c.finds(0, "Nothing relevant.");
  await looked;
  expect(c.told()).toEqual([]);
});

test.each(["fails", "takes too long"])(
  "she gets to know that no hours come if the look %s",
  async (how) => {
    const c = await call({ ...(how === "takes too long" && { patienceMs: 1 }) });
    const looked = c.tells(PLAN);
    if (how === "fails") {
      await until(() => c.helpers[0]?.helper.actions.length === 1);
      operatorFail(c.helpers[0]!.helper, "failed");
    }
    await looked;
    expect(c.told()).toMatchObject([{ brief: visitUnknown() }]);
    expect(c.told()[0]!.toSay).toBeUndefined();
  },
);

test("a plan that holds is looked up again once it is moved", async () => {
  const c = await call();
  const first = c.tells(PLAN);
  await c.finds(0, `Plan holds: ${OPEN}`);
  await first;
  const second = c.tells(`${PLAN}\nHer: No, at nine in the evening.`);
  await c.finds(1, CLOSED);
  await second;
  expect(c.promptOf(1)).not.toContain(OPEN);
  expect(c.told().map(({ brief }) => brief)).toEqual([visitHolds(OPEN), visitChanged(CLOSED)]);
});

test("hours that were not looked up are none", () => {
  expect(visitFinding(`Plan holds: ${OPEN}`, true)).toEqual({ kind: "holds", found: OPEN });
  expect(visitFinding(`Plan holds: ${OPEN}`, false)).toEqual({ kind: "unknown" });
  expect(visitFinding(CLOSED, false)).toEqual({ kind: "unknown" });
  expect(visitFinding("Not known: Which bakery?", false)).toEqual({
    kind: "unknown",
    found: "Which bakery?",
  });
  expect(visitFinding("Nothing relevant\n\nNothing relevant.", true)).toBeUndefined();
});

test("what is added to a plan ends the look into the first words", async () => {
  const c = await call();
  const first = c.tells(PLAN);
  await until(() => c.helpers[0]?.helper.actions.length === 1);
  const second = c.tells(`${PLAN}\nHer: No, at noon.`);
  expect(c.helpers[0]!.signal.aborted).toBe(true);
  await c.finds(0, CLOSED);
  await c.finds(1, "Nothing relevant");
  await Promise.all([first, second]);
  expect(c.told()).toEqual([]);
});

test("the next look knows what the one before found", async () => {
  const c = await call();
  const first = c.tells(PLAN);
  await c.finds(0, CLOSED);
  await first;
  const second = c.tells(`${PLAN}\nHer: Around seven, yes.`);
  await c.finds(1, "Nothing relevant");
  await second;
  expect(c.promptOf(1)).toContain(CLOSED);
  expect(c.told()).toHaveLength(1);
});

test.each([{ visits: false }, { checks: false }, { persona: "kate-public" }])(
  "nothing is looked into, or said to be, with %p",
  async (off) => {
    const c = await call(off);
    expect(c.tells(PLAN)).toBeUndefined();
    expect(c.helpers).toEqual([]);
  },
);

test.each([{}, { visits: false }, { checks: false }])(
  "she knows from the start that plans are looked into only if they are: %p",
  async (options) => {
    const c = await call(options);
    const { visitChecks } = personaContracts("en");
    expect(c.instructions.includes(visitChecks)).toBe(!Object.keys(options).length);
  },
);

test("the look outlasts the call, and ends with the daemon", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await until(() => c.helpers[0]?.helper.actions.length === 1);
  await c.hangsUp();
  expect(c.helpers[0]!.signal.aborted).toBe(false);
  await close();
  close = async () => {};
  expect(c.helpers[0]!.signal.aborted).toBe(true);
  await looked;
  expect(c.told()).toEqual([]);
});

test("the look ends as the call goes into Analysis Mode", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await until(() => c.helpers[0]?.helper.actions.length === 1);
  c.entersAnalysis();
  expect(c.helpers[0]!.signal.aborted).toBe(true);
  await c.finds(0, CLOSED);
  await looked;
  expect(c.told()).toEqual([]);
});

test("what was looked up before a Reset can be looked up after it, though its reader was slow to go", async () => {
  const c = await call();
  const { promise, resolve } = Promise.withResolvers<void>();
  c.keepsHelpers(promise);
  await c.prepares("before");
  await c.finds(0, "Nothing relevant.");
  await until(() => c.helpers[0]!.isClosed);
  c.resets();
  await until(() => c.generation() === 2);
  resolve();
  await Bun.sleep(0);
  await c.prepares("after");
  await until(() => c.helpers.length === 2);
  expect(c.kinds).toEqual(["context", "context"]);
});

test.each([true, false])(
  "the owner on their phone line is looked up for if unlocked: %p",
  async (unlock) => {
    const helper = new FakeOperator();
    const { work, sessionId, providerSessionId } = await setup({
      unlock,
      extra: {
        backgroundReads: {
          unread: false,
          weather: false,
          visits: true,
          open: async () => ({ operator: helper, close: async () => {} }),
        },
      },
    });
    const looked = work.runtime.handleOpenAiVisit({
      voiceSessionId: sessionId,
      providerSessionId,
      conversation: () => PLAN,
      said: PLAN,
    });
    expect(!!looked).toBe(unlock);
    if (!looked) return;
    await until(() => helper.actions.length === 1);
    operatorFinish(helper, "done");
    await looked;
  },
);

test("the search ends with the check, brings the talk as it is, and nothing is told without one", async () => {
  let isWanted = true;
  let conversation = PLAN;
  const out = Promise.withResolvers<[]>();
  const { tools, hasEvidence } = visitHoursTools(
    () => out.promise,
    () => isWanted,
    () => conversation,
  );
  const look = () =>
    tools.invoke("find_nearby_place", { query: "Fernhollow Books" }, { toolCallId: "one" });
  expect(hasEvidence()).toBe(false);
  isWanted = false;
  expect(await look()).toMatchObject({ kind: "denied" });
  expect(hasEvidence()).toBe(false);
  isWanted = true;
  const found = look();
  // Said while the search is still out.
  conversation = `${PLAN}\nHer: No, better at eleven.`;
  out.resolve([]);
  expect(await found).toMatchObject({
    kind: "untrusted",
    data: { results: [], conversationNow: conversation },
  });
  expect(hasEvidence()).toBe(true);
});

test.each(["a Reset", "a newer look"])(
  "a search that is overtaken by %s reads nothing of what is said since",
  async (what) => {
    const out = Promise.withResolvers<[]>();
    const look = new AbortController();
    let isWanted = true;
    let hasRead = false;
    const { tools, hasEvidence } = visitHoursTools(
      () => out.promise,
      () => isWanted,
      () => {
        hasRead = true;
        return PLAN;
      },
    );
    const found = tools.invoke(
      "find_nearby_place",
      { query: "Fernhollow Books" },
      { toolCallId: "one", signal: look.signal },
    );
    if (what === "a Reset") isWanted = false;
    else look.abort();
    out.resolve([]);
    expect(await found).toMatchObject({ kind: "denied" });
    expect([hasRead, hasEvidence()]).toEqual([false, false]);
  },
);

const readsVisits = (visits?: NamedPlaceSearch) =>
  brainBackgroundReads(
    {} as never,
    { instanceId: "fixture", model: "fixture", options: [] },
    {} as never,
    { unread: false, weather: false, ...(visits && { visits }) },
  ).visits;

test("a reader without a search that knows opening hours says so", () => {
  expect([readsVisits(), readsVisits(nowhere)]).toEqual([false, true]);
});
