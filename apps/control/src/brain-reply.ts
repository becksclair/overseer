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
    options?: { admit?: () => boolean },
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
  usageCall?: OperatorDispatchContext["usageCall"];
}): Promise<string | undefined> {
  const { brain, childId, signal } = input;
  let operator: OperatorContract | undefined;
  try {
    operator = await brain.createEphemeral(childId, input.model, input.systemPrompt, {
      admit: () => !signal.aborted,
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

/** The JSON in a reply, with or without a Markdown fence around it. */
export const replyJson = (reply: string): unknown =>
  JSON.parse(
    reply
      .trim()
      .replace(/^```(?:json)?\s*/iu, "")
      .replace(/\s*```$/u, ""),
  );
