import { expect, spyOn, test } from "bun:test";
import {
  OpenAiLiveGateway,
  openAiPrompts,
  type LiveCallStart,
  type LiveDiagnostic,
} from "./index.ts";
import type { ContextSnapshot } from "@overseer/protocol";

const budget = (maxItems: number, maxUtf8Bytes: number) => ({
  maxItems,
  maxUtf8Bytes,
  includedItems: 0,
  includedUtf8Bytes: 0,
  truncatedItems: 0,
});
/** A snapshot of one reply of the assistant. */
const heard = (text: string, voiceSessionId = "owner"): ContextSnapshot => {
  return {
    schemaVersion: 1,
    snapshotId: "snapshot",
    voiceSessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    capturedThroughSequence: 1,
    tag: "overseer_context_snapshot",
    possiblyStale: true,
    dialogue: [{ sequence: 1, role: "assistant", text }],
    tasks: [],
    metrics: {
      dialogue: {
        ...budget(12, 12_000),
        includedItems: 1,
        includedUtf8Bytes: Buffer.byteLength(text),
      },
      tasks: budget(8, 4_000),
    },
  };
};

function fixture(response?: (signal?: AbortSignal | null) => Response | Promise<Response>) {
  const offers: string[] = [];
  const bodies: string[] = [];
  const hangups: string[] = [];
  const sent: string[] = [];
  const diagnostics: LiveDiagnostic[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    recordCalls: true,
    onFunctionCall() {},
    onDiagnostic(d) {
      diagnostics.push(d);
    },
    fetch: async (url, init) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/content"))
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          headers: { "content-type": "audio/wav" },
        });
      offers.push(endpoint);
      bodies.push(String(init?.body));
      if (response && endpoint.endsWith("/fork")) return response(init?.signal);
      return Response.json(
        {
          session: { id: "child", store: true },
          transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
        },
        { status: 201 },
      );
    },
    socketFactory: async (url) => ({
      on(event, cb) {
        if (event === "open") queueMicrotask(cb);
      },
      send(raw) {
        sent.push(raw);
        if (JSON.parse(raw).type === "session.close")
          hangups.push(new URL(url).pathname.split("/").at(-2)!);
      },
      close() {},
    }),
  });
  const input = {
    voiceSessionId: "owner",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be concise.", voice: "marin", assistantName: "Kate" },
    forkFrom: {
      providerSessionId: "parent",
      required: false,
    },
    current: (): LiveCallStart | undefined => ({
      effectiveLiveInstructions: "Be concise.",
      briefing: "BRIEFING_TANGERINE",
      greetingHint: "GREETING_VIOLET",
      ownerBriefingCovers: undefined,
      startup: { sources: [] },
      contextSnapshot: heard("Reply at send."),
    }),
    greetingHint: "GREETING_VIOLET",
  };
  return { gateway, offers, bodies, sent, hangups, diagnostics, input };
}

for (const forked of [false, true]) {
  test(`what is sent of the conversation is read as it is sent, forked=${forked}`, async () => {
    const f = fixture();
    try {
      await f.gateway.createCall({
        ...f.input,
        contextSnapshot: heard("Reply withdrawn since."),
        ...(!forked && { forkFrom: undefined }),
      });
      // A fork gets it as context afterwards, another call in its offer.
      const given = forked ? f.sent.join() : f.bodies.join();
      expect(given).toContain("Reply at send.");
      expect(f.sent.join() + f.bodies.join()).not.toContain("Reply withdrawn since.");
    } finally {
      f.gateway.closeAll();
    }
  });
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

for (const transport of [{ type: "websocket" }, { type: "webrtc", sdp: "bad" }]) {
  test(`rejected 201 closes only the child once: ${transport.type}`, async () => {
    const f = fixture(() =>
      Response.json({ session: { id: "child" }, transport }, { status: 201 }),
    );
    try {
      await expect(f.gateway.createCall(f.input)).rejects.toThrow();
      expect(f.offers).toHaveLength(1);
      expect(f.hangups).toEqual(["child"]);
    } finally {
      f.gateway.closeAll();
    }
  });
}

test("aborting during fork JSON releases the slot but drains and closes the late child once", async () => {
  const decoding = Promise.withResolvers<AbortSignal>();
  const body = Promise.withResolvers<unknown>();
  const controller = new AbortController();
  const f = fixture((signal) =>
    Object.assign(new Response(null, { status: 201 }), {
      json: () => {
        decoding.resolve(signal!);
        return body.promise;
      },
    }),
  );
  try {
    const attempt = f.gateway.createCall({ ...f.input, signal: controller.signal });
    const transport = await decoding.promise;
    controller.abort(new Error("cancelled"));
    await expect(attempt).rejects.toThrow("cancelled");
    expect(transport.aborted).toBeFalse();
    body.resolve({ session: { id: "late" }, transport: { type: "webrtc", sdp: "v=0\r\n" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.offers).toHaveLength(1);
    expect(f.hangups).toEqual(["late"]);
  } finally {
    body.resolve({});
    f.gateway.closeAll();
  }
});

test("a rejected fork cannot close its parent or another active session", async () => {
  for (const id of ["parent", "child"]) {
    const f = fixture(() => Response.json({ session: { id } }, { status: 201 }));
    try {
      await f.gateway.createCall({ ...f.input, voiceSessionId: "other", forkFrom: undefined });
      await expect(f.gateway.createCall(f.input)).rejects.toThrow();
      expect(f.offers).toHaveLength(2);
      expect(f.hangups).toEqual([]);
    } finally {
      f.gateway.closeAll();
    }
  }
});

test("a concurrent rate limit blocks fallback after a delayed fork refusal", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const started = Promise.withResolvers<void>();
  const refusal = Promise.withResolvers<Response>();
  let first = true;
  const f = fixture(() => {
    if (!first) return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    first = false;
    started.resolve();
    return refusal.promise;
  });
  try {
    const pending = f.gateway.createCall(f.input);
    await started.promise;
    await expect(
      f.gateway.createCall({ ...f.input, voiceSessionId: "another" }),
    ).rejects.toMatchObject({ retryAfterSeconds: 120 });
    clock.mockReturnValue(119_900);
    refusal.resolve(new Response(null, { status: 404 }));
    await expect(pending).rejects.toThrow("rate limited");
    expect(f.offers).toHaveLength(2);
    expect(f.offers.every((url) => url.endsWith("/fork"))).toBe(true);
    clock.mockReturnValue(120_000);
    await f.gateway.createCall({ ...f.input, forkFrom: undefined });
    expect(f.offers).toHaveLength(3);
  } finally {
    clock.mockRestore();
    f.gateway.closeAll();
  }
});

for (const required of [true, false]) {
  test("fork Retry-After blocks both fork and fresh offers, required=" + required, async () => {
    const f = fixture(
      () => new Response("private fork echo", { status: 429, headers: { "Retry-After": "120" } }),
    );
    try {
      const input = { ...f.input, forkFrom: { ...f.input.forkFrom, required } };
      await expect(f.gateway.createCall(input)).rejects.toMatchObject({ retryAfterSeconds: 120 });
      await expect(f.gateway.createCall(input)).rejects.toThrow("rate limited");
      await expect(
        f.gateway.createCall({ ...input, voiceSessionId: "fresh", forkFrom: undefined }),
      ).rejects.toThrow("rate limited");
      expect(f.offers).toHaveLength(1);
      expect(f.offers[0]).toEndWith("/parent/fork");
      expect(JSON.stringify(f.diagnostics)).not.toContain("private fork echo");
    } finally {
      f.gateway.closeAll();
    }
  });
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

test.each(["the fork", "the fallback offer"])(
  "what is taken back while the provider answers is not in %s",
  async (sentIn) => {
    let briefing = "RECAP_MARZIPAN";
    const f = fixture(() => {
      briefing = "RECAP_NONE";
      return sentIn === "the fork"
        ? Response.json(
            {
              session: { id: "child", store: true },
              transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
            },
            { status: 201 },
          )
        : new Response("{}", { status: 404 });
    });
    const current = () => ({
      ...f.input.current()!,
      briefing,
      effectiveLiveInstructions: `Be concise. ${briefing}`,
    });
    try {
      const { forkedFrom } = await f.gateway.createCall({
        ...f.input,
        persona: { ...f.input.persona, ...current() },
        current,
      });
      expect(!!forkedFrom).toBe(sentIn === "the fork");
      const sent = [...f.sent, ...f.bodies.slice(1)].join("");
      expect(sent).toContain("RECAP_NONE");
      expect(sent).not.toContain("RECAP_MARZIPAN");
    } finally {
      f.gateway.closeAll();
    }
  },
);

test("a strict checkpoint never falls back and a stale binding receives no refresh", async () => {
  for (const refused of [false, true]) {
    const f = fixture(refused ? () => new Response("{}", { status: 404 }) : undefined);
    try {
      await expect(
        f.gateway.createCall({
          ...f.input,
          forkFrom: { ...f.input.forkFrom, required: true },
          // It goes stale while the provider answers.
          current: () => (f.offers.length ? undefined : f.input.current()),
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

test.each(["a fork", "a new session"])(
  "what goes stale before the offer is not sent with %s",
  async (sentIn) => {
    const f = fixture();
    try {
      await expect(
        f.gateway.createCall({
          ...f.input,
          ...(sentIn === "a new session" && { forkFrom: undefined }),
          current: () => undefined,
        }),
      ).rejects.toThrow("The conversation changed");
      expect(f.offers).toEqual([]);
    } finally {
      f.gateway.closeAll();
    }
  },
);
