import { Database } from "bun:sqlite";
import type { VoiceSettings } from "@overseer/protocol";
import type { PersonaRegistry } from "@overseer/personas";

export const openLedgerDatabase = (
  path: string,
  _settings: VoiceSettings,
  _personas: PersonaRegistry,
): Database => new Database(path, { create: true, strict: true });

/**
 * How a ledger opens its database. Only the test preload replaces `open`, so that a new ledger
 * starts from a migrated copy instead of replaying every migration.
 */
export const ledgerDatabase = { open: openLedgerDatabase };
