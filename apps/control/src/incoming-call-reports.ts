/**
 * Every call that came in reaches the owner once it is over: who rang as far as they said, what they
 * wanted and what they left, with the conversation below it. What the work for the call came to after
 * it is in the same report. A call that settled an errand reports on itself, and one of the owner's own
 * needs no report. The call is written down as it starts, so it is told even if the caller hangs up in
 * the middle or the daemon restarts.
 */
import type { Database } from "bun:sqlite";
import { cardsIn, scrubPersonalData } from "./personal-data-scrubber.ts";
import {
  joinSources,
  ownerMessageEventId,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type EventEnvelope,
  type VoiceTrouble,
  voiceTurnLeg,
} from "@overseer/protocol";
import { phoneHandoffDialogue } from "@overseer/provider-openai";
import type { AnsweredCall } from "./booking-reader.ts";
import { callClock } from "./call-clock.ts";
import type { IncomingCallReader } from "./call-summary.ts";
import {
  CALL_NAMES,
  callerMessageTurnId,
  lastRequest,
  legSources,
  quoted,
  toldSources,
} from "./caller-messages.ts";
import { ownerLanguage } from "./card-language.ts";
import type { IncomingCallWork } from "./job-alerts.ts";
import { newestOwnerSession } from "./owner-sessions.ts";
import { isAfterCall, type Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import {
  appointmentNews,
  buildScrubbedTranscriptEntries,
  CALL_WORK_WAIT_MS,
  type CallAppointment,
  type EarlierEntry,
  earlierEntryNews,
  type IncomingCallRecord,
  savedStarts,
  slotKey,
} from "./outbound-errand.ts";
import { callOf, recordSources } from "./source-labels.ts";
import { voiceReason } from "./voice-watch.ts";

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
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(incoming_calls)").all();
  for (const column of [
    // 'assistant' if she hung up. Null if the caller did or the line dropped, and for older calls.
    "ended_by",
    // Null while it goes on. What the next call saves is not of this one, however late its report is.
    "ended_at",
    // The appointments that she asked to save for the caller, each a `CallAppointment` by its times.
    "appointments",
    // What became of an entry that the owner had, if the call moved or cancelled it: an `EarlierEntry`.
    "earlier_entry",
  ])
    if (!columns.some(({ name }) => name === column))
      database.exec(`ALTER TABLE incoming_calls ADD COLUMN ${column} TEXT`);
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
  endedBy: "assistant" | null;
  endedAt: string | null;
  appointments: string | null;
  earlierEntry: string | null;
};

const openCalls = (database: Database, callId?: string) =>
  database
    .query<IncomingCall, [string | null]>(`
      SELECT call_id AS callId, session_id AS sessionId, voice_call AS voiceCall, number, assistant,
        is_locked AS isLocked, started_at AS startedAt, after_sequence AS after,
        ended_by AS endedBy, ended_at AS endedAt, appointments, earlier_entry AS earlierEntry
      FROM incoming_calls WHERE reported IS NULL AND (?1 IS NULL OR call_id = ?1)
      ORDER BY started_at
    `)
    .all(callId ?? null);

const appointmentsIn = (json: string | null | undefined) =>
  Object.values(JSON.parse(json ?? "{}") as Record<string, CallAppointment>);

/** What the operator wrote has the same type of event as what was said, but no connection. */
const legOf = ({ eventId, payload }: { eventId: string; payload: { turnId: string } }) =>
  voiceTurnLeg(eventId) ?? voiceTurnLeg(payload.turnId);

/** Whether a connection belonged to one call. A session can have had other calls. */
const legsOfCall = (ledger: Ledger, sessionId: string, voiceCall: string) => {
  const legs = new Map<string, boolean>();
  return (leg: string) => {
    if (!legs.has(leg)) legs.set(leg, callOf(ledger.database, sessionId, leg) === voiceCall);
    return legs.get(leg)!;
  };
};

/** The turns of one call, over all of its connections. */
export function saidOnCall(ledger: Ledger, sessionId: string, voiceCall: string, after = 0) {
  const isOfCall = legsOfCall(ledger, sessionId, voiceCall);
  return ledger.replay(sessionId, after).events.flatMap((event) => {
    if (event.type !== "UserTurnFinal" && event.type !== "AssistantTurnFinal") return [];
    const leg = legOf(event);
    return leg !== undefined && isOfCall(leg) ? event : [];
  });
}

/**
 * The turns of one call, and among them what the work that it asked for came to. A look that nobody
 * asked for until the call was over is not part of it.
 */
export function eventsOfCall(ledger: Ledger, sessionId: string, voiceCall: string) {
  const isOfCall = legsOfCall(ledger, sessionId, voiceCall);
  const requests = new Set(
    ledger.database
      .query<{ commandId: string; leg: string; providerCallId: string }, [string]>(`
        SELECT command_id AS commandId, provider_session_id AS leg, provider_call_id AS providerCallId
        FROM delegations WHERE session_id = ?
      `)
      .all(sessionId)
      .filter((request) => !isAfterCall(request) && isOfCall(request.leg))
      .map(({ commandId }) => commandId),
  );
  return ledger.replay(sessionId, 0).events.filter((event) => {
    const isTurn = event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal";
    const leg = isTurn ? legOf(event) : undefined;
    if (leg !== undefined) return isOfCall(leg);
    const isOutcome =
      event.type === "AssistantTurnFinal" ||
      event.type === "TaskFailed" ||
      event.type === "TaskCancelled";
    return isOutcome && event.causationId !== undefined && requests.has(event.causationId);
  });
}

const TEXTS = {
  en: {
    lead: (number: string | null, at: string) =>
      `Somebody called ${number ? `from ${number}` : "without showing a number"}. It was ${at}. Nobody checked who it was.`,
    nothingSaid: "None of their words were recorded.",
    unspoken: (reason: string) =>
      `Your assistant picked up but could not speak, so they heard nothing and the call was ended. ${reason} You may want to ring back.`,
    lockScreen: "Open Overseer to review a call.",
    locked:
      "That is one of your own numbers, but they did not give the passphrase. What was said is not kept, because it can hold attempts at it.",
    unread: "The call could not be summed up. This is what was said:",
    caller: "Caller",
    assistant: "Assistant",
    found: "What was done for the call, which nobody on it was told:",
    atWork: "I am still working on something from this call and will tell you what comes of it.",
    due: "You are still waiting for an answer from this number. The inbox says which. This call has not settled it.",
    errand: (venue: string, goal: string) =>
      `The number belongs to ${venue}, and an answer from there is still due. This call has not settled it. You wanted: “${goal}”`,
    savedDue:
      "An appointment was saved to your calendar on this call, but it is not clear what the call was about. The inbox says what it was saved for.",
    saved: (venue: string, goal: string) =>
      `An appointment was saved to your calendar on this call for ${venue}, but it is not clear that the call was about that, so please check it. An answer from there is still due. You wanted: “${goal}”`,
    unconfirmedDue:
      "On this call I tried to save an appointment to your calendar, but the calendar has not confirmed it, so please check whether it is there. The inbox says what it was for.",
    unconfirmed: (venue: string, goal: string) =>
      `On this call I tried to save an appointment to your calendar for ${venue}, but the calendar has not confirmed it, so please check whether it is there. An answer from there is still due. You wanted: “${goal}”`,
  },
  "es-ES": {
    lead: (number: string | null, at: string) =>
      `Ha llamado alguien ${number ? `desde el ${number}` : "sin mostrar el número"}. Fue el ${at}. Nadie ha comprobado quién era.`,
    nothingSaid: "No se ha registrado nada de lo que dijo.",
    unspoken: (reason: string) =>
      `Tu asistente contestó, pero no podía hablar, así que quien llamó no oyó nada y la llamada se cortó. ${reason} Quizá quieras devolverle la llamada.`,
    lockScreen: "Abre Overseer para ver una llamada.",
    locked:
      "Es uno de tus números, pero no dio la contraseña. Lo que se dijo no se guarda, porque puede contener intentos de decirla.",
    unread: "No se ha podido resumir la llamada. Esto es lo que se dijo:",
    caller: "Quien llamó",
    assistant: "Asistente",
    found: "Lo que se hizo para la llamada, que a nadie se le dijo en ella:",
    atWork: "Sigo ocupándome de algo de esta llamada y te diré en qué queda.",
    due: "Sigues esperando una respuesta de este número. En la bandeja pone cuál. Esta llamada no lo ha cerrado.",
    errand: (venue: string, goal: string) =>
      `El número es de ${venue}, y sigue pendiente su respuesta. Esta llamada no lo ha cerrado. Querías: «${goal}»`,
    savedDue:
      "En esta llamada se guardó una cita en tu calendario, pero no está claro de qué era la llamada. En la bandeja pone para qué se guardó.",
    saved: (venue: string, goal: string) =>
      `En esta llamada se guardó una cita en tu calendario para ${venue}, pero no está claro que la llamada fuera de eso, así que compruébala. Sigue pendiente su respuesta. Querías: «${goal}»`,
    unconfirmedDue:
      "En esta llamada intenté guardar una cita en tu calendario, pero el calendario no lo ha confirmado, así que comprueba si está. En la bandeja pone para qué era.",
    unconfirmed: (venue: string, goal: string) =>
      `En esta llamada intenté guardar una cita en tu calendario para ${venue}, pero el calendario no lo ha confirmado, así que comprueba si está. Sigue pendiente su respuesta. Querías: «${goal}»`,
  },
  "it-IT": {
    lead: (number: string | null, at: string) =>
      `Ha chiamato qualcuno ${number ? `dal numero ${number}` : "con il numero nascosto"}. Quando: ${at}. Nessuno ha verificato chi fosse.`,
    nothingSaid: "Non è rimasta traccia di quello che ha detto.",
    unspoken: (reason: string) =>
      `La tua assistente ha risposto ma non poteva parlare, quindi dall’altra parte non hanno sentito niente e la linea è caduta. ${reason} Potresti voler richiamare.`,
    lockScreen: "Apri Overseer per vedere una chiamata.",
    locked:
      "È uno dei tuoi numeri, ma chi ha chiamato non ha dato la password. La conversazione non viene salvata perché potrebbe contenere tentativi di dirla.",
    unread: "Non sono riuscita a riassumere la chiamata. Ecco cosa si è detto:",
    caller: "Chi ha chiamato",
    assistant: "Assistente",
    found: "Cosa è stato fatto per la chiamata senza dirlo al telefono:",
    atWork: "Sto ancora seguendo una cosa di questa telefonata. Ti farò sapere come va a finire.",
    due: "Aspetti ancora una risposta da questo numero. Nei messaggi trovi i dettagli. Questa chiamata non ha risolto la questione.",
    errand: (venue: string, goal: string) =>
      `È il numero di ${venue}. Aspetti ancora una risposta e questa chiamata non ha risolto la questione. Chiedevi: «${goal}»`,
    savedDue:
      "Durante la telefonata è stato salvato un appuntamento nel tuo calendario, ma non è chiaro di cosa si parlasse. Nei messaggi trovi il motivo dell’appuntamento.",
    saved: (venue: string, goal: string) =>
      `Durante la telefonata è stato salvato un appuntamento nel tuo calendario per ${venue}. Non è chiaro se si parlasse di questo, quindi controlla. Aspetti ancora una risposta. Chiedevi: «${goal}»`,
    unconfirmedDue:
      "Durante la telefonata ho provato a salvare un appuntamento nel tuo calendario. Non è arrivata conferma, quindi controlla se c’è. Nei messaggi trovi il motivo dell’appuntamento.",
    unconfirmed: (venue: string, goal: string) =>
      `Durante la telefonata ho provato a salvare un appuntamento nel tuo calendario per ${venue}. Non è arrivata conferma, quindi controlla se c’è. Aspetti ancora una risposta. Chiedevi: «${goal}»`,
  },
} as const;

export class IncomingCallReports {
  constructor(
    private readonly options: {
      ledger: Ledger;
      read?: IncomingCallReader | undefined;
      timeZone?: string | undefined;
      publish: (event: EventEnvelope) => void;
      /** What nobody on this call was told of the work for it, once that is done or after this wait. */
      workOf: (
        sessionId: string,
        voiceCall: string,
        waitMs: number,
      ) => Promise<IncomingCallWork | undefined>;
      workWaitMs?: number | undefined;
      /** The owner has the report, or needs none. What comes of the call from now on is told by itself. */
      onSettled: (sessionId: string) => void;
      /** Reads and saves the appointments of a call that the daemon did not see the end of. */
      saveAppointments: (
        sessionId: string,
        voiceCall: string,
        record: IncomingCallRecord,
      ) => Promise<void> | undefined;
      /** Brings the owner's calendar up to date if the call moved or cancelled what was in it. */
      changedEntry?: (call: {
        phoneSessionId: string;
        startedAt: string;
        turns: AnsweredCall["turns"];
        saved: readonly string[];
      }) => Promise<EarlierEntry | undefined> | undefined;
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
  }: Omit<
    IncomingCall,
    "callId" | "isLocked" | "after" | "endedBy" | "endedAt" | "appointments" | "earlierEntry"
  > & {
    isLocked: boolean;
  }): string {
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

  /** Whether the owner is still to get the report of this call, with what came of its work. */
  isDue(sessionId: string, voiceCall: string): boolean {
    return openCalls(this.#database).some(
      (call) => call.sessionId === sessionId && call.voiceCall === voiceCall,
    );
  }

  /** What the calendar work of a call reads of it and writes down for its report. */
  record(callId: string): IncomingCallRecord | undefined {
    const database = this.#database;
    const call = database
      .query<Pick<IncomingCall, "startedAt" | "number">, [string]>(
        "SELECT started_at AS startedAt, number FROM incoming_calls WHERE call_id = ?",
      )
      .get(callId);
    if (!call) return;
    return {
      callId,
      startedAt: call.startedAt,
      callerNumber: call.number,
      appointments: () =>
        appointmentsIn(
          database
            .query<Pick<IncomingCall, "appointments">, [string]>(
              "SELECT appointments FROM incoming_calls WHERE call_id = ?",
            )
            .get(callId)?.appointments,
        ),
      note(slot, appointment) {
        const path = `$."${slotKey(slot)}"`;
        if (appointment)
          database
            .query(`
              UPDATE incoming_calls
              SET appointments = json_set(COALESCE(appointments, '{}'), ?, json(?)) WHERE call_id = ?
            `)
            .run(path, JSON.stringify(appointment), callId);
        else
          database
            .query(
              "UPDATE incoming_calls SET appointments = json_remove(appointments, ?) WHERE call_id = ?",
            )
            .run(path, callId);
      },
    };
  }

  /** She hung up, and not the caller. */
  hungUp(callId: string): void {
    this.#database
      .query("UPDATE incoming_calls SET ended_by = 'assistant' WHERE call_id = ?")
      .run(callId);
  }

  /** Whether she did. The line can stay up for a moment after that. */
  hasHungUp(sessionId: string, voiceCall: string): boolean {
    return !!this.#database
      .query(
        "SELECT 1 FROM incoming_calls WHERE session_id = ? AND voice_call = ? AND ended_by IS NOT NULL",
      )
      .get(sessionId, voiceCall);
  }

  /** `settled` ends once the last words are saved and an errand has taken what it wanted. */
  async ended(callId: string, settled: Promise<unknown>, trouble?: VoiceTrouble): Promise<void> {
    this.#over(callId);
    await settled;
    for (const call of openCalls(this.#database, callId)) await this.#report(call, trouble);
  }

  /** Without an ID it is every call that is not known to be over. */
  #over(callId: string | null = null): void {
    this.#database
      .query(
        "UPDATE incoming_calls SET ended_at = ?1 WHERE ended_at IS NULL AND reported IS NULL AND (?2 IS NULL OR call_id = ?2)",
      )
      .run(new Date().toISOString(), callId);
  }

  /** Whatever an earlier run of the daemon left untold. No call outlives that. */
  async recover(): Promise<void> {
    this.#over();
    await Promise.all(
      openCalls(this.#database).map(async (call) => {
        // It can have ended after an errand took the call and before that was written here.
        const attempt = this.options.ledger.phoneErrands.getAttemptByPhoneSession(
          call.sessionId,
        )?.attempt;
        if (attempt?.direction === "inbound" && attempt.createdAt >= call.startedAt)
          return this.settled(call.callId, "errand");
        try {
          await this.options.saveAppointments(
            call.sessionId,
            call.voiceCall,
            this.record(call.callId)!,
          );
          await this.#report(call);
        } catch (error) {
          this.options.onError?.(error);
        }
      }),
    );
  }

  /** An errand took what the call answered, or whoever rang was the owner. */
  settled(callId: string, by: "errand" | "owner"): void {
    const sessionId = this.#settle(callId, by);
    if (sessionId !== undefined) this.options.onSettled(sessionId);
  }

  #settle(callId: string, by: "errand" | "owner" | "told"): string | undefined {
    return this.#database
      .query<{ sessionId: string }, [string, string]>(`
        UPDATE incoming_calls SET reported = ? WHERE call_id = ? AND reported IS NULL
        RETURNING session_id AS sessionId
      `)
      .get(by, callId)?.sessionId;
  }

  /** It is written down at once, as a report that is begun again must not look for it anew. */
  async #changedEntry(
    { callId, sessionId, startedAt, earlierEntry }: IncomingCall,
    turns: AnsweredCall["turns"],
    appointments: readonly CallAppointment[],
  ): Promise<EarlierEntry | undefined> {
    if (earlierEntry) return JSON.parse(earlierEntry) as EarlierEntry;
    const entry = await this.options.changedEntry?.({
      phoneSessionId: sessionId,
      startedAt,
      turns,
      saved: savedStarts(appointments),
    });
    if (entry)
      this.#database
        .query("UPDATE incoming_calls SET earlier_entry = ? WHERE call_id = ?")
        .run(JSON.stringify(entry), callId);
    return entry;
  }

  /** `trouble` is why she lost her voice on it, or never had one. */
  async #report(call: IncomingCall, trouble?: VoiceTrouble): Promise<void> {
    const { ledger, isClosing, workOf, workWaitMs = CALL_WORK_WAIT_MS } = this.options;
    if (isClosing()) return;
    const { callId, sessionId, voiceCall, number, assistant, isLocked, startedAt, after } = call;

    const done = await workOf(sessionId, voiceCall, workWaitMs);
    // The next daemon goes on with it.
    if (!done || isClosing()) return;
    const { work, isOpen } = done;
    const { endedBy, endedAt, appointments } = openCalls(this.#database, callId)[0] ?? call;
    const spoken = saidOnCall(ledger, sessionId, voiceCall, after);
    const transcript = isLocked ? [] : buildScrubbedTranscriptEntries(spoken, {}, startedAt);
    // Only one call has the line at a time, so what was saved while this one went on was saved on it.
    const saved = ledger.phoneErrands.openWithEventFrom(startedAt, endedAt ?? startedAt);
    const due = ledger.phoneErrands
      .findPendingCallbackCandidates(number)
      .numberMatched.filter(
        ({ errandId }) => !saved.some(({ errand }) => errand.errandId === errandId),
      );
    const isHeard = transcript.some(({ role }) => role === "caller");
    const isUnspoken = !!trouble && !spoken.some(({ type }) => type === "AssistantTurnFinal");

    const locale = ownerLanguage(ledger);
    const text = TEXTS[locale];
    const { timeZone } = this.options;
    const clock = (time: string, style: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
        ...style,
        timeStyle: "short",
        timeZone,
      }).format(new Date(time));
    const turns = transcript.map(({ role, text: words }) => ({
      speaker: role === "caller" ? ("caller" as const) : ("assistant" as const),
      text: words,
    }));
    const asked = appointmentsIn(appointments);
    const entry = isHeard && !isUnspoken ? await this.#changedEntry(call, turns, asked) : undefined;
    if (isClosing()) return;
    const movedTo = entry && "to" in entry ? entry.to?.start : undefined;
    const saves = asked
      // The entry that was moved has that time now, so it is not missing.
      .filter(
        ({ start, state }) =>
          !movedTo || state === "unconfirmed" || Date.parse(start) !== Date.parse(movedTo),
      )
      .map((appointment) => {
        const { start, end } = appointment;
        const at = `${clock(start, { dateStyle: "full" })}–${clock(end, {})}`;
        return appointmentNews(appointment, at, locale);
      });
    if (entry) saves.push(earlierEntryNews(entry, locale));
    const reading = isHeard
      ? await this.options
          .read?.(
            {
              callClock: callClock(startedAt, this.options.timeZone),
              assistant,
              number,
              turns,
              ...((work || isOpen) && {
                afterCall: {
                  findings: work?.findings ?? [],
                  isStillAtWork: isOpen,
                  hasAssistantHungUp: endedBy === "assistant",
                },
              }),
              ...((saved.length || due.length) && { hasOpenErrand: true }),
              ...(saves.length && { appointments: saves }),
            },
            locale,
            sessionId,
          )
          .catch((error: unknown) => this.options.onError?.(error))
      : undefined;
    // Meanwhile the daemon began to close, or the history of the call was deleted.
    if (isClosing() || !openCalls(this.#database, callId).length) return;

    const at = clock(startedAt, { dateStyle: "full" });
    const dialogue = transcript.map(({ role, text: words }) =>
      quoted(`${role === "caller" ? text.caller : text.assistant}: ${words}`),
    );
    // A daemon that was killed can have lost words that a request still has.
    const request = !isHeard && work ? lastRequest(this.#database, work) : undefined;
    const requested = request && (phoneHandoffDialogue(request) ?? request);
    const words = requested
      ? quoted(scrubPersonalData(requested, { reportOf: cardsIn(requested) }))
      : dialogue.join("\n");
    const isRead = reading !== undefined && !isUnspoken;
    const isQuoted = !reading && !isUnspoken && !isLocked && (isHeard || !!request);
    const errands = [
      ...saved.map(({ errand: { venueName, goal }, isConfirmed }) =>
        text[isConfirmed ? "saved" : "unconfirmed"](venueName, goal),
      ),
      ...due.map(({ venueName, goal }) => text.errand(venueName, goal)),
    ];
    this.#save({
      call,
      locale,
      title: CALL_NAMES[locale].from(number),
      lead: text.lead(number, at),
      outcome: isUnspoken
        ? text.unspoken(voiceReason(trouble, locale))
        : isLocked
          ? text.locked
          : (reading?.report ?? (isQuoted ? [text.unread, words].join("\n\n") : text.nothingSaid)),
      isQuoted,
      // Without a reader they get it as it is.
      found: work && !isRead ? [text.found, quoted(work.text)].join("\n\n") : undefined,
      appointments: saves,
      errands,
      dues: [
        ...(saved.some(({ isConfirmed }) => isConfirmed) ? [text.savedDue] : []),
        ...(saved.some(({ isConfirmed }) => !isConfirmed) ? [text.unconfirmedDue] : []),
        ...(due.length ? [text.due] : []),
      ],
      transcript,
      done,
      // The owner waits for a call from the number of an open errand, whatever came of it.
      isQuiet:
        isLocked === 1 ||
        (!isUnspoken &&
          !errands.length &&
          !saves.length &&
          !isOpen &&
          (isHeard ? reading?.isSpam === true : !work)),
      legs: new Set(spoken.flatMap((event) => legOf(event) ?? [])),
    });
  }

  #save({
    call: { callId, sessionId },
    locale,
    title,
    lead,
    outcome,
    isQuoted,
    found,
    appointments,
    errands,
    dues,
    transcript,
    done,
    isQuiet,
    legs,
  }: {
    call: IncomingCall;
    locale: keyof typeof TEXTS;
    title: string;
    lead: string;
    outcome: string;
    /** It is the conversation itself. */
    isQuoted: boolean;
    /** What came of the work for the call, where the outcome does not have it. */
    found: string | undefined;
    /** What became of those that she asked to save. */
    appointments: readonly string[];
    done: IncomingCallWork;
    /**
     * What the owner has asked for goes to the inbox alone. The conversation is also on the phone
     * that carries the line.
     */
    errands: readonly string[];
    /** That there is something of the kind, for the chat. */
    dues: readonly string[];
    transcript: ReturnType<typeof buildScrubbedTranscriptEntries>;
    /** It is theirs to read, but no device alerts them and she does not bring it up. */
    isQuiet: boolean;
    legs: ReadonlySet<string>;
  }) {
    const { ledger, publish, onSettled } = this.options;
    const turnId = callerMessageTurnId(callId);
    const eventId = ownerMessageEventId(turnId);
    const itemId = crypto.randomUUID();
    const now = new Date();
    const at = now.toISOString();
    const text = TEXTS[locale];
    // The inbox can cut a conversation short, so nothing else stands behind one.
    const below = [...appointments, ...(done.isOpen ? [text.atWork] : [])];
    const body = [
      ...(found ? [found] : []),
      ...(found || isQuoted ? [...below, outcome] : [outcome, ...below]),
    ];

    let event: EventEnvelope | undefined;
    const save = () => {
      const chat = newestOwnerSession(this.#database);
      if (chat)
        recordSources(
          this.#database,
          chat,
          eventId,
          joinSources([
            toldSources(done.work?.sources ?? []),
            legSources(this.#database, sessionId, legs),
          ]),
        );
      // Without a conversation the inbox has it alone.
      if (chat)
        event = ledger.appendEvent(chat, ledger.currentSessionConnection(chat)!.connectionEpoch, {
          eventId,
          source: "system",
          ingestionPolicy: "exclude",
          type: "AssistantTurnFinal",
          payload: {
            turnId,
            text: [lead, ...body, ...dues].join("\n\n"),
            displayed: true,
          },
        });
      // The apps show the conversation from here, in the inbox and as a call in the chat.
      ledger.phoneErrands.upsertInboxItem({
        itemId,
        kind: "call_summary",
        // Only a high one alerts a device.
        priority: isQuiet ? "normal" : "high",
        state: "unread",
        callSessionId: sessionId,
        ...(chat && { sessionId: chat }),
        title,
        summary: [...body, ...errands]
          .join("\n\n")
          .slice(0, PHONE_INBOX_SUMMARY_MAX)
          // The cut can leave half a character, which the inbox refuses.
          .replace(/[\uD800-\uDBFF]$/u, ""),
        lockScreenSummary: text.lockScreen,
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
    };
    inOneTransaction(this.#database, () => done.settle(save));
    if (event) publish(event);
    onSettled(sessionId);
  }
}
