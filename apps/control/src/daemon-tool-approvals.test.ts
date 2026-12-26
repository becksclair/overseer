import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DaemonApprovalCommand,
  daemonToolScopeKey,
  watchRemovalReceipt,
} from "./daemon-tool-approvals.ts";
import { scope } from "./daemon-tool-fixture.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";

const cleanups: Array<() => unknown> = [];
const onCleanup = (cleanup: () => unknown) => void cleanups.push(cleanup);
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const approvalId = "daemon:watch:removal";
const answer = (commandId: string): DaemonApprovalCommand => ({
  protocolVersion: 1,
  sessionId: scope.sessionId,
  provider: "openai",
  connectionEpoch: scope.connectionEpoch,
  eventId: `event-${commandId}`,
  commandId,
  taskId: scope.taskId,
  source: "desktop",
  ingestionPolicy: "exclude",
  createdAt: "2026-12-11T00:00:00.000Z",
  type: "ApprovalRespond",
  payload: { approvalId, decision: "approve" },
});
const outcome = { status: "succeeded" as const, eventRefs: [] };

function open(path = ":memory:") {
  const ledger = new Ledger(path);
  onCleanup(() => ledger.close());
  return ledger;
}

/** Leaves a card as an earlier version of the daemon did, with the answer that the owner gave. */
function leaveCard(ledger: Ledger, answeredBy: string | null, of = scope, id = approvalId) {
  ledger.startSessionConnection(of.sessionId, "openai", "desktop");
  ledger.database
    .query(
      `INSERT INTO daemon_tool_approvals
        (approval_id, dispatch_id, session_id, owner_id, scope_key, rule_id, expires_at, status,
         response_command_id)
       VALUES (?, ?, ?, ?, ?, 'rule', ?, ?, ?)`,
    )
    .run(
      id,
      of.dispatchId,
      of.sessionId,
      of.ownerId,
      daemonToolScopeKey(of),
      Date.now() + 120_000,
      answeredBy ? "removed" : "pending",
      answeredBy,
    );
  if (answeredBy)
    ledger.database.transaction(() => {
      ledger.reserveDaemonApprovalReceipt(answer(answeredBy));
      ledger.completeDaemonApprovalReceipt(answer(answeredBy), outcome);
    })();
}

test("an answer to a card of an earlier version still has its receipt, for its owner", () => {
  const ledger = open();
  leaveCard(ledger, "first");
  const receipt = (commandId: string, owner = scope) =>
    watchRemovalReceipt(ledger, answer(commandId), owner);
  expect(receipt("first")).toEqual({ duplicate: true, outcome });
  expect(() => receipt("second")).toThrow("already consumed");
  expect(() => receipt("first", { ...scope, ownerId: "android:other" })).toThrow(
    "stale or unavailable",
  );
});

test("a card that was open when the daemon was updated removes nothing", () => {
  const ledger = open();
  leaveCard(ledger, null);
  expect(() => watchRemovalReceipt(ledger, answer("late"), scope)).toThrow("stale or unavailable");
});

test("schema 53 gets the rule revision and keeps its receipts", () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-approval-revisions-"));
  onCleanup(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "overseer.sqlite");
  const first = new Ledger(path);
  leaveCard(first, "first");
  first.database.exec(
    "ALTER TABLE daemon_tool_approvals DROP COLUMN rule_hash; PRAGMA user_version = 53",
  );
  first.close();

  const upgraded = open(path);
  expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(upgraded.database.query("SELECT rule_hash FROM daemon_tool_approvals").all()).toEqual([
    { rule_hash: null },
  ]);
  expect(watchRemovalReceipt(upgraded, answer("first"), scope)).toMatchObject({ duplicate: true });
});

test("history deletion clears the cards only of the deleted session", () => {
  const ledger = open();
  leaveCard(ledger, "first");
  leaveCard(ledger, null, { ...scope, sessionId: "other-session" }, "daemon:watch:other");
  const { confirmationToken } = ledger.createDeletionPreview(scope.ownerId, {
    scope: { kind: "session", sessionId: scope.sessionId },
  });
  const { operation } = ledger.prepareDeletion(
    {
      ...answer("delete-session"),
      taskId: undefined,
      type: "HistoryDeleteSession",
      payload: { targetSessionId: scope.sessionId, confirmationToken },
    },
    scope.ownerId,
  );
  ledger.finalizeDeletion(operation.deletionOperationId);
  expect(ledger.database.query("SELECT approval_id FROM daemon_tool_approvals").all()).toEqual([
    { approval_id: "daemon:watch:other" },
  ]);
  expect(ledger.commandResult(answer("first"))?.outcome.status).toBe("succeeded");
});
