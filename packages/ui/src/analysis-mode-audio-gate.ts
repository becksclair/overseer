/**
 * Fail-open client audio gate for Analysis Mode.
 *
 * While Analysis Mode is active, remote WebRTC audio is unmuted only during:
 *   1. The startup `"Analysis mode active."` greeting (`"greeting"`), and
 *   2. An authorized grounded readout (`"readout"`), pre-opened via the daemon's
 *      `analysis-mode.readout` control message (with `session.commentary.appended` fallback)
 *      before OpenAI produces the first audio frame so initial syllables never clip.
 *
 * Between greeting and readout—while the caller speaks or the Analysis Brain is computing—remote
 * audio is gated silent so stray model breaths, fillers, or premature acknowledgements are never
 * heard. Leaving Analysis Mode or resetting the call always fails open (`muted = false`).
 */

export type AnalysisAudioGatePhase = "open" | "greeting" | "muted" | "readout";
export type AnalysisAudioGateSpeaking = "listening" | "speaking" | "standby";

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
  setActive(active: boolean): void;
  /** Pre-open the gate for an authorized Analysis Brain readout. */
  allowReadout(): void;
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

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const isMuted = () => phase === "muted";

  const transition = (nextPhase: AnalysisAudioGatePhase) => {
    if (phase === nextPhase) return;
    phase = nextPhase;
    options.onMutedChange?.(isMuted(), phase);
  };

  const enterGreeting = () => {
    clearIdleTimer();
    sawSpeech = false;
    transition("greeting");
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active && phase === "greeting" && !sawSpeech) {
        transition("muted");
      }
    }, greetingIdleTimeoutMs);
  };

  const allowReadout = () => {
    if (!active) return;
    clearIdleTimer();
    sawSpeech = false;
    transition("readout");
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active && phase === "readout" && !sawSpeech) {
        transition("muted");
      }
    }, readoutIdleTimeoutMs);
  };

  const closeToMuted = () => {
    clearIdleTimer();
    sawSpeech = false;
    if (active) transition("muted");
  };

  return {
    isActive: () => active,
    isMuted,
    getPhase: () => phase,

    setActive(nextActive: boolean) {
      if (!nextActive) {
        active = false;
        clearIdleTimer();
        sawSpeech = false;
        transition("open");
        return;
      }
      active = true;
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
        if (phase === "muted") allowReadout();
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
      transition("open");
    },
  };
}
