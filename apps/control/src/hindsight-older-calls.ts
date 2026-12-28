import { setImmediate as yieldTurn } from "node:timers/promises";
import { readCleared } from "./call-limits.ts";
import {
  hasImports,
  importState,
  type ImportOperation,
  imported,
  prepareImports,
  reserveImport,
} from "./hindsight-imports.ts";
import { type HindsightSpeech, speechId, type SpeechTurn } from "./hindsight-live.ts";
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
});
export type OlderCallsAction = "dry-run" | "run" | "report" | "stop" | "undo";

export class OlderCalls {
  #report = report();
  #running?: Promise<void>;
  #stop = new AbortController();
  #dry = false;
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

  command(action: OlderCallsAction) {
    const { database } = this.ledger;
    if (action === "stop" || action === "undo") this.stop();
    if (action === "undo" && hasImports(database))
      database.run("UPDATE hindsight_imports SET hidden = 1 WHERE hidden = 0");
    if (action === "run" || action === "dry-run") {
      if (this.#running || this.speech.receipts.captureDestination() !== this.destination) return;
      this.#dry = action === "dry-run";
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
        const saved = receipts.find(hindsightRequestId(scope, "capture", key));
        if (saved?.destination === this.destination) return saved;
      }
    };
    const covered = new Map<number, "alreadyThere" | "failed">();
    return async (row: SpeechTurn, from: number) => {
      for (; threads.length && from < row.sequence && from < through; from++) {
        if (from && from % 128 === 0) await this.#yield();
        for (const role of ["user", "assistant"] as const) {
          const saved = receipt(speechId(role, from));
          if (!saved) continue;
          // The same connection can go on after a capture boundary. Its receipt gives
          // the exact end, unless some of the words have since been taken back.
          const words: string[] = [];
          for (const turn of this.speech.savedStretch(sessionId, from)) {
            if (turn.role !== role || !turn.text) continue;
            covered.set(turn.sequence, saved.status === "completed" ? "alreadyThere" : "failed");
            words.push(turn.text);
            if (hindsightDigest(words.join("\n")) === saved.contentDigest) break;
          }
        }
      }
      const old = receipt(row.eventId);
      return old
        ? old.status === "completed"
          ? "alreadyThere"
          : "failed"
        : covered.get(row.sequence);
    };
  }

  async #session(sessionId: string, through: number) {
    const position = this.speech.position(sessionId);
    const previous = this.#previousCaptures(sessionId, position?.user ?? 0);
    const calls = new Map<string, Set<keyof ReturnType<typeof counts>>>();
    const { turns, reasons } = this.#report;
    let from = 0;
    for (;;) {
      // Finish the SQLite iterator before yielding to the daemon.
      const page: SpeechTurn[] = [];
      for (const row of this.speech.turns(sessionId, from, through)) {
        page.push(row);
        if (page.length === 32) break;
      }
      if (!page.length) return;
      for (const row of page) {
        const call = this.ledger.usage.logicalCallForLeg(sessionId, row.leg) ?? row.leg;
        const seen = calls.get(call) ?? new Set();
        calls.set(call, seen);
        const count = (kind: keyof typeof turns) => {
          turns[kind]++;
          if (!seen.has(kind)) this.#report.calls[kind]++;
          seen.add(kind);
        };
        count("read");
        const prior = await previous(row, from);
        from = row.sequence;
        const result =
          prior ??
          (!position || from > position[row.role] ? "live" : await this.#turn(sessionId, row));
        if (result === "saved" || result === "alreadyThere" || result === "failed") count(result);
        else {
          count("leftOut");
          reasons[result] = (reasons[result] ?? 0) + 1;
        }
      }
      await this.#yield();
    }
  }

  async #turn(sessionId: string, row: SpeechTurn): Promise<string> {
    const { database, conversation } = this.ledger;
    const { receipts } = this.speech;
    const { sequence, eventId, kept } = row;
    const current = () => {
      if (!conversation.has(sessionId) || !mayUsePrivateMemory(this.ledger, sessionId))
        return "outside";
      const binding = database
        .query<{ threadGeneration: number; reset: number }, [string]>(`
        SELECT thread_generation AS threadGeneration, coalesce(context_start_sequence,0) AS reset
        FROM operator_thread_bindings WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
      `)
        .get(sessionId);
      if (!binding) return "outside";
      if (sequence <= binding.reset || readCleared(database, sessionId).hides(row)) return "reset";
      const scope = { sessionId, threadGeneration: binding.threadGeneration };
      if (isWithheldFromMemory(this.ledger, scope)) return "withheld";
      return scope;
    };
    const scope = current();
    if (typeof scope === "string") return scope;
    if (!kept) return row.reason ?? "excluded";
    const previous = imported(database, eventId);
    if (previous) scope.threadGeneration = previous.threadGeneration;
    const request = hindsightRetainRequest(
      scope,
      "capture",
      "older:" + eventId,
      this.destination,
      kept.text,
      this.documentId,
    );
    const fingerprint = hindsightDigest(kept);
    if (previous) {
      if (previous.destination !== this.destination || previous.fingerprint !== fingerprint)
        return "failed";
      if (previous.status === "completed" && !previous.hidden) return "alreadyThere";
    }
    const unchanged = () =>
      typeof current() !== "string" &&
      Bun.deepEquals([...this.speech.turns(sessionId, sequence - 1, sequence)][0], row);
    if (this.#dry) return unchanged() ? "saved" : "changed";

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
              return reserveImport(receipts, request, eventId, fingerprint);
            })
            .immediate(),
        {
          id: previous?.operationId ?? undefined,
          accepted: (id) => {
            database
              .query("UPDATE hindsight_imports SET operation_id = ? WHERE request_id = ?")
              .run(id, request.id);
          },
        },
      );
      if (result?.status === "completed") {
        this.#delay = 1000;
        return "saved";
      }
      if (!result && !unchanged()) return "changed";
      if (yielded) continue;
      await sleepUntilAbort(this.#delay, this.#stop.signal);
      this.#delay = Math.min(60_000, this.#delay * 2);
      return "failed";
    }
  }
}
