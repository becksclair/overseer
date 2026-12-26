import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createBtwControlClient, type BtwControlTransport } from "./btw-client.ts";

ownClock();

function harness(options: { timeoutMs?: number } = {}) {
  const sent: unknown[] = [];
  let nextId = 0;
  const transport: BtwControlTransport = {
    send: async (message) => {
      sent.push(message);
      return { sent: true };
    },
    sessionId: () => "sess-1",
    createId: () => `req-${++nextId}`,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  return { client: createBtwControlClient(transport), sent, transport };
}

describe("createBtwControlClient", () => {
  test("asks over the control socket and resolves the matching result", async () => {
    const { client, sent } = harness();
    const outcome = client.ask("  What changed?  ");
    expect(sent).toEqual([
      { type: "btw.ask", sessionId: "sess-1", requestId: "req-1", question: "What changed?" },
    ]);
    expect(client.pendingCount()).toBe(1);
    expect(
      client.handleMessage({
        type: "btw.result",
        sessionId: "sess-1",
        requestId: "req-1",
        question: "What changed?",
        answer: "Only the tests.",
        durationMs: 5,
      }),
    ).toBe(true);
    expect(await outcome).toEqual({ ok: true, answer: "Only the tests.", durationMs: 5 });
    expect(client.pendingCount()).toBe(0);
  });

  test("cancels the active request and resolves cancelled errors", async () => {
    const { client, sent } = harness();
    const outcome = client.ask("slow?");
    await client.cancel();
    expect(sent.at(-1)).toEqual({
      type: "btw.cancel",
      sessionId: "sess-1",
      requestId: "req-1",
    });
    expect(
      client.handleMessage({
        type: "btw.error",
        sessionId: "sess-1",
        requestId: "req-1",
        reason: "Side question was cancelled.",
        cancelled: true,
      }),
    ).toBe(true);
    expect(await outcome).toEqual({
      ok: false,
      reason: "Side question was cancelled.",
      cancelled: true,
    });
  });

  test("ignores unrelated events and rejects pending asks on control disconnect", async () => {
    const { client } = harness();
    expect(client.handleMessage({ type: "session", sessionId: "sess-1" })).toBe(false);
    const outcome = client.ask("q");
    client.rejectPending("Control disconnected before side question answered");
    expect(await outcome).toEqual({
      ok: false,
      reason: "Control disconnected before side question answered",
    });
    expect(client.pendingCount()).toBe(0);
  });

  test("fails closed without a session and returns send failures", async () => {
    const { client, transport } = harness();
    const missing = createBtwControlClient({
      send: transport.send,
      sessionId: () => undefined,
    });
    expect((await missing.ask("q")).ok).toBe(false);
    const failing = createBtwControlClient({
      send: async () => ({ sent: false, reason: "offline" }),
      sessionId: () => "sess-1",
    });
    expect(await failing.ask("q")).toEqual({ ok: false, reason: "offline" });
    expect((await client.ask("   ")).ok).toBe(false);
  });

  test("does not settle or hang a pending ask when a mismatched-session event shares its requestId", async () => {
    const { client } = harness();
    const outcome = client.ask("real question");
    expect(client.pendingCount()).toBe(1);
    expect(
      client.handleMessage({
        type: "btw.result",
        sessionId: "other-session",
        requestId: "req-1",
        question: "real question",
        answer: "wrong session",
        durationMs: 2,
      }),
    ).toBe(true);
    expect(client.pendingCount()).toBe(1);

    expect(
      client.handleMessage({
        type: "btw.result",
        sessionId: "sess-1",
        requestId: "req-1",
        question: "real question",
        answer: "right session",
        durationMs: 4,
      }),
    ).toBe(true);
    expect(await outcome).toEqual({ ok: true, answer: "right session", durationMs: 4 });
    expect(client.pendingCount()).toBe(0);
  });
});
