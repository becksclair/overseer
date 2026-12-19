import { createHash } from "node:crypto";
import {
  DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
  DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
  evaluateForkEligibility,
  OPENAI_LIVE_FORK_RETENTION_MS,
} from "@overseer/provider-openai";
import type { Ledger } from "./ledger.ts";

export type ForkSource = { providerSessionId: string; pointerId: string; depth: number };

type Stored = { provider_id: string; revision: string; depth: number; closed_ms: number };

/** Only the provider recording-complete path can create a checkpoint. Neither an
 * episode summary nor a client-supplied session ID is proof of a stored source. */
export class LiveForkRegistry {
  constructor(private readonly ledger: Ledger) {
    ledger.database.exec(`CREATE TABLE IF NOT EXISTS live_fork_checkpoints(
    provider_id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    revision TEXT NOT NULL,depth INTEGER NOT NULL,closed_ms INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS live_fork_recent ON live_fork_checkpoints(session_id,closed_ms DESC);`);
  }
  revision(sessionId: string, config: unknown) {
    const generation = this.ledger.operatorGeneration(sessionId);
    if (!generation) return;
    return createHash("sha256")
      .update(JSON.stringify([generation.threadGeneration, generation.contextEpoch, config]))
      .digest("hex");
  }
  stored(sessionId: string, providerId: string, revision: string, depth: number, closedMs: number) {
    this.ledger.database.run("DELETE FROM live_fork_checkpoints WHERE closed_ms < ?", [
      Date.now() - OPENAI_LIVE_FORK_RETENTION_MS,
    ]);
    this.ledger.database.run(
      `INSERT OR IGNORE INTO live_fork_checkpoints(provider_id,session_id,revision,depth,closed_ms) VALUES(?,?,?,?,?)`,
      [providerId, sessionId, revision, depth, closedMs],
    );
    this.ledger.database.run(
      `UPDATE context_pointers SET forkable=1 WHERE provider_session_id=? AND parent_session_id=? AND trust='owner_memory' AND kind IN ('episode','live_fork') AND state='completed'`,
      [providerId, sessionId],
    );
  }
  // Candidate metadata only. Recheck ownership and full current configuration at call admission.
  topics(sessionId: string, now = Date.now()) {
    return this.ledger.database
      .query<
        { pointerId: string; title: string; closedMs: number },
        [string, number, number, number]
      >(
        `SELECT p.pointer_id AS pointerId,p.title,c.closed_ms AS closedMs
       FROM live_fork_checkpoints c JOIN context_pointers p ON p.provider_session_id=c.provider_id AND p.parent_session_id=c.session_id
       WHERE c.session_id=? AND c.closed_ms BETWEEN ? AND ? AND c.depth<?
       AND p.kind IN ('episode','live_fork') AND p.trust='owner_memory' AND p.state='completed' AND p.forkable=1
       ORDER BY c.closed_ms DESC`,
      )
      .all(
        sessionId,
        now - OPENAI_LIVE_FORK_RETENTION_MS,
        now,
        DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
      );
  }
  // Routing hint only. A fork still requires a matching revision and current owner at POST.
  recent(sessionId: string, providerId: string, now = Date.now()) {
    const parent = this.ledger.contextPointers.getByProviderSessionId(providerId);
    if (
      !parent?.forkable ||
      parent.parentSessionId !== sessionId ||
      parent.trust !== "owner_memory" ||
      parent.state !== "completed"
    )
      return false;
    return !!this.ledger.database
      .query(
        "SELECT 1 FROM live_fork_checkpoints WHERE session_id=? AND provider_id=? AND closed_ms BETWEEN ? AND ? AND depth<?",
      )
      .get(
        sessionId,
        providerId,
        now - DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
        now,
        DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
      );
  }
  select(
    sessionId: string,
    revision: string,
    request: { pointerId?: string; previousProviderId?: string },
    nowMs = Date.now(),
  ): ForkSource | undefined {
    const pointer = request.pointerId
      ? this.ledger.contextPointers.getPointer(request.pointerId)
      : undefined;
    if (
      request.pointerId &&
      (!pointer ||
        pointer.parentSessionId !== sessionId ||
        pointer.trust !== "owner_memory" ||
        !pointer.forkable ||
        !pointer.providerSessionId ||
        pointer.state !== "completed" ||
        !["episode", "live_fork"].includes(pointer.kind))
    )
      return;
    const id = pointer?.providerSessionId ?? request.previousProviderId;
    if (!id) return;
    const row = this.ledger.database
      .query<Stored, [string, string]>(
        "SELECT provider_id,revision,depth,closed_ms FROM live_fork_checkpoints WHERE provider_id=? AND session_id=?",
      )
      .get(id, sessionId);
    if (!row) return;
    const source = pointer ?? this.ledger.contextPointers.getByProviderSessionId(id);
    if (
      !source ||
      !["episode", "live_fork"].includes(source.kind) ||
      source.parentSessionId !== sessionId ||
      source.trust !== "owner_memory" ||
      source.state !== "completed" ||
      !source.forkable
    )
      return;
    const decision = evaluateForkEligibility({
      sourceProviderSessionId: id,
      storeEnabled: true,
      sourceStatus: "completed",
      completedAtMs: row.closed_ms,
      nowMs,
      chainDepth: row.depth,
      ...(pointer ? {} : { maxAgeMs: DEFAULT_DROP_RECOVERY_MAX_AGE_MS }),
      sourceConfig: { instructionsRevision: row.revision, trustTier: "owner" },
      desiredConfig: { instructionsRevision: revision, trustTier: "owner" },
    });
    if (!decision.allow) return;
    return { providerSessionId: id, pointerId: source.pointerId, depth: row.depth };
  }
}
