import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { nextEvidence } from "./history.ts";
import { learningRoutineTools, MAX_NIGHTLY_LESSONS } from "./routine-tools.ts";
import { readSkill, sha256, writeSkill } from "./skill.ts";
import { cleanup, databases, fixture, learnedSkill, project } from "./test-fixture.ts";

afterEach(cleanup);

const call = { toolCallId: "call" };

function setup(isCurrent = () => true) {
  const { db, file, stateFile, add } = fixture();
  const workspace = project();
  const tools = learningRoutineTools({ ledgerPath: file, statePath: stateFile, workspace }).bind({
    runId: "run-1",
    isCurrent,
  });
  return { db, add, workspace, tools };
}

test("serves one record at a time, as untrusted learning data, up to twelve", async () => {
  const { add, tools } = setup();
  const refs = Array.from({ length: 14 }, (_, index) => add(index + 1));
  const served = new Set<string>();
  for (let index = 0; index < 12; index++) {
    const record = await tools.invoke("learning_next_evidence", {}, call);
    expect(record).toMatchObject({ kind: "untrusted", source: "learning" });
    served.add((record as { data: { sourceRef: string } }).data.sourceRef);
    // The same record until it is settled.
    expect(await tools.invoke("learning_next_evidence", {}, call)).toEqual(record);
    expect(await tools.invoke("learning_skip_record", {}, call)).toEqual({ kind: "skipped" });
  }
  expect(served.size).toBe(12);
  expect(refs).toEqual(expect.arrayContaining([...served]));
  expect(await tools.invoke("learning_next_evidence", {}, call)).toEqual({ kind: "exhausted" });
  expect(tools.counts()).toEqual({
    runId: "run-1",
    served: 12,
    written: 0,
    skipped: 12,
    refused: 0,
  });
  await tools.close();
});

test("neither a larger nor a malformed limit lifts the cap, and an empty ledger says so", async () => {
  for (const limit of [50, Number.NaN]) {
    const { file, stateFile, add } = fixture();
    const routine = learningRoutineTools({
      ledgerPath: file,
      statePath: stateFile,
      workspace: project(),
    });
    const tools = routine.bind({ runId: "run-1", isCurrent: () => true, limit });
    const left = new Set(Array.from({ length: 13 }, (_, index) => add(index + 1)));
    for (let index = 0; index < 12; index++) {
      const record = await tools.invoke("learning_next_evidence", {}, call);
      left.delete((record as { data: { sourceRef: string } }).data.sourceRef);
      await tools.invoke("learning_skip_record", {}, call);
    }
    expect(await tools.invoke("learning_next_evidence", {}, call)).toEqual({ kind: "exhausted" });
    await tools.close();

    // A later run is served the record this one left.
    const later = routine.bind({ runId: "run-2", isCurrent: () => true });
    expect(await later.invoke("learning_next_evidence", {}, call)).toMatchObject({
      data: { sourceRef: [...left][0] },
    });
    await later.invoke("learning_skip_record", {}, call);
    expect(await later.invoke("learning_next_evidence", {}, call)).toEqual({ kind: "empty" });
    await later.close();
  }
});

test("a refused write keeps its record current; a verified write settles it", async () => {
  const { db, add, workspace, tools } = setup();
  const ref = add(1);
  add(2);
  await writeSkill(workspace, "retry-playback", learnedSkill("Base."), "absent");
  await tools.invoke("learning_next_evidence", {}, call);

  const stale = await tools.invoke(
    "learning_write_skill",
    { name: "retry-playback", content: learnedSkill("Retry."), expected: "absent" },
    call,
  );
  expect(stale).toMatchObject({ kind: "refused", code: "conflict" });
  expect(
    await tools.invoke(
      "learning_write_skill",
      { name: "retry-playback", content: learnedSkill("Retry."), expected: "not-a-digest" },
      call,
    ),
  ).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({
    data: { sourceRef: ref },
  });

  const read = await tools.invoke("learning_read_skill", { name: "retry-playback" }, call);
  expect(read).toMatchObject({ kind: "untrusted", source: "learning", data: { learned: true } });
  expect(await tools.invoke("learning_list_skills", {}, call)).toMatchObject({
    kind: "untrusted",
    data: [{ name: "retry-playback", learned: true }],
  });
  const content = learnedSkill("Retry.");
  const written = await tools.invoke(
    "learning_write_skill",
    {
      name: "retry-playback",
      content,
      expected: (read as { data: { sha256: string } }).data.sha256,
    },
    call,
  );
  expect(written).toEqual({ kind: "written", name: "retry-playback", sha256: sha256(content) });
  expect(db.query("SELECT source_ref AS ref FROM reviewed").all()).toEqual([{ ref }]);
  expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({
    data: { sourceRef: "t3:run-2:completed:completed" },
  });
  expect(tools.counts()).toMatchObject({ served: 2, written: 1, refused: 2 });
  await tools.close();
});

test("overlapping dispositions settle the record once", async () => {
  const { db, add, workspace, tools } = setup();
  add(1);
  add(2);
  await tools.invoke("learning_next_evidence", {}, call);
  const args = { name: "retry-playback", content: learnedSkill("Retry."), expected: "absent" };
  // A queued next would make a new record current before the late disposition runs.
  const [write, next, skip, again] = await Promise.all([
    tools.invoke("learning_write_skill", args, call),
    tools.invoke("learning_next_evidence", {}, call),
    tools.invoke("learning_skip_record", {}, call),
    tools.invoke("learning_write_skill", args, call),
  ]);
  expect(write).toMatchObject({ kind: "written" });
  expect(next).toMatchObject({ data: { sourceRef: "t3:run-2:completed:completed" } });
  expect(skip).toMatchObject({ kind: "denied" });
  expect(again).toMatchObject({ kind: "denied" });
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 1 });
  expect((await readSkill(workspace, "retry-playback")).content).toBe(args.content);
  await tools.close();
});

test("a stale or closed binding is denied before any state is touched", async () => {
  let active = false;
  const { db, add, workspace, tools } = setup(() => active);
  add(1);
  const write = { name: "retry-playback", content: learnedSkill("Retry."), expected: "absent" };
  for (const [name, args] of [
    ["learning_next_evidence", {}],
    ["learning_skip_record", {}],
    ["learning_write_skill", write],
    ["learning_read_skill", { name: "retry-playback" }],
  ] as const)
    expect(await tools.invoke(name, args, call)).toMatchObject({ kind: "denied" });
  expect(existsSync(join(workspace, ".overseer-learning"))).toBe(false);
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 0 });

  active = true;
  const aborted = AbortSignal.abort();
  expect(
    await tools.invoke("learning_next_evidence", {}, { toolCallId: "call", signal: aborted }),
  ).toMatchObject({ kind: "denied" });
  await tools.invoke("learning_next_evidence", {}, call);
  await tools.close();
  expect(await tools.invoke("learning_skip_record", {}, call)).toMatchObject({ kind: "denied" });
  expect(tools.counts()).toMatchObject({ served: 1, skipped: 0 });
});

test("closing while a write waits for the lock leaves the skill and record unchanged", async () => {
  const { db, add, workspace, tools } = setup();
  const ref = add(1);
  await tools.invoke("learning_next_evidence", {}, call);
  // Another writer holds the workspace's skill-write lock.
  mkdirSync(join(workspace, ".overseer-learning"));
  const holder = new Database(join(workspace, ".overseer-learning/skill-writes.sqlite"));
  databases.push(holder);
  holder.exec("BEGIN IMMEDIATE");
  const waiting = tools.invoke(
    "learning_write_skill",
    { name: "retry-playback", content: learnedSkill("Retry."), expected: "absent" },
    call,
  );
  await Bun.sleep(60);
  const closing = tools.close();
  holder.exec("ROLLBACK");
  expect(await waiting).toMatchObject({ kind: "denied" });
  await closing;
  expect((await readSkill(workspace, "retry-playback")).sha256).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
});

test("a write that passed its lock check is acknowledged even if the run closes", async () => {
  let checks = 0;
  let lastCheck = Infinity;
  let closing: Promise<void> | undefined;
  const { db, add, workspace, tools } = setup(() => {
    // The daemon stops the run right after the check made under the write lock.
    if (++checks === lastCheck) closing = tools.close();
    return true;
  });
  const ref = add(1);
  await tools.invoke("learning_next_evidence", {}, call);
  lastCheck = checks + 2;
  const content = learnedSkill("Retry.");
  const written = await tools.invoke(
    "learning_write_skill",
    { name: "retry-playback", content, expected: "absent" },
    call,
  );
  expect(closing).toBeDefined();
  await closing;
  expect(written).toMatchObject({ kind: "written", sha256: sha256(content) });
  expect((await readSkill(workspace, "retry-playback")).content).toBe(content);
  expect(db.query("SELECT source_ref AS ref FROM reviewed").all()).toEqual([{ ref }]);
  expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({ kind: "denied" });
});

test("only an evidence read delivered to the model clears an earlier failed one", async () => {
  // Each liveness check takes the next step: true, false, or a throw like a busy ledger.
  const steps: (boolean | "throw")[] = [];
  const { add, tools } = setup(() => {
    const step = steps.shift() ?? true;
    if (step === "throw") throw new Error("database is locked");
    return step;
  });
  add(1);
  add(2);
  const next = () => tools.invoke("learning_next_evidence", {}, call);

  // A failed check before the read leaves the evidence unread.
  steps.push("throw");
  await expect(next()).rejects.toThrow("database is locked");
  expect(tools.unserved()).toBe(true);

  // A read the run can no longer deliver does not settle it.
  steps.push(true, false);
  expect(await next()).toEqual({ kind: "denied", reason: "The learning run is no longer active" });
  expect(tools.unserved()).toBe(true);

  // A delivered read does.
  expect(await next()).toMatchObject({ kind: "untrusted" });
  expect(tools.unserved()).toBe(false);
  expect(await tools.invoke("learning_skip_record", {}, call)).toEqual({ kind: "skipped" });

  // A failed check after the read leaves it unread again.
  steps.push(true, "throw");
  await expect(next()).rejects.toThrow("database is locked");
  expect(tools.unserved()).toBe(true);
  await tools.close();
});

const lesson = (index: number) => {
  const name = `lesson-${index}`;
  return {
    name,
    content: learnedSkill(`Step ${index}.`).replace("name: retry-playback", `name: ${name}`),
  };
};

test("nightly routine writes stop at five supported lessons, even with an oversized cap", async () => {
  expect(MAX_NIGHTLY_LESSONS).toBe(5);
  for (const maxWrites of [undefined, 99, Number.NaN]) {
    const { file, stateFile, add } = fixture();
    const workspace = project();
    for (let index = 1; index <= 7; index++) add(index);
    const tools = learningRoutineTools({ ledgerPath: file, statePath: stateFile, workspace }).bind({
      runId: `run-${String(maxWrites)}`,
      isCurrent: () => true,
      maxWrites,
    });
    for (let index = 1; index <= 5; index++) {
      expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({
        kind: "untrusted",
      });
      const { name, content } = lesson(index);
      expect(
        await tools.invoke("learning_write_skill", { name, content, expected: "absent" }, call),
      ).toMatchObject({ kind: "written", name });
    }
    expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({
      kind: "untrusted",
    });
    const refused = await tools.invoke(
      "learning_write_skill",
      { ...lesson(6), expected: "absent" },
      call,
    );
    expect(refused).toMatchObject({ kind: "refused", code: "limit" });
    expect(tools.counts()).toMatchObject({ served: 6, written: 5, refused: 1 });
    expect(dbReviewed(stateFile)).toBe(5);
    expect(await readSkill(workspace, "lesson-6")).toMatchObject({ sha256: null });
    await tools.close();
  }
});

test("an explicit smaller maxWrites is honored", async () => {
  const { file, stateFile, add } = fixture();
  const workspace = project();
  for (let index = 1; index <= 3; index++) add(index);
  const tools = learningRoutineTools({ ledgerPath: file, statePath: stateFile, workspace }).bind({
    runId: "run-small",
    isCurrent: () => true,
    maxWrites: 2,
  });
  for (let index = 1; index <= 2; index++) {
    await tools.invoke("learning_next_evidence", {}, call);
    expect(
      await tools.invoke("learning_write_skill", { ...lesson(index), expected: "absent" }, call),
    ).toMatchObject({ kind: "written" });
  }
  await tools.invoke("learning_next_evidence", {}, call);
  expect(
    await tools.invoke("learning_write_skill", { ...lesson(3), expected: "absent" }, call),
  ).toMatchObject({ kind: "refused", code: "limit" });
  await tools.close();
});

function dbReviewed(stateFile: string) {
  const db = new Database(stateFile, { readonly: true });
  try {
    return (db.query("SELECT COUNT(*) AS n FROM reviewed").get() as { n: number }).n;
  } finally {
    db.close();
  }
}
