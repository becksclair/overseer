import type {
  OperatorContract,
  OperatorDispatchContext,
  OperatorModelSelection,
} from "@overseer/operator-contract";

/** The part of the Brain that answers one prompt on a thread of its own and is then discarded. */
export type OneShotBrain = {
  createEphemeral(
    childId: string,
    model: OperatorModelSelection,
    systemPrompt: string,
    options?: { admit?: () => boolean; onTextDelta?: (delta: string) => void },
  ): Promise<OperatorContract>;
  discard(operator: OperatorContract): Promise<void>;
};

/** One prompt without tools. Resolves to the final text, or undefined when there is none in time. */
export async function brainReply(input: {
  brain: OneShotBrain;
  model: OperatorModelSelection;
  childId: string;
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
  /** Asked right before the prompt goes out. */
  mayAsk?: () => boolean;
  onTextDelta?: (delta: string) => void;
  usageCall?: OperatorDispatchContext["usageCall"];
}): Promise<string | undefined> {
  const { brain, childId, signal } = input;
  let operator: OperatorContract | undefined;
  try {
    operator = await brain.createEphemeral(childId, input.model, input.systemPrompt, {
      admit: () => !signal.aborted,
      onTextDelta: input.onTextDelta,
    });
    const events = await operator.events(signal);
    if (input.mayAsk?.() === false) return undefined;
    const sent = await operator.dispatch(
      { kind: "prompt", text: input.prompt, commandId: childId, ingestionPolicy: "exclude" },
      { usageCall: input.usageCall },
    );
    if (sent.kind !== "accepted") return undefined;

    let reply: string | undefined;
    for await (const event of events) {
      if (event.kind === "assistant-text") reply = event.text;
      if (event.kind === "completed") return signal.aborted ? undefined : reply;
      if (event.kind === "failed" || event.kind === "cancelled") return undefined;
    }
    return undefined;
  } finally {
    if (operator) await brain.discard(operator).catch(() => undefined);
  }
}

/** Who reads a finished call. It has no tools, so nothing said there can do more than be told. */
export type CallReader =
  | {
      brain: OneShotBrain;
      model: (phoneSessionId: string) => OperatorModelSelection;
      timeoutMs?: number;
    }
  /** Answers a prompt without a Brain, for a lab. */
  | { ask: (systemPrompt: string, prompt: string) => Promise<string | undefined> };

export const readCall = (
  reader: CallReader,
  what: string,
  systemPrompt: string,
  call: object,
  phoneSessionId: string,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const prompt = JSON.stringify(call);
  return "ask" in reader
    ? reader.ask(systemPrompt, prompt)
    : brainReply({
        brain: reader.brain,
        model: reader.model(phoneSessionId),
        childId: `${what}-${crypto.randomUUID()}`,
        systemPrompt,
        prompt,
        signal: AbortSignal.any([
          AbortSignal.timeout(reader.timeoutMs ?? 60_000),
          ...(signal ? [signal] : []),
        ]),
      });
};

/** The JSON in a reply, with or without a Markdown fence around it. */
export const replyJson = (reply: string): unknown =>
  JSON.parse(
    reply
      .trim()
      .replace(/^```(?:json)?\s*/iu, "")
      .replace(/\s*```$/u, ""),
  );
