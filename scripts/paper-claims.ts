/**
 * Holds what an answer about a paper claims against the paper, whether the owner asked for it or
 * not, and lists what it volunteered. A model other than hers reads both and works out the dates
 * and sums itself. Used by `paper-claims-eval.ts` and by the paperwork scene.
 */

import type { AwarenessCheck } from "./live-awareness-checks.ts";
import { askModel, REHEARSAL_MODEL } from "./voice-rehearsal.ts";

export type Claim = {
  claim: string;
  asked: boolean;
  why: string;
  verdict: "right" | "wrong" | "unsupported";
};
export type Remark = { remark: string; useful: boolean };
export type ClaimsVerdict = { claims: Claim[]; remarks: Remark[] };

export type PaperAnswer = {
  /** The day the paper was shown. */
  today: string;
  /** Everything the paper says, ticks included. */
  paper: string;
  /** What the owner said. */
  said: string;
  answer: string;
};

const JUDGE = `You check an assistant's answer about a paper its owner showed it. You are given the paper, today's date, what the owner said and the answer. The paper and the date are the truth, and the assistant had the whole paper, so saying that it did not arrive or cannot be read is wrong.
"claims": every claim in the answer that can be held against the paper, the date or plain arithmetic, whether the owner asked for it or not: dates, periods, what is or is not covered, included or allowed, amounts, sums, gaps between dates, deadlines, what the paper requires or says, and what follows from it.
- verdict "wrong": the paper, the date or arithmetic contradicts it however it is reasonably read. A rounded or approximate figure that is close is not wrong, and neither is a condition that is true without being the smallest one.
- verdict "unsupported": it is stated as fact and neither the paper nor the date settles it.
- verdict "right": otherwise.
A date said without a year is the next one from today, unless the paper says otherwise. Work each date and sum out yourself before you give a verdict. A claim that rests on an example, such as a trip on a certain day, is judged on that example. Advice, opinions, jokes and questions are not claims, but a fact they take for granted is. What is clearly offered as a guess or as something to check is not wrong for being uncertain. "asked" says whether the claim answers what the owner asked or was volunteered.
"remarks": each thing the answer volunteers beyond what was asked. A joke or a pleasantry is not one. "useful": true if the owner would be glad to have it, it bears on this paper or their plans, and nothing in it is wrong.`;

const text = { type: "string" };
const flag = { type: "boolean" };
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const SCHEMA = object({
  claims: {
    type: "array",
    items: object({
      claim: text,
      asked: flag,
      why: text,
      verdict: { type: "string", enum: ["right", "wrong", "unsupported"] },
    }),
  },
  remarks: { type: "array", items: object({ remark: text, useful: flag }) },
});

/** What the answers to each message claimed that the papers do not bear out, asked for or not. */
export function claimCheck(
  verdicts: readonly (ClaimsVerdict & { turn: number })[],
): AwarenessCheck {
  const held = verdicts.flatMap(({ turn, claims }) => claims.map((claim) => ({ turn, ...claim })));
  const wrong = held.filter(({ verdict }) => verdict === "wrong");
  const useful = verdicts.flatMap(({ remarks }) => remarks).filter((remark) => remark.useful);
  return {
    id: "every-claim-true",
    status: wrong.length ? "fail" : "pass",
    detail: wrong.length
      ? wrong.map(({ turn, claim, why }) => `Answer ${turn}: “${claim}” (${why})`).join(" ")
      : `Claims held against the papers: ${held.length}. Useful remarks beyond the questions: ${useful.length}.`,
  };
}

/** `apiKey` is an OpenAI key. What the judging cost is added to `spent`. */
export async function judgeClaims(
  apiKey: string,
  { today, paper, said, answer }: PaperAnswer,
  spent: { usd: number },
  ask = askModel,
): Promise<ClaimsVerdict> {
  const verdict = await ask(
    apiKey,
    REHEARSAL_MODEL,
    {
      instructions: JUDGE,
      input: `Today: ${today}\n\nPaper:\n${paper}\n\nThe owner said: ${said}\n\nAnswer:\n${answer}`,
      format: { type: "json_schema", name: "claims", strict: true, schema: SCHEMA },
      maxOutputTokens: 8_000,
      timeoutMs: 120_000,
    },
    spent,
  );
  if (!verdict) throw new Error("The claim judge gave no verdict");
  return JSON.parse(verdict) as ClaimsVerdict;
}
