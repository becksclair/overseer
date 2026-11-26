import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import { GeminiTurnAssembler, type GeminiTurnEvent } from "./turn-assembler.ts";

describe.skipIf(!geminiEnabled(process.env))("GeminiTurnAssembler", () => {
  test("assembles independently delivered events without relying on arrival order", () => {
    const events: GeminiTurnEvent[] = [
      { kind: "server-content", turn: "t1", text: "Paris", complete: true },
      { kind: "output-transcript", turn: "t1", text: "Paris" },
      { kind: "input-transcript", turn: "t1", text: "Capital of France?" },
    ];
    const assembler = new GeminiTurnAssembler();
    let result;
    for (const event of events) result = assembler.accept(event);
    expect(result).toEqual({
      turn: "t1",
      input: "Capital of France?",
      output: "Paris",
      serverText: "Paris",
      serverComplete: true,
    });
    expect(assembler.retainedTurns).toBe(1);
    expect(result?.serverComplete).toBeTrue();
    expect(assembler.release("t1")).toBeTrue();
    expect(assembler.retainedTurns).toBe(0);
  });
});
