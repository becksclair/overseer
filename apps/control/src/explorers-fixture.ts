import { z } from "zod";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import type { ExplorerRoute } from "./explorers.ts";

/** Only the search plan is scripted. Each read goes through the runtime binding. */
export function scriptedExplorers(
  plan: unknown[] | ((request: { catalog: Record<string, unknown>; words: string }) => unknown[]),
  wanted = () => true,
) {
  const asked: string[] = [];
  let runs = 0;
  const brain = makeFakeBrainFactory((_id, prompt) => {
    runs++;
    return JSON.stringify(typeof plan === "function" ? plan(JSON.parse(prompt)) : plan);
  });
  return {
    asked,
    get runs() {
      return runs;
    },
    brain: { createEphemeral: brain.createSubagent, discard: brain.discard },
    model: () => ({ instanceId: "test", model: "fixture", options: [] }),
    web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
    judge: async (dialogue) => {
      asked.push(dialogue.at(-1)!.text);
      return wanted();
    },
  } satisfies ExplorerRoute & { asked: string[]; runs: number };
}

export const inventedRecords = (
  records: Record<string, string[] | (() => Promise<string>)>,
): OperatorToolBinding => ({
  tools: Object.keys(records).map((name) => ({
    name,
    description: name,
    inputSchema: z.strictObject({}),
  })),
  invoke: async (name) => {
    const record = records[name]!;
    return {
      kind: "untrusted",
      source: name,
      data: typeof record === "function" ? await record() : record,
    };
  },
});

/** Two independent records can arrive on either side of the answer. */
export function pairedReads(read: (index: number) => Promise<string>, wanted = () => true) {
  const explorers = scriptedExplorers(
    [
      ["mail", {}],
      ["phone", {}],
    ],
    wanted,
  );
  let reads = 0;
  const next = () => read(++reads);
  return {
    explorers,
    ownerConnections: () => [inventedRecords({ mail: next, phone: next })],
    get started() {
      return reads;
    },
  };
}
