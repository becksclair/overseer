import type { Database } from "bun:sqlite";
import {
  isObjectiveOpen,
  objectiveDestinationSchema,
  objectiveGrantSchema,
  type Objective,
  type ObjectiveGrant,
  type ObjectiveDestination,
} from "@overseer/protocol";
import {
  archiveGrant,
  InvalidObjectiveChange,
  isHeld,
  stamper,
  turnKey,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import { fingerprint } from "./portable-mcp-target.ts";

type Snapshot = Pick<Objective, "id" | "limits" | "revision">;
type Action = ObjectiveGrant["actions"][number];
const listeners = new WeakMap<Database, Map<string, Set<() => void>>>();

/** Check the committed version, also when a transaction rolled back. */
export function checkWithdrawals(db: Database, id: string) {
  for (const check of listeners.get(db)?.get(id) ?? []) check();
}

export class ObjectiveGrants {
  constructor(
    private readonly db: Database,
    private readonly store: Pick<ObjectiveStore, "readable" | "ownerRevision">,
    private readonly now = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS objective_grants (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      confirmation TEXT NOT NULL, grant_id TEXT PRIMARY KEY, UNIQUE(objective_id,confirmation)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS objective_contacts (
      grant_id TEXT NOT NULL REFERENCES objective_grants(grant_id) ON DELETE CASCADE,
      contact INTEGER NOT NULL, destination TEXT NOT NULL,
      PRIMARY KEY(grant_id, contact, destination)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS objective_calendar_entries (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      occasion TEXT NOT NULL, event_id TEXT NOT NULL,
      PRIMARY KEY (objective_id, occasion)
    ) STRICT`);
  }

  allow(
    objective: Objective,
    terms: ObjectiveGrant,
    author: ObjectiveAuthor,
    now: string,
  ): Objective {
    const grant = objectiveGrantSchema.parse(terms);
    if (
      !author.turn ||
      isHeld(objective) ||
      !isObjectiveOpen(objective) ||
      (grant.expires && grant.expires <= now) ||
      (objective.until && objective.until <= now)
    )
      throw new InvalidObjectiveChange("The objective or its permission is no longer active.");
    const id = crypto.randomUUID();
    const confirmation = fingerprint(turnKey(author.turn));
    const active = this.current(objective.id);
    // A correction of the live permission replaces it, so in-flight work sees
    // withdrawal. An archived permission never frees its turn for reuse.
    if (active)
      this.db
        .query(
          "UPDATE objective_grants SET confirmation=grant_id WHERE grant_id=? AND confirmation=?",
        )
        .run(active.id, confirmation);
    const recorded = this.db
      .query("INSERT OR IGNORE INTO objective_grants VALUES(?,?,?)")
      .run(objective.id, confirmation, id);
    if (!recorded.changes)
      throw new InvalidObjectiveChange("This owner turn already granted permission.");
    const limit = {
      ...stamper(author, now)(),
      id,
      text: grant.what,
      grant,
      ...(grant.spend && { spend: grant.spend }),
    };
    return { ...objective, limits: [...objective.limits.map(archiveGrant), limit] };
  }

  /** Remember the id before POST, including a replacement for a deleted Google event.
   * Two saves observing the same tombstone must agree on the replacement. */
  calendarEvent(id: string, occasion: string, cancelled?: string) {
    const next = crypto.randomUUID().replaceAll("-", "");
    this.db
      .query(`INSERT INTO objective_calendar_entries VALUES(?,?,?)
      ON CONFLICT(objective_id,occasion) DO UPDATE SET event_id=excluded.event_id WHERE event_id=?`)
      .run(id, occasion, next, cancelled ?? null);
    return this.db
      .query<{ eventId: string }, [string, string]>(
        "SELECT event_id AS eventId FROM objective_calendar_entries WHERE objective_id=? AND occasion=?",
      )
      .get(id, occasion)!.eventId;
  }

  /** The owner can change instructions while a run or an outbound call is waiting. */
  permission(objective: Snapshot, action?: Action) {
    const live = this.current(objective.id);
    if (
      !live ||
      this.store.ownerRevision(objective.id) > objective.revision ||
      !objective.limits.some((l) => l.id === live.id && l.grant) ||
      (action && !live.terms.actions.includes(action))
    )
      return;
    return live;
  }

  current(id: string) {
    const objective = this.store.readable(id);
    if (!objective || !isObjectiveOpen(objective) || isHeld(objective)) return;
    const limit = objective.limits.find((item) => item.grant);
    if (!limit?.grant) return;
    const { until, revision } = objective;
    const expires = Math.min(
      until ? Date.parse(until) : Infinity,
      limit.grant.expires ? Date.parse(limit.grant.expires) : Infinity,
    );
    if (expires <= this.now()) return;
    return { id: limit.id, terms: limit.grant, revision, expires };
  }

  /** A named contact has one exact address. For an agreed role Kate chooses the actual venue. */
  bind(
    objective: Snapshot,
    action: Action,
    contact: number,
    destination: ObjectiveDestination,
    signal: AbortSignal,
  ) {
    const live = this.permission(objective, action);
    const allowed = live?.terms.contacts[contact];
    if (!live || !allowed || signal.aborted) return;
    const address = objectiveDestinationSchema.parse(destination);
    if ("destination" in allowed && !Bun.deepEquals(address, allowed.destination)) return;
    this.db
      .query("INSERT OR IGNORE INTO objective_contacts VALUES(?,?,?)")
      .run(live.id, contact, JSON.stringify(address));
    return live;
  }

  /** For work which can last longer than its originating run, including an outbound call. */
  onWithdrawal(id: string, grantId: string, cancel: () => void, onOwnerEdit?: () => void) {
    let ownerRevision = this.store.ownerRevision(id);
    const all = listeners.get(this.db) ?? new Map<string, Set<() => void>>();
    listeners.set(this.db, all);
    const checks = all.get(id) ?? new Set<() => void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = () => {
      clearTimeout(timer);
      checks.delete(check);
      if (!checks.size) all.delete(id);
    };
    const check = () => {
      const live = this.current(id);
      if (!live || live.id !== grantId) {
        unsubscribe();
        cancel();
        return;
      }
      const revision = this.store.ownerRevision(id);
      if (revision !== ownerRevision) {
        ownerRevision = revision;
        onOwnerEdit?.();
      }
      clearTimeout(timer);
      if (Number.isFinite(live.expires))
        timer = setTimeout(check, Math.min(2_147_483_647, live.expires - this.now())).unref();
    };
    all.set(id, checks.add(check));
    check();
    return unsubscribe;
  }
}
