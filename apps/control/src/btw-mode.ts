import type { Database } from "bun:sqlite";
import type { BrainOperatorManager } from "@overseer/brain-operator";
import type { OperatorContract, OperatorModelSelection } from "@overseer/operator-contract";
import { parseEventEnvelope, type BtwAskResponse, type EventEnvelope } from "@overseer/protocol";
import { spokenFailureReason } from "./brain-failure.ts";
import { readCleared } from "./call-limits.ts";
import { isHiddenReply, LATER_WORDS_NOT_SHOWN, REPLY_NOT_SHOWN } from "./source-labels.ts";
import { inSpokenOrder, ownerTurnsBeforeHidden } from "./spoken-order.ts";

export type BtwBrainFactory = Pick<BrainOperatorManager, "createEphemeral" | "discard">;

export type BtwContextMessage = {
  readonly role: "user" | "assistant";
  readonly text: string;
};

export type BtwContextSnapshot = string | readonly BtwContextMessage[];

export type BtwContextProvider = () =>
  | BtwContextSnapshot
  | null
  | undefined
  | Promise<BtwContextSnapshot | null | undefined>;

export type BtwCoordinatorOptions = {
  /** Per-request timeout in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number;
  /** Default model selection when a caller does not provide one per ask. */
  model?: OperatorModelSelection;
  /** Optional read-only view of the ongoing main conversation. */
  getContextSnapshot?: BtwContextProvider;
  /** The owner's zone, for when a used-up plan can be used again. */
  timeZone?: () => string | undefined;
};

export type BtwAskInput = {
  sessionId: string;
  question: string;
  requestId: string;
  model?: OperatorModelSelection;
  getContextSnapshot?: BtwContextProvider;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type BtwAskResult = BtwAskResponse;

export const DEFAULT_BTW_TIMEOUT_MS = 30_000;
export const BTW_CONTEXT_MAX_CHARS = 6_000;

const safeChildSegment = (sessionId: string) =>
  sessionId.replace(/[^A-Za-z0-9._-]+/gu, "_") || "session";

const BASE_SYSTEM_PROMPT = [
  "You are answering an ephemeral `/btw` side-question during an ongoing Overseer conversation.",
  "This is a quick aside: answer directly and concisely from the read-only conversation context and the question.",
  "You have no tools and cannot read files, send messages, run commands, change session state, or write to memory.",
  "Never claim or imply that you performed an action or changed anything in the session; if real work is needed, tell the user to ask in the main chat.",
].join(" ");

function formatContext(snapshot: BtwContextSnapshot | null | undefined): string {
  if (!snapshot) return "";
  if (typeof snapshot === "string") {
    const text = snapshot.trim();
    return text.length > BTW_CONTEXT_MAX_CHARS
      ? text.slice(text.length - BTW_CONTEXT_MAX_CHARS)
      : text;
  }
  const blocks: string[] = [];
  let used = 0;
  const lines = snapshot
    .map((entry) => {
      const text = entry.text.trim();
      if (!text) return "";
      return `${entry.role === "user" ? "User" : "Assistant"}: ${text}`;
    })
    .filter(Boolean)
    .toReversed();
  for (const line of lines) {
    const separator = blocks.length ? 2 : 0;
    const remaining = BTW_CONTEXT_MAX_CHARS - used - separator;
    if (remaining <= 0) break;
    const clipped = line.length > remaining ? line.slice(line.length - remaining) : line;
    blocks.unshift(clipped);
    used += clipped.length + separator;
  }
  return blocks.join("\n\n");
}

export function buildBtwSystemPrompt(context?: BtwContextSnapshot | null): string {
  const formatted = formatContext(context);
  if (!formatted) return BASE_SYSTEM_PROMPT;
  return [
    BASE_SYSTEM_PROMPT,
    "",
    "Read-only context from the ongoing conversation (most recent last; it may be incomplete):",
    formatted,
  ].join("\n");
}

/**
 * Reads a bounded, read-only tail of the active conversation generation for `/btw` context.
 * Respects the active binding's Reset boundary (`context_start_sequence`), excludes
 * `ingestionPolicy: "exclude"` events, and includes typed `TaskAccepted` submissions alongside
 * voice `UserTurnFinal` / `AssistantTurnFinal` turns.
 */
export function readBtwContextSnapshot(
  database: Database,
  sessionId: string,
  maxItems = 12,
  /** The call that is up, if any. It keeps what it said, and what was said in it since a Reset. */
  currentCallId?: string,
): BtwContextMessage[] {
  const limit = Math.max(1, Math.floor(maxItems));
  const binding = database
    .query<{ context_start_sequence: number | null }, [string]>(`
      SELECT context_start_sequence
      FROM operator_thread_bindings
      WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
    `)
    .get(sessionId);
  let contextStartSequence: number;
  if (binding) {
    if (binding.context_start_sequence === null) return [];
    contextStartSequence = binding.context_start_sequence;
  } else {
    const anyBinding = database
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM operator_thread_bindings WHERE voice_session_id = ?",
      )
      .get(sessionId);
    if ((anyBinding?.count ?? 0) > 0) return [];
    contextStartSequence = 0;
  }

  const rows = database
    .query<{ envelope_json: string }, [string, number]>(`
      SELECT envelope_json
      FROM session_events
      WHERE session_id = ?
        AND sequence > ?
        AND (
          event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          OR (
            event_type = 'TaskAccepted'
            AND length(trim(COALESCE(json_extract(envelope_json, '$.payload.submission.text'), ''))) > 0
          )
        )
        AND COALESCE(json_extract(envelope_json, '$.ingestionPolicy'), 'eligible') != 'exclude'
      ORDER BY sequence DESC
    `)
    .iterate(sessionId, contextStartSequence);

  const cleared = readCleared(database, sessionId, currentCallId);
  const events = function* () {
    for (const row of rows) {
      let event: EventEnvelope;
      try {
        event = parseEventEnvelope(JSON.parse(row.envelope_json));
      } catch {
        continue;
      }
      yield event;
    }
  };
  const newestFirst: EventEnvelope[] = [];
  for (const parsed of inSpokenOrder(database, sessionId, events())) {
    if (parsed.ingestionPolicy === "exclude" || cleared.hides(parsed)) continue;
    if (newestFirst.push(parsed) >= limit) break;
  }
  const marked = ownerTurnsBeforeHidden(
    database,
    sessionId,
    newestFirst.flatMap(({ type, eventId }) => (type === "AssistantTurnFinal" ? [] : eventId)),
    { cleared, withTyped: true },
  );
  const textOf = (event: EventEnvelope) => {
    if (event.type === "AssistantTurnFinal")
      return isHiddenReply(database, sessionId, event.eventId, currentCallId)
        ? REPLY_NOT_SHOWN
        : event.payload.text.trim();
    const text =
      event.type === "TaskAccepted"
        ? event.payload.submission?.text.trim()
        : event.type === "UserTurnFinal" && event.payload.text.trim();
    return text && marked.has(event.eventId) ? `${text} ${LATER_WORDS_NOT_SHOWN}` : text;
  };
  return newestFirst.toReversed().flatMap((event) => {
    const text = textOf(event);
    if (!text) return [];
    return { role: event.type === "AssistantTurnFinal" ? "assistant" : "user", text };
  });
}

type ActiveBtwRequest = {
  sessionId: string;
  requestId: string;
  abort: AbortController;
  done?: Promise<BtwAskResult>;
};

const ABORTED = Symbol("btw-aborted");

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return ABORTED;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Answers ephemeral `/btw` side questions on fresh, non-persisted Brain threads.
 *
 * Each question creates a toolless child (`ephemeral:btw-<safeSession>-<seq>`) with excluded
 * ingestion and no transcript store, so it never writes `brain_transcript_entries` or
 * `session_events`, never reaches Hindsight, and never interrupts an active foreground Brain turn.
 */
export class BtwCoordinator {
  readonly #brain: BtwBrainFactory;
  readonly #options: BtwCoordinatorOptions;
  readonly #active = new Map<string, ActiveBtwRequest>();
  readonly #cleanups = new Set<Promise<void>>();
  #seq = 0;
  #closed = false;

  constructor(brain: BtwBrainFactory, options: BtwCoordinatorOptions = {}) {
    this.#brain = brain;
    this.#options = options;
  }

  isActive(sessionId?: string): boolean {
    if (sessionId === undefined) return this.#active.size > 0;
    for (const active of this.#active.values()) {
      if (active.sessionId === sessionId) return true;
    }
    return false;
  }

  /** Aborts one request or every active request for a session. Returns true if any were aborted. */
  cancel(sessionId: string, requestId?: string): boolean {
    let cancelled = false;
    for (const active of this.#active.values()) {
      if (active.sessionId !== sessionId) continue;
      if (requestId !== undefined && active.requestId !== requestId) continue;
      active.abort.abort();
      cancelled = true;
    }
    return cancelled;
  }

  /** Cancels every request for a session (used when its conversation is reset or removed). */
  cancelSession(sessionId: string): boolean {
    return this.cancel(sessionId);
  }

  ask(input: BtwAskInput): Promise<BtwAskResult> {
    const requestId = input.requestId.trim();
    const question = input.question.trim();
    if (this.#closed)
      return Promise.resolve(
        this.#failure(requestId || "closed", "Side questions are unavailable."),
      );
    if (!requestId)
      return Promise.resolve(this.#failure("invalid", "A side-question request ID is required."));
    if (!question)
      return Promise.resolve(this.#failure(requestId, "Side question cannot be empty."));
    const model = input.model ?? this.#options.model;
    if (!model)
      return Promise.resolve(this.#failure(requestId, "Side question model is unavailable."));

    const key = `${input.sessionId}\u0000${requestId}`;
    if (this.#active.has(key)) {
      return Promise.resolve(
        this.#failure(requestId, "A side question with this request ID is already in progress."),
      );
    }

    const seq = ++this.#seq;
    const childId = `btw-${safeChildSegment(input.sessionId)}-${seq}`;
    const abort = new AbortController();
    const startedAt = Date.now();
    const timeoutMs = Math.max(
      1,
      input.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_BTW_TIMEOUT_MS,
    );
    let timedOut = false;
    let externallyAborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const onExternalAbort = () => {
      externallyAborted = true;
      abort.abort();
    };
    if (input.signal?.aborted) onExternalAbort();
    else input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const failureForAbort = (): BtwAskResult => {
      if (this.#closed) return this.#failure(requestId, "Side questions are unavailable.", true);
      if (timedOut) return this.#failure(requestId, "Side question timed out.");
      if (externallyAborted) return this.#failure(requestId, "Side question was cancelled.", true);
      return this.#failure(requestId, "Side question was cancelled.", true);
    };

    const run = async (): Promise<BtwAskResult> => {
      let operator: OperatorContract | undefined;
      let operatorPromise: Promise<OperatorContract> | undefined;
      let discarded = false;
      const discard = (target: OperatorContract | undefined) => {
        if (!target || discarded) return Promise.resolve();
        discarded = true;
        const cleanup = Promise.resolve()
          .then(() => this.#brain.discard(target))
          .catch(() => undefined);
        this.#cleanups.add(cleanup);
        void cleanup.finally(() => this.#cleanups.delete(cleanup));
        return cleanup;
      };

      try {
        if (abort.signal.aborted) return failureForAbort();

        let context: BtwContextSnapshot | null | undefined;
        const contextProvider = input.getContextSnapshot ?? this.#options.getContextSnapshot;
        if (contextProvider) {
          try {
            const snapshot = await raceAbort(
              Promise.resolve().then(() => contextProvider()),
              abort.signal,
            );
            if (snapshot === ABORTED) return failureForAbort();
            context = snapshot;
          } catch {
            // A read-only context failure must never block the side question itself.
            context = undefined;
          }
        }
        if (abort.signal.aborted) return failureForAbort();

        const systemPrompt = buildBtwSystemPrompt(context);
        operatorPromise = Promise.resolve(
          this.#brain.createEphemeral(childId, model, systemPrompt, {
            allowTools: false,
            admit: () => !this.#closed && !abort.signal.aborted,
          }),
        );
        maybeUnhandled(operatorPromise);
        const created = await raceAbort(operatorPromise, abort.signal);
        if (created === ABORTED) return failureForAbort();
        operator = created;

        const streamResult = await raceAbort(
          Promise.resolve().then(() => operator!.events(abort.signal)),
          abort.signal,
        );
        if (streamResult === ABORTED) return failureForAbort();
        const stream = streamResult;
        const iterator = stream[Symbol.asyncIterator]();

        try {
          const dispatchResult = await raceAbort(
            operator.dispatch({
              kind: "prompt",
              text: question,
              commandId: `btw-${seq}-${Date.now()}`,
              ingestionPolicy: "exclude",
            }),
            abort.signal,
          );
          if (dispatchResult === ABORTED) return failureForAbort();
          if (dispatchResult.kind !== "accepted") {
            return this.#failure(
              requestId,
              `Side-question brain rejected the question: ${dispatchResult.reason}`,
            );
          }

          let answerText = "";
          for (;;) {
            const next = await raceAbort(iterator.next(), abort.signal);
            if (next === ABORTED) return failureForAbort();
            if (next.done) break;
            const event = next.value;
            if (abort.signal.aborted) return failureForAbort();
            if (event.kind === "assistant-text") {
              answerText = event.text.trim();
            } else if (event.kind === "completed") {
              return answerText
                ? {
                    ok: true,
                    requestId,
                    question,
                    answer: answerText,
                    durationMs: Math.max(0, Date.now() - startedAt),
                  }
                : this.#failure(requestId, "Side-question brain returned no answer.");
            } else if (event.kind === "failed") {
              return this.#failure(
                requestId,
                spokenFailureReason(event, { timeZone: this.#options.timeZone?.() }),
              );
            } else if (event.kind === "cancelled") {
              return this.#failure(requestId, "Side question was cancelled.", true);
            }
          }
          return answerText
            ? {
                ok: true,
                requestId,
                question,
                answer: answerText,
                durationMs: Math.max(0, Date.now() - startedAt),
              }
            : this.#failure(requestId, "Side question stream ended before completion.", true);
        } finally {
          // Detach the stream listener immediately on cancellation or completion.
          const returnFn = iterator.return?.bind(iterator);
          if (returnFn) void Promise.resolve(returnFn()).catch(() => undefined);
        }
      } catch (error) {
        if (abort.signal.aborted) return failureForAbort();
        return this.#failure(
          requestId,
          error instanceof Error
            ? `Side-question brain unavailable: ${error.message}`
            : "Side-question brain unavailable.",
        );
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onExternalAbort);
        this.#active.delete(key);
        abort.abort();
        if (operator) await discard(operator);
        else if (operatorPromise) {
          const late = operatorPromise.then(
            (resolved) => {
              void discard(resolved);
            },
            () => undefined,
          );
          this.#cleanups.add(late);
          void late.finally(() => this.#cleanups.delete(late));
        }
      }
    };

    const active: ActiveBtwRequest = {
      sessionId: input.sessionId,
      requestId,
      abort,
    };
    // Insert before starting so an immediately-resolving run's cleanup cannot leave a stale entry.
    this.#active.set(key, active);
    const done = run();
    active.done = done;
    return done;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const active of this.#active.values()) active.abort.abort();
    await Promise.allSettled(
      [...this.#active.values()].flatMap((active) => (active.done ? [active.done] : [])),
    );
    await Promise.allSettled(this.#cleanups);
  }

  #failure(requestId: string, reason: string, cancelled?: boolean): BtwAskResult {
    return {
      ok: false,
      requestId,
      reason,
      ...(cancelled !== undefined ? { cancelled } : {}),
    };
  }
}

function maybeUnhandled(promise: Promise<unknown>) {
  void promise.catch(() => undefined);
}
