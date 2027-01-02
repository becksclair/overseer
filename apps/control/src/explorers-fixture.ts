import { z } from "zod";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import type { ExplorerRoute } from "./explorers.ts";

/** Each reader gets a real binding from the runtime. Only its model is scripted. */
export function scriptedExplorers(
  read: (tools: OperatorToolBinding, index: number) => Promise<string>,
  wanted = () => true,
) {
  const asked: string[] = [];
  let runs = 0;
  const brain = makeFakeBrainFactory((_id, _prompt, _turn, tools) => read(tools!, ++runs), []);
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

export const inventedRecords = (records: Record<string, string[]>): OperatorToolBinding => ({
  tools: Object.keys(records).map((name) => ({
    name,
    description: name,
    inputSchema: z.strictObject({}),
  })),
  invoke: async (name) => ({ kind: "untrusted", source: name, data: records[name] }),
});
