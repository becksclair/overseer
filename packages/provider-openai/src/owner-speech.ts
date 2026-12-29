import { OWNER_SPEECH_INTERVAL_MS, type OwnerSpeech } from "@overseer/protocol";

// Allow two missed updates. Measure liveness on the gateway's clock, never by subtracting
// a handset timestamp from a server timestamp.
const STALE_MS = 3 * OWNER_SPEECH_INTERVAL_MS;

export class OwnerSpeechLog {
  private starts = 0;
  private ends = 0;
  private reports = 0;
  private gaps = 0;
  private lastReceivedAtMs?: number;
  private last?: OwnerSpeech;

  private status(now: number) {
    if (this.lastReceivedAtMs === undefined) return "missing";
    return now - this.lastReceivedAtMs >= STALE_MS ? "stale" : "current";
  }

  summary(now: number) {
    return {
      status: this.status(now),
      starts: this.starts,
      ends: this.ends,
      reports: this.reports,
      gaps: this.gaps,
      ageMs: this.lastReceivedAtMs === undefined ? undefined : now - this.lastReceivedAtMs,
      lastPhase: this.last?.phase,
      lastAtMs: this.last?.atMs,
      lastDetectedAtMs: this.last?.detectedAtMs,
    };
  }

  observe(report: OwnerSpeech, now: number) {
    const { phase, atMs, detectedAtMs } = report;
    const previous = this.status(now);
    if (previous === "stale") this.gaps++;
    this.lastReceivedAtMs = now;
    this.last = report;
    this.reports++;
    if (phase === "start") this.starts++;
    else if (phase === "end") this.ends++;
    // Count routine heartbeats without writing a log line for every second of a call.
    else if (previous === "current") return;
    return {
      previous,
      phase,
      atMs,
      detectedAtMs,
      receivedAtMs: now,
      starts: this.starts,
      ends: this.ends,
    };
  }
}
