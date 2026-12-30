import type { Database } from "bun:sqlite";
import {
  ANTHROPIC_PROVIDER,
  BRAIN_PROVIDER,
  OLLAMA_CLOUD_PROVIDER,
} from "@overseer/brain-operator";
import { operatorUnavailableReasonSchema } from "@overseer/operator-contract";

// Keep the v47 schema and erase historical receipts when their session is deleted.
const PROVIDERS = [BRAIN_PROVIDER, OLLAMA_CLOUD_PROVIDER, ANTHROPIC_PROVIDER];
const REASONS = [...operatorUnavailableReasonSchema.options, "policy"] as const;
const OUTCOMES = ["accepted", "completed", "failed", "refused", "abandoned"] as const;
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
