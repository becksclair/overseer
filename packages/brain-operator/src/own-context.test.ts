/** A request that is answered from what belongs to it alone, in a thread that goes on as usual. */
import { afterEach, expect, test } from "bun:test";
import {
  operatorModelSelectionSchema,
  type OperatorContract,
  type OperatorDispatchContext,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import type { BrainTranscriptRecord } from "./index.ts";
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

test("such a request gets no more of the thread, and the thread has all of it", async () => {
  const { send, restart } = await setup();
  await send("ferns", "Water the ferns");

  const event = await send("event", "Sarah wrote", ofEvent("Ottilie is my aunt"));
  expect(event.offered).toEqual(["lookup"]);
  expect(event.text).toContain("Ottilie is my aunt");
  expect(event.text).not.toContain("ferns");

  const moss = await send("moss", "Water the moss");
  for (const words of ["Water the ferns", "Sarah wrote", "Echo: Sarah wrote"])
    expect(moss.text).toContain(words);
  // It was for that run alone.
  expect(moss.text).not.toContain("Ottilie");

  // It goes on with what was done for it before, also in a new daemon.
  for (const id of ["settled", "restarted"]) {
    const later = await send(id, `Its card is ${id}`, ofEvent("Ottilie has a boat"));
    expect(later.offered).toEqual(["lookup"]);
    for (const words of ["Sarah wrote", "Echo: Sarah wrote", "Ottilie has a boat"])
      expect(later.text).toContain(words);
    for (const words of ["ferns", "moss"]) expect(later.text).not.toContain(words);
    await restart();
  }
  const last = await send("last", "And now?");
  for (const words of ["ferns", "Sarah wrote", "moss", "settled", "restarted"])
    expect(last.text).toContain(words);
});

test("a long thread is not condensed for such a request, but after it", async () => {
  const { codex, condensed, send } = await setup(1_500);
  codex.countTokens();
  codex.answer(() => "Fine.");
  await send("ferns", `Water the ferns ${"well ".repeat(500)}`);
  await send("moss", `Water the moss ${"well ".repeat(200)}`);
  expect(condensed).toEqual([]);

  await send("event", `Sarah wrote ${"a lot ".repeat(500)}`, ofEvent("Ottilie is my aunt"));
  // Its answer reported how little it was sent, and not how long the thread is.
  const next = await send("next", "And now?");
  expect(condensed[0]!.after).toBe(3);
  expect(condensed[0]!.text).toContain("Water the ferns");
  expect(next.text).toContain("What was said before.");

  // The summary has what was done for it by now.
  const later = await send("settled", "Its card is settled", ofEvent("Ottilie has a boat"));
  expect(later.text).toContain("What was said before.");
  expect(later.text).not.toContain("And now?");
});
