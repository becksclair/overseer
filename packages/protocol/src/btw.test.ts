import { describe, expect, test } from "bun:test";
import {
  BTW_QUESTION_MAX_LENGTH,
  btwAskCommandSchema,
  btwAskRequestSchema,
  btwAskResponseSchema,
  btwCancelCommandSchema,
  btwClientCommandSchema,
  btwErrorEventSchema,
  btwResultEventSchema,
  btwServerEventSchema,
  type BtwErrorEvent,
  type BtwResultEvent,
} from "./btw.ts";

describe("side-question protocol", () => {
  test("HTTP request trims the question and request ID and bounds their length", () => {
    expect(btwAskRequestSchema.parse({ question: "  What changed?  " })).toEqual({
      question: "What changed?",
    });
    expect(
      btwAskRequestSchema.parse({ question: "  What changed?  ", requestId: "  req-1  " }),
    ).toEqual({ question: "What changed?", requestId: "req-1" });
    expect(btwAskRequestSchema.safeParse({ question: "   " }).success).toBe(false);
    expect(btwAskRequestSchema.safeParse({ question: "" }).success).toBe(false);
    expect(
      btwAskRequestSchema.safeParse({ question: "x".repeat(BTW_QUESTION_MAX_LENGTH + 1) }).success,
    ).toBe(false);
    expect(
      btwAskRequestSchema.safeParse({ question: "x".repeat(BTW_QUESTION_MAX_LENGTH) }).success,
    ).toBe(true);
    expect(btwAskRequestSchema.safeParse({ question: "q", requestId: "" }).success).toBe(false);
    expect(btwAskRequestSchema.safeParse({ question: "q", extra: true }).success).toBe(false);
  });

  test("HTTP response is a strict union of success and failure payloads", () => {
    const success = {
      ok: true as const,
      requestId: "req-1",
      question: "What changed?",
      answer: "Only the tests.",
      durationMs: 42,
    };
    expect(btwAskResponseSchema.parse(success)).toEqual(success);
    expect(
      btwAskResponseSchema.parse({
        ok: false,
        requestId: "req-1",
        reason: "Side question was cancelled.",
        cancelled: true,
      }),
    ).toMatchObject({ ok: false, cancelled: true });
    expect(btwAskResponseSchema.safeParse({ ...success, extra: 1 }).success).toBe(false);
    expect(btwAskResponseSchema.safeParse({ ...success, durationMs: -1 }).success).toBe(false);
    expect(btwAskResponseSchema.safeParse({ ...success, answer: "   " }).success).toBe(false);
    expect(
      btwAskResponseSchema.safeParse({ ok: true, requestId: "r", question: "q", answer: "a" })
        .success,
    ).toBe(false);
  });

  test("WebSocket ask and cancel commands are strict and trim values", () => {
    expect(
      btwAskCommandSchema.parse({
        type: "btw.ask",
        sessionId: "sess-1",
        requestId: "req-1",
        question: "  Did that run? ",
      }),
    ).toEqual({
      type: "btw.ask",
      sessionId: "sess-1",
      requestId: "req-1",
      question: "Did that run?",
    });
    expect(
      btwAskCommandSchema.safeParse({ type: "btw.ask", sessionId: "s", requestId: "r" }).success,
    ).toBe(false);
    expect(
      btwAskCommandSchema.safeParse({
        type: "btw.ask",
        sessionId: "s",
        requestId: "r",
        question: "q",
        extra: true,
      }).success,
    ).toBe(false);
    expect(btwCancelCommandSchema.parse({ type: "btw.cancel", sessionId: "sess-1" })).toEqual({
      type: "btw.cancel",
      sessionId: "sess-1",
    });
    expect(
      btwCancelCommandSchema.parse({
        type: "btw.cancel",
        sessionId: "sess-1",
        requestId: " req-1 ",
      }),
    ).toEqual({ type: "btw.cancel", sessionId: "sess-1", requestId: "req-1" });
    expect(btwClientCommandSchema.safeParse({ type: "btw.other", sessionId: "s" }).success).toBe(
      false,
    );
  });

  test("WebSocket result and error events are strict discriminated events", () => {
    const result: BtwResultEvent = {
      type: "btw.result",
      sessionId: "sess-1",
      requestId: "req-1",
      question: "What changed?",
      answer: "Only the tests.",
      durationMs: 12,
    };
    expect(btwResultEventSchema.parse(result)).toEqual(result);
    expect(btwServerEventSchema.parse(result)).toEqual(result);
    const error: BtwErrorEvent = {
      type: "btw.error",
      sessionId: "sess-1",
      requestId: "req-1",
      reason: "Side question was cancelled.",
      cancelled: true,
    };
    expect(btwErrorEventSchema.parse(error)).toEqual(error);
    expect(btwServerEventSchema.parse(error)).toEqual(error);
    expect(btwResultEventSchema.safeParse({ ...result, extra: true }).success).toBe(false);
    expect(btwResultEventSchema.safeParse({ ...result, answer: "" }).success).toBe(false);
    expect(btwErrorEventSchema.safeParse({ ...error, cancelled: "yes" }).success).toBe(false);
  });
});
