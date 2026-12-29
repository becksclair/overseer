import { expect, jest, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectorEventManager } from "./connector-event-manager.ts";
import { Ledger } from "./ledger.ts";
import { ledgerHint } from "./ledger-hint.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

test("a scheduler hint never publishes an uncommitted view or misses a same-connection commit", () => {
  using database = new Database(":memory:");
  database.exec("CREATE TABLE work (due INTEGER)");
  const next = ledgerHint(
    database,
    () => database.query<{ due: number | null }, []>("SELECT min(due) AS due FROM work").get()!.due,
  );
  expect(next()).toBeNull();
  database.exec("BEGIN; INSERT INTO work VALUES (1)");
  expect(next()).toBe(1);
  database.exec("ROLLBACK");
  expect(next()).toBeNull();
  database.exec("INSERT INTO work VALUES (2)");
  expect(next()).toBe(2);
});

test("idle phone, routine and connector ticks read nothing, then honor a peer's deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-idle-"));
  const path = join(root, "ledger.sqlite");
  const ledger = new Ledger(path);
  const peer = new Ledger(path);
  const phone = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    store: ledger.phoneErrands,
    schedulerIntervalMs: 0,
  });
  const routines = ledger.reminders.routineRunner(
    {},
    {
      onReconcile: (now) => ledger.routineTranscripts.prune(now),
    },
  );
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: root,
  });
  const connectors = new ConnectorEventManager({
    store: ledger.connectorEvents,
    stateStore: ledger.plugins,
    pool,
  });
  const minute = async () => {
    jest.advanceTimersByTime(30_000);
    await phone.processScheduledWork();
    jest.advanceTimersByTime(30_000);
    await phone.processScheduledWork();
    await routines.reconcile();
    await connectors.reconcileOnce();
  };
  jest.useFakeTimers({ now: Date.now() });
  try {
    await minute();
    const queries = spyOn(ledger.database, "query");
    const writes = spyOn(ledger.database, "run");
    await minute();
    expect(writes).not.toHaveBeenCalled();
    // Only whether another process has committed something.
    expect(new Set(queries.mock.calls.map(([sql]) => sql))).toEqual(
      new Set(["PRAGMA data_version"]),
    );
    queries.mockRestore();
    writes.mockRestore();

    jest.useRealTimers();
    const deadline = new Date(Date.now() + 60_000);
    peer.phoneErrands.createErrand({
      errandId: "callback",
      originatingSessionId: "owner",
      venueName: "Cafe",
      normalizedPhone: "+34900111222",
      goal: "Check opening hours",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: deadline.toISOString(),
    });
    expect((await phone.processScheduledWork(new Date(+deadline - 1))).escalatedErrandIds).toEqual(
      [],
    );
    expect((await phone.processScheduledWork(deadline)).escalatedErrandIds).toEqual(["callback"]);
    expect((await phone.processScheduledWork(deadline)).escalatedErrandIds).toEqual([]);
  } finally {
    jest.useRealTimers();
    phone.close();
    await routines.stop();
    await connectors.close();
    await pool.close();
    peer.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
