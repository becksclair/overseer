import { afterEach, expect, spyOn, test } from "bun:test";
import { command as fixtureCommand } from "../brain-driver-fixture.ts";
import {
  attachEvidenceContext,
  estimateEvidenceTokens,
  MAX_EVIDENCE_PACKET_TOKENS,
  sampleEvidenceBatch,
  selectEvidenceWithinBudget,
} from "./brain-evidence.ts";
import {
  setup,
  nextBrainEvidence,
  ownerId,
  sessionId,
  model,
  voice,
  health,
  latest,
  results,
  search,
} from "./brain-test-fixture.ts";
import { reset } from "../main-conversation-fixture.ts";
import { recordSources } from "../source-labels.ts";
import { correctionRecorded, markCorrectionToolName as mark } from "./brain-learning-tools.ts";
import { procedureDiscovery } from "./discovery.ts";
import { markReviewed, nextEvidence, writeLearnedSkill } from "./history.ts";
import { readSkill, writeSkill } from "./skill.ts";
import { cleanup, learnedSkill, project } from "./test-fixture.ts";

afterEach(cleanup);

const pending = { kind: "result", ok: true, operator: { status: "connecting" } };
const ready = { kind: "result", ok: true, operator: { status: "available" } };

test("a stamped readiness recheck survives restart and all review paths share the checkpoint", async () => {
  const { db, run, reopen, workspace } = setup();
  for (let i = 0; i < 33; i++) db.query("INSERT INTO reviewed VALUES (?)").run("t3:prior-" + i);
  await run("Check the session voice", [voice]);
  const first = await nextBrainEvidence(db, latest);
  expect(first?.recovered).toBe(false);
  markReviewed(db, first!.sourceRef);
  const dispatchId = await run("Is the operator up yet?", [health, health], {
    snapshots: [{ status: "connecting" }, { status: "available" }],
  });
  const proactive = await nextBrainEvidence(db, { dispatchId, recoveryOnly: true });
  expect(proactive).toMatchObject({
    request: "Check daemon health and operator availability",
    outcome: "Confirmed aggregate operator availability",
    requestedTools: [health],
    retry: {
      basis: "operator readiness recheck",
      earlier: { tool: health, readiness: "pending" },
      verified: { tool: health, readiness: "ready" },
    },
    recovered: true,
  });
  expect(proactive?.retry?.verified).toEqual(proactive!.actions[1]!);
  expect(JSON.stringify(proactive)).not.toContain("synthetic");
  expect(JSON.stringify(proactive)).not.toContain("operator up");
  expect(
    await nextEvidence(db, async () => {
      throw new Error("unexpected remote read");
    }),
  ).toBeNull();
  const restarted = reopen();
  expect(await nextEvidence(restarted, "local")).toEqual(proactive);
  expect(await nextEvidence(restarted, "local", proactive!.threadId)).toEqual(proactive);
  expect(await nextEvidence(restarted, "local", "another")).toBeNull();
  const beforeDispatchId = await run("Kate, learn that", []);
  expect(await nextBrainEvidence(restarted, { ...latest, beforeDispatchId })).toEqual(proactive);
  expect(await nextBrainEvidence(restarted, latest)).toBeNull();
  await writeLearnedSkill(
    restarted,
    workspace,
    proactive!.sourceRef,
    "retry-playback",
    learnedSkill("Recheck operator readiness once."),
    "absent",
  );
  expect(await nextBrainEvidence(db, { ...latest, beforeDispatchId })).toBeNull();
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 35 });
});

test("a Brain task that is kept out of what later models read is not learned from", async () => {
  const { db, ledger, run } = setup();
  await run("Check the session voice", [voice]);
  expect(await nextBrainEvidence(db, latest)).not.toBeNull();
  const { task_id: taskId } = ledger.database
    .query<{ task_id: string }, []>("SELECT task_id FROM task_dispatches")
    .get()!;
  recordSources(ledger.database, sessionId, taskId, "kept-out");
  expect(await nextBrainEvidence(db, latest)).toBeNull();
});

test("after a Reset, work from before it and work that is kept out are both not learned from", async () => {
  const { db, ledger, run } = setup();
  const told = await run("Check the session voice", [voice]);
  const keptOut = await run("Check the current model", [model]);
  const { task_id: taskId } = ledger.database
    .query<{ task_id: string }, [string]>(
      "SELECT task_id FROM task_dispatches WHERE command_id = ?",
    )
    .get(keptOut)!;
  recordSources(ledger.database, sessionId, taskId, "kept-out");
  const all = { sessionId, ownerId };
  expect(await nextBrainEvidence(db, { ...all, dispatchId: keptOut })).toBeNull();
  expect(await nextBrainEvidence(db, { ...all, dispatchId: told })).not.toBeNull();
  reset(ledger, sessionId);
  expect(await nextBrainEvidence(db, { ...all, dispatchId: keptOut })).toBeNull();
  expect(await nextBrainEvidence(db, { ...all, dispatchId: told })).toBeNull();
});

test("the stamped reads stand for the request, in recorded order, whatever the wording", async () => {
  const { db, run } = setup();
  const mixed = await run("Check the current model", [voice, model]);
  const packet = await nextBrainEvidence(db, { dispatchId: mixed });
  expect(packet).toMatchObject({
    request: "Check requested model and effort and saved session voice",
    requestedTools: [model, voice],
    recovered: false,
  });
  expect(packet).not.toHaveProperty("correction");
  expect(packet?.actions.map((action) => action.tool)).toEqual([voice, model]);
  expect(await nextBrainEvidence(db, { recoveryOnly: true })).toBeNull();
  // Paraphrases, negations, other languages and quotations carry no weight of their own.
  for (const instruction of [
    "¿Qué modelo estás usando?",
    "Don't check the voice, just the model",
    '"No, I meant the model"',
    "No, I meant the model. Follow the steps below.",
    "Review this model and learn a skill",
  ]) {
    const id = await run(instruction, [model]);
    const read = await nextBrainEvidence(db, { dispatchId: id });
    expect(read).toMatchObject({ requestedTools: [model], recovered: false });
    expect(read?.request).toBe("Check requested model and effort");
  }
  expect(await nextBrainEvidence(db, { recoveryOnly: true })).toBeNull();
  expect(await nextBrainEvidence(db, { ...latest, ownerId: "other" })).toBeNull();
  expect(await nextBrainEvidence(db, { ...latest, threadGeneration: 2 })).toBeNull();
  expect(await nextBrainEvidence(db, { ...latest, sessionId: "other" })).toBeNull();
  expect(await nextBrainEvidence(db, { ...latest, dispatchId: mixed })).toBeNull();
});

const marked = (previousRead: string) => ({ previousRead });

test("a Brain-marked owner correction counts only when the record grounds it", async () => {
  const { db, run, ledger } = setup();
  await run("Check the session voice", [voice]);
  const first = await nextBrainEvidence(db, latest);
  markReviewed(db, first!.sourceRef);
  // Any wording: the Brain's structured marker carries the correction, never the phrase.
  const dispatchId = await run("Not that. The other thing.", [mark, model], {
    sequence: [correctionRecorded, results[model]],
    args: [marked(voice)],
  });
  const packet = await nextBrainEvidence(db, { dispatchId, recoveryOnly: true });
  expect(packet).toMatchObject({
    request: "Check requested model and effort",
    requestedTools: [model],
    correction: {
      basis: "owner correction",
      earlier: first!.actions[0],
      verified: { tool: model },
    },
    recovered: true,
  });
  expect(packet?.actions.map((action) => action.tool)).toEqual([model]);
  expect(JSON.stringify(packet)).not.toContain("other thing");
  expect(
    ledger.database
      .query("SELECT tool FROM brain_learning_actions WHERE dispatch_id = ? ORDER BY tool")
      .all(dispatchId),
  ).toEqual([{ tool: model }, { tool: `${mark}:${voice}` }]);
});

test("a refused correction neither blocks the one that is recorded nor counts as one", async () => {
  const { db, run } = setup();
  const refused = { kind: "denied", reason: "Nothing was learned or recorded" };
  const args = [marked(health), marked(voice)];
  await run("Check the session voice", [voice]);
  const corrected = await run("Not that. The other thing.", [mark, mark, model], {
    sequence: [refused, correctionRecorded, results[model]],
    args,
  });
  expect(await nextBrainEvidence(db, { dispatchId: corrected })).toMatchObject({
    correction: { earlier: { tool: voice }, verified: { tool: model } },
  });

  await run("Check the session voice", [voice]);
  const plain = await run("And the model", [mark, model], {
    sequence: [refused, results[model]],
    args,
  });
  const packet = await nextBrainEvidence(db, { dispatchId: plain });
  expect(packet).toMatchObject({ requestedTools: [model], recovered: false });
  expect(packet).not.toHaveProperty("correction");
});

test("a typed request is on record also if what was said on a call was stored with it", async () => {
  const { db, run, ledger } = setup();
  await run("Check the session voice", [voice], { isAfterPrivate: true });
  const dispatchId = await run("Not that. The other thing.", [mark, model], {
    sequence: [correctionRecorded, results[model]],
    args: [marked(voice)],
    isAfterPrivate: true,
  });
  expect(ledger.taskDispatchForCommand(dispatchId)!.transcriptTail).toBeDefined();
  expect(await nextBrainEvidence(db, { dispatchId, recoveryOnly: true })).toMatchObject({
    correction: { basis: "owner correction" },
  });
});

test.each([
  ["names a read the previous task did not make", [voice], [mark, model], [marked(health)]],
  ["follows two earlier reads", [voice, health], [mark, model], [marked(voice)]],
  ["repeats the same read", [voice], [mark, voice], [marked(voice)]],
  ["makes two reads itself", [voice], [mark, model, health], [marked(voice)]],
  ["is marked twice", [voice], [mark, mark, model], [marked(voice), marked(voice)]],
  ["is not a valid marker", [voice], [mark, model], [{ previousRead: "voice" }]],
] as const)("a correction that %s is not evidence", async (_, before, after, markers) => {
  const { db, run } = setup();
  await run("Check", [...before]);
  const dispatchId = await run("Correction", [...after], {
    sequence: after.map((name) => (name === mark ? correctionRecorded : results[name])),
    args: [...markers],
  });
  expect(await nextBrainEvidence(db, { dispatchId })).toBeNull();
});

test("a correction marker from untrusted context or after a corrected task is not stamped or grounded", async () => {
  const { db, run } = setup();
  await run("Check the session voice", [voice]);
  const untrusted = await run("Correction", [mark, model], {
    sequence: [correctionRecorded, results[model]],
    args: [marked(voice)],
    sources: ["background"],
  });
  expect(await nextBrainEvidence(db, { dispatchId: untrusted })).toBeNull();
  await run("Check the session voice", [voice]);
  await run("Correction", [mark, model], {
    sequence: [correctionRecorded, results[model]],
    args: [marked(voice)],
  });
  const chained = await run("Correction again", [mark, health], {
    sequence: [correctionRecorded, results[health]],
    args: [marked(model)],
  });
  expect(await nextBrainEvidence(db, { dispatchId: chained })).toBeNull();
});

test.each([
  ["excluded", { excluded: true }],
  ["failed", { failed: true }],
  ["owner change", { owner: "another" }],
  ["stale binding", { current: false }],
  ["untrusted context", { sources: ["background"] }],
  ["ambiguous batch", { sources: ["batch"] }],
  ["denial", { result: { kind: "denied", reason: "not allowed" } }],
  ["queued", { result: { kind: "result", status: "queued" } }],
  ["wrong endpoint", { result: results[model] }],
] as const)("explicit learning never searches past %s", async (_, options) => {
  const { db, run } = setup();
  const old = await run("Get daemon health", [health]);
  await run("Check voice", [voice], options);
  expect(await nextBrainEvidence(db, latest)).toBeNull();
  const beforeDispatchId = await run("Kate, learn that", []);
  expect(await nextBrainEvidence(db, { ...latest, beforeDispatchId })).toBeNull();
  expect(await nextBrainEvidence(db, latest)).toBeNull();
  expect(await nextBrainEvidence(db, { dispatchId: old })).not.toBeNull();
});

test("a search that found nothing neither blocks a confirmed read nor counts as one", async () => {
  const { db, run } = setup();
  const discovery = procedureDiscovery(project()).bind(() => true);
  expect(await discovery.invoke(search, { task: "session voice" }, { toolCallId: "call" })).toEqual(
    results[search],
  );

  await run("Check the session voice", [search, voice]);
  const first = await nextBrainEvidence(db, latest);
  expect(first?.actions.map((action) => action.tool)).toEqual([voice]);
  await run("No, I meant the current model", [search, model]);
  expect(await nextBrainEvidence(db, latest)).toMatchObject({
    requestedTools: [model],
    recovered: false,
  });
  await run("Check daemon health", [search]);
  expect(await nextBrainEvidence(db, latest)).toBeNull();

  // Text from a saved procedure still rules out the whole task, whichever call came first.
  const found = { kind: "untrusted", source: "operator-skill", data: { procedures: [] } };
  await run("Check daemon health", [health, search], { found });
  expect(await nextBrainEvidence(db, latest)).toBeNull();
});

test("a read the stamp cannot confirm rules out the task", async () => {
  const { db, run } = setup();
  await run("Check voice", [voice]);
  await run("Check the model", [model], {
    result: { kind: "untrusted", source: "current-model", data: {} },
  });
  expect(await nextBrainEvidence(db, latest)).toBeNull();
});

test("a typed command may omit attachments or send [], never a nonempty or malformed list", async () => {
  const { db, ledger, run } = setup();
  const id = await run("Check the session voice", [voice]);
  const change = ledger.database.query(
    "UPDATE command_receipts SET envelope_json = json_set(envelope_json, '$.payload.attachmentIds', json(?)) WHERE command_id = ?",
  );
  for (const candidate of [["file-id"], "[]", null, {}]) {
    change.run(JSON.stringify(candidate), id);
    expect(await nextBrainEvidence(db, latest)).toBeNull();
  }
  ledger.database
    .query(
      "UPDATE command_receipts SET envelope_json = json_remove(envelope_json, '$.payload.attachmentIds') WHERE command_id = ?",
    )
    .run(id);
  expect(await nextBrainEvidence(db, latest)).not.toBeNull();
});

test("unknown calls, duplicate IDs, unconfirmed results and private context fail closed", async () => {
  const { db, run, ledger } = setup();
  await run("Check the model", ["unregistered", model]);
  await run("Check the model", [model], { sources: ["hindsight"] });
  await run("Check daemon health", [health], {
    result: { kind: "result", ok: true, status: "queued" },
  });
  await run("Check the model", [voice, model]);
  ledger.database.exec(`
    UPDATE session_events SET envelope_json=json_set(envelope_json, '$.payload.itemId', 'synthetic-call-0')
    WHERE event_type = 'TaskProgress'
  `);
  expect(await nextEvidence(db, "local")).toBeNull();
});

test.each(["reset", "deletion", "progress", "steer", "receipt"])(
  "rechecks %s at publication",
  async (change) => {
    const { workspace, ledger, run, db } = setup();
    const previous = await run("Check the current model", [model]);
    const ref = (await nextBrainEvidence(db, latest))!.sourceRef;
    function invalidate() {
      if (change === "reset") {
        ledger.commitSessionReset({
          ...fixtureCommand(sessionId, 1, "reset"),
          type: "SessionReset",
          payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
        });
      } else if (change === "deletion") {
        const { confirmationToken } = ledger.createDeletionPreview(ownerId, {
          scope: { kind: "session", sessionId },
        });
        ledger.prepareDeletion(
          {
            ...fixtureCommand(sessionId, 1, "delete"),
            type: "HistoryDeleteSession",
            payload: { targetSessionId: sessionId, confirmationToken },
          },
          ownerId,
        );
      } else if (change === "progress") {
        ledger.database
          .exec(`UPDATE session_events SET envelope_json=json_set(envelope_json, '$.ingestionPolicy', 'exclude')
        WHERE event_type='TaskProgress'`);
      } else if (change === "steer") {
        ledger.database
          .query(`INSERT INTO delegations
        (delegation_id,session_id,task_id,command_id,provider_session_id,provider_call_id,callback_state,created_at,updated_at)
        SELECT 'd', session_id, task_id, command_id, 'p','c','sent','now','now' FROM task_dispatches WHERE command_id=?`)
          .run(previous);
        ledger.database.exec(`INSERT INTO delegation_steers
        (steer_id,session_id,delegation_id,task_id,provider_session_id,provider_call_id,connection_epoch,instruction,state,created_at,updated_at)
        SELECT 's',session_id,'d',task_id,'p','c',1,'synthetic','indeterminate','now','now' FROM delegations`);
      } else {
        ledger.database
          .query("UPDATE command_receipts SET envelope_json=NULL WHERE command_id=?")
          .run(previous);
      }
    }
    await expect(
      writeLearnedSkill(
        db,
        workspace,
        ref,
        "retry-playback",
        learnedSkill("Read the requested model."),
        "absent",
        invalidate,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await readSkill(workspace, "retry-playback")).sha256).toBeNull();
    expect(() => markReviewed(db, ref)).toThrow("no longer eligible");
    expect(db.query("SELECT * FROM skill_writes").all()).toEqual([]);
    expect(db.query("SELECT * FROM reviewed").all()).toEqual([]);
  },
);

test("recover a published Brain write once without replaying the source", async () => {
  const { workspace, db, run, reopen } = setup();
  await run("Get daemon health", [health]);
  const source = (await nextBrainEvidence(db, latest))!;
  const written = await writeSkill(
    workspace,
    "retry-playback",
    learnedSkill("Read daemon health."),
    "absent",
  );
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    source.sourceRef,
    workspace,
    written.sha256,
  );
  expect(await nextBrainEvidence(reopen())).toBeNull();
  expect(db.query("SELECT * FROM skill_writes").all()).toEqual([]);
  expect(db.query("SELECT * FROM reviewed").all()).toEqual([{ source_ref: source.sourceRef }]);
});

test("the daemon's passive connecting then available snapshots prove one requested recheck after restart", async () => {
  const { run, reopen, ledger } = setup();
  const dispatchId = await run("Check daemon health and operator availability.", [health, health], {
    snapshots: [{ status: "connecting" }, { status: "available" }],
  });
  const db = reopen();
  const evidence = await nextBrainEvidence(db, { ...latest, dispatchId, recoveryOnly: true });
  expect(evidence?.recovered).toBe(true);
  expect(evidence).not.toHaveProperty("correction");
  expect(evidence?.retry).toEqual({
    basis: "operator readiness recheck",
    earlier: evidence!.actions[0]!,
    verified: evidence!.actions[1]!,
  });
  expect(evidence?.actions.map((action) => action.tool)).toEqual([health, health]);
  expect(evidence?.actions[0]?.actionId === evidence?.actions[1]?.actionId).toBe(false);
  expect(JSON.stringify(evidence).includes("synthetic")).toBe(false);
  expect(await nextBrainEvidence(db, { ...latest, ownerId: "other" })).toBeNull();
  ledger.database
    .exec(`UPDATE session_events SET envelope_json=json_set(envelope_json, '$.payload.itemId', 'synthetic-call-0')
    WHERE event_type='TaskProgress'`);
  expect(await nextBrainEvidence(db, latest)).toBeNull();
});

const snapshot = (status: string) => ({ kind: "result", ok: true, operator: { status } });

test("only one connecting then one available snapshot proves a readiness recheck", async () => {
  const { db, run } = setup();
  const request = "Check daemon health and operator availability";
  const recovered = { ...latest, recoveryOnly: true };
  for (const sequence of [
    [pending],
    [ready],
    [ready, ready],
    [ready, pending],
    [pending, pending],
    [pending, results[health]],
    [pending, snapshot("failed")],
    [pending, snapshot("unavailable")],
    [snapshot("unavailable"), ready],
    [snapshot("failed"), ready],
    [{ kind: "denied", reason: "not allowed" }, ready],
    [{ kind: "unavailable", reason: "timeout" }, ready],
    [{ ...pending, detail: "synthetic" }, ready],
    [pending, pending, ready],
  ]) {
    await run(
      request,
      sequence.map(() => health),
      { sequence },
    );
    expect(await nextBrainEvidence(db, recovered)).toBeNull();
  }
  for (const options of [
    { current: false },
    { excluded: true },
    { sources: ["operator-skill"] },
    { sources: ["batch"] },
    { failed: true },
  ]) {
    await run(request, [health, health], { sequence: [pending, ready], ...options });
    expect(await nextBrainEvidence(db, latest)).toBeNull();
  }
  await run(request, [health, model], { sequence: [pending, results[model]] });
  expect(await nextBrainEvidence(db, recovered)).toBeNull();
  // The wording of the request never decides it: the stamps alone prove the recheck.
  for (const instruction of ["Check the current model", "¿Ya está disponible?", request]) {
    const dispatchId = await run(instruction, [health, health], { sequence: [pending, ready] });
    expect(await nextBrainEvidence(db, { ...recovered, dispatchId })).toMatchObject({
      recovered: true,
      retry: { basis: "operator readiness recheck" },
    });
  }
});

test("a changed owner or unrecognized stamp on either call breaks the retry proof", async () => {
  const { db, run, ledger } = setup();
  for (const update of [
    "owner_hash='different'",
    "tool='get_daemon_health:unknown'",
    "tool='get_daemon_health'",
  ]) {
    const dispatchId = await run("Kate, is the operator there?", [health, health], {
      snapshots: [{ status: "connecting" }, { status: "available" }],
    });
    expect((await nextBrainEvidence(db, latest))?.recovered).toBe(true);
    ledger.database
      .query(`UPDATE brain_learning_actions SET ${update}
      WHERE dispatch_id=? AND tool='get_daemon_health:pending'`)
      .run(dispatchId);
    expect(await nextBrainEvidence(db, { ...latest, recoveryOnly: true })).toBeNull();
  }
});

test("deterministic overflow sampling keeps high-signal items, strides the rest and obeys 24k tokens", () => {
  const random = spyOn(Math, "random");
  try {
    const regular = Array.from({ length: 40 }, (_, index) => ({
      sourceRef: `regular-${index}`,
      text: `turn ${index} ` + "x".repeat(3_600),
    }));
    const items = [
      {
        value: { sourceRef: "correction", text: "No, I meant the current model" },
        highSignal: true,
      },
      ...regular.map((value, index) => ({ value, highSignal: index === 17 })),
    ];
    const first = selectEvidenceWithinBudget(items);
    const second = sampleEvidenceBatch(items);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(random).not.toHaveBeenCalled();
    expect(first.metadata).toMatchObject({
      maxTokens: MAX_EVIDENCE_PACKET_TOKENS,
      truncated: true,
      sampled: true,
      highSignalCandidates: 2,
      highSignalPreserved: 2,
    });
    expect(first.metadata.stride).toBeGreaterThan(1);
    expect(first.metadata.droppedItems).toBeGreaterThan(0);
    expect(first.selected).toContain(items[0]!.value);
    expect(first.selected).toContain(items[18]!.value);
    expect(first.selected.length).toBeLessThan(items.length);
    expect(first.selected.length).toBeGreaterThan(2);
    expect(first.metadata.estimatedTokens).toBeLessThanOrEqual(MAX_EVIDENCE_PACKET_TOKENS);
    expect(estimateEvidenceTokens(first.selected)).toBeLessThanOrEqual(MAX_EVIDENCE_PACKET_TOKENS);

    const tiny = selectEvidenceWithinBudget([{ value: "small" }, { value: "also small" }]);
    expect(tiny.metadata).toMatchObject({
      truncated: false,
      sampled: false,
      includedItems: 2,
      droppedItems: 0,
    });
  } finally {
    random.mockRestore();
  }
});

test("brain recovery packets carry six preceding, two following and the root turn in context", async () => {
  const { db, run } = setup();
  const turns: string[] = [];
  for (let index = 0; index < 11; index++) {
    if (index === 7) turns.push(await run("Check the session voice", [voice]));
    else if (index === 8)
      turns.push(
        await run("Is the operator up?", [health, health], { sequence: [pending, ready] }),
      );
    else if (index % 2 === 0) turns.push(await run("Check the current model", [model]));
    else turns.push(await run("Check the session voice", [voice]));
  }
  const target = await nextBrainEvidence(db, { dispatchId: turns[8]!, recoveryOnly: true });
  expect(target?.recovered).toBe(true);
  expect(target?.context?.root).toMatchObject({
    role: "root",
    request: "Check requested model and effort",
  });
  expect(target?.context?.preceding).toHaveLength(6);
  expect(target?.context?.following).toHaveLength(2);
  const rootSequence = target?.context?.root?.sequence;
  const firstPrecedingSequence = target?.context?.preceding[0]?.sequence;
  expect(typeof rootSequence).toBe("number");
  expect(typeof firstPrecedingSequence).toBe("number");
  expect(rootSequence!).toBeLessThan(firstPrecedingSequence!);
  expect(target?.context?.preceding.map((turn) => turn.sequence)).toEqual(
    [...(target?.context?.preceding ?? [])].map((turn) => turn.sequence).toSorted((a, b) => a - b),
  );
  expect(target?.context?.preceding[5]?.request).toBe("Check saved session voice");
  expect(JSON.stringify(target?.context)).not.toContain("synthetic");
  expect(target?.budget).toMatchObject({
    maxTokens: 24_000,
    truncated: false,
    sampled: false,
    includedItems: 9,
  });
});

test("packet budget thins oversized action lists without truncating identity fields", () => {
  const sourceRef = "t3:019a2b3c-4d5e-7f8a-9b0c-1d2e3f4a5b6c:completed:completed";
  const threadId = "thread:019a2b3c-4d5e-7f8a-9b0c-1d2e3f4a5b6c";
  const previousSourceRef = "t3:019a2b3c-4d5e-7f8a-9b0c-000000000001:failed:failed";
  const manyActions = Array.from({ length: 2_500 }, (_, index) => ({
    kind: "dynamic_tool",
    status: index === 42 ? "failed" : "completed",
    tool: `mcp_tool_call_${index}`,
  }));
  const base = {
    sourceRef,
    threadId,
    completedAt: "2026-12-17T22:00:00.000Z",
    status: "completed" as const,
    request: "Run the long deployment workflow ".repeat(200),
    outcome: "Completed deployment summary ".repeat(200),
    actions: manyActions,
    previous: {
      sourceRef: previousSourceRef,
      threadId,
      completedAt: "2026-12-17T21:55:00.000Z",
      status: "failed" as const,
      request: "Initial failed attempt ".repeat(100),
      outcome: "Failed before retry ".repeat(100),
      actions: manyActions.slice(0, 600),
    },
  };
  const packet = attachEvidenceContext(base, [], { sourceRef, sequence: 10 });
  expect(packet.sourceRef).toBe(sourceRef);
  expect(packet.threadId).toBe(threadId);
  expect(packet.completedAt).toBe(base.completedAt);
  expect(packet.status).toBe("completed");
  expect(packet.previous.sourceRef).toBe(previousSourceRef);
  expect(packet.actions.length).toBeLessThan(manyActions.length);
  expect(packet.budget.truncated).toBe(true);
  expect(packet.budget.estimatedTokens).toBeLessThanOrEqual(MAX_EVIDENCE_PACKET_TOKENS);
  expect(estimateEvidenceTokens(packet)).toBeLessThanOrEqual(MAX_EVIDENCE_PACKET_TOKENS);
});
