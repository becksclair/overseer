import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonApprovalCommand, DaemonToolScope } from "./daemon-tool-approvals.ts";
import {
  DaemonReminderMoves,
  DaemonReminderPauses,
  migrateDaemonReminderPauses,
  purgeDaemonReminderPauses,
} from "./daemon-reminder-pauses.ts";
import { Ledger } from "./ledger.ts";
import { scope } from "./daemon-tool-fixture.ts";

ownClock();

const current = () => scope;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-11T08:00:00.000Z");
const NEW_YORK = "America/New_York";
const iso = (ms: number) => new Date(ms).toISOString();
const hidden = (code: number) => String.fromCodePoint(code);
/** A clock whose first reading (the claim) is `claimAt` and every later one `effectAt`. */
function jumpingClock(claimAt: number, effectAt: number) {
  let reads = 0;
  return () => (reads++ < 1 ? claimAt : effectAt);
}

function respond(
  approvalId: string,
  commandId: string,
  decision: "approve" | "deny" = "approve",
  at: DaemonToolScope = scope,
): DaemonApprovalCommand {
  return {
    protocolVersion: 1,
    sessionId: at.sessionId,
    provider: "openai",
    connectionEpoch: at.connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: at.taskId,
    source: "desktop",
    ingestionPolicy: "exclude",
    createdAt: "2026-12-11T00:00:00.000Z",
    type: "ApprovalRespond",
    payload: { approvalId, decision },
  };
}

function open(path = ":memory:") {
  const clock = { now: NOW };
  const ledger = new Ledger(path);
  if (!ledger.operatorGeneration(scope.sessionId))
    ledger.startSessionConnection(scope.sessionId, "openai", "desktop");
  const moves = new DaemonReminderMoves(ledger, () => clock.now);
  const pauses = new DaemonReminderPauses(ledger, () => clock.now);
  const once = (title = "Call the dentist", dueAt = NOW + 2 * HOUR) =>
    ledger.reminders.create({ title, dueAt: iso(dueAt), timezone: NEW_YORK }, clock.now).reminder
      .id;
  const row = (id: string) =>
    ledger.database
      .query("SELECT revision, run_at, next_due_at, paused_at FROM routines WHERE routine_id = ?")
      .get(id) as { revision: number; run_at: number; next_due_at: number | null };
  const changes = () =>
    ledger.database
      .query("SELECT seq, approval_id, action, status, target_due_at FROM daemon_reminder_pauses")
      .all();
  const proposed = (id: string, dueAt: number, at: DaemonToolScope = scope) => {
    const move = moves.propose(at, id, dueAt);
    if (typeof move === "string") throw new Error(`Expected a proposal, got ${move}`);
    return move;
  };
  return { ledger, moves, pauses, clock, once, row, changes, proposed };
}

const dispatched = (dispatchId: string) => ({ ...scope, dispatchId });

test("the owner's approval moves exactly the reminder the card showed, once, and it fires once", async () => {
  const { ledger, moves, clock, once, row, proposed } = open();
  try {
    const id = once();
    ledger.reminders.runNow(id, "manual-1", clock.now);
    const move = proposed(id, NOW + 3 * HOUR);
    // The same reminder and target keep the same card.
    expect(proposed(id, NOW + 3 * HOUR)).toEqual(move);
    expect(move.approvalId).toStartWith("daemon:reminder-move:");
    expect(move.expiresAt).toBe(NOW + 2 * MINUTE);
    expect(moves.currentCard(scope, scope)).toEqual({
      state: "pending",
      approvalId: move.approvalId,
      taskId: scope.taskId,
      reminderId: id,
      title: "Call the dentist",
      timezone: NEW_YORK,
      fromDueAt: iso(NOW + 2 * HOUR),
      toDueAt: iso(NOW + 3 * HOUR),
      createdAt: iso(NOW),
      sameTitleCount: 0,
      expiresAt: move.expiresAt,
    });

    clock.now += MINUTE;
    const answered = moves.awaitDecision(move.approvalId, { isCurrent: () => true });
    expect(moves.respond(respond(move.approvalId, "approve-1"), current)).toEqual({
      duplicate: false,
      outcome: { status: "succeeded", eventRefs: [] },
    });
    expect(await answered).toEqual({
      kind: "approval",
      approvalId: move.approvalId,
      outcome: "moved",
    });
    expect(row(id)).toMatchObject({
      revision: 2,
      run_at: NOW + 3 * HOUR,
      next_due_at: NOW + 3 * HOUR,
    });
    expect(moves.currentCard(scope, scope)).toEqual({
      state: "resolved",
      approvalId: move.approvalId,
      outcome: "moved",
    });

    expect(moves.respond(respond(move.approvalId, "approve-1"), current).duplicate).toBe(true);
    expect(() => moves.respond(respond(move.approvalId, "approve-2"), current)).toThrow(
      "Reminder move was already consumed",
    );
    expect(moves.lookup(respond(move.approvalId, "approve-1"), scope)).toEqual({
      duplicate: true,
      outcome: { status: "succeeded", eventRefs: [] },
    });
    expect(row(id).revision).toBe(2);

    expect(ledger.reminders.fireDue(NOW + 2 * HOUR, NOW)).toEqual([]);
    expect(ledger.reminders.fireDue(NOW + 3 * HOUR, NOW)).toMatchObject([
      { title: "Call the dentist", dueAt: iso(NOW + 3 * HOUR) },
    ]);
    expect(ledger.reminders.fireDue(NOW + 4 * HOUR, NOW)).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a card closes before either slot arrives, and deny or a stale reminder changes nothing", () => {
  const { ledger, moves, clock, once, row, proposed } = open();
  try {
    // The old slot is the earliest deadline.
    const soon = once("Soon", NOW + MINUTE);
    const late = proposed(soon, NOW + HOUR);
    expect(late.expiresAt).toBe(NOW + MINUTE);
    clock.now = NOW + MINUTE;
    expect(moves.currentCard(scope, scope)).toBeNull();
    expect(() => moves.respond(respond(late.approvalId, "late"), current)).toThrow(
      "Reminder move expired",
    );
    expect(ledger.reminders.fireDue(NOW + MINUTE, NOW)).toMatchObject([{ title: "Soon" }]);

    // The new slot is the earliest deadline.
    clock.now = NOW;
    const id = once();
    const earlier = proposed(id, NOW + MINUTE / 2, { ...scope, dispatchId: "other" });
    expect(earlier.expiresAt).toBe(NOW + MINUTE / 2);

    // Deny, then an edit while the card waited.
    const denied = proposed(id, NOW + 3 * HOUR);
    expect(moves.respond(respond(denied.approvalId, "deny", "deny"), current).outcome.status).toBe(
      "succeeded",
    );
    expect(moves.currentCard(scope, scope)).toMatchObject({ outcome: "denied" });
    expect(row(id)).toMatchObject({ revision: 1, next_due_at: NOW + 2 * HOUR });

    const stale = proposed(id, NOW + 3 * HOUR, { ...scope, dispatchId: "third" });
    ledger.reminders.update(id, { revision: 1, title: "Call the dentist back" }, clock.now);
    expect(
      moves.respond(
        respond(stale.approvalId, "stale", "approve", { ...scope, dispatchId: "third" }),
        () => ({
          ...scope,
          dispatchId: "third",
        }),
      ).outcome.status,
    ).toBe("failed");
    expect(row(id)).toMatchObject({ revision: 2, next_due_at: NOW + 2 * HOUR });

    // A lost owner cannot answer.
    const lost = proposed(id, NOW + 3 * HOUR, { ...scope, dispatchId: "fourth" });
    expect(() =>
      moves.respond(respond(lost.approvalId, "lost"), () => ({ ...scope, connectionEpoch: 2 })),
    ).toThrow("Reminder move is outside the current task or owner");
  } finally {
    ledger.close();
  }
});

test("only an unfired one-off with a displayable title can move, and only to a new future instant", () => {
  const { ledger, moves, clock, once } = open();
  try {
    const id = once();
    const unavailable = (reminderId: string, dueAt: number) =>
      moves.propose({ ...scope, dispatchId: `d-${dueAt}-${reminderId}` }, reminderId, dueAt);
    expect(unavailable(id, NOW + 2 * HOUR)).toBe("unavailable");
    expect(unavailable(id, NOW)).toBe("unavailable");
    expect(unavailable(id, NOW - HOUR)).toBe("unavailable");
    expect(unavailable(id, Date.UTC(10000, 0, 1))).toBe("unavailable");
    expect(unavailable(id, Number.NaN)).toBe("unavailable");
    expect(typeof unavailable(id, Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toBe("object");

    // Titles and zones stored over HTTP, which never had create's display checks.
    for (const title of [`Pay ${hidden(0x202e)}rent`, hidden(0x200d), `two ${hidden(0x07)}bells`])
      expect(unavailable(once(title), NOW + 3 * HOUR)).toBe("unavailable");
    const joined = `${hidden(0x1f469)}${hidden(0x200d)}${hidden(0x2695)}${hidden(0xfe0f)}`;
    expect(typeof unavailable(once(`Gate  B  ${joined}`), NOW + 3 * HOUR)).toBe("object");
    // An offset the store accepts but no card zone is.
    for (const timezone of ["+05:00"]) {
      const legacy = ledger.reminders.create(
        { title: `Zone ${timezone}`, dueAt: iso(NOW + 2 * HOUR), timezone },
        clock.now,
      ).reminder.id;
      expect(unavailable(legacy, NOW + 3 * HOUR)).toBe("unavailable");
    }
    const farFuture = ledger.reminders.create(
      { title: "Far future", dueAt: new Date(Date.UTC(10000, 0, 1)).toISOString() },
      clock.now,
    ).reminder.id;
    expect(unavailable(farFuture, NOW + 3 * HOUR)).toBe("unavailable");

    const recurring = ledger.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: NEW_YORK },
      clock.now,
    ).reminder.id;
    expect(unavailable(recurring, NOW + 3 * HOUR)).toBe("unavailable");
    const paused = once("Paused");
    ledger.reminders.update(paused, { revision: 1, enabled: false }, clock.now);
    expect(unavailable(paused, NOW + 3 * HOUR)).toBe("unavailable");
    const cancelled = once("Cancelled");
    ledger.reminders.cancel(cancelled, clock.now);
    expect(unavailable(cancelled, NOW + 3 * HOUR)).toBe("unavailable");
  } finally {
    ledger.close();
  }
});

test("pause and move share one queue: each supersedes the other, and neither answers for the other", async () => {
  const { ledger, moves, pauses, once, row, proposed } = open();
  try {
    const id = once();
    const move = proposed(id, NOW + 3 * HOUR);
    // A different target is a new proposal.
    const retargeted = proposed(id, NOW + 4 * HOUR);
    expect(retargeted.approvalId).not.toBe(move.approvalId);
    expect(() => moves.respond(respond(move.approvalId, "old"), current)).toThrow(
      "Reminder move is stale or unavailable",
    );

    const pause = pauses.propose(scope, id) as { approvalId: string };
    expect(moves.currentCard(scope, scope)).toBeNull();
    expect(pauses.currentCard(scope, scope)).toMatchObject({ state: "pending" });
    expect(() => moves.respond(respond(retargeted.approvalId, "superseded"), current)).toThrow(
      "stale or unavailable",
    );
    // Each kind refuses the other's approval on every path.
    expect(() => moves.respond(respond(pause.approvalId, "cross-1"), current)).toThrow(
      "Reminder move is stale or unavailable",
    );
    expect(() => moves.lookup(respond(pause.approvalId, "cross-2"), scope)).toThrow(
      "Reminder move is stale or unavailable",
    );
    expect(await moves.awaitDecision(pause.approvalId, { isCurrent: () => true })).toEqual({
      kind: "denied",
      reason: "Reminder move is stale or unavailable",
    });

    const back = proposed(id, NOW + 3 * HOUR);
    expect(pauses.currentCard(scope, scope)).toBeNull();
    expect(() => pauses.respond(respond(pause.approvalId, "superseded-pause"), current)).toThrow(
      "Reminder pause is stale or unavailable",
    );
    expect(() => pauses.respond(respond(back.approvalId, "cross-3"), current)).toThrow(
      "Reminder pause is stale or unavailable",
    );
    expect(() => pauses.lookup(respond(back.approvalId, "cross-4"), scope)).toThrow(
      "Reminder pause is stale or unavailable",
    );
    expect(await pauses.awaitDecision(back.approvalId, { isCurrent: () => true })).toEqual({
      kind: "denied",
      reason: "Reminder pause is stale or unavailable",
    });
    expect(row(id)).toMatchObject({ revision: 1, next_due_at: NOW + 2 * HOUR });
    expect(moves.respond(respond(back.approvalId, "approve"), current).outcome.status).toBe(
      "succeeded",
    );
    expect(row(id)).toMatchObject({ revision: 2, next_due_at: NOW + 3 * HOUR });
  } finally {
    ledger.close();
  }
});

test("the effect reads the clock afresh: a slot reached after the claim is never moved", async () => {
  const { ledger, moves, clock, once, row, proposed } = open();
  try {
    // Claimed while both slots are ahead; the effect's own reading finds one of them reached.
    const cases = [
      { title: "Old slot reached", due: NOW + 2 * MINUTE, target: NOW + HOUR, outcome: "stale" },
      { title: "New slot reached", due: NOW + HOUR, target: NOW + 2 * MINUTE, outcome: "elapsed" },
    ] as const;
    for (const [index, { title, due, target, outcome }] of cases.entries()) {
      const at = { ...scope, dispatchId: `jump-${index}` };
      const id = once(title, due);
      const move = proposed(id, target, at);
      const jumping = new DaemonReminderMoves(ledger, jumpingClock(NOW, NOW + 2 * MINUTE));
      expect(
        jumping.respond(respond(move.approvalId, `jump-${index}`, "approve", at), () => at),
      ).toEqual({
        duplicate: false,
        outcome: { status: "failed", eventRefs: [] },
      });
      expect(row(id)).toMatchObject({ revision: 1, run_at: due, next_due_at: due });
      expect(await moves.awaitDecision(move.approvalId, { isCurrent: () => true })).toEqual({
        kind: "approval",
        approvalId: move.approvalId,
        outcome,
      });
    }
    clock.now = NOW;
  } finally {
    ledger.close();
  }
});

test("a move whose effect cannot commit is reconciled as failed, never moved", () => {
  const { ledger, moves, once, row, proposed } = open();
  try {
    const id = once();
    const move = proposed(id, NOW + 3 * HOUR);
    const complete = ledger.completeDaemonApprovalReceipt.bind(ledger);
    // Fails in the effect and again in its fallback, so only reconciliation can settle it.
    let failures = 2;
    ledger.completeDaemonApprovalReceipt = (command, outcome) => {
      if (failures-- > 0) throw new Error("disk full");
      complete(command, outcome);
    };
    expect(moves.respond(respond(move.approvalId, "approve"), current)).toEqual({
      duplicate: false,
      outcome: { status: "failed", eventRefs: [] },
    });
    expect(row(id)).toMatchObject({ revision: 1, next_due_at: NOW + 2 * HOUR });
    expect(moves.currentCard(scope, scope)).toMatchObject({ outcome: "failed" });
  } finally {
    ledger.close();
  }
});

test("a move whose outcome cannot be proven is indeterminate, and never applied a second time", () => {
  const { ledger, moves, once, row, proposed } = open();
  try {
    const id = once();
    const move = proposed(id, NOW + 3 * HOUR);
    const complete = ledger.completeDaemonApprovalReceipt.bind(ledger);
    let failures = 2;
    ledger.completeDaemonApprovalReceipt = (command, outcome) => {
      if (failures-- > 0) throw new Error("disk full");
      complete(command, outcome);
    };
    // Another writer edits the reminder after the effect rolled back and before reconciliation
    // reads it, so its revision no longer proves that nothing was applied.
    const core = (moves as unknown as { changes: { revisionOf(id: string): number | null } })
      .changes;
    const revisionOf = core.revisionOf.bind(core);
    let reads = 0;
    core.revisionOf = (reminderId) => {
      if (++reads === 2)
        ledger.database
          .query("UPDATE routines SET revision = revision + 1 WHERE routine_id = ?")
          .run(reminderId);
      return revisionOf(reminderId);
    };

    const uncertain = {
      duplicate: false,
      outcome: { status: "indeterminate" as const, eventRefs: [] },
    };
    expect(moves.respond(respond(move.approvalId, "approve"), current)).toEqual(uncertain);
    expect(row(id)).toMatchObject({
      revision: 2,
      run_at: NOW + 2 * HOUR,
      next_due_at: NOW + 2 * HOUR,
    });
    expect(moves.currentCard(scope, scope)).toMatchObject({ outcome: "indeterminate" });

    // The same answer replays its receipt; nothing can apply the move again.
    expect(moves.respond(respond(move.approvalId, "approve"), current)).toEqual({
      ...uncertain,
      duplicate: true,
    });
    expect(() => moves.respond(respond(move.approvalId, "again"), current)).toThrow(
      "Reminder move was already consumed",
    );
    expect(moves.propose(scope, id, NOW + 3 * HOUR)).toBe("uncertain");
    expect(row(id)).toMatchObject({ revision: 2, next_due_at: NOW + 2 * HOUR });
    expect(ledger.reminders.fireDue(NOW + 3 * HOUR, NOW)).toMatchObject([
      { dueAt: iso(NOW + 2 * HOUR) },
    ]);
  } finally {
    ledger.close();
  }
});

test("schema 50 rebuilds a populated schema 49 pause queue in place and a pending move survives a restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-move-"));
  const path = join(directory, "ledger.sqlite");
  try {
    const first = open(path);
    const [a, b, c] = [first.once("A"), first.once("B"), first.once("C")] as const;
    const other = { ...scope, sessionId: "other", ownerId: "other-owner", dispatchId: "o" };
    first.ledger.startSessionConnection(other.sessionId, "openai", "desktop");
    const pause = (s: DaemonToolScope, id: string) =>
      (first.pauses.propose(s, id) as { approvalId: string }).approvalId;
    pause(dispatched("superseded"), a);
    const pending = pause(dispatched("superseded"), b);
    const claimed = pause(dispatched("claimed"), c);
    first.ledger.database
      .query("UPDATE daemon_reminder_pauses SET status = 'claimed' WHERE approval_id = ?")
      .run(claimed);
    const completed = pause(dispatched("completed"), a);
    expect(
      first.pauses.respond(respond(completed, "done"), () => dispatched("completed")).outcome
        .status,
    ).toBe("succeeded");
    pause(other, first.once("Other"));
    const before = first.changes();
    // Put the queue back in its schema 46 shape, as a ledger from before 50 has it.
    first.ledger.database.exec(`
      DROP INDEX daemon_reminder_pauses_dispatch;
      DROP INDEX daemon_reminder_pauses_session;
      ALTER TABLE daemon_reminder_pauses RENAME TO queue_v50;
    `);
    migrateDaemonReminderPauses(first.ledger.database);
    first.ledger.database.exec(`
      INSERT INTO daemon_reminder_pauses SELECT seq, approval_id, dispatch_id, session_id, owner_id,
        scope_key, reminder_id, revision, title, kind, timezone, cron, next_due_at, created_at,
        expires_at, status, response_command_id FROM queue_v50;
      DROP TABLE queue_v50;
      PRAGMA user_version = 49;
    `);
    expect(
      first.ledger.database
        .query("SELECT name FROM pragma_table_info('daemon_reminder_pauses') WHERE name = 'action'")
        .all(),
    ).toEqual([]);
    first.ledger.close();

    const second = open(path);
    try {
      expect(second.changes()).toEqual(before);
      expect(
        second.ledger.database
          .query(
            "SELECT name FROM sqlite_master WHERE tbl_name = 'daemon_reminder_pauses' AND type = 'index' ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "daemon_reminder_pauses_dispatch" },
        { name: "daemon_reminder_pauses_session" },
        { name: "sqlite_autoindex_daemon_reminder_pauses_1" },
        { name: "sqlite_autoindex_daemon_reminder_pauses_2" },
      ]);
      // The original answer still replays its receipt, only for its owner.
      expect(
        second.pauses.respond(respond(completed, "done"), () => dispatched("completed")),
      ).toEqual({
        duplicate: true,
        outcome: { status: "succeeded", eventRefs: [] },
      });
      expect(() => second.pauses.lookup(respond(completed, "done"), other)).toThrow(
        "stale or unavailable",
      );
      // A claimed change leaves its dispatch uncertain; the pending one is still answerable.
      expect(second.moves.propose(dispatched("claimed"), b, NOW + 3 * HOUR)).toBe("uncertain");
      expect(() =>
        second.pauses.respond(respond(pending, "late"), () => dispatched("superseded")),
      ).not.toThrow();

      // A move proposed now survives a restart and is answered once.
      const move = second.proposed(c, NOW + 3 * HOUR, dispatched("restart"));
      second.ledger.close();
      const third = open(path);
      try {
        expect(third.moves.currentCard(scope, dispatched("restart"))).toMatchObject({
          state: "pending",
          approvalId: move.approvalId,
        });
        expect(
          third.moves.respond(respond(move.approvalId, "after-restart"), () =>
            dispatched("restart"),
          ).outcome.status,
        ).toBe("succeeded");
        expect(third.row(c)).toMatchObject({ next_due_at: NOW + 3 * HOUR });
        expect(third.ledger.database.query("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        purgeDaemonReminderPauses(third.ledger.database, scope.sessionId);
        expect(third.changes()).toEqual([expect.objectContaining({ action: "pause" })]);
      } finally {
        third.ledger.close();
      }
    } catch (error) {
      second.ledger.close();
      throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
