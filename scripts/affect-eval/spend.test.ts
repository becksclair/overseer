import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AFFECT_PROJECT_LIMIT_USD, SpendLedger } from "./spend.ts";

test("affect-eval has a hard $15 project cap shared across lanes", () => {
  expect(AFFECT_PROJECT_LIMIT_USD).toBe(15);
});

test("lanes share one project total and stop at their own limit", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-spend-"));
  try {
    const path = join(folder, "spend.jsonl");
    const probe = new SpendLedger("probe", 2, path);
    const ablation = new SpendLedger("ablation", AFFECT_PROJECT_LIMIT_USD + 10, path);
    probe.record({ run: "a", model: "m", calls: 3, usd: 1.5 });
    ablation.record({ run: "b", model: "m", calls: 1, usd: AFFECT_PROJECT_LIMIT_USD - 2 });

    expect(probe.totals()).toEqual({ project: AFFECT_PROJECT_LIMIT_USD - 0.5, lane: 1.5 });
    expect(() => probe.assertRoom(0.6)).toThrow("Lane probe");
    expect(() => ablation.assertRoom(0.6)).toThrow("The project");
    expect(() => ablation.assertRoom(0.4)).not.toThrow();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a call of unknown cost is entered as an estimate, never as free", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-spend-"));
  try {
    const ledger = new SpendLedger("ablation", 30, join(folder, "spend.jsonl"));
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

test("negative or non-finite spend is rejected before writing", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-spend-"));
  try {
    const ledger = new SpendLedger("ablation", 30, join(folder, "spend.jsonl"));
    expect(() => ledger.record({ run: "a", model: "m", calls: 1, usd: -0.01 })).toThrow(
      "known cost",
    );
    expect(() => ledger.record({ run: "a", model: "m", calls: 1, usd: Number.NaN })).toThrow(
      "known cost",
    );
    expect(ledger.totals()).toEqual({ project: 0, lane: 0 });
  } finally {
    rmSync(folder, { recursive: true });
  }
});
