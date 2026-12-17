import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAffectJudge } from "../../packages/camera-affect/src/index.ts";
import {
  createDryRunCase,
  createFakeProcessorFactory,
  createMeteredAffectJudge,
  runAblation,
} from "./ablation.ts";
import { SpendLedger } from "./spend.ts";

test("metered judge refuses a call that would pass the ledger cap", async () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-ablation-"));
  try {
    const ledger = new SpendLedger("ablation", 0.001, join(folder, "spend.jsonl"));
    ledger.record({ run: "seed", model: "m", calls: 1, usd: 0.00099 });
    const base = createFakeAffectJudge({ mode: "decisions-text", costUsd: 0.002 });
    const metered = createMeteredAffectJudge(base, {
      ledger,
      run: "test",
      model: "m",
      estimatedCallUsd: 0.02,
    });
    await expect(metered.judge({ snapshot: {} as never })).rejects.toThrow("Lane ablation");
    expect(base.calls).toHaveLength(0);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("dry-run ablation runs the synthetic case without spending or touching the ledger", async () => {
  const result = await runAblation({
    cases: [createDryRunCase()],
    jobs: [
      { label: "default", mode: "local-only", settings: {} },
      { label: "default", mode: "decisions-image", settings: {} },
    ],
    makeJudge: (mode) => createFakeAffectJudge({ mode, costUsd: 0 }),
    makeProcessor: createFakeProcessorFactory(),
  });
  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]!.score.costPerMinuteUsd).toBe(0);
  expect(result.rows.every((row) => row.score.ownerGateLeakageCount === 0)).toBe(true);
  expect(result.traces.some((entry) => entry.trace.effectiveActions.length > 0)).toBe(true);
});
