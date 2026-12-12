import type { Database } from "bun:sqlite";
import {
  ANTHROPIC_PROVIDER,
  BRAIN_PROVIDER,
  OLLAMA_CLOUD_PROVIDER,
} from "@overseer/brain-operator";
import {
  operatorUnavailableReasonSchema,
  type OperatorUnavailableReason,
} from "@overseer/operator-contract";

/**
 * Receipts for the static quietPrep fallback (ADR 0002 §4). With `fallbackTandem` configured,
 * each `prepare_context` emission is claimed here before either provider can start, so one
 * emission runs at most once whatever happens to the primary later; the change of route is
 * recorded before the backup is sent anything. Rows hold identifiers, providers and enums only:
 * never an excerpt, prompt, reply, key, path or provider text.
 *
 * The key is the emission's `providerCallId`, minted per emission by the voice gateway. It
 * guards redelivery of that emission, not repeated speech: a re-emission under a fresh id is a
 * new invocation, bounded by the lane's prep cap.
 */
export type QuietPrepInvocation = {
  sessionId: string;
  providerSessionId: string;
  providerCallId: string;
  connectionEpoch: number;
};

/** Why the primary was refused before sending: a credential state, or a process setting. */
export type QuietPrepRefusal = OperatorUnavailableReason | "policy";

export type QuietPrepOutcome = "accepted" | "completed" | "failed" | "refused" | "abandoned";

const PROVIDERS = [BRAIN_PROVIDER, OLLAMA_CLOUD_PROVIDER, ANTHROPIC_PROVIDER];
const REASONS = [...operatorUnavailableReasonSchema.options, "policy"] as const;
const OUTCOMES = ["accepted", "completed", "failed", "refused", "abandoned"] as const;
const PROVIDER_CALL_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const SESSION_ID = /^[A-Za-z0-9:_-]{1,200}$/u;

/**
 * The primary refusals that move a child to the fallback: authoritative states reported before
 * anything was sent. An API-key route also reports `credential-invalid` while a process setting
 * could change its request, so there it is a policy question, never a reason to try elsewhere.
 */
export function failoverReasons(primaryProvider: string): ReadonlySet<OperatorUnavailableReason> {
  const reasons = new Set<OperatorUnavailableReason>(operatorUnavailableReasonSchema.options);
  if (primaryProvider !== BRAIN_PROVIDER) reasons.delete("credential-invalid");
  return reasons;
}

const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");

export function migrateQuietPrepFailovers(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS quiet_prep_failovers (
      claim_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      provider_call_id TEXT NOT NULL,
      connection_epoch INTEGER NOT NULL,
      primary_provider TEXT NOT NULL CHECK (primary_provider IN (${list(PROVIDERS)})),
      route TEXT NOT NULL CHECK (route IN ('primary', 'fallback')),
      primary_reason TEXT CHECK (primary_reason IN (${list(REASONS)})),
      fallback_provider TEXT CHECK (fallback_provider IN (${list(PROVIDERS)})),
      outcome TEXT CHECK (outcome IN (${list(OUTCOMES)})),
      claimed_at INTEGER NOT NULL,
      routed_at INTEGER,
      settled_at INTEGER,
      UNIQUE (session_id, provider_call_id),
      CHECK ((route = 'fallback') = (fallback_provider IS NOT NULL)),
      CHECK (route = 'primary' OR primary_reason IS NOT NULL)
    ) STRICT;
  `);
}

export function purgeQuietPrepFailovers(database: Database, sessionId: string): void {
  database.query("DELETE FROM quiet_prep_failovers WHERE session_id = ?").run(sessionId);
}

/** The claim and route-change steps `runQuietPrepChild` needs; a store failure throws. */
export type QuietPrepClaims = {
  /** The claim's id, or undefined when this emission was already claimed. */
  claim(invocation: QuietPrepInvocation, primaryProvider: string): string | undefined;
  /** Records the change of route; false when the claim is no longer the primary's. */
  reroute(claimId: string, reason: QuietPrepRefusal, fallbackProvider: string): boolean;
  /** Records how the claim ended; the first outcome stands. */
  settle(claimId: string, outcome: QuietPrepOutcome): void;
  refused(claimId: string, reason: QuietPrepRefusal): void;
};

/** Whether `invocation` can be keyed to one stable emission. */
export function claimableInvocation(invocation: QuietPrepInvocation): boolean {
  return (
    PROVIDER_CALL_ID.test(invocation.providerCallId) &&
    SESSION_ID.test(invocation.sessionId) &&
    SESSION_ID.test(invocation.providerSessionId) &&
    Number.isSafeInteger(invocation.connectionEpoch)
  );
}

export class QuietPrepFailovers implements QuietPrepClaims {
  readonly #database: Database;
  readonly #now: () => number;

  constructor(database: Database, now: () => number = Date.now) {
    this.#database = database;
    this.#now = now;
  }

  claim(invocation: QuietPrepInvocation, primaryProvider: string): string | undefined {
    if (!claimableInvocation(invocation)) throw new Error("quietPrep invocation has no stable key");
    const claimId = crypto.randomUUID();
    // One statement: the unique key decides, so two concurrent claims cannot both win.
    const inserted = this.#database
      .query(`
        INSERT INTO quiet_prep_failovers (
          claim_id, session_id, provider_session_id, provider_call_id, connection_epoch,
          primary_provider, route, claimed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'primary', ?)
        ON CONFLICT (session_id, provider_call_id) DO NOTHING
      `)
      .run(
        claimId,
        invocation.sessionId,
        invocation.providerSessionId,
        invocation.providerCallId,
        invocation.connectionEpoch,
        primaryProvider,
        this.#now(),
      );
    return inserted.changes === 1 ? claimId : undefined;
  }

  reroute(claimId: string, reason: QuietPrepRefusal, fallbackProvider: string): boolean {
    const updated = this.#database
      .query(`
        UPDATE quiet_prep_failovers
        SET route = 'fallback', primary_reason = ?, fallback_provider = ?, routed_at = ?
        WHERE claim_id = ? AND route = 'primary' AND outcome IS NULL
      `)
      .run(reason, fallbackProvider, this.#now(), claimId);
    return updated.changes === 1;
  }

  settle(claimId: string, outcome: QuietPrepOutcome): void {
    this.#database
      .query(`
        UPDATE quiet_prep_failovers SET outcome = ?, settled_at = ?
        WHERE claim_id = ? AND (outcome IS NULL OR outcome = 'accepted')
      `)
      .run(outcome, this.#now(), claimId);
  }

  refused(claimId: string, reason: QuietPrepRefusal): void {
    this.#database
      .query(`
        UPDATE quiet_prep_failovers SET primary_reason = ?, outcome = 'refused', settled_at = ?
        WHERE claim_id = ? AND route = 'primary' AND outcome IS NULL
      `)
      .run(reason, this.#now(), claimId);
  }

  /** At startup: claims a previous process left open end as abandoned, and are never resent. */
  abandonUnsettled(): number {
    return this.#database
      .query(`
        UPDATE quiet_prep_failovers SET outcome = 'abandoned', settled_at = ?
        WHERE outcome IS NULL OR outcome = 'accepted'
      `)
      .run(this.#now()).changes;
  }
}
