import { expect, test } from "bun:test";
import { OpenAiLiveGateway, openAiPrompts, type LiveDiagnostic } from "./index.ts";

function fixture(response?: () => Response) {
  const offers: string[] = [];
  const sent: string[] = [];
  const diagnostics: LiveDiagnostic[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    recordCalls: true,
    onFunctionCall() {},
    onDiagnostic(d) {
      diagnostics.push(d);
    },
    fetch: async (url) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/content"))
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          headers: { "content-type": "audio/wav" },
        });
      offers.push(endpoint);
      if (response && endpoint.endsWith("/fork")) return response();
      return Response.json(
        {
          session: { id: "child", store: true },
          transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
        },
        { status: 201 },
      );
    },
    socketFactory: async () => ({
      on(event, cb) {
        if (event === "open") queueMicrotask(cb);
      },
      send(raw) {
        sent.push(raw);
      },
      close() {},
    }),
  });
  const input = {
    voiceSessionId: "owner",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be concise.", voice: "marin", assistantName: "Kate" },
    forkFrom: { providerSessionId: "parent", required: false, briefing: "BRIEFING_TANGERINE" },
    greetingHint: "GREETING_VIOLET",
  } as const;
  return { gateway, offers, sent, diagnostics, input };
}

for (const recovering of [false, true]) {
  test(
    "verified fork refreshes current context before reporting ready, recovery=" + recovering,
    async () => {
      const f = fixture();
      try {
        expect(
          await f.gateway.createCall({ ...f.input, isMediaReconnect: recovering }),
        ).toMatchObject({ forkedFrom: "parent" });
        const text = f.sent
          .map((s) => JSON.parse(s))
          .filter((s) => s.type === "session.thinking.append")
          .map((s) => s.content)
          .join("");
        expect(text).toContain("BRIEFING_TANGERINE");
        expect(text.includes("GREETING_VIOLET")).toBe(!recovering);
        if (recovering) expect(text).toContain(openAiPrompts("en").reconnectGreeting);
        expect(JSON.stringify(f.diagnostics)).toContain("call.forked");
        expect(JSON.stringify(f.diagnostics)).not.toContain("BRIEFING_TANGERINE");
      } finally {
        f.gateway.closeAll();
      }
    },
  );
}

for (const status of [404, 410, 502, 200]) {
  test("automatic fork retries only definitive refusal: " + status, async () => {
    const f = fixture(() => new Response("{}", { status }));
    try {
      const attempt = f.gateway.createCall(f.input);
      if (status === 404 || status === 410) {
        expect((await attempt).forkedFrom).toBeUndefined();
        expect(f.offers[1]).toEndWith("/sessions");
      } else {
        await expect(attempt).rejects.toThrow();
        expect(f.offers).toHaveLength(1);
      }
    } finally {
      f.gateway.closeAll();
    }
  });
}

test("a strict checkpoint never falls back and a stale binding receives no refresh", async () => {
  for (const refused of [false, true]) {
    const f = fixture(refused ? () => new Response("{}", { status: 404 }) : undefined);
    try {
      await expect(
        f.gateway.createCall({
          ...f.input,
          forkFrom: { ...f.input.forkFrom, required: true, isCurrent: () => false },
        }),
      ).rejects.toThrow();
      expect(f.offers).toHaveLength(1);
      expect(f.sent.join("")).not.toContain("BRIEFING_TANGERINE");
      expect(JSON.stringify(f.diagnostics)).not.toContain("call.forked");
    } finally {
      f.gateway.closeAll();
    }
  }
});
