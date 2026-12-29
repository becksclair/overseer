/**
 * Every call that came in reaches the owner once it is over: who rang as far as they said, what they
 * wanted and what they left, with the conversation below it. A call that settled an errand reports on
 * itself, and one of the owner's own needs no report. The call is written down as it starts, so it is
 * told even if the caller hangs up in the middle or the daemon restarts.
 */
import type { Database } from "bun:sqlite";
import {
  joinSources,
  ownerMessageEventId,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type EventEnvelope,
  type VoiceLocale,
  voiceTurnLeg,
} from "@overseer/protocol";
import { callClock } from "./call-clock.ts";
import type { IncomingCallReader } from "./call-summary.ts";
import { callerMessageTurnId, legSources, newestOwnerSession, quoted } from "./caller-messages.ts";
import type { Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import { buildScrubbedTranscriptEntries } from "./outbound-errand.ts";
import { recordSources } from "./source-labels.ts";

/** Like `caller_requests`, a table that an older daemon does not know and leaves alone. */
export function createIncomingCalls(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS incoming_calls (
      call_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- What the line showed, if anything.
      number TEXT,
      -- Who answered it.
      assistant TEXT NOT NULL,
      -- 1 if the line showed a number of the owner and they never proved to be them.
      is_locked INTEGER NOT NULL CHECK (is_locked IN (0, 1)),
      started_at TEXT NOT NULL,
      -- The events of the call come after the first and up to the second, which is set as it ends.
      after_sequence INTEGER NOT NULL,
      last_sequence INTEGER,
      -- Null until the owner has it. An errand reports a call that settled it.
      reported TEXT CHECK (reported IN ('told', 'errand', 'owner')),
      -- The prompt or the call that brought it up with the owner.
      told_by TEXT
    ) STRICT;
  `);
}

type IncomingCall = {
  callId: string;
  sessionId: string;
  number: string | null;
  assistant: string;
  isLocked: number;
  startedAt: string;
  after: number;
  last: number | null;
};

const openCalls = (database: Database, sessionId?: string) =>
  database
    .query<IncomingCall, [string | null]>(`
      SELECT call_id AS callId, session_id AS sessionId, number, assistant,
        is_locked AS isLocked, started_at AS startedAt,
        after_sequence AS after, last_sequence AS last
      FROM incoming_calls WHERE reported IS NULL AND (?1 IS NULL OR session_id = ?1)
      ORDER BY started_at
    `)
    .all(sessionId ?? null);

const TEXTS = {
  en: {
    title: (number: string | null) => (number ? `Call from ${number}` : "Call without a number"),
    lead: (number: string | null, at: string) =>
      `Somebody called ${number ? `from ${number}` : "without showing a number"}. It was ${at}. Nobody checked who it was.`,
    nothingSaid: "None of their words were recorded.",
    locked:
      "That is one of your own numbers, but they did not give the passphrase. What was said is not kept, because it can hold attempts at it.",
    unread: "The call could not be summed up. This is what was said:",
    caller: "Caller",
    assistant: "Assistant",
    errand: (venue: string, goal: string) =>
      `The number belongs to ${venue}, and an answer from there is still due: “${goal}”. This call has not settled it.`,
  },
  "es-ES": {
    title: (number: string | null) => (number ? `Llamada de ${number}` : "Llamada sin número"),
    lead: (number: string | null, at: string) =>
      `Ha llamado alguien ${number ? `desde el ${number}` : "sin mostrar el número"}. Fue el ${at}. Nadie ha comprobado quién era.`,
    nothingSaid: "No se ha registrado nada de lo que dijo.",
    locked:
      "Es uno de tus números, pero no dio la contraseña. Lo que se dijo no se guarda, porque puede contener intentos de decirla.",
    unread: "No se ha podido resumir la llamada. Esto es lo que se dijo:",
    caller: "Quien llamó",
    assistant: "Asistente",
    errand: (venue: string, goal: string) =>
      `El número es de ${venue}, y sigue pendiente su respuesta: «${goal}». Esta llamada no lo ha cerrado.`,
  },
} as const;

export class IncomingCallReports {
  constructor(
    private readonly options: {
      ledger: Ledger;
      read?: IncomingCallReader | undefined;
      /** The language that the owner has their conversation in. */
      localeOf: (sessionId: string) => VoiceLocale | undefined;
      scrub: (text: string) => string;
      timeZone?: string | undefined;
      publish: (event: EventEnvelope) => void;
      onError?: ((error: unknown) => void) | undefined;
      /** The daemon is closing. The next one goes on with what was not told. */
      isClosing: () => boolean;
    },
  ) {}

  get #database() {
    return this.options.ledger.database;
  }

  /** A call that only connects again goes on. */
  started({
    sessionId,
    number,
    assistant,
    isLocked,
    startedAt,
  }: Pick<IncomingCall, "sessionId" | "number" | "assistant" | "startedAt"> & {
    isLocked: boolean;
  }): void {
    const [open] = openCalls(this.#database, sessionId);
    if (open) {
      this.#database
        .query("UPDATE incoming_calls SET last_sequence = NULL WHERE call_id = ?")
        .run(open.callId);
      return;
    }
    this.#database
      .query(`
        INSERT INTO incoming_calls (
          call_id, session_id, number, assistant, is_locked, started_at, after_sequence
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        `call:${crypto.randomUUID()}`,
        sessionId,
        number,
        assistant,
        Number(isLocked),
        startedAt,
        this.options.ledger.sessionEventSequence(sessionId),
      );
  }

  /** Whoever rang turned out to be the owner, or the owner has taken the call over. */
  isOwners(sessionId: string): void {
    for (const { callId } of openCalls(this.#database, sessionId)) this.#settle(callId, "owner");
  }

  /** `settled` ends once the last words are saved and an errand has taken what it wanted. */
  async ended(sessionId: string, settled: Promise<unknown>): Promise<void> {
    if (!openCalls(this.#database, sessionId).length) return;
    await settled;
    await this.#reportAll(sessionId);
  }

  /** Whatever an earlier run of the daemon left untold. No call outlives that. */
  recover = () => this.#reportAll();

  async #reportAll(sessionId?: string): Promise<void> {
    await Promise.all(
      openCalls(this.#database, sessionId).map((call) =>
        this.#report(call).catch((error: unknown) => this.options.onError?.(error)),
      ),
    );
  }

  #settle(callId: string, reported: "told" | "errand" | "owner") {
    this.#database
      .query("UPDATE incoming_calls SET reported = ? WHERE call_id = ?")
      .run(reported, callId);
  }

  async #report(call: IncomingCall): Promise<void> {
    const { ledger, isClosing } = this.options;
    if (isClosing()) return;
    const { callId, sessionId, number, assistant, isLocked, startedAt, after } = call;
    const last = call.last ?? ledger.sessionEventSequence(sessionId);
    this.#database
      .query("UPDATE incoming_calls SET last_sequence = ? WHERE call_id = ?")
      .run(last, callId);

    const attempt = ledger.phoneErrands.getAttemptByPhoneSession(sessionId)?.attempt;
    if (attempt?.direction === "inbound" && attempt.createdAt >= startedAt)
      return this.#settle(callId, "errand");

    // What the operator wrote has the same type of event as what was said.
    const spoken = ledger
      .replay(sessionId, after)
      .events.filter(
        (event) =>
          event.sequence <= last &&
          (event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal") &&
          (voiceTurnLeg(event.eventId) ?? voiceTurnLeg(event.payload.turnId)) !== undefined,
      );
    const transcript = isLocked
      ? []
      : buildScrubbedTranscriptEntries(spoken, this.options.scrub, startedAt);
    const isHeard = transcript.some(({ role }) => role === "caller");

    const chat = newestOwnerSession(this.#database) ?? sessionId;
    const locale = this.options.localeOf(chat) ?? "en";
    const reading = isHeard
      ? await this.options
          .read?.(
            {
              callClock: callClock(startedAt, this.options.timeZone),
              assistant,
              number,
              turns: transcript.map(({ role, text }) => ({
                speaker: role === "caller" ? "caller" : "assistant",
                text,
              })),
            },
            locale,
            sessionId,
          )
          .catch((error: unknown) => this.options.onError?.(error))
      : undefined;
    // Meanwhile the daemon began to close, the call went on, or its history was deleted.
    const current = openCalls(this.#database, sessionId).find((open) => open.callId === callId);
    if (isClosing() || current?.last !== last) return;

    const text = TEXTS[locale];
    const at = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: this.options.timeZone,
    }).format(new Date(startedAt));
    const errands = ledger.phoneErrands.findPendingCallbackCandidates(number).numberMatched;
    const dialogue = transcript.map(({ role, text: words }) =>
      quoted(`${role === "caller" ? text.caller : text.assistant}: ${words}`),
    );
    const outcome = [
      isLocked
        ? text.locked
        : (reading?.report ??
          (isHeard ? [text.unread, dialogue.join("\n")].join("\n\n") : text.nothingSaid)),
      ...errands.map(({ venueName, goal }) => text.errand(venueName, goal)),
    ].join("\n\n");
    this.#save({
      call,
      chat,
      title: text.title(number),
      lead: text.lead(number, at),
      outcome,
      transcript,
      isQuiet: !errands.length && (!isHeard || reading?.isSpam === true),
      legs: new Set(spoken.flatMap(({ eventId }) => voiceTurnLeg(eventId) ?? [])),
    });
  }

  #save({
    call: { callId, sessionId },
    chat,
    title,
    lead,
    outcome,
    transcript,
    isQuiet,
    legs,
  }: {
    call: IncomingCall;
    chat: string;
    title: string;
    lead: string;
    outcome: string;
    transcript: ReturnType<typeof buildScrubbedTranscriptEntries>;
    /** It is theirs to read, but no device alerts them and she does not bring it up. */
    isQuiet: boolean;
    legs: ReadonlySet<string>;
  }) {
    const { ledger, publish } = this.options;
    const { connectionEpoch } = ledger.currentSessionConnection(chat)!;
    const turnId = callerMessageTurnId(callId);
    const eventId = ownerMessageEventId(turnId);
    const itemId = crypto.randomUUID();
    const now = new Date();
    const at = now.toISOString();

    const event = inOneTransaction(this.#database, () => {
      recordSources(
        this.#database,
        chat,
        eventId,
        joinSources([[{ kind: "outside" }], legSources(this.#database, sessionId, legs)]),
      );
      const saved = ledger.appendEvent(chat, connectionEpoch, {
        eventId,
        source: "system",
        ingestionPolicy: "exclude",
        type: "AssistantTurnFinal",
        payload: { turnId, text: `${lead}\n\n${outcome}`, displayed: true },
      });
      // The apps show the conversation from here, in the inbox and as a call in the chat.
      ledger.phoneErrands.upsertInboxItem({
        itemId,
        kind: "call_summary",
        // Only a high one alerts a device.
        priority: isQuiet ? "normal" : "high",
        state: "unread",
        callSessionId: sessionId,
        sessionId: chat,
        title,
        summary: outcome.slice(0, PHONE_INBOX_SUMMARY_MAX),
        lockScreenSummary: "Open Overseer to review a call.",
        scrubbedTranscript: transcript,
        actions: [],
        deepLink: `overseer://phone-inbox/${itemId}`,
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(now.getTime() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
        dedupeKey: turnId,
      });
      this.#settle(callId, "told");
      if (isQuiet)
        this.#database
          .query("UPDATE incoming_calls SET told_by = 'nobody' WHERE call_id = ?")
          .run(callId);
      return saved;
    });
    publish(event);
  }
}
