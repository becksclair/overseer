import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";

let directories: string[] = [];
afterEach(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories = [];
});

function ledgerPath() {
  const directory = mkdtempSync(join(tmpdir(), "driver-override-"));
  directories.push(directory);
  return join(directory, "ledger.sqlite");
}

function reset(sessionId: string, connectionEpoch: number, generation: number) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-reset-${generation}`,
    commandId: `reset-${generation}`,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-12-11T08:00:00.000Z",
    type: "SessionReset",
    payload: { expectedThreadGeneration: generation, expectedContextEpoch: generation },
  } as const;
}

const tables = (ledger: Ledger) =>
  ledger.database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
const rows = (ledger: Ledger, table: string) =>
  ledger.database.query(`SELECT * FROM ${table} ORDER BY 1`).all();

describe("operator driver override", () => {
  test("defaults to brain for new generations and Reset while honoring an explicit T3 override", () => {
    const ledger = new Ledger(":memory:");
    try {
      expect(ledger.operatorDriver).toBe("brain");
      expect(ledger.operatorDriverOverride()).toEqual({ revision: 1, driver: null });
      const epoch = ledger.startSessionConnection("voice-default", "openai", "desktop");
      expect(ledger.operatorGeneration("voice-default")?.driver).toBe("brain");

      ledger.commitSessionReset(reset("voice-default", epoch, 1));
      expect(ledger.operatorGeneration("voice-default")).toMatchObject({
        threadGeneration: 2,
        driver: "brain",
      });

      ledger.setOperatorDriverOverride(1, "t3");
      ledger.startSessionConnection("voice-t3", "openai", "desktop");
      expect(ledger.operatorGeneration("voice-t3")?.driver).toBe("t3");
      expect(ledger.operatorGenerationDriver("voice-default", 2)).toBe("brain");

      ledger.commitSessionReset(reset("voice-default", epoch, 2));
      expect(ledger.operatorGeneration("voice-default")).toMatchObject({
        threadGeneration: 3,
        driver: "t3",
      });
    } finally {
      ledger.close();
    }
  });

  test("pins the override at session start and Reset, and leaves created generations alone", () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    try {
      expect(ledger.operatorDriverOverride()).toEqual({ revision: 1, driver: null });
      // Unspecified: the environment's selector applies.
      ledger.startSessionConnection("voice-env", "openai", "desktop");
      expect(ledger.operatorGeneration("voice-env")?.driver).toBe("t3");

      expect(ledger.setOperatorDriverOverride(1, "brain")).toEqual({
        revision: 2,
        driver: "brain",
      });
      const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop");
      expect(ledger.operatorGeneration("voice-1")?.driver).toBe("brain");
      // The generation created before the change keeps the environment's driver.
      expect(ledger.operatorGenerationDriver("voice-env", 1)).toBe("t3");

      // A change applies at the next Reset, not to the generation already created.
      ledger.setOperatorDriverOverride(2, "t3");
      expect(ledger.operatorGenerationDriver("voice-1", 1)).toBe("brain");
      ledger.commitSessionReset(reset("voice-1", epoch, 1));
      expect(ledger.operatorGeneration("voice-1")).toMatchObject({
        threadGeneration: 2,
        driver: "t3",
      });
      expect(ledger.operatorGenerationDriver("voice-1", 1)).toBe("brain");

      // Cleared: Reset follows the environment again, here the brain.
      ledger.setOperatorDriverOverride(3, null);
      ledger.operatorDriver = "brain";
      ledger.commitSessionReset(reset("voice-1", epoch, 2));
      expect(ledger.operatorGeneration("voice-1")).toMatchObject({
        threadGeneration: 3,
        driver: "brain",
      });
    } finally {
      ledger.close();
    }
  });

  test("a stale revision is refused and nothing is written", () => {
    const ledger = new Ledger(":memory:");
    try {
      ledger.setOperatorDriverOverride(1, "brain");
      expect(() => ledger.setOperatorDriverOverride(1, "t3")).toThrow(
        "Driver revision is 2, not 1",
      );
      expect(ledger.operatorDriverOverride()).toEqual({ revision: 2, driver: "brain" });
      expect(() =>
        ledger.database.exec("UPDATE operator_driver_override SET driver = 'pi'"),
      ).toThrow("CHECK constraint failed");
    } finally {
      ledger.close();
    }
  });

  test("a populated schema 44 ledger upgrades with no override and its generations intact", () => {
    const path = ledgerPath();
    const ledger = new Ledger(path);
    ledger.operatorDriver = "brain";
    ledger.startSessionConnection("voice-1", "openai", "desktop");
    ledger.operatorDriver = "t3";
    ledger.startSessionConnection("voice-2", "openai", "desktop");
    // Back to schema 44 as it shipped: no override table.
    ledger.database.exec(`
      DROP TABLE operator_driver_override;
      PRAGMA user_version = 44;
    `);
    const before = new Map(tables(ledger).map((table) => [table, rows(ledger, table)]));
    ledger.close();

    const upgraded = new Ledger(path);
    try {
      expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      expect(tables(upgraded)).toEqual([...before.keys(), "operator_driver_override"].toSorted());
      for (const [table, contents] of before) expect(rows(upgraded, table)).toEqual(contents);
      expect(upgraded.operatorDriverOverride()).toEqual({ revision: 1, driver: null });
      expect(upgraded.operatorGenerationDriver("voice-1", 1)).toBe("brain");
      expect(upgraded.operatorGenerationDriver("voice-2", 1)).toBe("t3");
      expect(upgraded.database.query("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      });
    } finally {
      upgraded.close();
    }
  });
});
