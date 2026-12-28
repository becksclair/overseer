import { setImmediate as yieldTurn } from "node:timers/promises";
import { isPhoneLineSession } from "./conversation-move.ts";
import { tableExists } from "./main-conversation.ts";
import { readCleared } from "./call-limits.ts";
import {
  hasImports,
  importState,
  type ImportOperation,
  imported,
  prepareImports,
  reserveImport,
} from "./hindsight-imports.ts";
import {
  type HindsightSpeech,
  speechId,
  type SpeechTurn,
  stretchBoundary,
  speechRecord,
} from "./hindsight-live.ts";
import {
  hindsightDigest,
  hindsightRequestId,
  hindsightRetainRequest,
  type HindsightRetainRequest,
  type RetainOutcome,
} from "./hindsight-receipts.ts";
import type { Ledger } from "./ledger.ts";
import { isWithheldFromMemory, mayUsePrivateMemory } from "./private-memory.ts";
import { sleepUntilAbort } from "./sleep-until-abort.ts";

type Save = (
  request: HindsightRetainRequest,
  turn: NonNullable<SpeechTurn["kept"]>,
  reserve: () => boolean,
  operation: ImportOperation,
) => Promise<{ status: RetainOutcome } | undefined>;

const counts = () => ({ read: 0, saved: 0, alreadyThere: 0, leftOut: 0, failed: 0 });
const report = () => ({
  calls: counts(),
  turns: counts(),
  reasons: {} as Record<string, number>,
  errors: 0,
  failures: { retryable: 0, uncertainCapture: 0 },
});
type CallCounts = {
  skipped: boolean;
  read: (row: SpeechTurn) => void;
  finish: (result: string, n?: number) => void;
};
type Detail = { id: string; date: string; seconds: number; line: string; eligible: number };
const secondsBetween = (start: string, end: string) =>
  Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
export type OlderCallsAction = "dry-run" | "run" | "report" | "stop" | "undo";

export class OlderCalls {
  #report = report();
  #running?: Promise<void>;
  #stop = new AbortController();
  #dry = false;
  #details: Detail[] = [];
  #exclude = new Set<string>();
  #delay = 1000;

  constructor(
    private readonly ledger: Ledger,
    private readonly speech: HindsightSpeech,
    private readonly destination: string,
    private readonly documentId: (id: string) => string,
    private readonly save: Save,
    private readonly busy: () => boolean,
  ) {}

  get finished() {
    return this.#running;
  }

  stop() {
    this.#stop.abort();
  }

  command(action: OlderCallsAction, exclude: string[] = []) {
    const { database } = this.ledger;
    if (action === "stop" || action === "undo") this.stop();
    if (action === "undo" && hasImports(database))
      database.run("UPDATE hindsight_imports SET hidden = 1 WHERE hidden = 0");
    if (action === "run" || action === "dry-run") {
      if (this.#running || this.speech.receipts.captureDestination() !== this.destination) return;
      this.#dry = action === "dry-run";
      this.#details = [];
      this.#exclude = new Set(exclude);
      this.#delay = 1000;
      this.#stop = new AbortController();
      this.#report = report();
      this.#running = this.#scan()
        .catch(() => {
          if (!this.#stop.signal.aborted) this.#report.errors++;
        })
        .finally(() => {
          this.#running = undefined;
        });
    }
    return {
      running: !!this.#running,
      dryRun: this.#dry,
      stopped: this.#stop.signal.aborted,
      ...this.#report,
      details: this.#dry ? this.#details : undefined,
      hidden: importState(database).hidden,
    };
  }

  async #yield() {
    const { signal } = this.#stop;
    await yieldTurn(undefined, { signal });
    while (this.busy() && !signal.aborted) await sleepUntilAbort(100, signal);
    signal.throwIfAborted();
    if (this.speech.receipts.captureDestination() !== this.destination)
      throw Error("Capture destination changed");
  }

  async #scan() {
    await this.#yield();
    const { database } = this.ledger;
    if (!this.#dry) database.transaction(() => prepareImports(database)).immediate();
    const sessions = database.query<{ sessionId: string; through: number }, [string]>(`
      SELECT session_id AS sessionId, last_event_sequence AS through FROM sessions
      WHERE session_id > ? ORDER BY session_id LIMIT 32
    `);
    let after = "";
    for (;;) {
      const page = sessions.all(after);
      if (!page.length) return;
      for (const { sessionId, through } of page) {
        after = sessionId;
        await this.#session(sessionId, through);
      }
      await this.#yield();
    }
  }

  #previousCaptures(sessionId: string, through: number) {
    const { database } = this.ledger;
    const { receipts } = this.speech;
    // Earlier versions used a request per voice event. Since then a receipt names the event
    // *before* a stretch, even a non-voice event if capture was enabled mid-session.
    const threads = database
      .query<{ threadGeneration: number }, [string, string]>(`
      SELECT DISTINCT thread_generation AS threadGeneration FROM hindsight_retain_receipts
      WHERE session_id = ? AND origin = 'capture' AND destination = ?
      ${hasImports(database) ? "AND request_id NOT IN (SELECT request_id FROM hindsight_imports)" : ""}
    `)
      .all(sessionId, this.destination)
      .map(({ threadGeneration }) => ({ sessionId, threadGeneration }));
    const receipt = (key: string) => {
      for (const scope of threads) {
        const id = hindsightRequestId(scope, "capture", key);
        const saved = receipts.find(id);
        if (saved?.destination === this.destination) return { ...saved, id };
      }
    };
    const covered = new Map<number, "alreadyThere" | "uncertainCapture" | "uncertainStretch">();
    return async (row: SpeechTurn, from: number) => {
      for (; threads.length && from < row.sequence && from < through; from++) {
        if (from && from % 128 === 0) await this.#yield();
        for (const role of ["user", "assistant"] as const) {
          const saved = receipt(speechId(role, from));
          if (!saved) continue;
          const status = saved.status === "completed" ? "alreadyThere" : "uncertainCapture";
          const known = this.speech.savedSequences(saved.id);
          const { sequences, matched } = known
            ? { sequences: known, matched: true }
            : this.#legacyStretch(sessionId, from, through, role, saved.contentDigest);
          for (const sequence of sequences) {
            if (matched) covered.set(sequence, status);
            else if (!covered.has(sequence)) covered.set(sequence, "uncertainStretch");
          }
        }
      }
      if (!row.kept) return;
      const old = receipt(row.eventId);
      if (old) return old.status === "completed" ? "alreadyThere" : "uncertainCapture";
      return covered.get(row.sequence);
    };
  }

  // Older receipts only have a digest. Match a prefix of either the remaining words or
  // all the words (including later exclusions). Deletion can make both unverifiable.
  #legacyStretch(
    sessionId: string,
    from: number,
    through: number,
    role: SpeechTurn["role"],
    digest: string,
  ) {
    const sequences: number[] = [];
    const kept: string[] = [];
    const original: string[] = [];
    const matches = (words: string[]) => hindsightDigest(words.join("\n")) === digest;
    for (const turn of this.speech.savedStretch(sessionId, from)) {
      if (turn.sequence > through) break;
      if (turn.role !== role) continue;
      if (turn.isSure) original.push(turn.text);
      if (turn.kept) {
        sequences.push(turn.sequence);
        kept.push(turn.text);
      }
      if (
        (turn.kept && matches(kept)) ||
        (turn.isSure && original.length !== kept.length && matches(original))
      )
        return { sequences, matched: true };
    }
    return { sequences, matched: false };
  }

  #scope(sessionId: string, row: SpeechTurn) {
    const { database, conversation } = this.ledger;
    if (!conversation.has(sessionId) || !mayUsePrivateMemory(this.ledger, sessionId))
      return "outside";
    const binding = database
      .query<{ threadGeneration: number; reset: number }, [string]>(`
        SELECT thread_generation AS threadGeneration, coalesce(context_start_sequence,0) AS reset
        FROM operator_thread_bindings WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
      `)
      .get(sessionId);
    if (!binding) return "outside";
    if (row.sequence <= binding.reset || readCleared(database, sessionId).hides(row))
      return "reset";
    const scope = { sessionId, threadGeneration: binding.threadGeneration };
    if (isWithheldFromMemory(this.ledger, scope)) return "withheld";
    return scope;
  }

  #call(sessionId: string, call: string, row: SpeechTurn) {
    const { database } = this.ledger;
    const id = hindsightDigest([sessionId, call]);
    const seen = new Set<keyof ReturnType<typeof counts>>();
    const detail = { id, date: row.occurredAt, seconds: 0, line: "owner", eligible: 0 };
    if (this.#dry) {
      detail.line = isPhoneLineSession(database, sessionId)
        ? "phone"
        : this.ledger.conversation.has(sessionId) && mayUsePrivateMemory(this.ledger, sessionId)
          ? "owner"
          : "other";
      const times =
        tableExists(database, "call_records") &&
        database
          .query<{ start: string; end: string | null }, [string, string]>(
            "SELECT started_at AS start, ended_at AS end FROM call_records WHERE voice_session_id=? AND call_id=?",
          )
          .get(sessionId, call);
      if (times) detail.date = times.start;
      detail.seconds =
        times && times.end
          ? secondsBetween(times.start, times.end)
          : database
              .query<{ seconds: number }, [string, string]>(
                "SELECT coalesce(sum(seconds),0) AS seconds FROM voice_call_usage WHERE voice_session_id=? AND coalesce(logical_call_id, provider_session_id)=?",
              )
              .get(sessionId, call)!.seconds;
      this.#details.push(detail);
    }
    const count = (kind: keyof ReturnType<typeof counts>, n: number) => {
      this.#report.turns[kind] += n;
      if (!seen.has(kind)) this.#report.calls[kind]++;
      seen.add(kind);
    };
    return {
      skipped: this.#exclude.has(id),
      read: (turn: SpeechTurn) => {
        count("read", 1);
        detail.seconds = Math.max(detail.seconds, secondsBetween(detail.date, turn.occurredAt));
      },
      finish: (result: string, n = 1) => {
        if (result === "saved" || result === "alreadyThere") {
          count(result, n);
          detail.eligible += n;
        } else if (result === "retryable" || result === "uncertainCapture") {
          count("failed", n);
          this.#report.failures[result] += n;
        } else {
          count("leftOut", n);
          const { reasons } = this.#report;
          reasons[result] = (reasons[result] ?? 0) + n;
        }
      },
    };
  }

  async #session(sessionId: string, through: number) {
    const position = this.speech.position(sessionId);
    const previous = this.#previousCaptures(sessionId, position?.user ?? 0);
    const start = stretchBoundary();
    const calls = new Map<string, CallCounts>();
    const pending = new Map<string, { call: CallCounts; rows: SpeechTurn[]; expected: number }>();
    const flush = async (last = false) => {
      for (const [key, { call, rows, expected }] of pending) {
        // A withdrawal in an earlier record can move the byte boundary into this one.
        if (!last && rows.length < expected) continue;
        call.finish(await this.#saveRecord(sessionId, rows), rows.length);
        pending.delete(key);
      }
    };
    let from = 0;
    for (;;) {
      // Finish the SQLite iterator before yielding to the daemon.
      const page: SpeechTurn[] = [];
      for (const row of this.speech.turns(sessionId, from, through)) {
        page.push(row);
        if (page.length === 32) break;
      }
      if (!page.length) return flush(true);
      for (const row of page) {
        if (start(row)) await flush();
        const key = this.ledger.usage.logicalCallForLeg(sessionId, row.leg) ?? row.leg;
        const call = calls.get(key) ?? this.#call(sessionId, key, row);
        calls.set(key, call);
        call.read(row);
        const prior = await previous(row, from);
        from = row.sequence;
        const scope = this.#scope(sessionId, row);
        const reason = call.skipped
          ? "skipped"
          : typeof scope === "string"
            ? scope
            : (row.reason ?? prior);
        if (reason) {
          call.finish(reason);
          continue;
        }
        if (!position || from > position[row.role]) {
          call.finish("live");
          continue;
        }
        // Keep a reserved record together, even if the same call has since continued.
        const saved = imported(this.ledger.database, row.eventId);
        const group = saved?.id ?? row.role;
        const record = pending.get(group) ?? { call, rows: [], expected: saved?.turns ?? 0 };
        record.rows.push(row);
        pending.set(group, record);
      }
      await this.#yield();
    }
  }

  async #saveRecord(sessionId: string, rows: SpeechTurn[]): Promise<string> {
    const { database } = this.ledger;
    const { receipts } = this.speech;
    const first = rows[0]!;
    const scope = this.#scope(sessionId, first);
    if (typeof scope === "string") return scope;
    const kept = speechRecord(rows, first.role);
    if (!kept) return "unknown";
    const eventIds = rows.map((row) => row.eventId);
    const previous = imported(database, first.eventId);
    if (previous) scope.threadGeneration = previous.threadGeneration;
    const request = hindsightRetainRequest(
      scope,
      "capture",
      "older:" + first.eventId,
      this.destination,
      kept.text,
      this.documentId,
    );
    const fingerprint = hindsightDigest([eventIds, kept]);
    if (previous) {
      if (previous.destination !== this.destination || previous.fingerprint !== fingerprint)
        return "changed";
      if (previous.status === "completed" && !previous.hidden) return "alreadyThere";
    }
    const unchanged = () =>
      typeof this.#scope(sessionId, first) !== "string" &&
      rows.every((row) =>
        Bun.deepEquals([...this.speech.turns(sessionId, row.sequence - 1, row.sequence)][0], row),
      );
    if (this.#dry) return unchanged() ? "saved" : "changed";

    const operation: ImportOperation = {
      id: previous?.operationId ?? undefined,
      attempt: previous?.attempt ?? 0,
      documents: [],
      accepted: (id) => {
        database
          .query("UPDATE hindsight_imports SET operation_id = ? WHERE request_id = ?")
          .run(id, request.id);
      },
      failed: () => {
        database
          .query(
            "UPDATE hindsight_imports SET operation_id = NULL, attempt = attempt + 1 WHERE request_id = ?",
          )
          .run(request.id);
      },
    };
    for (;;) {
      await this.#yield();
      if (previous?.hidden && previous.status === "completed") {
        if (!unchanged()) return "changed";
        database
          .query("UPDATE hindsight_imports SET hidden = 0 WHERE request_id = ?")
          .run(previous.id);
        return "saved";
      }
      let yielded = false;
      const result = await this.save(
        request,
        kept,
        () =>
          database
            .transaction(() => {
              yielded = this.busy();
              if (yielded || this.#stop.signal.aborted || !unchanged()) return false;
              return reserveImport(receipts, request, eventIds, fingerprint, operation.documents);
            })
            .immediate(),
        operation,
      );
      if (result?.status === "completed") {
        this.#delay = 1000;
        return "saved";
      }
      if (!result && this.#stop.signal.aborted) return "stopped";
      if (!result && !unchanged()) return "changed";
      if (yielded) continue;
      await sleepUntilAbort(this.#delay, this.#stop.signal);
      this.#delay = Math.min(60_000, this.#delay * 2);
      return "retryable";
    }
  }
}
