/** What the daemon knows of its own tools when they break off, for the answer to the owner. */
import { Database, SQLiteError } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { NothingDoneError } from "@overseer/operator-contract";
import { toolService } from "./control-service-fixture.ts";
import type { WorkDone } from "./done-so-far.ts";
import { createLegReads, inOneTransaction, wasUndone } from "./leg-reads.ts";
import { brokenOff, silentOwnerRule } from "./silent-owner-cards.ts";

const TIMES = { dueAt: "2099-01-03T18:00:00+01:00", timezone: "Europe/Madrid" };

test("a save that the ledger refuses is known to have changed nothing", async () => {
  const done: string[] = [];
  const onWorkDone = ({ what }: WorkDone) => done.push(`${what.kind} ${what.did}`);
  await using fixture = toolService({ onWorkDone }, "Remind me of the basil");
  await fixture.connect("owner", "desktop");
  const { ledger } = fixture;
  const tools = fixture.offered("owner");
  const invoke = async (name: string, args: object = {}) =>
    tools.invoke(name, args, { toolCallId: name });
  const vet = ledger.reminders.create({ title: "Vet", ...TIMES }, Date.now()).reminder;
  await invoke("add_standing_instruction", { text: "Use metric." });
  const [rule] = ledger.standingInstructions.list();
  const listed = () => ledger.requests.open().flatMap(({ made }) => made);
  expect(listed()).toEqual([{ kind: "rule", id: rule!.id, stands: true, text: rule!.text }]);
  const state = () => [ledger.reminders.scheduled(), ledger.standingInstructions.list()];
  const before = state();

  for (const table of ["routines", "standing_instructions"])
    for (const change of ["INSERT", "UPDATE", "DELETE"])
      ledger.database.run(
        `CREATE TRIGGER no_${table}_${change} BEFORE ${change} ON ${table}
         BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
      );
  const shown = { reminderId: vet.id, revision: vet.revision };
  const current = { id: rule!.id, revision: rule!.revision };
  for (const [name, args] of [
    ["save_reminder", { title: "Basil", ...TIMES, settledBy: "at six", asksFor: "new" }],
    ["change_reminder", { ...shown, title: "Vet, with the cat" }],
    ["delete_reminder", shown],
    ["add_standing_instruction", { text: "Use Celsius." }],
    ["update_standing_instruction", { ...current, text: "Use miles." }],
    ["delete_standing_instruction", current],
  ] as const) {
    const error = await invoke(name, args).catch((thrown: unknown) => thrown);
    expect([name, error]).toEqual([name, expect.any(NothingDoneError)]);
    expect((error as Error).cause).toBeInstanceOf(SQLiteError);
  }
  expect(state()).toEqual(before);
  // Only the rule from before is noted as done.
  expect(done).toEqual(["rule saved"]);
  expect(listed()).toHaveLength(1);
});

test("a lookup that breaks off changed nothing", async () => {
  await using fixture = toolService({}, "What is due?");
  await fixture.connect("owner", "desktop");
  spyOn(fixture.ledger.reminders, "foregroundList").mockImplementation(() => {
    throw new Error("Unreadable");
  });
  const call = async () =>
    fixture.offered("owner").invoke("list_reminders", {}, { toolCallId: "list" });
  await expect(call()).rejects.toBeInstanceOf(NothingDoneError);
});

test("of a tool that may have acted, nothing is claimed", () => {
  const error = new Error("The line went dead");
  // It could have come after the save, and so could one from a tool that does more than save.
  for (const tool of ["save_reminder", "run_android_intent", "invented_tool"])
    expect(brokenOff(tool, error)).toBe(error);
  // Asked how a job stands, it first sends an instruction that is still on its way, or stops the job.
  expect(brokenOff("coding_status", error)).toBe(error);
  expect(silentOwnerRule("coding_status")).toBe("free");
});

const fails = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("It did not fail");
};

test("only what a whole transaction failed with was undone", () => {
  using database = new Database(":memory:");
  createLegReads(database);
  database.run("CREATE TABLE t (v TEXT NOT NULL)");
  const save = (v: string | null) => database.run("INSERT INTO t VALUES (?)", [v]);
  const saved = () => database.query("SELECT v FROM t").all();

  const whole = fails(() =>
    inOneTransaction(database, () => {
      save("first");
      save(null);
    }),
  );
  expect([wasUndone(whole), saved()]).toEqual([true, []]);
  // A tool that does more than save can have done the rest by then.
  expect(brokenOff("save_reminder", whole)).toBeInstanceOf(NothingDoneError);
  expect(brokenOff("run_android_intent", whole)).toBe(whole);

  // The outer one went on without its part and kept the rest.
  let part: unknown;
  inOneTransaction(database, () => {
    save("kept");
    part = fails(() => inOneTransaction(database, () => save(null)));
  });
  expect([wasUndone(part), saved()]).toEqual([false, [{ v: "kept" }]]);
  expect(wasUndone(fails(() => save(null)))).toBe(false);
});
