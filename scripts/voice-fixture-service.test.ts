import { describe, expect, test } from "bun:test";
import { resolveVoiceFixtureService } from "./voice-fixture-service.ts";

const local = {
  openai_base_url: "http://127.0.0.1:3846/v1",
  token: "local-token",
  capabilities: { speech: true, transcriptions: true },
};

function missingDiscovery(): never {
  throw Object.assign(new Error("missing"), { code: "ENOENT" });
}

describe("voice fixture service discovery", () => {
  test("prefers a valid private local discovery file", async () => {
    let fetched = false;
    const resolved = await resolveVoiceFixtureService(
      { HOME: "/home/test", VOICE_HELIASAR_API_KEY: "remote-token" },
      {
        readText: async (path) => {
          expect(path).toBe("/home/test/.local/state/codex-voice/transcriber.json");
          return JSON.stringify(local);
        },
        fetchHealth: (async () => {
          fetched = true;
          throw new Error("unexpected fetch");
        }) as typeof fetch,
      },
    );
    expect(resolved).toEqual(local);
    expect(fetched).toBe(false);
  });

  test("uses the authenticated remote service when local discovery is absent", async () => {
    const resolved = await resolveVoiceFixtureService(
      {
        HOME: "/home/test",
        VOICE_HELIASAR_API_KEY: "remote-token",
        OVERSEER_VOICE_FIXTURE_BASE_URL: "https://fixtures.example/v1/",
      },
      {
        readText: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        fetchHealth: (async (input) => {
          expect(input).toBe("https://fixtures.example/healthz");
          return Response.json({ capabilities: { speech: true, transcriptions: true } });
        }) as typeof fetch,
      },
    );
    expect(resolved).toEqual({
      openai_base_url: "https://fixtures.example/v1",
      token: "remote-token",
      capabilities: { speech: true, transcriptions: true },
    });
  });

  test("fails closed for malformed local discovery", async () => {
    await expect(
      resolveVoiceFixtureService(
        { VOICE_HELIASAR_API_KEY: "remote-token" },
        { readText: async () => JSON.stringify({ ...local, token: "" }) },
      ),
    ).rejects.toThrow("discovery is incomplete");
  });

  test("requires authentication and both remote capabilities", async () => {
    await expect(resolveVoiceFixtureService({}, { readText: missingDiscovery })).rejects.toThrow(
      "VOICE_HELIASAR_API_KEY",
    );
    await expect(
      resolveVoiceFixtureService(
        { VOICE_HELIASAR_API_KEY: "remote-token" },
        {
          readText: missingDiscovery,
          fetchHealth: (async () =>
            Response.json({
              capabilities: { speech: true, transcriptions: false },
            })) as typeof fetch,
        },
      ),
    ).rejects.toThrow("lacks speech or transcription");
  });
});
