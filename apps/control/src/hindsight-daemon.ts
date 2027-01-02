import type { Ledger } from "./ledger.ts";
import { GOES_ON, goesOnStill } from "./operator-lanes.ts";
import type { Database } from "bun:sqlite";
import { brainThreadId } from "./brain-transcript-store.ts";
import { HindsightIntegration, type HindsightCaptureRow } from "./hindsight-capture.ts";
import {
  CollectiveMemory,
  collectiveSettings,
  type CollectiveFetch,
} from "./hindsight-collective.ts";
import type { HindsightProfile } from "./hindsight-profile.ts";
import type { OpenCall } from "./hindsight-live.ts";
import { HindsightMemoryError } from "./hindsight-memory-mcp.ts";
import { HindsightMemory } from "./hindsight-memory.ts";
import { HindsightReceipts, type HindsightScope } from "./hindsight-receipts.ts";
import { isWithheldFromMemory, mayUsePrivateMemory } from "./private-memory.ts";

type CaptureScope = { voiceSessionId: string; threadGeneration: number };
type CaptureFeed = {
  readPage(scope: CaptureScope, afterSequence: number, limit: number): HindsightCaptureRow[];
  onCommitted(listener: (scope: CaptureScope) => void): () => void;
};
const captureRetryDelayMs = 1_000;

export function configureHindsight(
  database: Database,
  environment: NodeJS.ProcessEnv,
  onError: (message: string) => void,
  profile: HindsightProfile = "development",
  transport?: CollectiveFetch,
): HindsightIntegration | undefined {
  let memory: HindsightMemory | CollectiveMemory | undefined;
  let capture = false;
  try {
    const settings = collectiveSettings(environment, profile);
    const fixture = profile === "development" && environment.OVERSEER_HINDSIGHT_MCP_URL;
    if (settings && fixture)
      throw new HindsightMemoryError("configuration", "Select one Hindsight destination.");
    if (settings) {
      memory = new CollectiveMemory(settings, transport);
      capture = !!settings.capture;
    } else if (fixture) {
      memory = new HindsightMemory(environment);
      capture = environment.OVERSEER_HINDSIGHT_CAPTURE === "1";
    }
  } catch (error) {
    if (!(error instanceof HindsightMemoryError) || error.code !== "configuration") throw error;
    onError(error.message);
  }
  const receipts = new HindsightReceipts(database);
  receipts.configureCapture(capture && memory ? memory.destination : null);
  if (memory) return new HindsightIntegration(memory, receipts, onError);
}

/**
 * Whether `memory_recall` is offered in a session, for what its prompt says of memory. What is typed
 * in the owner's own chat has a prompt for every session, and that chat always has a private persona.
 */
export const offersMemory =
  (ledger: Ledger, hindsight: HindsightIntegration | undefined) => (sessionId?: string) =>
    !!hindsight && (sessionId === undefined || mayUsePrivateMemory(ledger, sessionId));

/** The Brain follows its own transcript. What is said on calls comes from the ledger. */
export function startLedgerCapture(
  ledger: Ledger,
  hindsight: HindsightIntegration,
  onError: () => void,
  openCall: (sessionId: string) => OpenCall | undefined = () => undefined,
  foregroundBusy: () => boolean = () => false,
) {
  hindsight.personaName = (sessionId) => ledger.personaSnapshot(sessionId).displayName;
  const stop = startHindsightCapture({
    database: ledger.database,
    feed: ledger.brainTranscripts,
    hindsight,
    // A thread that went on in another one can still have turns that were not saved.
    isCurrent: ({ sessionId, threadGeneration }) =>
      goesOnStill(ledger.database, sessionId, threadGeneration) &&
      ledger.operatorGenerationDriver(sessionId, threadGeneration) === "brain",
    // The phone line is no leg, and a session that a phone call used is none any more: others can be
    // on it, even once the owner is known there.
    speech: { openCall, maySave: ({ sessionId }) => ledger.conversation.has(sessionId) },
    isKeptOut: (scope) =>
      !mayUsePrivateMemory(ledger, scope.sessionId) ||
      isWithheldFromMemory(ledger, scope.sessionId),
    onError,
  });
  hindsight.enableOlderCalls(ledger, () => stop.busy() || foregroundBusy());
  return stop;
}

export function startHindsightCapture({
  database,
  feed,
  hindsight,
  isCurrent,
  speech,
  isKeptOut = () => false,
  onError,
}: {
  database: Database;
  feed: CaptureFeed;
  hindsight: HindsightIntegration;
  isCurrent: (scope: HindsightScope) => boolean;
  speech?: {
    openCall: (sessionId: string) => OpenCall | undefined;
    maySave: (scope: HindsightScope) => boolean;
  };
  /** The conversation is not for memory. Unlike one that is not current, it loses what waits. */
  isKeptOut?: (scope: HindsightScope) => boolean;
  onError: () => void;
}) {
  const pending = database
    .query<CaptureScope, []>(`
    SELECT binding.voice_session_id AS voiceSessionId, binding.thread_generation AS threadGeneration
    FROM operator_thread_bindings binding
    LEFT JOIN hindsight_capture_cursors cursor
      ON cursor.session_id = binding.voice_session_id AND cursor.thread_generation = binding.thread_generation
    JOIN brain_transcript_entries entry
      ON entry.voice_session_id = binding.voice_session_id
      AND entry.thread_generation = binding.thread_generation
      AND entry.sequence > COALESCE(cursor.sequence, 0)
    WHERE binding.driver = 'brain' AND NOT EXISTS (
      SELECT 1 FROM operator_thread_bindings later
      WHERE later.voice_session_id = binding.voice_session_id
        AND later.thread_generation > binding.thread_generation AND NOT ${GOES_ON("later")})
      AND entry.capture_role IS NOT NULL AND entry.capture_text IS NOT NULL
    GROUP BY binding.voice_session_id, binding.thread_generation
    ORDER BY binding.voice_session_id
  `)
    .all();

  const queue = new Map<string, () => Promise<"retry" | undefined>>();
  let stopped = false;
  let draining: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delayMs = captureRetryDelayMs;

  async function drain() {
    for (const [key, capture] of queue) {
      queue.delete(key);
      try {
        const result = await capture();
        if (result === "retry" && !stopped) {
          queue.set(key, capture);
          retry = setTimeout(() => {
            retry = undefined;
            startDrain();
          }, delayMs).unref();
          delayMs = Math.min(delayMs * 2, 60_000);
          return;
        }
        delayMs = captureRetryDelayMs;
      } catch {
        onError();
      }
    }
  }

  function startDrain() {
    if (draining || retry || stopped) return;
    draining = Promise.resolve()
      .then(drain)
      .finally(() => {
        draining = undefined;
        if (queue.size) startDrain();
      });
  }

  /** Asked before each write: a conversation can leave memory while its turns are being sent. */
  const maySend = (scope: HindsightScope) => !stopped && !isKeptOut(scope);

  function schedule(
    key: string,
    scope: HindsightScope,
    capture: () => Promise<"retry" | undefined>,
  ) {
    if (stopped) return;
    // A new eligible turn can retry a pre-write outage immediately. A reserved write is never replayed.
    clearTimeout(retry);
    retry = undefined;
    delayMs = captureRetryDelayMs;
    queue.set(key, async () => {
      const result = await capture();
      if (stopped || !isKeptOut(scope)) return result;
      hindsight.discardCapture(scope);
    });
    startDrain();
  }

  function wake({ voiceSessionId, threadGeneration }: CaptureScope) {
    const key = brainThreadId(voiceSessionId, threadGeneration);
    const scope = { sessionId: voiceSessionId, threadGeneration };
    schedule("brain:" + key, scope, () =>
      hindsight.capture(
        scope,
        (_, after, limit) => feed.readPage({ voiceSessionId, threadGeneration }, after, limit),
        () => maySend(scope) && isCurrent(scope) === true,
      ),
    );
  }

  const unsubscribe = feed.onCommitted(wake);
  for (const scope of pending) wake(scope);
  const unsubscribeSpeech =
    speech &&
    hindsight.onSpeech((scope) => {
      schedule("speech:" + brainThreadId(scope.sessionId, scope.threadGeneration), scope, () =>
        hindsight.captureSpeech(
          scope,
          () => maySend(scope) && speech.maySave(scope),
          () => speech.openCall(scope.sessionId),
        ),
      );
    });

  const stop = async () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    unsubscribeSpeech?.();
    queue.clear();
    await Promise.all([hindsight.close(), draining]);
  };
  return Object.assign(stop, { busy: () => !!draining || queue.size > 0 });
}
