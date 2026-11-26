import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import {
  ANDROID_GEMINI_MODEL,
  createGeminiEphemeralTokenIssuer,
  GEMINI_EPHEMERAL_ENDPOINT,
} from "./gemini-ephemeral-token.ts";

describe.skipIf(!geminiEnabled(process.env))("Gemini ephemeral token issuer", () => {
  test("mints one-use setup-constrained tokens without returning the durable key", async () => {
    let captured: { url?: string; init?: RequestInit } = {};
    const issue = createGeminiEphemeralTokenIssuer({
      apiKey: "durable-secret",
      now: () => new Date("2026-07-29T18:00:00.000Z"),
      fetch: async (url, init) => {
        captured = { url: String(url), init };
        return Response.json({ name: "ephemeral-token-value-123456" });
      },
    });
    const result = await issue();
    expect(result).toEqual({
      token: "ephemeral-token-value-123456",
      model: ANDROID_GEMINI_MODEL,
      expiresAt: "2026-07-29T18:30:00.000Z",
    });
    expect(captured.url).toBe(GEMINI_EPHEMERAL_ENDPOINT);
    expect(new Headers(captured.init?.headers).get("x-goog-api-key")).toBe("durable-secret");
    const body = JSON.parse(String(captured.init?.body));
    expect(body).toMatchObject({
      uses: 1,
      newSessionExpireTime: "2026-07-29T18:01:00.000Z",
      bidiGenerateContentSetup: {
        model: ANDROID_GEMINI_MODEL,
        generationConfig: { responseModalities: ["AUDIO"] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: expect.any(Array),
        historyConfig: { initialHistoryInClientContent: true },
      },
      fieldMask:
        "model,generationConfig.responseModalities,inputAudioTranscription,outputAudioTranscription,tools,historyConfig.initialHistoryInClientContent",
    });
    expect(body.bidiGenerateContentSetup).not.toHaveProperty("sessionResumption");
    expect(JSON.stringify(result)).not.toContain("durable-secret");
  });

  test("rejects provider failures and malformed tokens", async () => {
    await expect(
      createGeminiEphemeralTokenIssuer({
        apiKey: "key",
        fetch: async () => new Response("", { status: 403 }),
      })(),
    ).rejects.toThrow("(403)");
    await expect(
      createGeminiEphemeralTokenIssuer({
        apiKey: "key",
        fetch: async () => Response.json({ name: "short" }),
      })(),
    ).rejects.toThrow("invalid token");
  });
});
