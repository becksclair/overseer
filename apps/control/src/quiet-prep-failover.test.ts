import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";

test("the ledger adds the table to an older schema and removes a session's claims with its history", () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-quiet-prep-failover-"));
  const path = join(root, "overseer.sqlite");
  let ledger = new Ledger(path);
  try {
    ledger.beginConnection("session-1", "openai", "desktop");
    ledger.database.exec("DROP TABLE quiet_prep_failovers; PRAGMA user_version = 45");
    ledger.close();
    ledger = new Ledger(path);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    for (const id of ["session-1", "session-2"]) {
      ledger.database
        .query(`INSERT INTO quiet_prep_failovers
          (claim_id, session_id, provider_session_id, provider_call_id, connection_epoch, primary_provider, route, claimed_at)
          VALUES (?, ?, 'leg', 'lookup', 1, 'openai-codex', 'primary', 1)`)
        .run(id, id);
    }

    const preview = ledger.createDeletionPreview("owner", {
      scope: { kind: "session", sessionId: "session-1" },
    });
    const { operation } = ledger.prepareDeletion(
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: 1,
        eventId: "event-delete",
        commandId: "delete-session",
        source: "desktop",
        ingestionPolicy: "exclude",
        createdAt: "2026-12-12T00:00:00.000Z",
        type: "HistoryDeleteSession",
        payload: { targetSessionId: "session-1", confirmationToken: preview.confirmationToken },
      },
      "owner",
    );
    ledger.finalizeDeletion(operation.deletionOperationId);
    expect(ledger.database.query("SELECT session_id FROM quiet_prep_failovers").all()).toEqual([
      { session_id: "session-2" },
    ]);
  } finally {
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});
