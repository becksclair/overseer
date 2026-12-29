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
import { callOf, recordSources } from "./source-labels.ts";

/** Like `caller_requests`, a table that an older daemon does not know and leaves alone. */
export function createIncomingCalls(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS incoming_calls (
      call_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The call as the usage records name it, over all of its connections.
      voice_call TEXT NOT NULL,
      -- What the line showed, if anything.
      number TEXT,
      -- Who answered it.
      assistant TEXT NOT NULL,
      -- 1 if the line showed a number of the owner, so that what was said can be a try at the passphrase.
      is_locked INTEGER NOT NULL CHECK (is_locked IN (0, 1)),
      started_at TEXT NOT NULL,
      -- The events of the call come after it.
      after_sequence INTEGER NOT NULL,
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
  voiceCall: string;
  number: string | null;
  assistant: string;
  isLocked: number;
  startedAt: string;
  after: number;
};

const openCalls = (database: Database, callId?: string) =>
  database
    .query<IncomingCall, [string | null]>(`
      SELECT call_id AS callId, session_id AS sessionId, voice_call AS voiceCall, number, assistant,
        is_locked AS isLocked, started_at AS startedAt, after_sequence AS after
      FROM incoming_calls WHERE reported IS NULL AND (?1 IS NULL OR call_id = ?1)
      ORDER BY started_at
    `)
    .all(callId ?? null);

/** What the operator wrote has the same type of event as what was said, but no connection. */
const legOf = ({ eventId, payload }: { eventId: string; payload: { turnId: string } }) =>
  voiceTurnLeg(eventId) ?? voiceTurnLeg(payload.turnId);

/** The turns of one call, over all of its connections. A session can have had other calls. */
export function saidOnCall(ledger: Ledger, sessionId: string, voiceCall: string, after = 0) {
  const legs = new Map<string, boolean>();
  return ledger.replay(sessionId, after).events.flatMap((event) => {
    if (event.type !== "UserTurnFinal" && event.type !== "AssistantTurnFinal") return [];
    const leg = legOf(event);
    if (leg === undefined) return [];
    if (!legs.has(leg)) legs.set(leg, callOf(ledger.database, sessionId, leg) === voiceCall);
    return legs.get(leg) ? event : [];
  });
}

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
      `The number belongs to ${venue}, and an answer from there is still due. This call has not settled it. You wanted: “${goal}”`,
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
      `El número es de ${venue}, y sigue pendiente su respuesta. Esta llamada no lo ha cerrado. Querías: «${goal}»`,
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
      /** Whether this conversation is on the phone that carries the line. */
      isOnLine: (sessionId: string) => boolean;
      onError?: ((error: unknown) => void) | undefined;
      /** The daemon is closing. The next one goes on with what was not told. */
      isClosing: () => boolean;
    },
  ) {}

  get #database() {
    return this.options.ledger.database;
  }

  /** Returns the ID by which the call is known here, also once its media was replaced. */
  started({
    sessionId,
    voiceCall,
    number,
    assistant,
    isLocked,
    startedAt,
  }: Omit<IncomingCall, "callId" | "isLocked" | "after"> & { isLocked: boolean }): string {
    const callId = `call:${crypto.randomUUID()}`;
    this.#database
      .query(`
        INSERT INTO incoming_calls (
          call_id, session_id, voice_call, number, assistant, is_locked, started_at, after_sequence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        callId,
        sessionId,
        voiceCall,
        number,
        assistant,
        Number(isLocked),
        startedAt,
        this.options.ledger.sessionEventSequence(sessionId),
      );
    return callId;
  }

  /** `settled` ends once the last words are saved and an errand has taken what it wanted. */
  async ended(callId: string, settled: Promise<unknown>): Promise<void> {
    await settled;
    for (const call of openCalls(this.#database, callId)) await this.#report(call);
  }

  /** Whatever an earlier run of the daemon left untold. No call outlives that. */
  async recover(): Promise<void> {
    await Promise.all(
      openCalls(this.#database).map((call) => {
        // It can have ended after an errand took the call and before that was written here.
        const attempt = this.options.ledger.phoneErrands.getAttemptByPhoneSession(
          call.sessionId,
        )?.attempt;
        if (attempt?.direction === "inbound" && attempt.createdAt >= call.startedAt)
          return this.settled(call.callId, "errand");
        return this.#report(call).catch((error: unknown) => this.options.onError?.(error));
      }),
    );
  }

  /** An errand took what the call answered, whoever rang was the owner, or the report is out. */
  settled(callId: string, by: "errand" | "owner" | "told"): void {
    this.#database
      .query("UPDATE incoming_calls SET reported = ? WHERE call_id = ? AND reported IS NULL")
      .run(by, callId);
  }

  /** Where the owner reads it, if they have a conversation. One that is off the line comes first. */
  #chat() {
    const { isOnLine } = this.options;
    const offLine = newestOwnerSession(this.#database, (sessionId) => !isOnLine(sessionId));
    const sessionId = offLine ?? newestOwnerSession(this.#database);
    return sessionId === undefined ? undefined : { sessionId, isOnLine: offLine === undefined };
  }

  async #report(call: IncomingCall): Promise<void> {
    const { ledger, isClosing } = this.options;
    if (isClosing()) return;
    const { callId, sessionId, voiceCall, number, assistant, isLocked, startedAt, after } = call;

    const spoken = saidOnCall(ledger, sessionId, voiceCall, after);
    const transcript = isLocked
      ? []
      : buildScrubbedTranscriptEntries(spoken, this.options.scrub, startedAt);
    const isHeard = transcript.some(({ role }) => role === "caller");

    const reader = this.#chat()?.sessionId;
    const locale = (reader && this.options.localeOf(reader)) || "en";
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
    // Meanwhile the daemon began to close, or the history of the call was deleted.
    if (isClosing() || !openCalls(this.#database, callId).length) return;

    const text = TEXTS[locale];
    const at = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: this.options.timeZone,
    }).format(new Date(startedAt));
    const dialogue = transcript.map(({ role, text: words }) =>
      quoted(`${role === "caller" ? text.caller : text.assistant}: ${words}`),
    );
    const errands = ledger.phoneErrands
      .findPendingCallbackCandidates(number)
      .numberMatched.map(({ venueName, goal }) => text.errand(venueName, goal));
    this.#save({
      call,
      title: text.title(number),
      lead: text.lead(number, at),
      outcome: isLocked
        ? text.locked
        : (reading?.report ??
          (isHeard ? [text.unread, dialogue.join("\n")].join("\n\n") : text.nothingSaid)),
      errands,
      transcript,
      // The owner waits for a call from the number of an open errand, whatever came of it.
      isQuiet: isLocked === 1 || (!errands.length && (!isHeard || reading?.isSpam === true)),
      legs: new Set(spoken.flatMap((event) => legOf(event) ?? [])),
    });
  }

  #save({
    call: { callId, sessionId },
    title,
    lead,
    outcome,
    errands,
    transcript,
    isQuiet,
    legs,
  }: {
    call: IncomingCall;
    title: string;
    lead: string;
    outcome: string;
    /** What the owner has asked for, which stays off the phone that carries the line. */
    errands: readonly string[];
    transcript: ReturnType<typeof buildScrubbedTranscriptEntries>;
    /** It is theirs to read, but no device alerts them and she does not bring it up. */
    isQuiet: boolean;
    legs: ReadonlySet<string>;
  }) {
    const { ledger, publish } = this.options;
    const turnId = callerMessageTurnId(callId);
    const eventId = ownerMessageEventId(turnId);
    const itemId = crypto.randomUUID();
    const now = new Date();
    const at = now.toISOString();

    const event = inOneTransaction(this.#database, () => {
      const chat = this.#chat();
      if (chat)
        recordSources(
          this.#database,
          chat.sessionId,
          eventId,
          joinSources([[{ kind: "outside" }], legSources(this.#database, sessionId, legs)]),
        );
      // Without a conversation the inbox has it alone.
      const saved =
        chat &&
        ledger.appendEvent(
          chat.sessionId,
          ledger.currentSessionConnection(chat.sessionId)!.connectionEpoch,
          {
            eventId,
            source: "system",
            ingestionPolicy: "exclude",
            type: "AssistantTurnFinal",
            payload: {
              turnId,
              text: [lead, outcome, ...(chat.isOnLine ? [] : errands)].join("\n\n"),
              displayed: true,
            },
          },
        );
      // The apps show the conversation from here, in the inbox and as a call in the chat.
      ledger.phoneErrands.upsertInboxItem({
        itemId,
        kind: "call_summary",
        // Only a high one alerts a device.
        priority: isQuiet ? "normal" : "high",
        state: "unread",
        callSessionId: sessionId,
        ...(chat && { sessionId: chat.sessionId }),
        title,
        summary: [outcome, ...errands].join("\n\n").slice(0, PHONE_INBOX_SUMMARY_MAX),
        lockScreenSummary: "Open Overseer to review a call.",
        scrubbedTranscript: transcript,
        actions: [],
        deepLink: `overseer://phone-inbox/${itemId}`,
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(now.getTime() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
        dedupeKey: turnId,
      });
      this.settled(callId, "told");
      if (isQuiet)
        this.#database
          .query("UPDATE incoming_calls SET told_by = 'nobody' WHERE call_id = ?")
          .run(callId);
      return saved;
    });
    if (event) publish(event);
  }
}
