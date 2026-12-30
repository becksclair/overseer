/**
 * The owner's chat with Claude from end to end, on a clock of its own: messages, jobs with many
 * tools, updates that change the tools, restarts and hours in which nobody writes. Claude is the
 * fixture, which reports for each request what Anthropic would. Everything said is invented.
 */
import type { OperatorContract, OperatorToolBinding } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import type { stoppedClock } from "@overseer/test-support/clock";
import { z } from "zod";
import type {
  BrainCompactionEvent,
  BrainOperatorOptions,
  BrainTranscriptRecord,
} from "../index.ts";
import {
  fixtureAnthropicCredentials,
  type MessagesRequest,
  type SseEvent,
  startAnthropicFixture,
} from "./anthropic-fixture.ts";
import { DEFAULT_AWAY_TIMES } from "../compaction.ts";
import { claudeMeter, type Metered } from "./claude-meter.ts";
import { untilTerminal } from "./operator-fixture.ts";
import { OwnersManager } from "./owners-manager.ts";

/** One request's answer: calls to tools, each with the size of its result, or words. */
export type Step = { calls: readonly Call[] } | { says: string };
type Call = { name: string; asks?: number; returns: number; brings?: Definitions };
/** What each tool is for, with the size of its definition. */
export type Definitions = Record<string, { size: number; version: string }>;

const MODEL = {
  instanceId: "anthropic",
  model: "claude-sonnet-5-6",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const WORDS =
  "the ferry leaves from old harbour early and we could take some bread with us before it gets dark there".split(
    " ",
  );
/** One word in so many is a number, which makes the text as dense for Claude as that of a real chat. */
const NUMBERED = 11;
/** Words that carry no fact, never the same twice for another seed. */
export function filler(chars: number, seed: string): string {
  let n = [...seed].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 2147483647, 7);
  let text = "";
  while (text.length < chars) {
    n = (n * 48271 + 11) % 2147483647;
    text += n % NUMBERED ? `${WORDS[n % WORDS.length]} ` : `${n % 997} `;
  }
  return text.slice(0, chars);
}

const isForSummary = (text: string) => text.includes("Write nothing but the summary");

/** What every definition has besides the words on what it is for. */
const FRAME = 520;

const binding = (
  definitions: () => Definitions,
  invoke: OperatorToolBinding["invoke"],
): OperatorToolBinding => ({
  get tools() {
    return Object.entries(definitions()).map(([name, { size, version }]) => ({
      name,
      description: `${version}. ${filler((size - FRAME) * 0.7, name + version)}`,
      inputSchema: z.looseObject({
        about: z.string().describe(filler((size - FRAME) * 0.3, version + name)),
      }),
    }));
  },
  invoke,
});

export async function chatRehearsal(
  clock: ReturnType<typeof stoppedClock>,
  options: Partial<BrainOperatorOptions> = {},
) {
  const fixture = startAnthropicFixture();
  const meter = claudeMeter();
  const records: BrainTranscriptRecord[] = [];
  const compactions: BrainCompactionEvent[] = [];
  const requests: (Metered & {
    asked: string;
    tools: Definitions;
    sent: string;
    raw: MessagesRequest;
  })[] = [];
  const steps: Step[] = [];
  let summary = "Nothing much.";
  let tools: Definitions = {};
  let calls = 0;
  /** How often a summary was begun, also those that came to nothing. */
  let begun = 0;
  let asked = "";

  fixture.editStream(() => {
    const request = fixture.requests.at(-1)!;
    const isSummary = isForSummary(request.lastUserText);
    const metered = meter(request);
    requests.push({
      ...metered,
      asked: isSummary ? "summary" : asked,
      tools: { ...tools },
      sent: JSON.stringify([request.system, request.messages]),
      raw: request,
    });
    const step: Step = isSummary ? { says: summary } : (steps.shift() ?? { says: "All right." });
    return answer(step, metered);
  });

  const answer = (step: Step, { read, write, input }: Metered): SseEvent[] => {
    const id = ++calls;
    const thought = filler(300, `thought ${id}`);
    const blocks: [object, object[]][] = [
      [
        { type: "thinking", thinking: "", signature: "" },
        [
          { type: "thinking_delta", thinking: thought },
          { type: "signature_delta", signature: `fixture${id}`.padEnd(1_400, "s") },
        ],
      ],
      ...("says" in step
        ? [text(step.says)]
        : step.calls.map((call, index): [object, object[]] => [
            { type: "tool_use", id: `toolu_${id}_${index}`, name: call.name, input: {} },
            [{ type: "input_json_delta", partial_json: JSON.stringify(argumentsOf(call)) }],
          ])),
    ];
    return [
      [
        "message_start",
        {
          message: {
            id: `msg_${id}`,
            type: "message",
            role: "assistant",
            model: MODEL.model,
            content: [],
            stop_reason: null,
            usage: {
              input_tokens: input,
              cache_read_input_tokens: read,
              cache_creation_input_tokens: write,
              output_tokens: 1,
            },
          },
        },
      ],
      ...blocks.flatMap(streamed),
      [
        "message_delta",
        {
          delta: { stop_reason: "says" in step ? "end_turn" : "tool_use" },
          usage: { output_tokens: 100 },
        },
      ],
      ["message_stop", {}],
    ];
  };

  const results = new Map<string, Call>();
  const argumentsOf = (call: Call) => {
    const about = `${call.name} ${results.size + 1} ${filler(call.asks ?? 60, String(results.size))}`;
    results.set(about, call);
    return { about };
  };

  const manager = async () => {
    const made = new OwnersManager({
      systemPrompt: `You are the owner's assistant. ${filler(6_300, "prompt")}`,
      anthropicKeyFile: await fixtureAnthropicCredentials(),
      anthropicTestBaseUrl: fixture.baseUrl,
      transcripts: {
        load: () => structuredClone(records),
        commit: (_, record) => void records.push(structuredClone(record)),
      },
      isAtRest: () => true,
      onCompacted: (event) => void compactions.push(event),
      onUsage: ({ surface }) => void (surface === "compaction" && begun++),
      ...options,
    });
    return made;
  };
  let current = await manager();
  let chat: OperatorContract = await current.create("chat", 1, MODEL);

  let commands = 0;
  const kinds = () => records.map(({ kind }) => kind);
  return {
    requests,
    records,
    compactions,
    kinds,
    get begun() {
      return begun;
    },
    /** From now on the tools of the chat are these. */
    use(definitions: Definitions) {
      tools = definitions;
    },
    /** What the next summary says. */
    summarize(text: string) {
      summary = text;
    },
    /** One message of the owner, and all that is done for it. */
    async say(words: string, ...script: Step[]) {
      asked = words;
      steps.push(...script);
      let extra: Definitions = {};
      const events = (await chat.events())[Symbol.asyncIterator]();
      const own = tools;
      const accepted = await chat.dispatch(
        { kind: "prompt", text: words, commandId: `c${++commands}` },
        {
          isChat: true,
          background: () => ({ text: filler(2_100, `now ${commands}`), sources: [] }),
          tools: binding(
            () => ({ ...own, ...extra }),
            async (_, input) => {
              const { about } = input as { about: string };
              const call = results.get(about)!;
              if (call.brings) extra = { ...extra, ...call.brings };
              tools = { ...own, ...extra };
              return { kind: "ok", data: { body: filler(call.returns, about) } };
            },
          ),
        },
      );
      if (accepted.kind !== "accepted") throw new Error(JSON.stringify(accepted));
      const end = (await clock.through(untilTerminal(events))).at(-1)!;
      tools = own;
      if (end.kind !== "completed") throw new Error(JSON.stringify(end));
      if (steps.length) throw new Error(`${steps.length} steps were not asked for`);
    },
    /**
     * Nobody writes for so long. Time stands still while a summary is written, so whether there is
     * to be one has to be said.
     */
    async away(ms: number, writes?: "a summary") {
      const before = begun;
      const first = Math.min(ms, DEFAULT_AWAY_TIMES.prepareAfterMs);
      await clock.skip(first);
      if (writes) {
        const last = () => kinds().lastIndexOf("prepared") > kinds().lastIndexOf("message");
        await until(() => begun > before && last(), "the summary to be on record");
      }
      await clock.skip(ms - first);
      if (!writes && begun > before) throw new Error("A summary was begun");
    },
    /** The daemon ends and starts again, as with each update. */
    async restart() {
      const { target } = chat;
      await current.close();
      current = await manager();
      chat = await current.bind(target);
    },
    async stop() {
      await current.close();
      await fixture.stop();
    },
  };
}

const streamed = ([content_block, deltas]: [object, object[]], index: number): SseEvent[] => [
  ["content_block_start", { index, content_block }],
  ...deltas.map((delta): SseEvent => ["content_block_delta", { index, delta }]),
  ["content_block_stop", { index }],
];

const text = (said: string): [object, object[]] => [
  { type: "text", text: "" },
  [{ type: "text_delta", text: said }],
];
