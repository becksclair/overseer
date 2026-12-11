/**
 * Lifecycle and fallback recovery around Pi 1.6.0's `openai-codex` WebSocket transport.
 *
 * Pi keeps per-session state in module-level maps that only the caller can clear:
 * - pooled sockets plus a ref'd 5-minute idle timer, released by `cleanupSessionResources`,
 *   which pi-agent-core never calls;
 * - a debug-stats entry per session, which `cleanupSessionResources` does not remove;
 * - a permanent WebSocket-to-SSE pin after any single transport failure, which only
 *   `resetOpenAICodexWebSocketDebugStats` lifts.
 *
 * This wrapper owns those calls so the brain never has to patch Pi for them. It uses no timers:
 * recovery is decided when the next model request starts.
 */
import {
  closeOpenAICodexWebSocketSessions,
  getOpenAICodexWebSocketDebugStats,
  resetOpenAICodexWebSocketDebugStats,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import { cleanupSessionResources } from "@earendil-works/pi-ai/session-resources";

/** Numeric Pi debug counters. Error text and response ids are deliberately left out. */
const PI_COUNTERS = [
  "requests",
  "connectionsCreated",
  "connectionsReused",
  "cachedContextRequests",
  "storeTrueRequests",
  "fullContextRequests",
  "deltaRequests",
  "websocketFailures",
  "sseFallbacks",
] as const;

type PiCounter = (typeof PI_COUNTERS)[number];

export type TransportCounters = Record<PiCounter, number> & {
  /** Times the SSE pin was lifted so WebSocket could be tried again. */
  recoveries: number;
  /** 1 once the session has used every retry and stays on SSE until it closes. */
  recoveryExhausted: number;
};

export type RecoveryPolicy = {
  /** Wait before each successive WebSocket retry. Its length bounds the retries. */
  backoffMs: readonly number[];
};

export const DEFAULT_RECOVERY: RecoveryPolicy = { backoffMs: [30_000, 120_000, 600_000] };

function emptyCounters(): TransportCounters {
  const counters = { recoveries: 0, recoveryExhausted: 0 } as TransportCounters;
  for (const key of PI_COUNTERS) counters[key] = 0;
  return counters;
}

export class CodexTransportSession {
  private readonly folded = emptyCounters();
  private retries = 0;
  private retryAt: number | undefined;
  private closed = false;

  constructor(
    readonly sessionId: string,
    private readonly policy: RecoveryPolicy,
    private readonly now: () => number,
    private readonly onClose: (session: CodexTransportSession) => void,
  ) {}

  /**
   * Call before each model request on this session. Lifts Pi's SSE pin once the backoff for the
   * current retry has passed, and forgets past retries after a WebSocket request succeeds.
   */
  beforeRequest(): void {
    if (this.closed) throw new Error(`codex transport session ${this.sessionId} is closed`);
    const stats = getOpenAICodexWebSocketDebugStats(this.sessionId);
    // Pi counts a request before it finishes and does not count an abort as a failure, so
    // `requests` cannot prove success. A pooled socket is reused only after a request on it
    // completed, so reuse since the last reset means WebSocket worked again, even if the request
    // that reused it then failed and pinned the session.
    if (stats && stats.connectionsReused > 0) this.retries = 0;
    if (!stats?.websocketFallbackActive) {
      this.retryAt = undefined;
      return;
    }
    if (this.retries >= this.policy.backoffMs.length) {
      this.folded.recoveryExhausted = 1;
      return;
    }
    this.retryAt ??= this.now() + this.policy.backoffMs[this.retries]!;
    if (this.now() < this.retryAt) return;
    this.fold();
    resetOpenAICodexWebSocketDebugStats(this.sessionId);
    this.retries++;
    this.retryAt = undefined;
    this.folded.recoveries++;
  }

  /** Cumulative counters across resets, safe to log. */
  counters(): TransportCounters {
    const total = { ...this.folded };
    const stats = getOpenAICodexWebSocketDebugStats(this.sessionId);
    for (const key of PI_COUNTERS) total[key] += stats?.[key] ?? 0;
    return total;
  }

  /** WebSocket is pinned off for this session right now. */
  get onSse(): boolean {
    return Boolean(getOpenAICodexWebSocketDebugStats(this.sessionId)?.websocketFallbackActive);
  }

  /**
   * Closes pooled sockets, clears their idle timers and drops Pi's per-session stats. Abort the
   * session's in-flight turn first: closing a socket under a request that has not started
   * streaming makes Pi retry that request over SSE.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fold();
    try {
      cleanupSessionResources(this.sessionId);
    } finally {
      resetOpenAICodexWebSocketDebugStats(this.sessionId);
      this.onClose(this);
    }
  }

  private fold() {
    const stats = getOpenAICodexWebSocketDebugStats(this.sessionId);
    for (const key of PI_COUNTERS) this.folded[key] += stats?.[key] ?? 0;
  }
}

export class CodexTransportSessions {
  private readonly sessions = new Map<string, CodexTransportSession>();

  constructor(
    private readonly policy: RecoveryPolicy = DEFAULT_RECOVERY,
    private readonly now: () => number = Date.now,
  ) {}

  open(sessionId: string): CodexTransportSession {
    if (this.sessions.has(sessionId)) throw new Error(`codex session ${sessionId} already open`);
    const session = new CodexTransportSession(sessionId, this.policy, this.now, (s) =>
      this.sessions.delete(s.sessionId),
    );
    this.sessions.set(sessionId, session);
    return session;
  }

  /** Daemon shutdown: close every session, then any socket a stray session id left pooled. */
  shutdown(): void {
    const errors: unknown[] = [];
    // Deleting the current entry while iterating a Map is safe.
    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch (error) {
        errors.push(error);
      }
    }
    closeOpenAICodexWebSocketSessions();
    if (errors.length) throw new AggregateError(errors, "codex transport shutdown failed");
  }
}
