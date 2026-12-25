import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { btwAskResponseSchema } from "@overseer/protocol";
import type { BtwEndpoint } from "./btw-routes.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("POST /v1/sessions/:id/btw", () => {
  test("validates, trims, answers, and reports endpoint failures", async () => {
    const received: Array<{ sessionId: string; question: string; requestId: string }> = [];
    const btw: BtwEndpoint = {
      async ask(request) {
        received.push(request);
        if (request.question === "fail") throw new Error("brain unavailable");
        return {
          ok: true,
          requestId: request.requestId,
          question: request.question,
          answer: `Answer: ${request.question}`,
          durationMs: 7,
        };
      },
      cancel: () => ({ cancelled: false }),
    };
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      btw,
    });
    closers.push(() => service.close());
    const post = (body: string, sessionId = "sess-btw") =>
      fetch(`http://127.0.0.1:${service.port}/v1/sessions/${encodeURIComponent(sessionId)}/btw`, {
        method: "POST",
        headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
        body,
      });

    const generated = await post(JSON.stringify({ question: "  What changed?  " }));
    expect(generated.status).toBe(200);
    const generatedBody = btwAskResponseSchema.parse(await generated.json());
    expect(generatedBody).toMatchObject({
      ok: true,
      question: "What changed?",
      answer: "Answer: What changed?",
      durationMs: 7,
    });
    if (!generatedBody.ok) throw new Error("expected success");
    expect(generatedBody.requestId.length).toBeGreaterThan(0);
    expect(received[0]).toEqual({
      sessionId: "sess-btw",
      question: "What changed?",
      requestId: generatedBody.requestId,
    });

    const explicit = await post(JSON.stringify({ question: "again", requestId: " req-2 " }));
    expect(explicit.status).toBe(200);
    expect(await explicit.json()).toMatchObject({ ok: true, requestId: "req-2" });

    const failed = await post(JSON.stringify({ question: "fail", requestId: "req-fail" }));
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({
      ok: false,
      requestId: "req-fail",
      reason: "brain unavailable",
    });

    const invalidJson = await post("{");
    expect(invalidJson.status).toBe(400);
    const empty = await post(JSON.stringify({ question: "   " }));
    expect(empty.status).toBe(400);
    const tooLong = await post(JSON.stringify({ question: "x".repeat(4001) }));
    expect(tooLong.status).toBe(400);
    const extra = await post(JSON.stringify({ question: "q", extra: true }));
    expect(extra.status).toBe(400);

    const unauthorized = await fetch(`http://127.0.0.1:${service.port}/v1/sessions/sess-btw/btw`, {
      method: "POST",
      body: JSON.stringify({ question: "q" }),
    });
    expect(unauthorized.status).toBe(401);
  });

  test("reports unavailable when the daemon has no side-question coordinator", async () => {
    const service = createControlService({
      port: 0,
      authenticate: () => ({ kind: "admin" }),
    });
    closers.push(() => service.close());
    const response = await fetch(`http://127.0.0.1:${service.port}/v1/sessions/sess-btw/btw`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ question: "q" }),
    });
    expect(response.status).toBe(503);
  });
});

describe("Control WebSocket btw.ask / btw.cancel", () => {
  test("streams results, errors, cancellations, and rejects invalid or unavailable requests", async () => {
    const asks: Array<{ sessionId: string; question: string; requestId: string }> = [];
    const cancels: Array<{ sessionId: string; requestId?: string }> = [];
    const slow = Promise.withResolvers<Awaited<ReturnType<BtwEndpoint["ask"]>>>();
    const btw: BtwEndpoint = {
      ask(request) {
        asks.push(request);
        if (request.question === "slow?") return slow.promise;
        if (request.question === "explode") return Promise.reject(new Error("brain failed"));
        return Promise.resolve({
          ok: true,
          requestId: request.requestId,
          question: request.question,
          answer: `Echo: ${request.question}`,
          durationMs: 3,
        });
      },
      cancel(request) {
        cancels.push(request);
        slow.resolve({
          ok: false,
          requestId: request.requestId ?? "req-slow",
          reason: "Side question was cancelled.",
          cancelled: true,
        });
        return { cancelled: true };
      },
    };
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      btw,
    });
    closers.push(() => service.close());

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "btw-client" },
    } as never);
    closers.push(async () => {
      socket.close();
    });
    const sessionReady = Promise.withResolvers<void>();
    const waiters = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
    >();
    const events: Array<Record<string, unknown>> = [];
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === "session") sessionReady.resolve();
      else if (message.type === "btw.result" || message.type === "btw.error") {
        events.push(message);
        const requestId = String(message.requestId ?? "");
        const waiter = waiters.get(requestId);
        if (waiter) {
          waiters.delete(requestId);
          waiter.resolve(message);
        }
      }
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-btw-ws",
        provider: "openai",
        owner: "desktop",
      }),
    );
    await sessionReady.promise;

    const sendAndWait = (payload: Record<string, unknown>) => {
      const waiter = Promise.withResolvers<Record<string, unknown>>();
      waiters.set(String(payload.requestId ?? ""), waiter);
      socket.send(JSON.stringify(payload));
      return waiter.promise;
    };

    const ok = await sendAndWait({
      type: "btw.ask",
      sessionId: "sess-btw-ws",
      requestId: "req-ok",
      question: "  What changed?  ",
    });
    expect(ok).toEqual({
      type: "btw.result",
      sessionId: "sess-btw-ws",
      requestId: "req-ok",
      question: "What changed?",
      answer: "Echo: What changed?",
      durationMs: 3,
    });

    const exploded = await sendAndWait({
      type: "btw.ask",
      sessionId: "sess-btw-ws",
      requestId: "req-explode",
      question: "explode",
    });
    expect(exploded).toMatchObject({
      type: "btw.error",
      requestId: "req-explode",
      reason: "brain failed",
    });

    const invalid = await sendAndWait({
      type: "btw.ask",
      sessionId: "sess-btw-ws",
      requestId: "req-invalid",
      question: "   ",
    });
    expect(invalid).toMatchObject({
      type: "btw.error",
      requestId: "req-invalid",
      reason: "Invalid side question request",
    });

    const mismatch = await sendAndWait({
      type: "btw.ask",
      sessionId: "other-session",
      requestId: "req-mismatch",
      question: "q",
    });
    expect(mismatch).toMatchObject({
      type: "btw.error",
      requestId: "req-mismatch",
    });

    const slowReply = sendAndWait({
      type: "btw.ask",
      sessionId: "sess-btw-ws",
      requestId: "req-slow",
      question: "slow?",
    });
    await until(() => asks.length >= 3, "the third question");
    socket.send(
      JSON.stringify({
        type: "btw.cancel",
        sessionId: "sess-btw-ws",
        requestId: "req-slow",
      }),
    );
    const cancelled = await slowReply;
    expect(cancelled).toEqual({
      type: "btw.error",
      sessionId: "sess-btw-ws",
      requestId: "req-slow",
      reason: "Side question was cancelled.",
      cancelled: true,
    });
    await until(() => cancels.length, "the cancellation");
    expect(cancels).toEqual([{ sessionId: "sess-btw-ws", requestId: "req-slow" }]);

    const unavailableService = createControlService({
      port: 0,
      authenticate: () => ({ kind: "admin" }),
    });
    closers.push(() => unavailableService.close());
    const unavailable = new WebSocket(`ws://127.0.0.1:${unavailableService.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "btw-client-2" },
    } as never);
    closers.push(async () => {
      unavailable.close();
    });
    const unavailableReady = Promise.withResolvers<void>();
    const unavailableReply = Promise.withResolvers<Record<string, unknown>>();
    unavailable.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === "session") unavailableReady.resolve();
      else if (message.type === "btw.error") unavailableReply.resolve(message);
    });
    await new Promise((resolve) => unavailable.addEventListener("open", resolve, { once: true }));
    unavailable.send(
      JSON.stringify({ type: "start", sessionId: "sess-u", provider: "openai", owner: "desktop" }),
    );
    await unavailableReady.promise;
    unavailable.send(
      JSON.stringify({
        type: "btw.ask",
        sessionId: "sess-u",
        requestId: "req-u",
        question: "q",
      }),
    );
    expect(await unavailableReply.promise).toEqual({
      type: "btw.error",
      sessionId: "sess-u",
      requestId: "req-u",
      reason: "Side questions are not available on this daemon",
    });
    expect(events.length).toBeGreaterThan(0);
  });

  test("clamps overlong and whitespace-only WS error reasons without throwing", async () => {
    const btw: BtwEndpoint = {
      ask(request) {
        if (request.question === "long") return Promise.reject(new Error("E".repeat(2500)));
        if (request.question === "blank") return Promise.reject(new Error("   "));
        return Promise.resolve({
          ok: false,
          requestId: request.requestId,
          reason: "   \n\t  ",
        });
      },
      cancel: () => ({ cancelled: false }),
    };
    const service = createControlService({
      port: 0,
      authenticate: () => ({ kind: "admin" }),
      btw,
    });
    closers.push(() => service.close());

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "btw-err-client" },
    } as never);
    closers.push(async () => {
      socket.close();
    });
    const ready = Promise.withResolvers<void>();
    const waiters = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
    >();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === "session") ready.resolve();
      else if (message.type === "btw.error") {
        const waiter = waiters.get(String(message.requestId ?? ""));
        if (waiter) {
          waiters.delete(String(message.requestId ?? ""));
          waiter.resolve(message);
        }
      }
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-err",
        provider: "openai",
        owner: "desktop",
      }),
    );
    await ready.promise;

    const sendAndWait = (requestId: string, question: string) => {
      const waiter = Promise.withResolvers<Record<string, unknown>>();
      waiters.set(requestId, waiter);
      socket.send(JSON.stringify({ type: "btw.ask", sessionId: "sess-err", requestId, question }));
      return waiter.promise;
    };

    const longReply = await sendAndWait("req-long", "long");
    expect(longReply.type).toBe("btw.error");
    expect((longReply.reason as string).length).toBe(2000);
    expect(longReply.reason).toBe("E".repeat(2000));

    const blankReply = await sendAndWait("req-blank", "blank");
    expect(blankReply).toEqual({
      type: "btw.error",
      sessionId: "sess-err",
      requestId: "req-blank",
      reason: "Side question failed.",
    });

    const returnedBlank = await sendAndWait("req-ret-blank", "ret-blank");
    expect(returnedBlank).toEqual({
      type: "btw.error",
      sessionId: "sess-err",
      requestId: "req-ret-blank",
      reason: "Side question failed.",
    });
  });
});
