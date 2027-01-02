import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standingInstructionsSchema } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { changesByHand, savesOutdated } from "./standing-instructions.ts";
import { createControlService } from "./service.ts";

test("standing instructions survive a daemon restart and reject stale edits across clients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const file = join(dir, "ledger.sqlite");
  const ledger = new Ledger(file);
  ledger.database.exec("DROP TABLE standing_instructions; PRAGMA user_version=69");
  ledger.close();
  const start = () =>
    createControlService({
      ledgerPath: file,
      port: 0,
      authenticate: (req) => req.headers.has("x-test"),
    });
  let service = start();
  const request = (body?: object) =>
    fetch("http://127.0.0.1:" + service.port + "/v1/settings/standing-instructions", {
      headers: { "x-test": "owner" },
      method: body ? "PUT" : "GET",
      body: body && JSON.stringify(body),
    });
  const snapshot = async (change?: object) =>
    standingInstructionsSchema.parse(await (await request(change)).json());
  try {
    expect(
      (await fetch("http://127.0.0.1:" + service.port + "/v1/settings/standing-instructions"))
        .status,
    ).toBe(401);
    expect((await request({ action: "add", text: "   " })).status).toBe(400);
    expect((await request({ action: "add", text: "A", createdBy: "assistant" })).status).toBe(400);
    const { instructions } = await snapshot({ action: "add", text: "  Use metric. " });
    const saved = instructions[0]!;
    expect(saved).toMatchObject({ text: "Use metric.", createdBy: "owner", revision: 1 });
    await service.close();
    service = start();
    expect((await snapshot()).instructions).toEqual(instructions);
    const target = { id: saved.id, revision: saved.revision };
    const updated = await snapshot({ action: "update", ...target, text: "Use Celsius." });
    expect(updated.instructions[0]).toMatchObject({
      id: saved.id,
      revision: 2,
      text: "Use Celsius.",
    });
    expect(await snapshot({ action: "update", ...target, text: "Use Fahrenheit." })).toEqual({
      ...updated,
      conflict: "stale",
    });
    expect(await snapshot({ action: "delete", ...target })).toEqual({
      ...updated,
      conflict: "stale",
    });
    expect(await snapshot({ action: "delete", id: saved.id, revision: 2 })).toEqual({
      instructions: [],
    });
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what the owner changed in Settings is known after a restart, and never what a rule said", () => {
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const file = join(dir, "ledger.sqlite");
  let ledger = new Ledger(file);
  const reopen = () => {
    ledger.close();
    ledger = new Ledger(file);
  };
  try {
    ledger.database.exec(
      "DROP TABLE standing_instruction_words; DROP TABLE standing_instruction_changes; PRAGMA user_version = 91",
    );
    reopen();
    const rules = ledger.standingInstructions;
    const { id, revision } = rules.change({ action: "add", text: "Use metric." }, "owner")
      .instructions[0]!;
    rules.change({ action: "delete", id, revision }, "owner");
    rules.change({ action: "add", text: "Use Celsius." }, "assistant");
    const changes = changesByHand(ledger.database);
    expect(changes).toMatchObject([
      { action: "add", id },
      { action: "delete", id },
    ]);
    reopen();
    expect(changesByHand(ledger.database)).toEqual(changes);
    const stored = ledger.database.query("SELECT * FROM standing_instruction_changes").all();
    expect(JSON.stringify(stored)).not.toContain("metric");
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rule from before its words were kept stays, and so does what was done to it in Settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const file = join(dir, "ledger.sqlite");
  let ledger = new Ledger(file);
  try {
    ledger.database.exec("DROP TABLE standing_instruction_words; PRAGMA user_version = 92");
    const rules = ledger.standingInstructions;
    const { id, revision } = rules.change({ action: "add", text: "Use metric." }, "assistant")
      .instructions[0]!;
    rules.change({ action: "update", id, revision, text: "Use Celsius." }, "owner");
    const before = { rules: rules.list(), byHand: changesByHand(ledger.database) };
    ledger.close();
    ledger = new Ledger(file);
    const now = ledger.standingInstructions;
    expect({ rules: now.list(), byHand: changesByHand(ledger.database) }).toEqual(before);
    now.change({ action: "delete", id, revision: 2 }, "owner");
    expect(savesOutdated(ledger.database, () => true)).toEqual([]);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
