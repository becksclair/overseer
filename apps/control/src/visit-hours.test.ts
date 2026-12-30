/**
 * A plan told in passing on a call is held against the opening hours of the place. The owner hears of
 * it only if it changes the plan.
 */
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
  operatorFinish,
  operatorReply,
} from "./runtime-fixture.ts";
import { visitHoursTools } from "./visit-hours.ts";

const { visitChanged } = controlPrompts("en");
const PLAN = "Her: I'll drop by Fernhollow Books tomorrow around seven.";
const CLOSED = "Fernhollow Books closes at 2 PM tomorrow.";
const nowhere: NamedPlaceSearch = async () => [];

let close: () => Promise<void> = async () => {};
afterEach(() => close());

/** A call on which each look into a visit is a helper of its own. */
async function call({ visits = true, checks = true } = {}) {
  const helpers: { helper: FakeOperator; signal: AbortSignal; isClosed: boolean }[] = [];
  const openAiRealtime = new FakeOpenAiRealtime();
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new FakeOperator()),
    openAiRealtime,
    backgroundChecksEnabled: checks,
    backgroundReads: {
      unread: false,
      weather: false,
      visits,
      async open({ kind, signal }) {
        expect(kind).toBe("visit");
        const opened = { helper: new FakeOperator(), signal, isClosed: false };
        helpers.push(opened);
        return { operator: opened.helper, close: async () => void (opened.isClosed = true) };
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
  const told = () => openAiRealtime.watched.filter(({ key }) => key.startsWith("visit:"));
  return {
    helpers,
    told,
    tells: (conversation: string) =>
      runtime.handleOpenAiVisit({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        conversation,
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
  expect(c.helpers[0]!.isClosed).toBe(true);
});

test("a plan that holds is not mentioned", async () => {
  const c = await call();
  const looked = c.tells(PLAN);
  await c.finds(0, "Nothing relevant.");
  await looked;
  expect(c.told()).toEqual([]);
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

test.each([{ visits: false }, { checks: false }])("nothing is looked into with %p", async (off) => {
  const c = await call(off);
  await c.tells(PLAN);
  expect(c.helpers).toEqual([]);
});

test("the search ends with the check, and nothing is told without one", async () => {
  let isWanted = true;
  const { tools, hasEvidence } = visitHoursTools(nowhere, () => isWanted);
  const look = () =>
    tools.invoke("find_nearby_place", { query: "Fernhollow Books" }, { toolCallId: "one" });
  expect(hasEvidence()).toBe(false);
  isWanted = false;
  expect(await look()).toMatchObject({ kind: "denied" });
  expect(hasEvidence()).toBe(false);
  isWanted = true;
  expect(await look()).toMatchObject({ kind: "untrusted" });
  expect(hasEvidence()).toBe(true);
});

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
