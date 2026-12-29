import { OWNER_SPEECH_INTERVAL_MS, type OwnerSpeech } from "@overseer/protocol";

// Allow two missed updates. Measure liveness on the gateway's clock, never by subtracting
// a handset timestamp from a server timestamp.
const STALE_MS = 3 * OWNER_SPEECH_INTERVAL_MS;

type Counts = {
  reports: number;
  starts: number;
  ends: number;
  echoCancellation?: OwnerSpeech["echoCancellation"];
};

export class OwnerSpeechLog {
  private readonly routes = new Map<string, Counts>();
  private starts = 0;
  private ends = 0;
  private reports = 0;
  private gaps = 0;
  private lastReceivedAtMs?: number;
  private last?: OwnerSpeech;

  private status(now: number) {
    if (this.lastReceivedAtMs === undefined) return "missing";
    if (this.last?.phase === "stopped") return "stopped";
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
      ...(this.routes.size && {
        routes: Object.fromEntries(this.routes),
        lastRoute: this.last?.route,
      }),
      lastPhase: this.last?.phase,
      lastAtMs: this.last?.atMs,
      lastDetectedAtMs: this.last?.detectedAtMs,
    };
  }

  observe(report: OwnerSpeech, now: number) {
    const { phase, atMs, detectedAtMs, route, echoCancellation } = report;
    const stoppedSpeaking =
      phase === "stopped" && (this.last?.phase === "start" || this.last?.phase === "speaking");
    const ended = phase === "end" || stoppedSpeaking;
    const changed = route !== this.last?.route || echoCancellation !== this.last?.echoCancellation;
    const previousRoute = this.last?.route;
    if (route) {
      const counts = this.routes.get(route) ?? { reports: 0, starts: 0, ends: 0 };
      counts.reports++;
      counts.echoCancellation = echoCancellation;
      if (phase === "start") counts.starts++;
      if (ended) counts.ends++;
      this.routes.set(route, counts);
    }
    const previous = this.status(now);
    if (previous === "stale") this.gaps++;
    this.lastReceivedAtMs = now;
    this.last = report;
    this.reports++;
    if (phase === "start") this.starts++;
    else if (ended) this.ends++;
    // Count routine heartbeats without writing a log line for every second of a call.
    else if (previous === "current" && !changed && phase !== "stopped") return;
    return {
      previous,
      route,
      echoCancellation,
      ...(stoppedSpeaking && { stoppedSpeaking }),
      ...(previousRoute !== route && { previousRoute }),
      phase,
      atMs,
      detectedAtMs,
      receivedAtMs: now,
      starts: this.starts,
      ends: this.ends,
    };
  }
}
