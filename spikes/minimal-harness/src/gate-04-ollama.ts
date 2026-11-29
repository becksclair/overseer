/**
 * Gate 0.4: the same Agent loop on the cheap lane, Ollama cloud models through the local daemon.
 *
 *   bun spikes/minimal-harness/src/gate-04-ollama.ts [runs] [model ...]
 *
 * Only the model and provider change; tools, prompt and loop are Gate 0.2's.
 */
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import {
  PHARMACY_FACT,
  saysPharmacyCloses,
  KATE_PROMPT,
  ollamaProvider,
  orphanedToolCalls,
  SPIKE_TOOLS,
  textOf,
} from "./harness.ts";

export type LaneRun = {
  model: string;
  ok: boolean;
  calledTool: boolean;
  answered: boolean;
  stopReason?: string;
  reply: string;
  ttftMs?: number;
  totalMs: number;
  error?: string;
};

/** One routine-style turn: must call lookup_fact and answer from its result. */
export async function ollamaTurn(modelId: string): Promise<LaneRun> {
  const models = createModels();
  models.setProvider(ollamaProvider([modelId]));
  const model = models.getModel("ollama", modelId);
  if (!model) throw new Error(`unknown model ${modelId}`);
  const agent = new Agent({
    initialState: { model, tools: SPIKE_TOOLS, systemPrompt: KATE_PROMPT },
    streamFn: models.streamSimple.bind(models),
  });
  const started = performance.now();
  let ttftMs: number | undefined;
  let calledTool = false;
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "tool_execution_start" && event.toolName === "lookup_fact")
      calledTool = true;
    if (
      ttftMs === undefined &&
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    )
      ttftMs = performance.now() - started;
  });
  const timeout = setTimeout(() => agent.abort(), 90_000);
  try {
    await agent.prompt(
      "When does the pharmacy close today? Check the notebook and give the time as it is written there.",
    );
  } finally {
    clearTimeout(timeout);
  }
  const last = agent.state.messages.at(-1);
  const stopReason = last?.role === "assistant" ? last.stopReason : undefined;
  const answered = saysPharmacyCloses(textOf(last));
  // The lookup must have succeeded and returned the pharmacy entry the answer is graded against.
  const lookupOk = agent.state.messages.some(
    (m) =>
      m.role === "toolResult" &&
      m.toolName === "lookup_fact" &&
      !m.isError &&
      JSON.stringify(m.content).includes(PHARMACY_FACT),
  );
  const ok =
    calledTool &&
    lookupOk &&
    answered &&
    stopReason === "stop" &&
    !orphanedToolCalls(agent.state.messages).length;
  return {
    model: modelId,
    ok,
    calledTool,
    answered,
    stopReason,
    reply: textOf(last).slice(0, 200),
    ttftMs: ttftMs && Math.round(ttftMs),
    totalMs: Math.round(performance.now() - started),
    error: last?.role === "assistant" ? last.errorMessage : undefined,
  };
}

if (import.meta.main) {
  const [runsArg, ...modelArgs] = process.argv.slice(2);
  const runs = Number(runsArg ?? 6);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a positive integer`);
  const modelIds = modelArgs.length
    ? modelArgs
    : ["gpt-oss:120b-cloud", "glm-5.3:cloud", "kimi-k2.6:cloud"];
  const summary = [];
  for (const modelId of modelIds) {
    const results: LaneRun[] = [];
    for (let i = 0; i < runs; i++) {
      const result = await ollamaTurn(modelId);
      results.push(result);
      console.error(JSON.stringify(result));
    }
    const ttfts = results.flatMap((r) => (r.ttftMs ? [r.ttftMs] : [])).toSorted((a, b) => a - b);
    const totals = results.map((r) => r.totalMs).toSorted((a, b) => a - b);
    summary.push({
      model: modelId,
      passRate: `${results.filter((r) => r.ok).length}/${runs}`,
      toolCalled: results.filter((r) => r.calledTool).length,
      medianTtftMs: ttfts[Math.floor(ttfts.length / 2)],
      medianTotalMs: totals[Math.floor(totals.length / 2)],
      errors: [...new Set(results.flatMap((r) => (r.error ? [r.error.slice(0, 160)] : [])))],
    });
  }
  console.log(JSON.stringify({ gate: "0.4", summary }, null, 2));
  if (!summary.every((s) => s.passRate === `${runs}/${runs}`)) process.exit(1);
}
