import type { Database } from "bun:sqlite";
import { HindsightIntegration, type HindsightCaptureRow } from "./hindsight-capture.ts";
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
): HindsightIntegration | undefined {
  let memory: HindsightMemory | undefined;
  if (environment.OVERSEER_HINDSIGHT_MCP_URL) {
    try {
      memory = new HindsightMemory(environment);
    } catch (error) {
      if (!(error instanceof HindsightMemoryError) || error.code !== "configuration") throw error;
      onError(error.message);
    }
  }
  const receipts = new HindsightReceipts(database);
  receipts.configureCapture(
    environment.OVERSEER_HINDSIGHT_CAPTURE === "1" ? (memory?.destination ?? null) : null,
  );
  if (memory) return new HindsightIntegration(memory, receipts);
}

export function startHindsightCapture({
  database,
  feed,
  hindsight,
  isCurrent,
  onError,
}: {
  database: Database;
  feed: CaptureFeed;
  hindsight: HindsightIntegration;
  isCurrent: (scope: HindsightScope) => boolean;
  onError: () => void;
}) {
  const pending = database
    .query<CaptureScope, []>(`
    SELECT binding.voice_session_id AS voiceSessionId, binding.thread_generation AS threadGeneration
    FROM operator_thread_bindings binding
    LEFT JOIN hindsight_capture_cursors cursor
      ON cursor.session_id = binding.voice_session_id AND cursor.thread_generation = binding.thread_generation
    WHERE binding.status = 'active' AND binding.driver = 'brain'
      AND EXISTS (
        SELECT 1 FROM brain_transcript_entries entry
        WHERE entry.voice_session_id = binding.voice_session_id
          AND entry.thread_generation = binding.thread_generation
          AND entry.sequence > COALESCE(cursor.sequence, 0)
          AND entry.capture_role IS NOT NULL AND entry.capture_text IS NOT NULL
      )
    ORDER BY binding.voice_session_id
  `)
    .all();

  const queue = new Map<string, HindsightScope>();
  let stopped = false;
  let draining: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function drain() {
    for (const [key, scope] of queue) {
      queue.delete(key);
      try {
        const result = await hindsight.capture(
          scope,
          ({ sessionId, threadGeneration }, after, limit) =>
            feed.readPage({ voiceSessionId: sessionId, threadGeneration }, after, limit),
          () => !stopped && hindsight.captureEnabled && isCurrent(scope) === true,
        );
        if (result === "retry" && !stopped) {
          queue.set(key, scope);
          retry = setTimeout(() => {
            retry = undefined;
            startDrain();
          }, captureRetryDelayMs).unref();
          return;
        }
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

  function wake({ voiceSessionId, threadGeneration }: CaptureScope) {
    if (stopped) return;
    queue.set(JSON.stringify([voiceSessionId, threadGeneration]), {
      sessionId: voiceSessionId,
      threadGeneration,
    });
    startDrain();
  }

  const unsubscribe = feed.onCommitted(wake);
  for (const scope of pending) wake(scope);

  return async () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    queue.clear();
    await Promise.all([hindsight.close(), draining]);
  };
}
