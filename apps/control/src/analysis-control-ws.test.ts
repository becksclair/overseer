import { afterEach, describe, expect, test } from "bun:test";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("Control WebSocket analysis-mode.set", () => {
  test("toggles Analysis Mode over the authenticated control socket and reports errors cleanly", async () => {
    const calls: Array<{
      sessionId: string;
      connectionEpoch: number;
      active: boolean;
      forget?: boolean;
    }> = [];
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer device-token"
          ? { kind: "device", deviceId: "ipad-skadi" }
          : false,
      prepareSession: async () => ({ commit: async () => {}, rollback: async () => {} }),
      setAnalysisMode: async (request) => {
        calls.push(request);
        if (request.active && request.forget) throw new Error("No active call");
        return { active: request.active };
      },
    });
    closers.push(() => service.close());

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer device-token", "x-client-id": "skadi-client" },
    } as never);
    closers.push(async () => {
      socket.close();
    });

    const replies: Array<Record<string, unknown>> = [];
    let sessionEpoch = 0;
    const ready = Promise.withResolvers<number>();
    const waiters = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
    >();

    socket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionEpoch = Number(msg.connectionEpoch);
        ready.resolve(sessionEpoch);
      } else if (msg.type === "analysis-mode.result") {
        replies.push(msg);
        const key = String(msg.requestId ?? "");
        const waiter = waiters.get(key);
        if (waiter) {
          waiters.delete(key);
          waiter.resolve(msg);
        }
      }
    });

    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-skadi",
        provider: "openai",
        owner: "android",
      }),
    );
    const epoch = await ready.promise;
    expect(epoch).toBeGreaterThanOrEqual(1);

    const sendAndWait = (payload: Record<string, unknown>) => {
      const key = String(payload.requestId ?? "");
      const deferred = Promise.withResolvers<Record<string, unknown>>();
      waiters.set(key, deferred);
      socket.send(JSON.stringify(payload));
      return deferred.promise;
    };

    const enter = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-1",
      active: true,
    });
    expect(enter).toEqual({
      type: "analysis-mode.result",
      requestId: "req-1",
      ok: true,
      active: true,
    });

    const forgetExit = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-2",
      active: false,
      forget: true,
    });
    expect(forgetExit).toEqual({
      type: "analysis-mode.result",
      requestId: "req-2",
      ok: true,
      active: false,
    });

    const badPayload = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-3",
      active: "yes",
    });
    expect(badPayload).toEqual({
      type: "analysis-mode.result",
      requestId: "req-3",
      ok: false,
      reason: "Invalid analysis mode request",
    });

    const handlerError = await sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-4",
      active: true,
      forget: true,
    });
    expect(handlerError).toEqual({
      type: "analysis-mode.result",
      requestId: "req-4",
      ok: false,
      reason: "No active call",
    });

    expect(calls).toEqual([
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: true },
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: false, forget: true },
      { sessionId: "sess-skadi", connectionEpoch: epoch, active: true, forget: true },
    ]);
  });

  test("rejects superseded connections and unavailable handlers cleanly", async () => {
    let calls = 0;
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      setAnalysisMode: async ({ active }) => {
        calls += 1;
        return { active };
      },
    });
    closers.push(() => service.close());

    const openSocket = async (clientId: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { Authorization: "Bearer admin", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        socket.close();
      });
      const ready = Promise.withResolvers<number>();
      const waiters = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
      >();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") ready.resolve(Number(msg.connectionEpoch));
        else if (msg.type === "analysis-mode.result") {
          const waiter = waiters.get(String(msg.requestId ?? ""));
          if (waiter) {
            waiters.delete(String(msg.requestId ?? ""));
            waiter.resolve(msg);
          }
        }
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "sess-epoch",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await ready.promise;
      return {
        sendAndWait(payload: Record<string, unknown>) {
          const deferred = Promise.withResolvers<Record<string, unknown>>();
          waiters.set(String(payload.requestId ?? ""), deferred);
          socket.send(JSON.stringify(payload));
          return deferred.promise;
        },
      };
    };

    const first = await openSocket("client-1");
    const second = await openSocket("client-2");

    // Second connection superseded first; first's toggle must fail without invoking setAnalysisMode.
    const staleResult = await first.sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-stale",
      active: true,
    });
    expect(staleResult.ok).toBe(false);
    expect(staleResult.requestId).toBe("req-stale");
    expect(typeof staleResult.reason).toBe("string");
    expect(calls).toBe(0);

    const secondResult = await second.sendAndWait({
      type: "analysis-mode.set",
      requestId: "req-second",
      active: true,
    });
    expect(secondResult).toEqual({
      type: "analysis-mode.result",
      requestId: "req-second",
      ok: true,
      active: true,
    });
    expect(calls).toBe(1);

    // Also verify daemon without setAnalysisMode handler replies cleanly.
    const unavailableService = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
    });
    closers.push(() => unavailableService.close());
    const unavailSocket = new WebSocket(`ws://127.0.0.1:${unavailableService.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "client-3" },
    } as never);
    closers.push(async () => {
      unavailSocket.close();
    });
    const unavailReady = Promise.withResolvers<number>();
    const unavailReply = Promise.withResolvers<Record<string, unknown>>();
    unavailSocket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") unavailReady.resolve(Number(msg.connectionEpoch));
      else if (msg.type === "analysis-mode.result") unavailReply.resolve(msg);
    });
    await new Promise((resolve) => unavailSocket.addEventListener("open", resolve, { once: true }));
    unavailSocket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-unavail",
        provider: "openai",
        owner: "desktop",
      }),
    );
    await unavailReady.promise;
    unavailSocket.send(
      JSON.stringify({
        type: "analysis-mode.set",
        requestId: "req-unavail",
        active: true,
      }),
    );
    expect(await unavailReply.promise).toEqual({
      type: "analysis-mode.result",
      requestId: "req-unavail",
      ok: false,
      reason: "Analysis mode is not available on this daemon",
    });
    expect(first).toBeDefined();
  });
});
