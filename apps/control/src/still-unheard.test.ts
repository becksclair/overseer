import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { EventEnvelope } from "@overseer/protocol";
import { writtenAt } from "./still-unheard.ts";

const at = (minute: number) => `2026-12-26T10:0${minute}:00.000Z`;

test("a result was written when the oldest reply was that it holds and the call was not told", () => {
  using database = new Database(":memory:");
  database.exec(
    "CREATE TABLE session_events (session_id, event_id, event_type, sequence, envelope_json)",
  );
  const replies = ["An earlier try.", "The card waits.", "The tulips are red.", "The card waits."];
  for (const [index, text] of replies.entries())
    database.run("INSERT INTO session_events VALUES (?, ?, ?, ?, ?)", [
      "session",
      `reply-${index}`,
      "AssistantTurnFinal",
      index,
      JSON.stringify({ taskId: "task", createdAt: at(index), payload: { text } }),
    ]);
  const ended = (payload: object, sequence = 9) =>
    ({
      sessionId: "session",
      taskId: "task",
      sequence,
      createdAt: at(9),
      payload,
    }) as EventEnvelope;
  const written = (...asked: [event: EventEnvelope, ...told: string[]]) => {
    const [event, ...told] = asked;
    return writtenAt(
      database,
      event,
      told.map((id) => ({ id })),
    );
  };

  const both = ended({ summary: "The card waits.\n\nThe tulips are red." });
  expect(written(both)).toBe(Date.parse(at(1)));
  expect(written(both, "reply-1")).toBe(Date.parse(at(2)));
  // Only whole replies count, and only those from before it.
  expect(written(ended({ summary: "I think: The card waits." }))).toBe(Date.parse(at(9)));
  expect(written(ended({ summary: "The card waits." }, 1))).toBe(Date.parse(at(9)));
  expect(written(ended({ reason: "It broke." }))).toBe(Date.parse(at(9)));
});
