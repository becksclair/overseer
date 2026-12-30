import { channel } from "node:diagnostics_channel";
import { outsideSources } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources, type Sources, type VoiceLocale } from "@overseer/protocol";
import { z } from "zod";
import { spokenWithOwner } from "./card-language.ts";
import { note } from "./diagnostic-note.ts";
import { untilAborted } from "./live-context-briefing.ts";
import { hoursGuidance } from "./device-tools.ts";
import { messageWakeInstructions } from "./message-wake-instructions.ts";
import type { Incoming } from "./message-wakes.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { objectiveLookups } from "./objective-lookups.ts";
import {
  UNATTENDED_TIME_MS,
  runUnattended,
  lookupResult,
  type ObjectiveBrain,
} from "./objective-runner.ts";
import { clockIn } from "./owner-clock.ts";

const decision = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1)
    .describe("Briefly, what makes this worth saying or better left quiet?"),
  message: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Your message to the owner. Omit for silence."),
});

const trace = channel("overseer.message-wake");

export async function considerMessages(options: {
  brain: ObjectiveBrain;
  reads: (id: string, signal: AbortSignal) => OperatorToolBinding;
  runId: string;
  signal: AbortSignal;
  messages: Incoming[];
  conversation: () => { lines: unknown; checking?: unknown; sources: Sources };
  rules: () => string | undefined;
  /** What she speaks with the owner in the conversation that a message would go to. */
  language: VoiceLocale;
  timeZone?: string | undefined;
}) {
  const { brain, runId, reads, messages, rules } = options;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(UNATTENDED_TIME_MS)]);
  signal.throwIfAborted();
  const tools = chooseObjectiveTools(objectiveLookups({ ...brain, reads })({ id: runId }, signal));
  const sources: Sources[] = [[{ kind: "whatsapp" }]];
  const look = async (name: string, args: unknown, call: Parameters<typeof tools.invoke>[2]) => {
    const result = await tools.invoke(name, args, {
      ...call,
      signal: call.signal ? AbortSignal.any([call.signal, signal]) : signal,
    });
    signal.throwIfAborted();
    trace.publish({ runId, at: Date.now(), call: { name, args, result } });
    const read = lookupResult.safeParse(result);
    if (read.success) sources.push(outsideSources(read.data));
    return result;
  };
  const facts = await untilAborted(
    Promise.all(
      tools.tools
        .filter(({ name }) =>
          ["read_errand_lists", "calendar_list_upcoming", "read_phone_calendar"].includes(name),
        )
        .map(async ({ name }) => ({
          name,
          result: await look(name, {}, { toolCallId: crypto.randomUUID(), signal }).catch(() => ({
            kind: "unavailable",
          })),
        })),
    ),
    signal,
  );
  signal.throwIfAborted();
  // An objective may have written to the owner while we were reading the calendar.
  const conversation = options.conversation();
  sources.push(conversation.sources);
  const background = {
    now: clockIn(options.timeZone).full(new Date().toISOString()),
    conversation: conversation.lines,
    objectivesBeingCheckedNow: conversation.checking,
    facts,
    incoming: messages.map(({ title, summary, time }) => ({ from: title, text: summary, time })),
  };
  trace.publish({ runId, at: Date.now(), key: messages.map((m) => m.key).join(","), background });
  let answer: z.output<typeof decision> | undefined;
  const run = untilAborted(
    runUnattended({
      ...brain,
      ownerLanguage: options.language,
      runId,
      signal,
      rules,
      instructions: [
        messageWakeInstructions(hoursGuidance(tools.tools)),
        spokenWithOwner(options.language),
      ].join("\n\n"),
      background,
      sources: joinSources(sources),
      text: "Consider the incoming messages now and decide whether to write.",
      tools: {
        tools: [
          ...tools.tools,
          {
            name: "write_to_owner",
            description: "Finish with one private message or silence.",
            inputSchema: decision,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, call) {
          if (signal.aborted || answer || call.signal?.aborted)
            return { kind: "denied", reason: "The wake has ended" };
          if (name !== "write_to_owner") return look(name, args, call);
          answer = decision.parse(args);
          sources.push(call.sources ?? []);
          return { submitted: true };
        },
      },
    }),
    signal,
  );
  await run
    .catch((error) => {
      // The accepted tool call is final even if the stream breaks on its way out.
      if (!answer) throw error;
    })
    .finally(() => void brain.nodeRepl?.closeSession(runId).catch(() => undefined));
  options.signal.throwIfAborted();
  if (!answer) throw new Error("The wake ended without a decision");
  trace.publish({
    runId,
    at: Date.now(),
    decision: { send: !!answer.message, reason: answer.reason },
  });
  note("message_wake.decided", { runId, send: !!answer.message });
  return { message: answer.message, sources: joinSources(sources) };
}
