import { Database } from "bun:sqlite";
import { inOneTransaction } from "./leg-reads.ts";
import { noteNews, noteWatchEnd, noteWork } from "./requests.ts";
import type { RoutineOwner } from "./routine-transcripts.ts";
import { watchOfThread, wholeUpdate } from "./t3-watch-store.ts";
import type { WatchEventRecord, WatchRule } from "./watch-rules.ts";

const RETAINED_ALERTS = 1_000;
const RETAINED_OTHER_EVENTS = 1_000;
const MAX_CLAIMS = 1_000;
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;

type TriageClaim = { digest: string; token: string; owner: string; claimed_at: number };

export class WatchTriageBusyError extends Error {
  constructor() {
    super("Watch triage is busy. Retry the request.");
  }
}

export function migrateWatchRules(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS watch_rules (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      rule_json TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS watch_events (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      subject_id TEXT,
      received_at INTEGER NOT NULL,
      alert INTEGER NOT NULL,
      coalesced INTEGER NOT NULL,
      unread INTEGER,
      event_json TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS watch_events_retention ON watch_events (alert, seq);
    CREATE INDEX IF NOT EXISTS watch_events_coalescing
      ON watch_events (source, subject_id, received_at)
      WHERE alert = 1 AND subject_id IS NOT NULL;

    -- Schema 51. The caller supplies the event again on recovery. Never spool unclassified text.
    CREATE TABLE IF NOT EXISTS watch_event_claims (
      event_id TEXT PRIMARY KEY,
      digest TEXT NOT NULL,
      token TEXT NOT NULL,
      owner TEXT NOT NULL CHECK (json_valid(owner)),
      claimed_at INTEGER NOT NULL
    ) STRICT;
  `);
}

export class WatchRuleStore {
  constructor(private readonly database: Database) {}

  static ephemeral(): WatchRuleStore {
    const database = new Database(":memory:", { strict: true });
    migrateWatchRules(database);
    return new WatchRuleStore(database);
  }

  addRule(rule: WatchRule): void {
    inOneTransaction(this.database, () => {
      this.database
        .query("INSERT INTO watch_rules (id, rule_json) VALUES (?, ?)")
        .run(rule.id, JSON.stringify(rule));
      if (rule.action !== "silent") noteWork(this.database, { kind: "watch_rule", id: rule.id });
    });
  }

  removeRule(id: string): boolean {
    return inOneTransaction(this.database, () => {
      const rule = this.database.query("DELETE FROM watch_rules WHERE id = ?").run(id);
      if (rule.changes > 0) noteWatchEnd(this.database, { kind: "watch_rule", id }, "stopped");
      return rule.changes > 0;
    });
  }

  findRule(id: string): WatchRule | undefined {
    const row = this.database
      .query<{ rule_json: string }, [string]>("SELECT rule_json FROM watch_rules WHERE id = ?")
      .get(id);
    return row ? (JSON.parse(row.rule_json) as WatchRule) : undefined;
  }

  listRules(): WatchRule[] {
    return this.database
      .query<{ rule_json: string }, []>("SELECT rule_json FROM watch_rules ORDER BY seq")
      .all()
      .map(({ rule_json }) => JSON.parse(rule_json) as WatchRule);
  }

  hasSeen(eventId: string): boolean {
    return Boolean(
      this.database.query("SELECT 1 FROM watch_events WHERE event_id = ?").get(eventId),
    );
  }

  triageClaim(eventId: string): TriageClaim | null {
    return this.database
      .query<TriageClaim, [string]>("SELECT * FROM watch_event_claims WHERE event_id = ?")
      .get(eventId);
  }

  /** Reserve a single paid attempt. A concurrent winner may already have settled. */
  claimTriage(
    eventId: string,
    digest: string,
    owner: RoutineOwner,
    now: number,
  ): string | undefined {
    return this.database
      .transaction(() => {
        if (this.hasSeen(eventId)) return;
        if (this.triageClaim(eventId)) throw new WatchTriageBusyError();

        const count = this.database
          .query<{ n: number }, []>("SELECT count(*) AS n FROM watch_event_claims")
          .get()!;
        if (count.n >= MAX_CLAIMS) {
          const evicted = this.database
            .query(`
              DELETE FROM watch_event_claims WHERE event_id = (
                SELECT event_id FROM watch_event_claims WHERE claimed_at <= ?
                ORDER BY claimed_at, rowid LIMIT 1
              )
            `)
            .run(now - CLAIM_RETENTION_MS);
          if (!evicted.changes) throw new WatchTriageBusyError();
        }
        const token = crypto.randomUUID();
        this.database
          .query(`
          INSERT INTO watch_event_claims (event_id, digest, token, owner, claimed_at)
          VALUES (?, ?, ?, ?, ?)
        `)
          .run(eventId, digest, token, JSON.stringify(owner), now);
        return token;
      })
      .immediate();
  }

  /** Commits the delivery decision and any unread fallback before notifying a client. */
  recordEvent(
    event: WatchEventRecord,
    receivedAt: number,
    windowMs: number,
    unread: boolean,
    maxUnread: number,
    token?: string,
    onCommit?: () => void,
  ): boolean {
    return this.database
      .transaction(() => {
        if (this.hasSeen(event.eventId)) return false;
        // A recovery and a late answer race for the same token. A rule change or an
        // unconfigured peer must not bypass a pending claim, even after an eviction.
        if (token) {
          const removed = this.database
            .query("DELETE FROM watch_event_claims WHERE event_id = ? AND token = ?")
            .run(event.eventId, token);
          if (!removed.changes) throw new WatchTriageBusyError();
        } else if (this.triageClaim(event.eventId)) throw new WatchTriageBusyError();
        // Quiet updates refresh the current fact in the voice gateway. Only alerts coalesce here.
        const alert = event.delivery !== "silent";
        const coalesced =
          alert &&
          windowMs > 0 &&
          !!event.subjectId &&
          !!this.database
            .query(`
            SELECT 1 FROM watch_events
            WHERE source = ? AND subject_id = ? AND alert = 1
              AND received_at > ? AND received_at <= ?
            LIMIT 1
          `)
            .get(event.source, event.subjectId, receivedAt - windowMs, receivedAt);
        const retainedAlert = alert && !coalesced;
        this.database
          .query(`
          INSERT INTO watch_events
            (event_id, source, subject_id, received_at, alert, coalesced, unread, event_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .run(
            event.eventId,
            event.source,
            event.subjectId ?? null,
            receivedAt,
            Number(retainedAlert),
            Number(coalesced),
            !coalesced && unread ? 1 : null,
            retainedAlert ? JSON.stringify(event) : null,
          );
        this.trimEvents(retainedAlert, maxUnread);
        this.noteForWatch(event);
        onCommit?.();
        return !coalesced;
      })
      .immediate();
  }

  /** What a watched thread did is a result of the request to watch it, however it is told. */
  private noteForWatch({ eventId: id, kind, observedAt: at, thread, ...event }: WatchEventRecord) {
    const watch = thread && watchOfThread(this.database, thread.threadId);
    if (watch) noteNews(this.database, watch, { id, kind, at, text: wholeUpdate(event) });
  }

  recordUnread(event: WatchEventRecord, maxUnread: number): void {
    this.database
      .transaction(() => {
        if (this.triageClaim(event.eventId)) throw new WatchTriageBusyError();
        this.database
          .query(`
          INSERT INTO watch_events
            (event_id, source, received_at, alert, coalesced, unread, event_json)
          VALUES (?, ?, 0, 1, 0, 1, ?)
          ON CONFLICT(event_id) DO UPDATE SET
            alert = 1, unread = 1, event_json = excluded.event_json
          WHERE watch_events.coalesced = 0 AND watch_events.unread IS NULL
        `)
          .run(event.eventId, event.source, JSON.stringify(event));
        this.trimEvents(true, maxUnread);
      })
      .immediate();
  }

  unreadBadges(maxUnread: number): WatchEventRecord[] {
    return this.database
      .query<{ event_json: string }, [number]>(`
        SELECT event_json FROM watch_events WHERE unread = 1 ORDER BY seq DESC LIMIT ?
      `)
      .all(maxUnread)
      .toReversed()
      .map(({ event_json }) => JSON.parse(event_json) as WatchEventRecord);
  }

  /** What T3 threads had to tell since then that the owner has not heard yet, newest first. */
  unheardOfThreads(since: number): WatchEventRecord[] {
    return this.database
      .query<{ event_json: string }, [number]>(`
        SELECT event_json FROM watch_events
        WHERE unread = 1 AND source = 't3' AND received_at > ? AND event_json ->> '$.delivery' = 'nudge'
        ORDER BY seq DESC
      `)
      .all(since)
      .map(({ event_json }) => JSON.parse(event_json) as WatchEventRecord);
  }

  isUnread(eventId: string): boolean {
    return !!this.database
      .query("SELECT 1 FROM watch_events WHERE event_id = ? AND unread = 1")
      .get(eventId);
  }

  /** The owner has this event. What a T3 thread did stands for what it did before, unlike a request. */
  acknowledgeUnread(eventId: string): void {
    this.database
      .query(`
        UPDATE watch_events SET unread = 0
        WHERE unread = 1 AND (event_id = ?1 OR EXISTS (
          SELECT 1 FROM watch_events told
          WHERE told.event_id = ?1 AND told.seq > watch_events.seq
            AND told.source = 't3' AND watch_events.source = 't3'
            AND told.subject_id = watch_events.subject_id
            AND told.event_json ->> '$.kind' NOT LIKE 'waiting%'
            AND watch_events.event_json ->> '$.kind' NOT LIKE 'waiting%'
            AND watch_events.event_json ->> '$.delivery' = 'nudge'
        ))
      `)
      .run(eventId);
  }

  clearUnread(): void {
    this.database.query("UPDATE watch_events SET unread = 0 WHERE unread = 1").run();
  }

  private trimEvents(alert: boolean, maxUnread: number): void {
    const cap = alert ? Math.max(RETAINED_ALERTS, maxUnread) : RETAINED_OTHER_EVENTS;
    this.database
      .query(`
        DELETE FROM watch_events WHERE alert = ? AND seq <= (
          SELECT seq FROM watch_events WHERE alert = ? ORDER BY seq DESC LIMIT 1 OFFSET ?
        )
      `)
      .run(Number(alert), Number(alert), cap);
  }
}
