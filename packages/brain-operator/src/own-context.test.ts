/** A request that is answered from what belongs to it alone, in a thread that has others too. */
import { afterEach, expect, test } from "bun:test";
import {
  operatorModelSelectionSchema,
  type OperatorContract,
  type OperatorDispatchContext,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { type BrainTranscriptRecord, continuedRecords } from "./index.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";
import { OwnersManager } from "./testing/owners-manager.ts";

const TERRA = {
  instanceId: "openai-codex",
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "low" }],
};
const tools: OperatorToolBinding = {
  tools: [
    {
      name: "lookup",
      description: "Looks up",
      inputSchema: operatorModelSelectionSchema.partial(),
    },
  ],
  invoke: async () => "found",
};
/** What a prompt of the event brings, the first one or a later one. */
const ofEvent = (line: string): OperatorDispatchContext => ({
  tools,
  continues: "event",
  ownContext: { conversation: [line], sources: [] },
});

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

async function setup(compactAtTokens?: number) {
  const codex = startCodexSseFixture();
  cleanup.push(() => codex.stop());
  const records: BrainTranscriptRecord[] = [];
  /** What was condensed, and how many requests the model had got by then. */
  const condensed: { after: number; text: string }[] = [];
  let operator: OperatorContract;
  /** The thread, from its records after the first time. */
  const start = async () => {
    const manager = new OwnersManager({
      systemPrompt: "Synthetic thread",
      credentialsFile: await fixtureCredentials(),
      baseUrl: codex.baseUrl,
      transcripts: {
        load: () => records,
        commit: (_, record) => void records.push(record),
      },
      ...(compactAtTokens && {
        compaction: {
          compactAtTokens,
          backgroundTriggerTokens: compactAtTokens,
          keepRecentTokens: 40,
          summarize: async ({ messages }) => {
            condensed.push({ after: codex.requests.length, text: JSON.stringify(messages) });
            return "What was said before.";
          },
        },
      }),
    });
    cleanup.push(() => manager.close());
    operator = await manager.create("voice", 1, TERRA);
  };
  await start();
  return {
    codex,
    condensed,
    restart: start,
    /** Goes on in a new thread, as for another model. */
    async move() {
      records.splice(0, Infinity, ...continuedRecords(records, "Synthetic thread").records);
      await start();
    },
    /** Runs one prompt to its end, and returns all that the model was sent for it. */
    async send(commandId: string, text: string, context: OperatorDispatchContext = { tools }) {
      const controller = new AbortController();
      cleanup.push(() => controller.abort());
      const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
      const sent = await operator.dispatch({ kind: "prompt", text, commandId }, context);
      expect(sent.kind).toBe("accepted");
      expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
      controller.abort();
      const { unspoken, dialogue, tools: offered } = codex.requests.at(-1)!;
      return { text: [unspoken, ...dialogue].join("\n"), offered };
    },
  };
}

test("such a request and the rest of its thread get nothing of each other", async () => {
  const { send, restart, move } = await setup();
  await send("ferns", "Water the ferns");

  const event = await send("event", "Sarah wrote", ofEvent("Ottilie is my aunt"));
  expect(event.offered).toEqual(["lookup"]);
  expect(event.text).toContain("Ottilie is my aunt");
  expect(event.text).not.toContain("ferns");

  const moss = await send("moss", "Water the moss");
  expect(moss.offered).toEqual(["lookup"]);
  expect(moss.text).toContain("Water the ferns");
  for (const words of ["Sarah", "Ottilie"]) expect(moss.text).not.toContain(words);

  // It goes on with what was done for it before, also in a new daemon and with another model.
  const steps = { settled: () => {}, restarted: restart, moved: move };
  for (const [id, step] of Object.entries(steps)) {
    await step();
    const later = await send(id, `Its card is ${id}`, ofEvent("Ottilie has a boat"));
    expect(later.offered).toEqual(["lookup"]);
    for (const words of ["Sarah wrote", "Echo: Sarah wrote", "Ottilie has a boat"])
      expect(later.text).toContain(words);
    for (const words of ["ferns", "moss"]) expect(later.text).not.toContain(words);
  }
  for (const id of ["now", "restarted"]) {
    const last = await send(`last-${id}`, "And now?");
    expect(last.offered).toEqual(["lookup"]);
    for (const words of ["ferns", "moss"]) expect(last.text).toContain(words);
    for (const words of ["Sarah", "Its card", "Ottilie"]) expect(last.text).not.toContain(words);
    await restart();
  }
});

test("such requests do not count towards the size of the thread, however many there are", async () => {
  const { codex, condensed, send, restart } = await setup(1_500);
  codex.countTokens();
  codex.answer(() => "Fine.");
  const before = await send("ferns", "Water the ferns");
  for (const id of ["one", "two", "three"])
    await send(id, `Sarah wrote ${"a lot ".repeat(700)}`, {
      ...ofEvent("Ottilie is my aunt"),
      continues: id,
    });
  for (const id of ["moss", "tides"]) {
    const next = await send(id, "And now?");
    expect(next.text.length).toBeLessThan(before.text.length + 1_000);
    await restart();
  }
  expect(condensed).toEqual([]);

  // What the owner says still does.
  await send("long", `Water the moss ${"well ".repeat(1_500)}`);
  await send("last", "And now?");
  expect(condensed[0]!.text).toContain("Water the ferns");
  expect(condensed[0]!.text).not.toContain("Sarah");
});
