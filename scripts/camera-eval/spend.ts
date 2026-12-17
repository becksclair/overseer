import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { VisionUsage } from "../../packages/camera-vision/src/index.ts";

/** Footage, frames, caches and run output live here. None of it belongs in the repository. */
export const EVAL_DATA =
  process.env.OVERSEER_CAMERA_EVAL_DIR ?? join(homedir(), ".local/share/overseer-camera-eval");

/** The whole project stops here until the owner approves more. */
export const PROJECT_LIMIT_USD = 40;

/** Entered for a call of unknown cost. One that timed out or was cut off may still be billed. */
const UNKNOWN_CALL_USD = 0.02;

export interface SpendEntry {
  lane: string;
  run: string;
  model: string;
  calls: number;
  /** An upper estimate when the provider's price is unknown, with `estimated: true`. */
  usd: number;
  estimated?: boolean;
}

/** Every metered eval call goes through this ledger, shared by all worktrees on this machine. */
export class SpendLedger {
  constructor(
    private readonly lane: string,
    private readonly laneLimitUsd: number,
    private readonly path = join(EVAL_DATA, "spend.jsonl"),
  ) {}

  record(entry: Omit<SpendEntry, "lane">): void {
    if (!Number.isFinite(entry.usd) || entry.usd < 0) throw new Error("Spend must be a known cost");
    mkdirSync(join(this.path, ".."), { recursive: true });
    const line = { at: new Date().toISOString(), lane: this.lane, ...entry };
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }

  /** Enter each call as it settles, so a stopped run and runs side by side are all counted. */
  recordCall(run: string, model: string, usage: VisionUsage | undefined): void {
    const usd = usage?.costUsd ?? null;
    const cost = usd === null ? { usd: UNKNOWN_CALL_USD, estimated: true } : { usd };
    this.record({ run, model, calls: 1, ...cost });
  }

  totals(): { project: number; lane: number } {
    const totals = { project: 0, lane: 0 };
    if (!existsSync(this.path)) return totals;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as SpendEntry;
      totals.project += entry.usd;
      if (entry.lane === this.lane) totals.lane += entry.usd;
    }
    return totals;
  }

  /** Call before each batch with its expected cost. Throws rather than overspend. */
  assertRoom(expectedUsd: number): void {
    const { project, lane } = this.totals();
    if (lane + expectedUsd > this.laneLimitUsd)
      throw new Error(`Lane ${this.lane} would pass its $${this.laneLimitUsd} limit`);
    if (project + expectedUsd > PROJECT_LIMIT_USD)
      throw new Error(`The project would pass its $${PROJECT_LIMIT_USD} limit`);
  }
}
