import { createVisionLane } from "./vision-lane.ts";
import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createDecisionsClassifier,
  readMeteredResponse,
  createReplyJudge,
  createAnswerPicker,
} from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { notedJudgeFetch } from "./diagnostic-sources.ts";

ownClock();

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

test("Responses inspection meters a real screen read, keeps unowned work monthly and redacts its input", async () => {
  const db = new Ledger(":memory:");
  try {
    db.usage.upsertVoiceUsage({ ...first, ...leg, activeSeconds: 15 });
    const request = {
      snapshots: [],
      question: "private question",
      selectedText: "private selection",
      usageOwner: leg,
    };
    let payload: Record<string, unknown> = {
      id: "resp_read",
      output_text: "private text",
      usage: {
        input_tokens: 200,
        output_tokens: 20,
        input_tokens_details: { cached_tokens: 100 },
        output_tokens_details: { reasoning_tokens: 15 },
      },
    };
    const lane = createVisionLane({
      apiKey: "fixture",
      onUsage: db.usage.recordAuxiliaryUsage.bind(db.usage),
      fetch: async () => Response.json(payload),
    });
    await lane.inspect({ ...request, selectedText: "" });
    expect(db.usage.callRollup("shared", "origin").costBasis.missing).toBe(0);
    expect(await lane.inspect(request)).toMatchObject({ ok: true, summary: "private text" });
    await lane.inspect(request);
    const call = () => db.usage.callRollup("shared", "origin");
    expect(call()).toMatchObject({
      totalTokens: 220,
      llmCostUsd: 0.000021,
      costBasis: { estimated: 2, missing: 0 },
    });
    payload = { id: "resp_2", usage: { cost_usd: 0.017 } };
    await lane.inspect({ ...request, usageOwner: undefined });
    expect(call().llmCostUsd).toBe(0.000021);
    expect(db.usage.monthlyRollup(new Date().toISOString().slice(0, 7)).llmCostUsd).toBe(0.017021);
    payload = { id: "resp_3", output_text: "private answer" };
    await lane.inspect(request);
    expect(call().costBasis.missing).toBe(1);
    const rows = db.database.query("select * from usage_events").all();
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain("private");
  } finally {
    db.close();
  }
});

test("owner web searches count the hosted tool fee once alongside tokens, with billed totals taking precedence", () => {
  const db = new Ledger(":memory:");
  try {
    db.usage.upsertVoiceUsage({ ...first, ...leg, activeSeconds: 15 });
    const usage = {
      provider: "openai",
      model: "gpt-5.4-mini",
      requestId: "resp_search",
      createdAt: new Date().toISOString(),
      webSearchCalls: 1,
      inputTokens: 8000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
    };
    const cost = () => db.usage.callRollup("shared", "origin").totalCostUsd;
    const base = cost();
    db.usage.recordAuxiliaryUsage(usage, leg);
    db.usage.recordAuxiliaryUsage(usage, leg);
    expect(cost() - base).toBeCloseTo(0.01645, 8);
    db.usage.recordAuxiliaryUsage({ ...usage, reportedCostUsd: 0.018 }, leg);
    expect(cost() - base).toBeCloseTo(0.018, 8);
  } finally {
    db.close();
  }
});

test("web fees respect the provider's billable count and exclude page opens", async () => {
  const calls: number[] = [];
  for (const count of [0, 2, undefined]) {
    const response = Response.json({
      tool_usage: { web_search: { num_requests: count } },
      output: ["search", "open_page", "find_in_page"].map((type) => ({
        type: "web_search_call",
        status: "completed",
        action: { type },
      })),
    });
    await readMeteredResponse(response, "gpt-5.4-mini", new Date().toISOString(), (usage) =>
      calls.push(usage.webSearchCalls ?? 0),
    );
  }
  expect(calls).toEqual([0, 2, 1]);
});
