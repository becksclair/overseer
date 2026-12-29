import { afterEach, expect, test } from "bun:test";
import { task } from "../apps/control/src/brain-driver-fixture.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { epochOf, exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { compareRecorded } from "./compare-requests.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

function recorded() {
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  startSession(ledger, "mac");
  for (const id of ["one", "two"])
    ledger.commitCommand(
      task("mac", epochOf(ledger, "mac"), id, `Look at ${id}`),
      undefined,
      undefined,
      undefined,
      undefined,
      { queued: true },
    );
  return ledger;
}

test("what is open today is on one entry each, in the same state", () => {
  const { counts, differences } = compareRecorded(recorded());
  expect(differences).toEqual([]);
  expect(counts).toBe("2 pieces of work, 2 shown as open, 0 rows, 2 open entries");
});

test("an open goal is on the entry of what it came from", () => {
  const ledger = recorded();
  const goal = "Find a used bike";
  const id = exchange(ledger, "mac", goal, "I will keep looking.");
  const created = ledger.objectives.create(
    { title: "Bike", goal, seenOpen: [], next: { kind: "wake" } },
    { by: "kate", turn: { sessionId: "mac", id }, sources: [] },
  );
  expect(created.ok).toBeTrue();
  expect(compareRecorded(ledger).differences).toEqual([]);

  ledger.database.run("DELETE FROM request_events WHERE ref_kind = 'objective'");
  expect(compareRecorded(ledger).differences).toEqual([
    expect.stringMatching(/^objective .* is open and on no entry$/u),
    expect.stringMatching(/^objective .* is on no entry$/u),
  ]);
});

test("work that is on no entry is a difference", () => {
  const ledger = recorded();
  ledger.database.run("DELETE FROM request_events WHERE type = 'work' AND ref_id = 'task-one'");
  // As if a place that saves reminders did not tell the list.
  ledger.database.run(
    `INSERT INTO routines (routine_id, kind, title, run_at, timezone, created_at, revision, run_count)
     VALUES ('lost', 'once', 'Water the basil', 0, 'Europe/Madrid', 0, 1, 0)`,
  );
  const { differences } = compareRecorded(ledger);
  expect(differences).toEqual([
    "held by her in mac is from task task-one and on 0 entries",
    "task task-one is on no entry",
    "reminder lost is on no entry",
  ]);
});
