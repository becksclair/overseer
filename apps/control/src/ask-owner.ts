import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

/*
 * Work that a call asked for has nobody to talk to: what it ends with is its result. So it says with
 * this tool that it needs an answer first. Its request then stays open until the owner gives one.
 */

export const askOwnerTool = {
  name: "ask_owner",
  description:
    "Ask the owner what you need to know before you can finish this request, when nothing you can " +
    "read tells you. The request then waits for the answer, on the call and in the app, and goes on " +
    "in this thread once it is there. Your turn ends with this call. What is done already goes in " +
    "the text beside it. A reply without this call counts as the finished result, and an offer to " +
    "do more after a result belongs there.",
  inputSchema: z.strictObject({
    question: z
      .string()
      .trim()
      .min(1)
      .describe(
        "What the owner reads and hears, in their language and as plain text without markup: the " +
          "question, and what you found out that they need to answer it.",
      ),
  }),
  validateRawArguments: true,
  endsRun: true,
} as const;

/** `ask` tells whether the request can still wait for an answer. */
export const bindAskOwner = (ask: (question: string) => boolean): OperatorToolBinding => ({
  tools: [askOwnerTool],
  async invoke(name, args) {
    const input = askOwnerTool.inputSchema.safeParse(args);
    if (name !== askOwnerTool.name || !input.success)
      return {
        kind: "denied",
        reason: input.error ? z.prettifyError(input.error) : "Unknown tool",
      };
    if (!ask(input.data.question)) return { kind: "denied", reason: "This request is over." };
    return { status: "asked", note: "Your turn is over. Write nothing more." };
  },
});

/** What the work is told with the owner's answer, which has only their own words. */
export const answerNote = (question: string, request: string, leavesRest: boolean) =>
  `This is the owner's answer to the question that you asked with ${askOwnerTool.name}: ${JSON.stringify(question)}. Go on with the request that you asked it for: ${JSON.stringify(request)}. ${
    leavesRest
      ? "Whatever else the owner asks for in the same message is done elsewhere. Leave that part alone."
      : "Whatever else the owner asks for with the answer is yours to do as well."
  }`;

/** Goes with words that came after the answer that the work has, and are for the same question. */
export const correctionNote = (question: string, leavesRest: boolean) =>
  `This is for the question that you asked with ${askOwnerTool.name}: ${JSON.stringify(question)}. It came after the answer that you were given, and is the owner's newer word on it.${
    leavesRest
      ? " Whatever else the owner asks for in the same message is done elsewhere. Leave that part alone."
      : ""
  }`;

/** What a request is told whose words also answer what other work had asked. */
export const settledNote = (questions: readonly string[]) =>
  `A part of this message answers what other work had asked: ${JSON.stringify(questions)}. That is settled there, so leave that part alone and do only what else the message asks for.`;

/**
 * An answer is known by the owner's words that gave it, a request on a call or a typed message, and
 * by the question that it is for. So the same words never answer twice, and never become new work.
 */
const wordsId = (...words: readonly string[]) =>
  `answer:${new Bun.CryptoHasher("sha256").update(JSON.stringify(words)).digest("hex")}`;
export const spokenWordsId = (
  sessionId: string,
  call: { providerSessionId: string; providerCallId: string },
) => wordsId(sessionId, call.providerSessionId, call.providerCallId);
export const typedWordsId = (commandId: string) => wordsId("typed", commandId);
export const answerCommandId = (words: string, questionId: string) => `${words}:${questionId}`;
/** Whether the owner gave it in words, and not on a card. */
export const isInWords = (commandId: string) => commandId.startsWith("answer:");
/** Stands in for the ID of a provider's call where words correct an answer that the work has. */
export const correctionId = (words: string, taskId: string) => `${words}:${taskId}`;
/** The words that the ID of an answer or of a correction is for. */
export const wordsIn = (id: string) => id.split(":", 2).join(":");
/** When the owner said or typed words, by the clock of the daemon, and where in a call. */
export type SaidWhen = { at: number; leg?: string | undefined; startMs?: number | undefined };
/** Whether the owner said these before the others. How long either took to be matched says nothing. */
export const isOlder = (one: SaidWhen, other: SaidWhen) =>
  one.leg !== undefined && one.leg === other.leg
    ? one.startMs! < other.startMs!
    : one.at < other.at;
/** What is kept with an answer: whether the rest of its words is done elsewhere, and their time. */
export type AnswerMarks = { leavesRest: boolean; saidWhen: SaidWhen };
/** The prompt that brings an answer to its work. The operator has a receipt for the request itself. */
export const answeredId = (answer: { commandId: string }) => `answered:${answer.commandId}`;
