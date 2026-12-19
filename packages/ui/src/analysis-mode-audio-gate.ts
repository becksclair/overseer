/**
 * Fail-open client audio gate for Analysis Mode.
 *
 * While Analysis Mode is active, remote WebRTC audio is unmuted only during:
 *   1. The startup `"Analysis mode active."` greeting (`"greeting"`), and
 *   2. An authorized grounded readout (`"readout"`), pre-opened via the daemon's
 *      `analysis-mode.readout` control message (with `session.commentary.appended` fallback)
 *      before OpenAI produces the first audio frame so initial syllables never clip.
 *
 * Readout authorizations are turn-specific (`analysisEpoch` + `querySeq` + `action`):
 *   - Stale (`querySeq < highestQuerySeq` in the same epoch or older `analysisEpoch`) and
 *     duplicate (`querySeq` already completed/cancelled) authorizations are rejected.
 *   - `action: "cancel"` closes an idle `"readout"` gate back to `"muted"` when a query is
 *     superseded before speaking, without ever clipping a newer `querySeq`.
 *
 * Between greeting and readout—while the caller speaks or the Analysis Brain is computing—remote
 * audio is gated silent so stray model breaths, fillers, or premature acknowledgements are never
 * heard. Leaving Analysis Mode or resetting the call always fails open (`muted = false`).
 */

export type AnalysisAudioGatePhase = "open" | "greeting" | "muted" | "readout";
export type AnalysisAudioGateSpeaking = "listening" | "speaking" | "standby";

export type AnalysisAudioGateReadoutInput = {
  analysisEpoch?: number;
  querySeq?: number;
  action?: "open" | "cancel";
};

export type AnalysisAudioGateOptions = {
  onMutedChange?: (muted: boolean, phase: AnalysisAudioGatePhase) => void;
  /** Maximum time to stay unmuted in `"greeting"` if no startup speech occurs (default 4,500 ms). */
  greetingIdleTimeoutMs?: number;
  /** Maximum time to stay unmuted in `"readout"` if no readout speech begins (default 12,000 ms). */
  readoutIdleTimeoutMs?: number;
};

export interface AnalysisAudioGate {
  isActive(): boolean;
  isMuted(): boolean;
  getPhase(): AnalysisAudioGatePhase;
  setActive(active: boolean, options?: { analysisEpoch?: number }): void;
  /**
   * Pre-open (or cancel an idle pre-open) for a turn-specific authorized Analysis Brain readout.
   * Accepts an optional `{ analysisEpoch, querySeq, action }` payload; zero-arg calls remain
   * supported for backwards compatibility and fallback paths.
   */
  allowReadout(input?: AnalysisAudioGateReadoutInput): boolean;
  /** Observe parsed OpenAI `oai-events` WebRTC data-channel frames. */
  handleRealtimeEvent(event: Record<string, unknown>): void;
  /** Observe `LiveSpeakingState` activity transitions (includes 1.2s tail hold). */
  handleSpeakingChanged(activity: AnalysisAudioGateSpeaking): void;
  /** Always fail open when the call ends, reconnects, or tears down. */
  reset(): void;
}

export function createAnalysisModeAudioGate(
  options: AnalysisAudioGateOptions = {},
): AnalysisAudioGate {
  const greetingIdleTimeoutMs = options.greetingIdleTimeoutMs ?? 4_500;
  const readoutIdleTimeoutMs = options.readoutIdleTimeoutMs ?? 12_000;

  let active = false;
  let phase: AnalysisAudioGatePhase = "open";
  let sawSpeech = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeAnalysisEpoch: number | undefined;
  let minAcceptedAnalysisEpoch: number | undefined;
  let highestQuerySeq: number | undefined;
  let closedQuerySeq: number | undefined;
  let activeReadoutQuerySeq: number | undefined;
  let suppressCommentaryFallback = false;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const resetEpochWatermarks = () => {
    highestQuerySeq = undefined;
    closedQuerySeq = undefined;
    activeReadoutQuerySeq = undefined;
    suppressCommentaryFallback = false;
  };

  const isMuted = () => phase === "muted";

  const transition = (nextPhase: AnalysisAudioGatePhase) => {
    if (phase === nextPhase) return;
    phase = nextPhase;
    options.onMutedChange?.(isMuted(), phase);
  };

  const closeToMuted = () => {
    clearIdleTimer();
    if (phase === "readout" && activeReadoutQuerySeq !== undefined) {
      closedQuerySeq =
        closedQuerySeq === undefined
          ? activeReadoutQuerySeq
          : Math.max(closedQuerySeq, activeReadoutQuerySeq);
      activeReadoutQuerySeq = undefined;
    }
    sawSpeech = false;
    if (active) transition("muted");
  };

  const enterGreeting = () => {
    clearIdleTimer();
    activeReadoutQuerySeq = undefined;
    suppressCommentaryFallback = false;
    sawSpeech = false;
    transition("greeting");
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active && phase === "greeting" && !sawSpeech) {
        transition("muted");
      }
    }, greetingIdleTimeoutMs);
  };

  const allowReadout = (input?: AnalysisAudioGateReadoutInput): boolean => {
    if (!active) return false;
    const action = input?.action ?? "open";
    const epoch =
      typeof input?.analysisEpoch === "number" &&
      Number.isInteger(input.analysisEpoch) &&
      input.analysisEpoch > 0
        ? input.analysisEpoch
        : undefined;
    const seq =
      typeof input?.querySeq === "number" && Number.isInteger(input.querySeq) && input.querySeq >= 0
        ? input.querySeq
        : undefined;

    if (epoch !== undefined) {
      if (minAcceptedAnalysisEpoch !== undefined && epoch < minAcceptedAnalysisEpoch) {
        return false;
      }
      if (activeAnalysisEpoch !== undefined && epoch < activeAnalysisEpoch) {
        return false;
      }
      if (activeAnalysisEpoch === undefined || epoch > activeAnalysisEpoch) {
        activeAnalysisEpoch = epoch;
        minAcceptedAnalysisEpoch = epoch;
        resetEpochWatermarks();
      }
    }

    if (action === "cancel") {
      if (seq !== undefined) {
        if (highestQuerySeq !== undefined && seq < highestQuerySeq) {
          return false;
        }
        highestQuerySeq = highestQuerySeq === undefined ? seq : Math.max(highestQuerySeq, seq);
        closedQuerySeq = closedQuerySeq === undefined ? seq : Math.max(closedQuerySeq, seq);
        if (
          phase === "readout" &&
          !sawSpeech &&
          (activeReadoutQuerySeq === undefined || activeReadoutQuerySeq <= seq)
        ) {
          suppressCommentaryFallback = true;
          closeToMuted();
        } else if (phase === "muted") {
          suppressCommentaryFallback = true;
        }
        return true;
      }
      if (phase === "readout" && !sawSpeech) {
        suppressCommentaryFallback = true;
        closeToMuted();
        return true;
      }
      return false;
    }

    if (seq !== undefined) {
      if (highestQuerySeq !== undefined && seq < highestQuerySeq) {
        return false;
      }
      if (closedQuerySeq !== undefined && seq <= closedQuerySeq) {
        return false;
      }
      if (phase === "readout" && activeReadoutQuerySeq === seq) {
        return false;
      }
      highestQuerySeq = highestQuerySeq === undefined ? seq : Math.max(highestQuerySeq, seq);
      suppressCommentaryFallback = false;
      // If an unsequenced commentary fallback already opened (and may already be speaking),
      // adopt this delayed control authorization without clearing `sawSpeech` or re-arming idle.
      if (phase === "readout" && activeReadoutQuerySeq === undefined) {
        activeReadoutQuerySeq = seq;
        return true;
      }
      activeReadoutQuerySeq = seq;
    } else {
      activeReadoutQuerySeq = undefined;
      suppressCommentaryFallback = false;
    }

    clearIdleTimer();
    sawSpeech = false;
    transition("readout");
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active && phase === "readout" && !sawSpeech) {
        closeToMuted();
      }
    }, readoutIdleTimeoutMs);
    return true;
  };

  return {
    isActive: () => active,
    isMuted,
    getPhase: () => phase,

    setActive(nextActive: boolean, setOptions?: { analysisEpoch?: number }) {
      if (!nextActive) {
        active = false;
        if (activeAnalysisEpoch !== undefined) {
          minAcceptedAnalysisEpoch = activeAnalysisEpoch + 1;
        }
        activeReadoutQuerySeq = undefined;
        clearIdleTimer();
        sawSpeech = false;
        transition("open");
        return;
      }
      const wasActive = active;
      active = true;
      const nextEpoch = setOptions?.analysisEpoch;
      if (
        typeof nextEpoch === "number" &&
        Number.isInteger(nextEpoch) &&
        nextEpoch > 0 &&
        (activeAnalysisEpoch === undefined || nextEpoch > activeAnalysisEpoch)
      ) {
        activeAnalysisEpoch = nextEpoch;
        minAcceptedAnalysisEpoch = nextEpoch;
        resetEpochWatermarks();
      } else if (!wasActive) {
        resetEpochWatermarks();
      }
      enterGreeting();
    },

    allowReadout,

    handleRealtimeEvent(event: Record<string, unknown>) {
      if (!active) return;
      const type = event.type;
      if (type === "session.started") {
        enterGreeting();
        return;
      }
      if (type === "session.commentary.appended") {
        if (phase === "muted") {
          if (suppressCommentaryFallback) {
            suppressCommentaryFallback = false;
            return;
          }
          allowReadout();
        }
        return;
      }
      if (type === "session.output_transcript.delta") {
        if (phase === "greeting" || phase === "readout") {
          sawSpeech = true;
          clearIdleTimer();
        }
        return;
      }
      if (type === "session.input_audio.speech_started") {
        if ((phase === "greeting" || phase === "readout") && sawSpeech) {
          closeToMuted();
        }
        return;
      }
      if (type === "session.input_transcript.delta") {
        const delta = typeof event.delta === "string" ? event.delta.trim() : "";
        if (phase === "greeting" && (sawSpeech || delta.length > 0)) {
          closeToMuted();
        }
      }
    },

    handleSpeakingChanged(activity: AnalysisAudioGateSpeaking) {
      if (!active) return;
      if (activity === "speaking") {
        if (phase === "greeting" || phase === "readout") {
          sawSpeech = true;
          clearIdleTimer();
        }
        return;
      }
      if ((activity === "listening" || activity === "standby") && sawSpeech) {
        if (phase === "greeting" || phase === "readout") {
          closeToMuted();
        }
      }
    },

    reset() {
      active = false;
      clearIdleTimer();
      sawSpeech = false;
      activeAnalysisEpoch = undefined;
      minAcceptedAnalysisEpoch = undefined;
      resetEpochWatermarks();
      transition("open");
    },
  };
}
