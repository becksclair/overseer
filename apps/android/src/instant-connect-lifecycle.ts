import type { CallConnectSurface, OwningClientSession } from "@overseer/protocol";
import {
  AndroidOpenAiMedia,
  sanitizeInstantConnectFallbackReason,
  type AndroidPrewarmOptions,
  type NativeOpenAiBridge,
} from "./native-openai-media.ts";

export type PrewarmSession = Pick<
  OwningClientSession,
  "sessionId" | "connectionEpoch" | "openaiDataChannelId" | "provider"
>;

export type MobilePrewarmActivationOutcome =
  | {
      status: "activated";
      media: AndroidOpenAiMedia;
    }
  | {
      status: "fallback";
      fallbackReason?: string;
    };

export interface MobilePrewarmControllerOptions {
  surface: CallConnectSurface;
  isEligible: (session: PrewarmSession) => boolean;
  controlSession: () => PrewarmSession | undefined;
  isInstantConnectUnsupported: () => boolean;
  isLatencyTelemetryUnsupported: () => boolean;
  warmConnection: NonNullable<
    ConstructorParameters<typeof AndroidOpenAiMedia>[2]["warmConnection"]
  >;
  activateConnection: NonNullable<
    ConstructorParameters<typeof AndroidOpenAiMedia>[2]["activateConnection"]
  >;
  revokeConnection: NonNullable<
    ConstructorParameters<typeof AndroidOpenAiMedia>[2]["revokeConnection"]
  >;
  reportLatency: NonNullable<ConstructorParameters<typeof AndroidOpenAiMedia>[2]["reportLatency"]>;
  prewarmOptions: (session: PrewarmSession) => AndroidPrewarmOptions;
  createPeerId?: () => string;
  nativeBridge?: NativeOpenAiBridge;
}

export interface MobileWarmAdoptOptions {
  session: PrewarmSession;
  callId: string;
  tapAtMs: number;
  supportsAnalysisSwap: boolean;
  isCurrent: () => boolean;
  assertCurrent: () => void;
  getInputEnabled: () => boolean;
  getOutputEnabled: () => boolean;
  installPendingCleanup: (cleanup: () => Promise<void>) => void;
  clearPendingCleanup: (cleanup: () => Promise<void>) => void;
  onBeforeCommit: (
    candidate: AndroidOpenAiMedia,
    signalingIdentity: { sessionId: string; connectionEpoch: number },
  ) => void;
  onRollbackCommitFailure: (candidate: AndroidOpenAiMedia) => void;
  endRemoteCall: (options: {
    sessionId: string;
    connectionEpoch: number;
    voiceCallId: string;
  }) => Promise<unknown>;
}

/**
 * Coordinates mobile (Android & iOS) Instant Connect idle prewarm, atomic one-shot adoption,
 * strict activation ordering (muted + buffered until `/activate` returns `{ ok: true }`),
 * in-flight hangup teardown without direct-connect fallthrough, and bounded fallback reasons.
 */
export function createMobilePrewarmController(options: MobilePrewarmControllerOptions) {
  const createPeerId = options.createPeerId ?? (() => crypto.randomUUID());
  let prewarmed: { sessionId: string; media: AndroidOpenAiMedia } | undefined;
  let inFlight: { generation: number; sessionId: string; media: AndroidOpenAiMedia } | undefined;
  let activating: { sessionId: string; media: AndroidOpenAiMedia } | undefined;
  let prewarmGeneration = 0;

  function clear() {
    prewarmGeneration += 1;
    const pending = inFlight;
    inFlight = undefined;
    if (pending) {
      void pending.media.close().catch(() => {});
    }
    const existing = prewarmed;
    prewarmed = undefined;
    if (existing) {
      void existing.media.close().catch(() => {});
    }
  }

  function resumeControl(session: PrewarmSession) {
    if (prewarmed?.sessionId === session.sessionId) {
      prewarmed.media.resumeControl(session);
    }
    if (inFlight?.sessionId === session.sessionId) {
      inFlight.media.resumeControl(session);
    }
    if (activating?.sessionId === session.sessionId) {
      activating.media.resumeControl(session);
    }
  }

  function schedule(session: PrewarmSession | undefined) {
    if (
      !session ||
      session.provider !== "openai" ||
      options.isInstantConnectUnsupported() ||
      !options.isEligible(session)
    ) {
      return;
    }
    if (prewarmed?.sessionId === session.sessionId && prewarmed.media.warmed) {
      prewarmed.media.resumeControl(session);
      return;
    }
    if (inFlight?.sessionId === session.sessionId) {
      inFlight.media.resumeControl(session);
      return;
    }
    clear();
    const generation = ++prewarmGeneration;
    const candidate = new AndroidOpenAiMedia(
      createPeerId(),
      session,
      {
        current: () => generation === prewarmGeneration && options.isEligible(session),
        controlSession: options.controlSession,
        surface: options.surface,
        warmConnection: options.warmConnection,
        activateConnection: options.activateConnection,
        revokeConnection: options.revokeConnection,
        ...(!options.isLatencyTelemetryUnsupported()
          ? { reportLatency: options.reportLatency }
          : {}),
        signal: async () => {
          throw new Error("Idle prewarm peer cannot signal directly");
        },
        event: () => {},
        disconnected: () => {
          if (prewarmed?.media === candidate) {
            clear();
          }
        },
      },
      options.nativeBridge,
    );
    inFlight = { generation, sessionId: session.sessionId, media: candidate };
    void candidate
      .prewarm(options.prewarmOptions(session))
      .then(() => {
        if (inFlight?.generation === generation) {
          inFlight = undefined;
        }
        if (generation !== prewarmGeneration || !options.isEligible(session) || !candidate.warmed) {
          void candidate.close().catch(() => {});
          return;
        }
        prewarmed = { sessionId: session.sessionId, media: candidate };
      })
      .catch(() => {
        if (inFlight?.generation === generation) {
          inFlight = undefined;
        }
        void candidate.close().catch(() => {});
      });
  }

  async function tryActivateWarmed(
    adopt: MobileWarmAdoptOptions,
  ): Promise<MobilePrewarmActivationOutcome> {
    if (
      options.isInstantConnectUnsupported() ||
      prewarmed?.sessionId !== adopt.session.sessionId ||
      !prewarmed.media.warmed
    ) {
      clear();
      return { status: "fallback" };
    }

    const candidate = prewarmed.media;
    prewarmed = undefined;
    prewarmGeneration += 1;
    if (inFlight) {
      const staleInFlight = inFlight;
      inFlight = undefined;
      void staleInFlight.media.close().catch(() => {});
    }

    const cleanup = () => candidate.close();
    adopt.installPendingCleanup(cleanup);
    activating = { sessionId: adopt.session.sessionId, media: candidate };
    let remoteActivated = false;
    let remoteEnded = false;
    let commitBound = false;
    let fallbackReason: string | undefined;

    try {
      candidate.resumeControl(adopt.session);
      const desiredInput = adopt.getInputEnabled();
      const activated = await candidate.activate({
        callId: adopt.callId,
        inputEnabled: desiredInput,
        supportsAnalysisSwap: adopt.supportsAnalysisSwap,
        tapAtMs: adopt.tapAtMs,
        current: adopt.isCurrent,
        deferCommit: true,
      });

      if (activated.ok) {
        remoteActivated = true;
        const signalingIdentity = candidate.signalingIdentity;
        if (!adopt.isCurrent()) {
          remoteEnded = true;
          await adopt
            .endRemoteCall({
              sessionId: signalingIdentity.sessionId,
              connectionEpoch: signalingIdentity.connectionEpoch,
              voiceCallId: adopt.callId,
            })
            .catch(() => {});
          await candidate.close().catch(() => {});
          adopt.assertCurrent();
          throw new Error("OpenAI voice startup was cancelled");
        }

        // Bind live call ownership (openAiCallSignaled, openAiMedia) and rebind live callbacks
        // BEFORE promoting native audio and replaying buffered events (including session.started).
        commitBound = true;
        adopt.onBeforeCommit(candidate, signalingIdentity);
        const committedInput = adopt.getInputEnabled();
        const committedOutput = adopt.getOutputEnabled();
        await candidate.commitActivation({
          inputEnabled: committedInput,
          outputEnabled: committedOutput,
        });
        if (committedInput !== adopt.getInputEnabled()) {
          await candidate.setInputEnabled(adopt.getInputEnabled());
        }
        if (committedOutput !== adopt.getOutputEnabled()) {
          await candidate.setOutputEnabled(adopt.getOutputEnabled());
        }
        adopt.assertCurrent();
        return { status: "activated", media: candidate };
      }

      fallbackReason = sanitizeInstantConnectFallbackReason(activated.fallbackReason);
    } catch (error) {
      if (remoteActivated && !remoteEnded) {
        remoteEnded = true;
        const signalingIdentity = candidate.signalingIdentity;
        await adopt
          .endRemoteCall({
            sessionId: signalingIdentity.sessionId,
            connectionEpoch: signalingIdentity.connectionEpoch,
            voiceCallId: adopt.callId,
          })
          .catch(() => {});
        if (commitBound) {
          adopt.onRollbackCommitFailure(candidate);
        }
      }
      if (!adopt.isCurrent()) {
        await candidate.close().catch(() => {});
        throw error;
      }
      fallbackReason = sanitizeInstantConnectFallbackReason(error);
    } finally {
      if (activating?.media === candidate) {
        activating = undefined;
      }
      adopt.clearPendingCleanup(cleanup);
    }

    await candidate.close().catch(() => {});
    return { status: "fallback", fallbackReason };
  }

  return {
    schedule,
    clear,
    resumeControl,
    tryActivateWarmed,
    hasWarmedPeer: (sessionId?: string) =>
      prewarmed !== undefined &&
      prewarmed.media.warmed &&
      (sessionId === undefined || prewarmed.sessionId === sessionId),
    hasInFlightPrewarm: (sessionId?: string) =>
      inFlight !== undefined && (sessionId === undefined || inFlight.sessionId === sessionId),
  };
}
