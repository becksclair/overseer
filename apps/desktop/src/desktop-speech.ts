import type { OwnerSpeech } from "@overseer/protocol";
import type { SpeechPhase } from "./desktop-speech-detector.ts";
import type { ControlIdentity } from "./desktop-state.ts";

export type DesktopSpeechEdge = { type: "client.desktop-speech"; phase: SpeechPhase } & Pick<
  ControlIdentity,
  "sessionId" | "connectionEpoch"
>;

export interface DesktopSpeechEdgesOptions {
  /** The live control connection of this call, or undefined once it is lost or replaced. */
  identity: () => Pick<ControlIdentity, "sessionId" | "connectionEpoch"> | undefined;
  send: (edge: DesktopSpeechEdge) => Promise<{ sent: boolean }>;
}

/**
 * Turns one call's detector output into control messages. An end goes out only on the connection
 * that carried its start, so a reconnect in the middle of speech sends nothing on either side.
 */
export class DesktopSpeechEdges {
  readonly #options: DesktopSpeechEdgesOptions;
  #started: DesktopSpeechEdge | undefined;
  #closed = false;

  constructor(options: DesktopSpeechEdgesOptions) {
    this.#options = options;
  }

  get closed(): boolean {
    return this.#closed;
  }

  accept(phase: unknown): void {
    if (this.#closed || (phase !== "start" && phase !== "end")) return;
    const started = this.#started;
    if ((phase === "start") === (started !== undefined)) return;
    this.#started = undefined;

    const identity = this.#options.identity();
    if (!identity) return;
    const { sessionId, connectionEpoch } = identity;
    if (started && (started.sessionId !== sessionId || started.connectionEpoch !== connectionEpoch))
      return;
    const edge: DesktopSpeechEdge = {
      type: "client.desktop-speech",
      phase,
      sessionId,
      connectionEpoch,
    };
    if (phase === "start") this.#started = edge;
    // Never wait for an earlier send: "stop" has to go out while older work is still pending.
    const forget = () => {
      if (this.#started === edge) this.#started = undefined;
    };
    void this.#options.send(edge).then((result) => {
      if (!result.sent) forget();
    }, forget);
  }

  close(): void {
    this.#closed = true;
    this.#started = undefined;
  }
}

export interface DesktopSpeechMonitor {
  /** Settles once detection is running, or the monitor was closed first. */
  ready: Promise<void>;
  close(): void;
}

/** Listen for speech on a microphone source the call already has open. */
export function monitorDesktopSpeech(
  source: AudioNode,
  /** A silent node that reaches the speakers, which keeps the detector running. */
  sink: AudioNode,
  workletUrl: string,
  options: DesktopSpeechEdgesOptions & { report: (message: OwnerSpeech) => Promise<unknown> },
): DesktopSpeechMonitor {
  const edges = new DesktopSpeechEdges(options);
  let node: AudioWorkletNode | undefined;
  const close = () => {
    if (edges.closed) return;
    edges.close();
    if (!node) return;
    source.disconnect(node);
    node.disconnect();
    node.port.close();
    node = undefined;
  };
  const start = async () => {
    try {
      await source.context.audioWorklet.addModule(workletUrl);
      if (edges.closed) return;
      node = new AudioWorkletNode(source.context, "overseer-desktop-speech");
      node.addEventListener("processorerror", close);
      node.port.addEventListener("message", ({ data }) => {
        if (edges.closed) return;
        const { phase, lagMs, audioTime } = data;
        edges.accept(phase);
        const identity = options.identity();
        if (!identity) return;
        // The renderer may have been busy for the entire utterance.
        const detectedAtMs =
          Date.now() - Math.round((source.context.currentTime - audioTime) * 1000);
        void options
          .report({
            type: "client.owner-speech",
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
            phase,
            atMs: detectedAtMs - lagMs,
            detectedAtMs,
          })
          .catch(() => {});
      });
      node.port.start();
      source.connect(node);
      node.connect(sink);
    } catch (error) {
      if (edges.closed) return;
      close();
      throw error;
    }
  };
  return { ready: start(), close };
}
