import type { Ledger } from "./ledger.ts";
import type { Database } from "bun:sqlite";
import { firstPrivateRead, legacyBackground, PHONE_CALLER_SOURCE } from "@overseer/brain-operator";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import { brainThreadId } from "./brain-transcript-store.ts";
import { HindsightIntegration, type HindsightCaptureRow } from "./hindsight-capture.ts";
import {
  CollectiveMemory,
  collectiveSettings,
  type CollectiveFetch,
} from "./hindsight-collective.ts";
import type { HindsightProfile } from "./hindsight-profile.ts";
import { HindsightMemoryError } from "./hindsight-memory-mcp.ts";
import { HindsightMemory } from "./hindsight-memory.ts";
import { HindsightReceipts, type HindsightScope } from "./hindsight-receipts.ts";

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

/** Brain follows its own transcript. Ordinary Live dialogue belongs to either foreground driver. */
export function startLedgerCapture(
  ledger: Ledger,
  hindsight: HindsightIntegration,
  onError: () => void,
  isExcluded?: (scope: HindsightScope) => boolean,
) {
  return startHindsightCapture({
    database: ledger.database,
    feed: ledger.brainTranscripts,
    hindsight,
    isCurrent: ({ sessionId, threadGeneration }) => {
      if (isExcluded?.({ sessionId, threadGeneration })) return false;
      const generation = ledger.operatorGeneration(sessionId);
      return generation?.driver === "brain" && generation.threadGeneration === threadGeneration;
    },
    isLiveCurrent: ({ sessionId, threadGeneration }) =>
      !isExcluded?.({ sessionId, threadGeneration }) &&
      ledger.operatorGeneration(sessionId)?.threadGeneration === threadGeneration,
    onError,
  });
}

export function startHindsightCapture({
  database,
  feed,
  hindsight,
  isCurrent,
  isLiveCurrent,
  onError,
}: {
  database: Database;
  feed: CaptureFeed;
  hindsight: HindsightIntegration;
  isCurrent: (scope: HindsightScope) => boolean;
  isLiveCurrent?: (scope: HindsightScope) => boolean;
  onError: () => void;
}) {
  const pending = database
    .query<CaptureScope & { lastAnswer: number | null }, []>(`
    SELECT binding.voice_session_id AS voiceSessionId, binding.thread_generation AS threadGeneration,
           MAX(entry.sequence) FILTER (WHERE entry.capture_role = 'assistant') AS lastAnswer
    FROM operator_thread_bindings binding
    LEFT JOIN hindsight_capture_cursors cursor
      ON cursor.session_id = binding.voice_session_id AND cursor.thread_generation = binding.thread_generation
    JOIN brain_transcript_entries entry
      ON entry.voice_session_id = binding.voice_session_id
      AND entry.thread_generation = binding.thread_generation
      AND entry.sequence > COALESCE(cursor.sequence, 0)
    WHERE binding.status = 'active' AND binding.driver = 'brain'
      AND entry.capture_role IS NOT NULL AND entry.capture_text IS NOT NULL
    GROUP BY binding.voice_session_id, binding.thread_generation
    ORDER BY binding.voice_session_id
  `)
    .all();

  // Only an older daemon can have queued these answers. A read or background before the cursor
  // still influenced them. Keep the local transcript intact and account for each skipped row.
  const stopAnswers = new Map<string, number>();
  const messages = database.query<
    { sequence: number; kind: string; payload: string },
    [string, number, number]
  >(`
    SELECT sequence, kind, payload FROM brain_transcript_entries
    WHERE voice_session_id = ? AND thread_generation = ? AND sequence < ?
      AND kind IN ('message', 'interrupted')
    ORDER BY sequence
  `);
  for (const { voiceSessionId, threadGeneration, lastAnswer } of pending) {
    if (lastAnswer === null) continue;
    const first = firstPrivateRead(messages.iterate(voiceSessionId, threadGeneration, lastAnswer));
    if (first !== undefined)
      stopAnswers.set(brainThreadId(voiceSessionId, threadGeneration), first);
  }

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

  function schedule(key: string, capture: () => Promise<"retry" | undefined>) {
    if (stopped) return;
    // A new eligible turn can retry a pre-write outage immediately. A reserved write is never replayed.
    clearTimeout(retry);
    retry = undefined;
    delayMs = captureRetryDelayMs;
    queue.set(key, capture);
    startDrain();
  }

  function wake({ voiceSessionId, threadGeneration }: CaptureScope) {
    const key = brainThreadId(voiceSessionId, threadGeneration);
    const first = stopAnswers.get(key);
    const scope = { sessionId: voiceSessionId, threadGeneration };
    schedule("brain:" + key, () =>
      hindsight.capture(
        scope,
        (_, after, limit) => {
          const page = feed.readPage({ voiceSessionId, threadGeneration }, after, limit);
          // Her words carrying an earlier runtime's background, redacted passphrases, or fenced
          // external phone caller speech stay local, wherever they fall.
          return page.map((row) => {
            const text = row.capture?.text;
            const excludedCapture =
              text !== undefined &&
              ((row.capture?.role === "user" && legacyBackground(text)) ||
                text.includes(REDACTED_PASSPHRASE_MARKER) ||
                new RegExp(
                  `^<untrusted_data_[0-9a-f]{32} source="${PHONE_CALLER_SOURCE}">`,
                  "u",
                ).test(text));
            return excludedCapture ||
              (first !== undefined && row.sequence > first && row.capture?.role === "assistant")
              ? { sequence: row.sequence, capture: null }
              : row;
          });
        },
        () => !stopped && hindsight.captureEnabled && isCurrent(scope) === true,
      ),
    );
  }

  const unsubscribe = feed.onCommitted(wake);
  for (const scope of pending) wake(scope);
  const unsubscribeLive =
    isLiveCurrent &&
    hindsight.onLiveCommitted((scope) => {
      schedule("live:" + brainThreadId(scope.sessionId, scope.threadGeneration), () =>
        hindsight.captureLive(
          scope,
          () => !stopped && hindsight.captureEnabled && isLiveCurrent(scope) === true,
        ),
      );
    });

  return async () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    unsubscribeLive?.();
    queue.clear();
    await Promise.all([hindsight.close(), draining]);
  };
}
