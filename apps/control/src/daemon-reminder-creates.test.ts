import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonApprovalCommand, daemonToolScopeKey } from "./daemon-tool-approvals.ts";
import { reminderCreateReceipt } from "./daemon-reminder-creates.ts";
import { scope } from "./daemon-tool-fixture.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";

const cleanups: Array<() => unknown> = [];
const onCleanup = (cleanup: () => unknown) => void cleanups.push(cleanup);
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const approvalId = "daemon:reminder-create:dentist";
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
  createdAt: "2030-01-01T00:00:00.000Z",
  type: "ApprovalRespond",
  payload: { approvalId, decision: "approve" },
});

/** A card as an earlier version of the daemon left it. */
function withCard(status: string, answeredBy: string | null) {
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  ledger.startSessionConnection(scope.sessionId, "openai", "desktop");
  const now = Date.now();
  ledger.database
    .query(
      `INSERT INTO daemon_reminder_creates
        (approval_id, dispatch_id, session_id, owner_id, scope_key, title, run_at, timezone,
         created_at, expires_at, status, response_command_id)
       VALUES (?, ?, ?, ?, ?, 'Dentist', ?, 'UTC', ?, ?, ?, ?)`,
    )
    .run(
      approvalId,
      scope.dispatchId,
      scope.sessionId,
      scope.ownerId,
      daemonToolScopeKey(scope),
      now + 3_600_000,
      now,
      now + 3_600_000,
      status,
      answeredBy,
    );
  return ledger;
}

test("an answer to a card of an earlier version still has its receipt, for its owner", () => {
  const ledger = withCard("created", "first");
  const outcome = { status: "succeeded" as const, eventRefs: [] };
  ledger.database.transaction(() => {
    ledger.reserveDaemonApprovalReceipt(answer("first"));
    ledger.completeDaemonApprovalReceipt(answer("first"), outcome);
  })();
  expect(reminderCreateReceipt(ledger, answer("first"), scope)).toEqual({
    duplicate: true,
    outcome,
  });
  expect(() => reminderCreateReceipt(ledger, answer("second"), scope)).toThrow("already consumed");
  expect(() =>
    reminderCreateReceipt(ledger, answer("first"), { ...scope, ownerId: "android:other" }),
  ).toThrow("stale or unavailable");
});

test("a card that was open when the daemon was updated creates nothing", () => {
  const ledger = withCard("pending", null);
  expect(() => reminderCreateReceipt(ledger, answer("late"), scope)).toThrow(
    "stale or unavailable",
  );
  expect(ledger.reminders.scheduled()).toEqual([]);
});

test("schema 48 adds the create table to an existing ledger and keeps its reminders", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-create-"));
  onCleanup(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "ledger.sqlite");
  const first = new Ledger(path);
  const dueAt = new Date(Date.now() + 3_600_000).toISOString();
  first.reminders.create({ title: "Existing", dueAt, timezone: "UTC" }, Date.now());
  first.database.exec("DROP TABLE daemon_reminder_creates; PRAGMA user_version = 47");
  first.close();

  const upgraded = new Ledger(path);
  onCleanup(() => upgraded.close());
  expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(upgraded.reminders.scheduled().map(({ title }) => title)).toEqual(["Existing"]);
  expect(upgraded.database.query("SELECT * FROM daemon_reminder_creates").all()).toEqual([]);
});
