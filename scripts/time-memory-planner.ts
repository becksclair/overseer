/**
 * OVERSEER_VOICE_PURPOSE=memory-planner bun --no-env-file scripts/time-memory-planner.ts --real
 * Six isolated calls to the explorer planner. No daemon, history, tools or memory service.
 * Omit --real to exercise the stream decoder with synthetic timing instead.
 */
import { brainReply } from "../apps/control/src/brain-reply.ts";
import { streamSelections, sweepCatalog, sweepPrompt } from "../apps/control/src/explorer-sweep.ts";
import { memoryRecallInput } from "../apps/control/src/hindsight-memory.ts";
import { DEFAULT_BRAIN_MODEL } from "../apps/control/src/operator-drivers.ts";
import { BRAIN_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { openPaidRun } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const cases = [
  "Which tickets did we buy for the island ferry, and where did we save them?",
  "Which calendar did I ask you to use for pottery after the mix-up? Check my class for Friday too.",
  "Did we ever settle on a fabric for the green chair? Check the note from the shop.",
  "Where did we leave the signed lease on my phone? Did we send it to the agent?",
  "What did I say I wanted for breakfast at the lodge? Can you find their latest menu?",
  "Remember the meetup we moved twice? When is it now, and which door did Jo recommend?",
];
const real = process.argv.includes("--real");
if (real) openPaidRun(0.3);
const meter = real ? meterCalls() : undefined;
const brain = real
  ? new BrainOperatorManager({
      systemPrompt: sweepPrompt,
      credentialsFile: process.env.OVERSEER_BRAIN_CREDENTIALS,
      onUsage: meter!.observe,
    })
  : undefined;
const model = {
  instanceId: BRAIN_PROVIDER,
  model: DEFAULT_BRAIN_MODEL,
  options: [{ id: "reasoningEffort", value: "none" }],
};
const search = memoryRecallInput;
const term = search.shape.query;
const empty = search.omit({ query: true });
const schemas = {
  memory_recall: memoryRecallInput,
  peek_context: empty.extend({ focus: term }),
  obsidian_search: search,
  search_mail: search,
  find_files: empty.extend({ folder: term, name: term.optional() }),
  list_phone_files: empty,
  calendar_list_upcoming: empty.extend({ from: term, to: term }),
  list_reminders: empty,
  public_web_search: search,
};
const { catalog, plan } = await sweepCatalog(
  {
    tools: Object.entries(schemas).map(([name, inputSchema]) => ({
      name,
      inputSchema,
      description: name,
    })),
    invoke: async () => ({ kind: "unavailable" }),
  },
  new AbortController().signal,
  "synthetic",
);
try {
  for (const [index, words] of cases.entries()) {
    const release = await meter?.hold(0.05);
    if (meter && !release) throw Error(meter.refusal(0.05));
    try {
      let memoryMs: number | undefined;
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      const stream = streamSelections((row) => {
        if (plan(JSON.stringify([row])).some((r) => r.name === "memory_recall"))
          memoryMs ??= elapsed();
      });
      const reply = brain
        ? await brainReply({
            brain,
            childId: crypto.randomUUID(),
            model,
            systemPrompt: sweepPrompt,
            prompt: JSON.stringify({ catalog, lines: [], words, now: new Date().toISOString() }),
            signal: AbortSignal.timeout(30000),
            onTextDelta: stream,
          })
        : '[[1,"sample"],[2,"sample"]]';
      if (!brain) for (const c of reply!) stream(c);
      const planMs = elapsed();
      if (!reply) throw Error("Planner did not finish");
      const reads = plan(reply);
      const selected = reads.some((read) => read.name === "memory_recall");
      const first = memoryMs ?? (selected ? planMs : null);
      console.log(
        JSON.stringify({
          model: brain ? model.model : "fixture",
          case: index + 1,
          firstMemoryMs: first,
          planMs,
          leadMs: first === null ? null : planMs - first,
          streamed: memoryMs !== undefined,
          reads: reads.length,
        }),
      );
    } finally {
      release?.();
    }
  }
} finally {
  await brain?.close();
}
