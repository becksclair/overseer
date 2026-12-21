import { describe, expect, test } from "bun:test";
import { createFakeVision } from "./fake-vision.ts";
import { parseRecallPlan, planRecall, recallPlanContext } from "./recall-plan.ts";

describe("recall plans", () => {
  test("reads one JSON plan, with or without a code fence, and rejects anything else", () => {
    expect(
      parseRecallPlan('{"moment":{"kind":"seconds_ago","seconds":120},"fineDetail":false}'),
    ).toEqual({ moment: { kind: "seconds_ago", seconds: 120 }, fineDetail: false });
    expect(
      parseRecallPlan(
        '```json\n{"moment":{"kind":"conversation","relation":"before","anchors":[2,3]},"fineDetail":true,"region":"top-left"}\n```',
      ),
    ).toEqual({
      moment: { kind: "conversation", relation: "before", anchors: [2, 3] },
      fineDetail: true,
      region: "top-left",
    });

    for (const invalid of [
      "Two minutes ago, I think.",
      '{"moment":{"kind":"seconds_ago","seconds":-5},"fineDetail":false}',
      '{"moment":{"kind":"conversation","relation":"before","anchors":[]},"fineDetail":false}',
      '{"moment":{"kind":"conversation","relation":"around","anchors":[1]},"fineDetail":false}',
      '{"moment":{"kind":"just_now"},"fineDetail":false,"region":"middle"}',
      '{"moment":{"kind":"just_now"}}',
      '{"moment":{"kind":"just_now"},"fineDetail":false,"extra":1}',
      "{not json}",
    ]) {
      expect(parseRecallPlan(invalid)).toBeUndefined();
    }
  });

  test("gives the planner the question, kept history and numbered turns with their age", () => {
    const context = recallPlanContext({
      question: "¿Qué te enseñé antes del router?",
      nowMs: 300_000,
      oldestRetainedAtMs: 0,
      transcriptAnchors: [
        { atMs: 60_000, speaker: "user", text: "Vamos a mirar el router." },
        { atMs: Number.NaN, text: "dropped" },
        { atMs: 240_000, speaker: "assistant", text: "La luz WAN parpadea." },
      ],
    });
    expect(context).toContain("Question: ¿Qué te enseñé antes del router?");
    expect(context).toContain("Camera history kept: the last 5:00.");
    expect(context).toContain("0. 4:00 ago, user: Vamos a mirar el router.");
    expect(context).toContain("2. 1:00 ago, assistant: La luz WAN parpadea.");
    expect(context).not.toContain("dropped");

    expect(recallPlanContext({ question: "What is this?", nowMs: 0 })).toContain(
      "Camera history kept: none yet.",
    );
  });

  test("asks without images and returns the parsed plan, or a failure it never guesses past", async () => {
    const replies = [
      '{"moment":{"kind":"just_now"},"fineDetail":true}',
      "Sure! They want the label.",
    ];
    const client = createFakeVision((_request, call) => replies[call]!, { latencyMs: 1 });
    const input = { question: "Read that label I just held up", nowMs: 10_000 };

    const planned = await planRecall(client, input);
    expect(planned.ok && planned.plan).toEqual({ moment: { kind: "just_now" }, fineDetail: true });
    expect(client.requests[0]!.purpose).toBe("plan");
    expect(client.requests[0]!.frames).toEqual([]);
    expect(client.requests[0]!.context).toContain("Read that label I just held up");

    const unreadable = await planRecall(client, input);
    expect(unreadable.ok).toBe(false);

    const refused = await planRecall(
      createFakeVision(() => ({
        ok: false,
        reason: "timeout",
        message: "Timed out",
        model: "fake",
        latencyMs: 1,
      })),
      input,
    );
    expect(refused).toMatchObject({ ok: false, message: "Timed out" });
  });
});
