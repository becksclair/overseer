import { expect, test } from "bun:test";
import {
  createDecisionsClassifier,
  createReplyJudge,
  createAnswerPicker,
} from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { notedJudgeFetch } from "./diagnostic-sources.ts";

const leg = { voiceSessionId: "shared", providerSessionId: "leg-one" };
const first = { voiceSessionId: "shared", logicalCallId: "origin" };
const dialogue = [{ role: "user" as const, text: "private fixture question" }];

test("Decisions prices one request per response, independent of answers, telemetry and session reuse", async () => {
  const db = new Ledger(":memory:");
  try {
    db.usage.upsertVoiceUsage({ ...first, ...leg, activeSeconds: 15 });
    db.usage.upsertVoiceUsage({
      ...leg,
      providerSessionId: "replacement",
      logicalCallId: "later",
      activeSeconds: 30,
    });
    const answers = [{ choice: "none", confidence: 0.99 }];
    let payload: Record<string, unknown> = { id: "dec_1", answers, usage: { input_tokens: 3360 } };
    const fetcher = notedJudgeFetch(
      Object.assign(async (_url: unknown, init?: RequestInit) => {
        expect(String(init?.body)).not.toContain("leg-one");
        return Response.json(payload);
      }, fetch),
    );
    const options = {
      apiKey: "fixture",
      fetch: fetcher,
      onUsage: (...args: Parameters<typeof db.usage.recordAuxiliaryUsage>) =>
        db.usage.recordAuxiliaryUsage(...args),
    };
    const classify = createDecisionsClassifier(options);
    await classify({ dialogue }, leg);
    await classify({ dialogue }, leg);
    const call = () => db.usage.callRollup("shared", "origin");
    expect(call().totalCostUsd).toBe(0.012836);
    expect(call().totalTokens).toBe(3360);
    payload = { id: "dec_2", answers, usage: { input_tokens: 6304 } };
    await createReplyJudge(options)(
      { asked: ["confidential"], reply: "private fixture answer" },
      first,
    );
    expect(call().totalCostUsd).toBe(0.0134664);
    expect(call().totalTokens).toBe(9664);
    expect(db.usage.callRollup("shared", "later").totalCostUsd).toBe(0.025);
    payload = {
      id: "dec_3",
      answers,
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 300, cache_write_tokens: 100 },
        output_tokens: 500,
      },
    };
    const pick = createAnswerPicker(options);
    await pick({
      questions: [
        { question: "first", options: ["a", "b"] },
        { question: "second", options: ["c", "d"] },
      ],
      said: "private",
    });
    const month = () => db.usage.monthlyRollup(new Date().toISOString().slice(0, 7));
    expect(month().totalCostUsd).toBe(0.0385419);
    expect(month().totalTokens).toBe(10664);
    expect(month().costBasis).toEqual({ estimated: 5, reported: 0, missing: 0 });
    expect(call().totalTokens).toBe(9664);
    payload = { id: "dec_2", answers, cost_usd: 0.0004295 };
    await classify({ dialogue }, leg);
    expect(call().totalCostUsd).toBe(0.0132655);
    expect(call().totalTokens).toBe(9664);
    payload = { id: "dec_missing", answers };
    await classify({ dialogue }, leg);
    expect(call().costBasis).toEqual({ estimated: 2, reported: 1, missing: 1 });
    expect(month().costBasis.missing).toBe(1);
    payload = { id: "dec_missing", answers, usage: { cost_usd: 0 } };
    await classify({ dialogue }, leg);
    expect(call().costBasis).toEqual({ estimated: 2, reported: 2, missing: 0 });
    const rows = db.database.query("select * from usage_events").all();
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toMatch(/private|fixture|confidential/);
  } finally {
    db.close();
  }
});

test("twenty independent Decisions sends stay on the original calls even without response IDs", async () => {
  const db = new Ledger(":memory:");
  try {
    const owner = { ...first };
    let input = 480;
    const judge = createDecisionsClassifier({
      apiKey: "synthetic",
      fetch: Object.assign(
        async () => Response.json({ usage: { input_tokens: input }, answers: [] }),
        fetch,
      ),
      onUsage: db.usage.recordAuxiliaryUsage.bind(db.usage),
    });
    for (const [callId, sends] of [
      ["a", 7],
      ["b", 13],
    ] as const) {
      owner.logicalCallId = callId;
      db.usage.upsertVoiceUsage({
        ...owner,
        providerSessionId: "leg-" + callId,
        activeSeconds: 15,
      });
      for (let i = 0; i < sends; i++) {
        input = callId === "b" && i === 0 ? 544 : 480;
        await judge({ dialogue }, owner);
      }
    }
    expect(db.usage.callRollup("shared", "a")).toMatchObject({
      totalTokens: 3360,
      llmCostUsd: 0.000336,
    });
    expect(db.usage.callRollup("shared", "b")).toMatchObject({
      totalTokens: 6304,
      llmCostUsd: 0.0006304,
    });
    expect(db.usage.monthlyRollup(new Date().toISOString().slice(0, 7))).toMatchObject({
      totalTokens: 9664,
      llmCostUsd: 0.0009664,
    });
  } finally {
    db.close();
  }
});
