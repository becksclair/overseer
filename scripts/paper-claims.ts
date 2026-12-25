/**
 * Holds what an answer about a paper claims against the paper, whether the owner asked for it or
 * not, and lists what it volunteered. A model other than hers reads both and works out the dates
 * and sums itself. Used by `paper-claims-eval.ts` and by the paperwork scene.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { fireworksKeyReader } from "../packages/brain-operator/src/index.ts";
import type { AwarenessCheck } from "./live-awareness-checks.ts";

/** Not the model that answers. It read the same claims the same way on repeated tries. */
export const CLAIM_JUDGE_MODEL = "accounts/fireworks/models/kimi-k3";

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

export const claimKeyFile = () =>
  process.env.OVERSEER_FIREWORKS_KEY_FILE || join(homedir(), ".overseer", "fireworks.key");

export async function claimJudgeKey() {
  const key = await fireworksKeyReader(claimKeyFile())();
  if (!key) throw new Error("The claim judge needs the Fireworks key file");
  return key;
}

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

export async function judgeClaims(
  apiKey: string,
  { today, paper, said, answer }: PaperAnswer,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<ClaimsVerdict> {
  const request = {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: CLAIM_JUDGE_MODEL,
      reasoning_effort: "low",
      max_tokens: 8_000,
      response_format: {
        type: "json_schema",
        json_schema: { name: "claims", strict: true, schema: SCHEMA },
      },
      messages: [
        { role: "system", content: JUDGE },
        {
          role: "user",
          content: `Today: ${today}\n\nPaper:\n${paper}\n\nThe owner said: ${said}\n\nAnswer:\n${answer}`,
        },
      ],
    }),
  };
  for (let attempt = 1; ; attempt++) {
    const response = await send("https://api.fireworks.ai/inference/v1/chat/completions", {
      ...request,
      signal: AbortSignal.timeout(120_000),
    });
    // The provider refuses some requests in short bursts.
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await Bun.sleep(2_000 * attempt);
      continue;
    }
    if (!response.ok) throw new Error(`The claim judge answered HTTP ${response.status}`);
    const { choices } = (await response.json()) as {
      choices: { finish_reason: string; message: { content: string } }[];
    };
    const [choice] = choices;
    if (choice?.finish_reason !== "stop")
      throw new Error(`The claim judge did not finish: ${choice?.finish_reason}`);
    return JSON.parse(choice.message.content) as ClaimsVerdict;
  }
}
