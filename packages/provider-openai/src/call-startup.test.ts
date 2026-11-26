import { expect, test } from "bun:test";
import { OpenAiLiveGateway } from "./index.ts";

const input = {
  voiceSessionId: "thread",
  sdp: "v=0\r\n",
  persona: { effectiveLiveInstructions: "Be concise.", voice: "marin" },
};
const answer = (id: string) => ({ session: { id }, transport: { sdp: "v=0\r\nanswer" } });

for (const stage of ["POST", "body", "socket factory", "socket handshake"] as const) {
  test(`a stalled ${stage} expires and its late result cannot affect a redial`, async () => {
    const late = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const oldHangup = Promise.withResolvers<void>();
    const hungUp: string[] = [];
    let postSignal: AbortSignal | null | undefined;
    let posts = 0;
    let attaches = 0;
    let closedSockets = 0;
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
        if (stage === "body") {
          return new Response(
            new ReadableStream({
              async start(stream) {
                entered.resolve();
                await late.promise;
                stream.enqueue(new TextEncoder().encode(JSON.stringify(answer("old"))));
                stream.close();
              },
            }),
          );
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
            closedSockets++;
          },
        };
      },
    });
    try {
      const first = gateway.createCall(input);
      await entered.promise;
      await expect(first).rejects.toThrow("startup timed out");
      expect(postSignal?.aborted).toBeTrue();
      const next = await gateway.createCall(input);
      expect(next.providerSessionId).toBe("new");
      late.resolve();
      await oldHangup.promise;
      await gateway.waitUntilConnected({
        voiceSessionId: input.voiceSessionId,
        providerSessionId: "new",
      });
      expect(hungUp).toEqual(["old"]);
      expect(closedSockets).toBeGreaterThan(0);
    } finally {
      late.resolve();
      gateway.closeAll();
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
