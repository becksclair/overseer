import { describe, expect, test } from "bun:test";
import {
  createImageDecisions,
  type CameraFrame,
  type DecisionRequest,
  type ImageDecisionsOptions,
} from "./index.ts";

const KEY = "sk-test-secret";
const frame: CameraFrame = {
  id: "a",
  atMs: 0,
  mime: "image/jpeg",
  bytes: new Uint8Array([1, 2, 3]),
  width: 640,
  height: 360,
};
const request: DecisionRequest = {
  instructions: "Judge the frames.",
  questions: [
    { type: "predicate", name: "visible", instructions: ["Is a lid visible?", frame] },
    {
      type: "choice",
      name: "best",
      instructions: ["Which frame?", "frame_1", frame],
      choices: [{ value: "frame_1" }, { value: "frame_2" }],
    },
  ],
};
const answered = {
  answers: [
    { type: "predicate", name: "visible", probability: 0.9 },
    {
      type: "choice",
      name: "best",
      choice: "frame_1",
      confidence: 0.8,
      probabilities: [
        { value: "frame_1", probability: 0.9 },
        { value: "frame_2", probability: 0.1 },
      ],
    },
  ],
  usage: { input_tokens: 2_000, output_tokens: 5 },
};

const client = (
  respond: (init: RequestInit) => Response | Promise<Response>,
  over: Partial<ImageDecisionsOptions> = {},
) =>
  createImageDecisions({
    apiKey: KEY,
    detail: "low",
    timeoutMs: 1_000,
    fetch: ((_url: string, init: RequestInit) =>
      Promise.resolve(respond(init))) as unknown as typeof fetch,
    ...over,
  });

/** A request that only ends when its signal fires. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
  );

describe("image decisions client", () => {
  test("puts each question's frames in its instructions and reads typed answers", async () => {
    let body: Record<string, any> = {};
    const reply = await client((init) => {
      body = JSON.parse(init.body as string);
      return Response.json(answered);
    }).decide(request);

    expect(body.model).toBe("gpt-6-luna");
    expect(body.questions[0].instructions).toEqual([
      { type: "input_text", text: "Is a lid visible?" },
      { type: "input_image", image_url: "data:image/jpeg;base64,AQID", detail: "low" },
    ]);
    expect(reply).toMatchObject({
      ok: true,
      answers: [
        { type: "predicate", probability: 0.9 },
        { type: "choice", choice: "frame_1", probabilities: { frame_2: 0.1 } },
      ],
    });
    // Output is free on this endpoint.
    expect(reply.ok && reply.usage.costUsd).toBeCloseTo((2_000 * 0.1) / 1_000_000, 12);
  });

  test("keeps a refusal and rejects answers that do not match the questions", async () => {
    const refused = await client(() =>
      Response.json({
        answers: [{ type: "refusal", name: "visible" }, answered.answers[1]],
      }),
    ).decide(request);
    expect(refused).toMatchObject({ ok: true, answers: [{ type: "refusal" }, {}] });
    expect(refused.ok && refused.usage.costUsd).toBeNull();

    for (const answers of [
      [answered.answers[0]],
      [answered.answers[0], { ...answered.answers[1], choice: "frame_9" }],
      [{ ...answered.answers[0], probability: 2 }, answered.answers[1]],
    ])
      expect(await client(() => Response.json({ answers })).decide(request)).toMatchObject({
        ok: false,
        reason: "malformed",
      });
  });

  test("failures are returned without the key, the image or provider prose", async () => {
    const http = await client(() =>
      Response.json(
        { error: { type: "invalid_request_error", message: `${KEY} AQID` } },
        { status: 400 },
      ),
    ).decide(request);
    expect(http).toMatchObject({
      ok: false,
      reason: "http",
      message: "HTTP 400 (invalid_request_error)",
    });

    const thrown = await client(() => Promise.reject(new Error(KEY))).decide(request);
    expect(thrown).toMatchObject({ ok: false, reason: "network", message: "Request failed" });

    const aborted = await client(() => Response.json(answered)).decide({
      ...request,
      signal: AbortSignal.abort(),
    });
    expect(aborted).toMatchObject({ ok: false, reason: "aborted" });
  });

  test("times out", async () => {
    expect(await client(hang, { timeoutMs: 20 }).decide(request)).toMatchObject({
      ok: false,
      reason: "timeout",
    });
  });
});
