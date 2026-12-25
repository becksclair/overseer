import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { OpenAiLiveGateway } from "./index.ts";

const clock = ownClock();

const input = {
  voiceSessionId: "thread",
  sdp: "v=0\r\n",
  persona: { effectiveLiveInstructions: "Be concise.", voice: "marin" },
};
const answer = (id: string) => ({ session: { id }, transport: { sdp: "v=0\r\nanswer" } });

for (const stage of ["POST", "socket factory", "socket handshake"] as const) {
  test(`a stalled ${stage} expires and its late result cannot affect a redial`, async () => {
    const late = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const oldHangup = Promise.withResolvers<void>();
    const hungUp: string[] = [];
    let postSignal: AbortSignal | null | undefined;
    let posts = 0;
    let attaches = 0;
    const firstSocketClosed = Promise.withResolvers<void>();
    const gateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      timing: { startupMs: 35 },
      onFunctionCall() {},
      fetch: async (_url, init) => {
        if (++posts > 1) return Response.json(answer("new"));
        postSignal = init?.signal;
        if (stage === "POST") {
          entered.resolve();
          await late.promise; // Deliberately ignore cancellation and eventually return an ID.
        }
        return Response.json(answer("old"));
      },
      socketFactory: async (url) => {
        const id = new URL(url).pathname.split("/").at(-2)!;
        const firstAttach = ++attaches === 1 && id === "old";
        if (firstAttach && stage === "socket factory") {
          entered.resolve();
          await late.promise;
        }
        return {
          on(kind, handler) {
            if (kind !== "open") return;
            if (firstAttach && stage === "socket handshake") {
              entered.resolve();
              void late.promise.then(() => handler());
            } else queueMicrotask(() => handler());
          },
          send(data) {
            if (JSON.parse(data).type !== "session.close") return;
            hungUp.push(id);
            if (id === "old") oldHangup.resolve();
          },
          close() {
            if (firstAttach) firstSocketClosed.resolve();
          },
        };
      },
    });
    try {
      const first = gateway.createCall(input);
      await entered.promise;
      await expect(first).rejects.toThrow("startup timed out");
      if (stage === "POST") expect(postSignal?.aborted).toBeTrue();
      if (stage === "socket handshake") await firstSocketClosed.promise;
      const next = await gateway.createCall(input);
      expect(next.providerSessionId).toBe("new");
      late.resolve();
      await oldHangup.promise;
      await gateway.waitUntilConnected({
        voiceSessionId: input.voiceSessionId,
        providerSessionId: "new",
      });
      expect(hungUp).toEqual(["old"]);
      if (stage === "socket factory") await firstSocketClosed.promise;
    } finally {
      late.resolve();
      gateway.closeAll();
    }
  });
}

for (const completeBody of [true, false]) {
  test(`after startup timeout a real HTTP answer ${completeBody ? "yields its late ID for hangup" : "is cancelled when its drain grace expires"}`, async () => {
    const disconnected = Promise.withResolvers<void>();
    const hungUp = Promise.withResolvers<string>();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let requestSignal: AbortSignal | null | undefined;
    const encoder = new TextEncoder();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              stream.enqueue(encoder.encode('{"session":'));
            },
            cancel() {
              disconnected.resolve();
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      onFunctionCall() {},
      timing: { startupMs: 120, answerDrainMs: completeBody ? 1_000 : 20 },
      fetch: (_url, init) => {
        requestSignal = init?.signal;
        return clock.hold(fetch(server.url, init));
      },
      socketFactory: async (url) => ({
        on(kind, handler) {
          if (kind === "open") queueMicrotask(handler);
        },
        send(data) {
          if (JSON.parse(data).type === "session.close")
            hungUp.resolve(new URL(url).pathname.split("/").at(-2)!);
        },
        close() {},
      }),
    });
    try {
      await expect(gateway.createCall(input)).rejects.toThrow("startup timed out");
      expect(requestSignal?.aborted).toBeFalse();
      if (completeBody) {
        stream.enqueue(encoder.encode('{"id":"late-real"},"transport":{"sdp":"v=0"}}'));
        stream.close();
        expect(await clock.hold(hungUp.promise)).toBe("late-real");
      } else {
        await disconnected.promise;
        expect(requestSignal?.aborted).toBeTrue();
      }
    } finally {
      gateway.closeAll();
      await server.stop(true);
    }
  });
}

test("hangup cancels an in-flight POST before the deadline and releases its slot", async () => {
  const controller = new AbortController();
  let fetchSignal: AbortSignal | null | undefined;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    fetch: (_url, init) => {
      fetchSignal = init?.signal;
      return new Promise(() => {});
    },
  });
  const creating = gateway.createCall({ ...input, signal: controller.signal });
  controller.abort(new Error("caller hung up"));
  await expect(creating).rejects.toThrow("caller hung up");
  expect(fetchSignal?.aborted).toBeTrue();
  const replacement = gateway.createCall(input);
  gateway.closeCall(input.voiceSessionId);
  await expect(replacement).rejects.toThrow("cancelled");
});

test("failed startup cleanup can retry only its original provider session", async () => {
  let attaches = 0;
  const hangups: string[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    fetch: async () => Response.json(answer("unpublished")),
    socketFactory: async (url) => {
      if (++attaches < 3) throw new Error("sideband offline");
      return {
        on(kind, handler) {
          if (kind === "open") queueMicrotask(() => handler());
        },
        send(data) {
          if (JSON.parse(data).type === "session.close")
            hangups.push(new URL(url).pathname.split("/").at(-2)!);
        },
        close() {},
      };
    },
  });
  const failure = await gateway.createCall(input).catch((error) => error);
  expect(failure.code).toBe("provider-hangup-unconfirmed");
  expect(hangups).toEqual([]);
  await failure.retryHangup();
  expect(hangups).toEqual(["unpublished"]);
});

for (const redial of [false, true]) {
  test(`a late provider ID survives a failed hangup and closes on ${redial ? "redial" : "idle recovery"}`, async () => {
    const releasePost = Promise.withResolvers<void>();
    const failedClose = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const actions: string[] = [];
    let first = true;
    let online = false;
    const gateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      timing: { startupMs: 35, reconnectMinMs: redial ? 10_000 : 1, reconnectMaxMs: 10_000 },
      onFunctionCall() {},
      onError: () => failedClose.resolve(),
      fetch: async () => {
        const id = first ? "old" : "new";
        first = false;
        actions.push(`create ${id}`);
        if (id === "old") await releasePost.promise;
        return Response.json(answer(id));
      },
      socketFactory: async (url) => {
        const id = new URL(url).pathname.split("/").at(-2)!;
        if (!online) throw new Error("sideband offline");
        return {
          on(kind, handler) {
            if (kind === "open") queueMicrotask(handler);
          },
          send(data) {
            if (JSON.parse(data).type === "session.close") {
              actions.push(`close ${id}`);
              if (id === "old") closed.resolve();
            }
          },
          close() {},
        };
      },
    });
    try {
      await expect(gateway.createCall(input)).rejects.toThrow("startup timed out");
      releasePost.resolve();
      await failedClose.promise;
      online = true;
      if (redial) await gateway.createCall(input);
      await closed.promise;
      expect(actions).toEqual(
        redial ? ["create old", "close old", "create new"] : ["create old", "close old"],
      );
    } finally {
      gateway.closeAll();
    }
  });
}

test("a provider-ended startup releases its socket without requesting another hangup", async () => {
  let attaches = 0;
  let closes = 0;
  let hangups = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    fetch: async () => Response.json(answer("ended")),
    socketFactory: async () => {
      attaches++;
      let open!: () => void;
      return {
        on(kind, handler) {
          if (kind === "open") open = handler;
          if (kind === "message")
            queueMicrotask(() => {
              open();
              handler(JSON.stringify({ type: "session.closed" }));
            });
        },
        send() {
          hangups++;
        },
        close() {
          closes++;
        },
      };
    },
  });
  await expect(gateway.createCall(input)).rejects.toThrow("cancelled");
  expect({ attaches, closes, hangups }).toEqual({ attaches: 1, closes: 1, hangups: 0 });
});

test("closeAll reports a failed hangup it queued only once", async () => {
  const errors: unknown[] = [];
  let attaches = 0;
  let socket!: { readyState: number; send(): void; close(): void; onopen?: () => void };
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onError: (error) => errors.push(error),
    fetch: async () => Response.json(answer("closing")),
    socketFactory: async () => {
      if (attaches++ > 0) throw new Error("attach refused");
      socket = { readyState: 1, send() {}, close() {} };
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  await gateway.createCall(input);
  socket.readyState = 2;
  gateway.closeAll();
  await Bun.sleep(20);
  expect({ attaches, errors: errors.map(String) }).toEqual({
    attaches: 2,
    errors: ["Error: attach refused"],
  });
});

test("a late answer after shutdown gets one final cleanup attempt", async () => {
  const body = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  let attempts = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    timing: { reconnectMinMs: 1, reconnectMaxMs: 1 },
    fetch: async () => {
      await body.promise;
      return Response.json(answer("late"));
    },
    socketFactory: async () => {
      attempts++;
      throw new Error("offline");
    },
    onError: () => failed.resolve(),
  });
  const creation = gateway.createCall(input);
  gateway.closeAll();
  await expect(creation).rejects.toThrow("cancelled");
  body.resolve();
  await failed.promise;
  await Bun.sleep(25);
  expect(attempts).toBe(1);
});
