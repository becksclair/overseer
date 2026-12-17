import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpendLedger } from "./spend.ts";

test("lanes share one project total and stop at their own limit", () => {
  const folder = mkdtempSync(join(tmpdir(), "camera-spend-"));
  try {
    const path = join(folder, "spend.jsonl");
    const probe = new SpendLedger("probe", 2, path);
    const replay = new SpendLedger("replay", 30, path);
    probe.record({ run: "a", model: "m", calls: 3, usd: 1.5 });
    replay.record({ run: "b", model: "m", calls: 1, usd: 18 });

    expect(probe.totals()).toEqual({ project: 19.5, lane: 1.5 });
    expect(() => probe.assertRoom(0.6)).toThrow("Lane probe");
    expect(() => replay.assertRoom(0.6)).toThrow("The project");
    expect(() => replay.assertRoom(0.4)).not.toThrow();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a call of unknown cost is entered as an estimate, never as free", () => {
  const folder = mkdtempSync(join(tmpdir(), "camera-spend-"));
  try {
    const ledger = new SpendLedger("replay", 30, join(folder, "spend.jsonl"));
    const tokens = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 };
    ledger.recordCall("a", "m", { ...tokens, costUsd: 0.5 });
    expect(ledger.totals().lane).toBe(0.5);

    ledger.recordCall("a", "m", undefined);
    ledger.recordCall("a", "m", { ...tokens, costUsd: null });
    expect(ledger.totals().lane).toBeCloseTo(0.54);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
