import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import type { OperatorContract } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import {
  type BrainOperatorOptions,
  type BrainTranscriptRecord,
  type BrainUsageEvent,
  cutRecords,
} from "./index.ts";
import {
  fixtureAnthropicCredentials,
  type MessagesRequest,
  startAnthropicFixture,
} from "./testing/anthropic-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";
import { OwnersManager } from "./testing/owners-manager.ts";

const MODEL = {
  instanceId: "anthropic",
  model: "claude-sonnet-5-6",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const HOUR = 60 * 60_000;
const SUMMARY = "They keep herons, and the gate code is 4417.";
const isAsked = (text: string) => text.includes("Write nothing but the summary");
const asksForSummary = ({ lastUserText }: MessagesRequest) => isAsked(lastUserText);

let fixture: ReturnType<typeof startAnthropicFixture>;
let records: BrainTranscriptRecord[];
let usage: BrainUsageEvent[];
let isAtRest: boolean;
let cleanup: Array<() => unknown>;
const size = () => Math.ceil(JSON.stringify(fixture.requests.at(-1)!.messages).length / 4);
/** Each answer ends so, and tells how large the request really was, or no summary would save much. */
const endWith = (reason?: string) =>
  fixture.editStream((events) =>
    events.map(([type, data]) => {
      if (type === "message_start")
        return [
          type,
          { message: { ...(data.message as object), usage: { input_tokens: size() } } },
        ];
      return [
        type,
        type === "message_delta" && reason ? { ...data, delta: { stop_reason: reason } } : data,
      ];
    }),
  );
const now = () => records.map(({ kind }) => kind);

beforeEach(() => {
  fixture = startAnthropicFixture();
  fixture.answer((text) => (isAsked(text) ? SUMMARY : undefined));
  endWith();
  records = [];
  usage = [];
  isAtRest = true;
  cleanup = [() => fixture.stop()];
});
afterEach(async () => {
  setSystemTime();
  for (const end of cleanup.toReversed()) await end();
});

/** The daemon as it starts, with the records that there are by then. */
async function start(whileAway: object = {}, more: Partial<BrainOperatorOptions> = {}) {
  const manager = new OwnersManager({
    systemPrompt: "Synthetic Claude Brain",
    anthropicKeyFile: await fixtureAnthropicCredentials(),
    anthropicTestBaseUrl: fixture.baseUrl,
    transcripts: {
      load: () => structuredClone(records),
      commit: (_, record) => void records.push(structuredClone(record)),
    },
    onUsage: (event) => void usage.push(event),
    isAtRest: () => isAtRest,
    compaction: {
      keepRecentTokens: 100,
      whileAway: { prepareAfterMs: 0, minFreedTokens: 500, ...whileAway },
    },
    ...more,
  });
  cleanup.push(() => manager.close());
  const chat = records.length
    ? await manager.bind({
        projectId: "brain",
        threadId: "chat/1",
        model: MODEL,
        runtimeMode: "full-access",
      } as Parameters<OwnersManager["bind"]>[0])
    : await manager.create("chat", 1, MODEL);
  return { manager, chat };
}

let asked = 0;
async function say(chat: OperatorContract, text: string, isChat = true) {
  const events = (await chat.events())[Symbol.asyncIterator]();
  const commandId = `c${++asked}`;
  await chat.dispatch({ kind: "prompt", text, commandId }, isChat ? { isChat } : {});
  return (await untilTerminal(events)).at(-1)!.kind;
}
const LONG = `Keep this about herons. ${"The heron stood in the reeds. ".repeat(120)}`;
/** A chat that is worth a summary, and the summary that was written of it. */
async function prepared(whileAway?: object) {
  const { chat, manager } = await start(whileAway);
  await say(chat, LONG);
  await say(chat, "And the last thing was the fern.");
  await until(() => now().includes("prepared"), "the summary to be on record");
  return { chat, manager };
}
const last = () => JSON.stringify(fixture.requests.at(-1)!.messages);

/** Without the marks for the cache, which move on, and the effort, which always comes last. */
const plain = ({ messages }: MessagesRequest) =>
  messages
    .filter(({ role }) => role !== "system")
    .map(({ role, content }) => {
      const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
      return JSON.stringify([role, blocks]).replaceAll(/,"cache_control":\{[^}]*\}/gu, "");
    });

test("the summary is asked for as the next message of the conversation, so that all is cached", async () => {
  await prepared();
  const [before, request] = fixture.requests.slice(-2) as [MessagesRequest, MessagesRequest];
  expect(asksForSummary(request)).toBe(true);
  expect(plain(request).slice(0, -2)).toEqual(plain(before));
  for (const field of ["system", "tools", "toolChoice", "thinking", "effort", "model"] as const)
    expect(request[field]).toEqual(before[field]);
  expect(usage.at(-1)).toMatchObject({ surface: "compaction" });
});

test("whoever comes back soon finds every word", async () => {
  const { chat } = await prepared();
  expect(await say(chat, "Back already.")).toBe("completed");
  expect(last()).toContain("stood in the reeds");
  expect(last()).not.toContain(SUMMARY);
  expect(now()).not.toContain("compaction");
});

test.each(["still running", "started again"])(
  "after an hour, the summary stands for what it covers in a daemon that is %s",
  async (daemon) => {
    let { chat, manager } = await prepared();
    if (daemon === "started again") {
      await manager.close();
      ({ chat, manager } = await start());
    }
    const requests = fixture.requests.length;
    setSystemTime(Date.now() + 2 * HOUR);
    expect(await say(chat, "Good evening.")).toBe("completed");
    expect(fixture.requests[requests]!.lastUserText).toContain("Good evening.");
    const request = JSON.stringify(fixture.requests[requests]!.messages);
    expect(request).toContain(SUMMARY);
    expect(request).toContain("the last thing was the fern");
    expect(request).not.toContain("stood in the reeds");
    expect(now().filter((kind) => kind === "compaction")).toHaveLength(1);
  },
);

test("it is put in place while they are still away, before a call or anything else begins", async () => {
  const { chat } = await prepared({ applyAfterMs: 0 });
  await until(() => now().includes("compaction"), "the summary to be in place");
  await say(chat, "Hello again.");
  expect(last()).toContain(SUMMARY);
  expect(last()).not.toContain("stood in the reeds");
});

/** A chat whose summary is being written now, and does not end until `resume`. */
async function beingPrepared() {
  const { chat, manager } = await start();
  await say(chat, LONG);
  fixture.answer((text) => {
    if (!isAsked(text)) return undefined;
    fixture.pause();
    return SUMMARY;
  });
  await say(chat, "And the last thing was the fern.");
  await until(() => fixture.requests.some(asksForSummary), "the summary to be asked for");
  return { chat, manager };
}

test("a message that comes while the summary is written ends that, and the thread keeps all", async () => {
  const { chat } = await beingPrepared();
  const saying = say(chat, "Wait, one more thing.");
  await until(() => fixture.cancelled === 1, "the summary to be broken off");
  fixture.resume();
  expect(await saying).toBe("completed");
  const request = fixture.requests.findLast(({ lastUserText }) => lastUserText.includes("Wait"))!;
  expect(JSON.stringify(request.messages)).toContain("stood in the reeds");
  expect(now()).not.toContain("compaction");
});

test("a daemon that stops while the summary is written has all of the thread again", async () => {
  const { manager } = await beingPrepared();
  await manager.close();
  fixture.resume();
  expect(now()).not.toContain("prepared");
  const { chat } = await start();
  setSystemTime(Date.now() + 2 * HOUR);
  expect(await say(chat, "Good evening.")).toBe("completed");
  const request = fixture.requests.findLast(({ lastUserText }) =>
    lastUserText.includes("evening"),
  )!;
  expect(JSON.stringify(request.messages)).toContain("stood in the reeds");
});

test("nothing is written while something is open, and what opens later keeps the words", async () => {
  let looks = 0;
  const { chat } = await start({}, { isAtRest: () => (looks++, isAtRest) });
  isAtRest = false;
  await say(chat, LONG);
  const before = looks;
  await say(chat, "And the last thing was the fern.");
  await until(() => looks > before, "a look at what is open");
  expect(fixture.requests.some(asksForSummary)).toBe(false);

  isAtRest = true;
  await say(chat, "Now nothing is open.");
  await until(() => now().includes("prepared"), "the summary to be on record");
  isAtRest = false;
  setSystemTime(Date.now() + 2 * HOUR);
  await say(chat, "Good evening.");
  expect(last()).toContain("stood in the reeds");
  expect(now()).not.toContain("compaction");
});

test("only a run of the owner's chat is followed by a summary", async () => {
  const prepareAfterMs = 54_321;
  const timers = spyOn(globalThis, "setTimeout");
  cleanup.push(() => timers.mockRestore());
  const waits = () => timers.mock.calls.filter(([, ms]) => ms === prepareAfterMs);
  setSystemTime(Date.now());
  const { chat } = await start({ prepareAfterMs });
  await say(chat, LONG, false);
  // The next one begins only once the one before has ended.
  await say(chat, "And the last thing was the fern.", false);
  await say(chat, "And one more.");
  await until(() => waits().length > 0, "the wait for a summary");
  expect(waits()).toHaveLength(1);
});

const only = (summary: string) => () =>
  fixture.answer((text) => (isAsked(text) ? summary : undefined));
test.each([
  ["Anthropic refuses it", () => fixture.refuseOnce(400, "{}")],
  ["it is empty", only(" ")],
  ["it is a tool call", () => fixture.callToolOnce()],
  ["it is cut off", () => endWith("max_tokens")],
  ["it is as long as what it covers", only(LONG + LONG)],
] as const)("the thread stays as it is if %s", async (_, spoil) => {
  const { chat } = await start();
  await say(chat, LONG);
  // Set as the answer before it ends, so that the next request is the one for the summary.
  fixture.answer((text) => {
    if (!isAsked(text)) queueMicrotask(spoil);
    return undefined;
  });
  await say(chat, "And the last thing was the fern.");
  await until(() => usage.some(({ surface }) => surface === "compaction"), "the end of it");
  fixture.answer(() => undefined);
  endWith();
  setSystemTime(Date.now() + 2 * HOUR);
  expect(await say(chat, "Good evening.")).toBe("completed");
  const request = fixture.requests.findLast(({ lastUserText }) =>
    lastUserText.includes("evening"),
  )!;
  expect(JSON.stringify(request.messages)).toContain("stood in the reeds");
  expect(now().filter((kind) => kind === "prepared" || kind === "compaction")).toEqual([]);
});

test("a summary for later goes with anything that is taken back from before it", async () => {
  await prepared();
  const at = now().indexOf("prepared");
  const { changed } = cutRecords(records, 2);
  expect(JSON.parse(changed.get(at)!)).toEqual({ removed: {} });
  // What was read only after it is no part of it.
  expect(cutRecords(records, at + 1).changed.has(at)).toBe(false);
});
