import { z } from "zod";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import type { ExplorerRoute } from "./explorers.ts";

/** Models stand in for planning and call summaries. Each read goes through the runtime binding. */
export function scriptedExplorers(
  plan: unknown[] | ((request: { catalog: Record<string, unknown>; words: string }) => unknown[]),
  wanted = () => true,
  summarize?: (input: { words: string; heard: string[]; results: string[] }) => string,
) {
  const asked: string[] = [];
  const plans: string[] = [];
  const summaries: string[][] = [];
  const brain = makeFakeBrainFactory((_id, prompt) => {
    const request = JSON.parse(prompt);
    if (request.results) {
      summaries.push(request.results);
      if (summarize) return summarize(request);
      return request.results
        .map((row: string) => {
          const { name, result } = JSON.parse(row);
          return (
            name +
            " on Friday: " +
            (Array.isArray(result) ? result.join(" ") : result.split(". ")[0])
          );
        })
        .join("\n");
    }
    plans.push(prompt);
    return JSON.stringify(typeof plan === "function" ? plan(request) : plan);
  });
  return {
    asked,
    plans,
    summaries,
    get runs() {
      return plans.length;
    },
    brain: { createEphemeral: brain.createSubagent, discard: brain.discard },
    model: () => ({ instanceId: "test", model: "fixture", options: [] }),
    web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
    judge: async (dialogue) => {
      asked.push(dialogue.at(-1)!.text);
      return wanted();
    },
  } satisfies ExplorerRoute & {
    asked: string[];
    plans: string[];
    runs: number;
    summaries: string[][];
  };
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
