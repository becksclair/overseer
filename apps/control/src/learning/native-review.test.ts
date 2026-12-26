import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { command } from "../brain-driver-fixture.ts";
import {
  health,
  model,
  nextBrainEvidence,
  ownerId,
  results,
  sessionId,
  setup,
  voice,
} from "./brain-test-fixture.ts";
import {
  bindBrainLearningTools,
  learnFromPreviousToolName as learnTool,
  markCorrectionToolName as markTool,
} from "./brain-learning-tools.ts";
import { procedureDiscovery } from "./discovery.ts";
import { acknowledge } from "./history.ts";
import { archiveSkill, listSkillRevisions, rollbackSkill } from "./maintenance.ts";
import {
  type BrainReviewResult,
  type BrainReviewTrigger,
  canCorrect,
  type EvidenceTriage,
  reviewBrainTask,
  runTriage,
  TRIAGE_DEADLINE_MS,
} from "./native-review.ts";
import { listSkills, readSkill, withWriteLock, writeSkill } from "./skill.ts";
import { cleanup } from "./test-fixture.ts";

afterEach(cleanup);

const current = () => true;
const scope = { sessionId, ownerId, threadGeneration: 1 };
const explicit = { kind: "explicit", ...scope } as const;
const scheduled = { kind: "scheduled" } as const;
const proactive = (dispatchId: string) => ({ kind: "proactive", ...scope, dispatchId }) as const;
const modelSkill = "check-current-model";

const learned = (name: string, description: string) => `---
name: ${name}
description: ${description}
metadata:
  author: kate-learning
---

Retain this unrelated step.
`;

const reviewed = (status: BrainReviewResult["status"]) => ({
  learn: async () => status,
  isCorrectable: async () => false,
});

test("the learning tools act once per dispatch, only for the owner's own request", async () => {
  let live = true;
  const reviews: string[] = [];
  const tools = bindBrainLearningTools(() => live, {
    learn: async () => {
      reviews.push("review");
      return "saved";
    },
    isCorrectable: async (read) => read === voice,
  });
  const owner = { toolCallId: "call" };
  expect(tools.tools.map((tool) => tool.name)).toEqual([learnTool, markTool]);
  for (const more of [
    { untrustedSources: ["background"] },
    { untrustedSources: ["operator-skill"] },
    { untrustedSources: ["transcript"] },
    { sources: "kept-out" as const },
  ])
    for (const name of [learnTool, markTool])
      expect(await tools.invoke(name, { previousRead: voice }, { ...owner, ...more })).toEqual({
        kind: "denied",
        reason: expect.stringContaining("Nothing was learned or recorded"),
      });
  expect(await tools.invoke(learnTool, { extra: 1 }, owner)).toMatchObject({ kind: "denied" });
  expect(await tools.invoke(learnTool, {}, owner)).toEqual({ kind: "result", status: "saved" });
  expect(await tools.invoke(learnTool, {}, owner)).toMatchObject({ kind: "denied" });
  expect(reviews).toEqual(["review"]);
  for (const previousRead of ["voice", "get_session_voice_extra", undefined])
    expect(await tools.invoke(markTool, { previousRead }, owner)).toMatchObject({
      kind: "denied",
    });
  // One that was refused is not the one that counts.
  expect(await tools.invoke(markTool, { previousRead: model }, owner)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Nothing was learned or recorded"),
  });
  expect(await tools.invoke(markTool, { previousRead: voice }, owner)).toEqual({
    kind: "result",
    status: "correction-recorded",
  });
  for (const previousRead of [voice, model])
    expect(await tools.invoke(markTool, { previousRead }, owner)).toMatchObject({
      kind: "denied",
    });
  const others = bindBrainLearningTools(() => live, reviewed("saved"));
  expect(await others.invoke(markTool, { previousRead: model }, owner)).toEqual({
    kind: "denied",
    reason: expect.stringContaining("Nothing was learned or recorded"),
  });
  live = false;
  const stale = bindBrainLearningTools(() => live, reviewed("saved"));
  expect(await stale.invoke(learnTool, {}, owner)).toMatchObject({ kind: "denied" });
  live = true;
  const failed = bindBrainLearningTools(() => live, reviewed("invalidated"));
  expect(await failed.invoke(learnTool, {}, owner)).toMatchObject({ kind: "unavailable" });
});

test("the admitted learn command can select its predecessor before the command completes", async () => {
  const { paths, run } = setup();
  await run("Check the session voice", [voice]);
  const beforeDispatchId = await run("KATE, learn that!", [], { acceptedOnly: true });
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "no-eligible" });
  expect(await reviewBrainTask(paths, { ...explicit, beforeDispatchId }, current)).toEqual({
    status: "saved",
  });
});

const recheck = () => ({
  snapshots: [{ status: "connecting" as const }, { status: "available" as const }],
});

test("explicit and proactive reviews improve one discoverable procedure and share one receipt per source", async () => {
  const { workspace, paths, db, run } = setup();
  const name = "check-daemon-health";
  const original = await run("Check daemon health", [health]);
  expect(await reviewBrainTask(paths, proactive(original), current)).toEqual({
    status: "no-eligible",
  });
  const beforeDispatchId = await run("Kate, learn that", []);
  const request = { ...explicit, beforeDispatchId };
  expect(await reviewBrainTask(paths, request, current)).toEqual({ status: "saved" });
  expect(await reviewBrainTask(paths, request, current)).toEqual({ status: "unchanged" });
  const initial = await readSkill(workspace, name);
  expect(initial.learned).toBe(true);
  expect(initial.content).toContain(health);
  expect(initial.content).not.toContain("voice");
  expect(initial.content).not.toContain("synthetic");

  const recovered = await run("Is the operator up yet?", [health, health], recheck());
  expect(await reviewBrainTask(paths, proactive(recovered), current)).toEqual({
    status: "updated",
  });
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "unchanged" });
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "no-eligible" });
  const updated = await readSkill(workspace, name);
  expect(updated.content?.startsWith(initial.content!)).toBe(true);
  expect(updated.content).toContain("at most once");
  expect(updated.content).not.toContain("operator up");
  expect(updated.content).not.toContain("synthetic");

  const again = await run("¿Ya responde el operador?", [health, health], recheck());
  expect(await reviewBrainTask(paths, proactive(again), current)).toEqual({ status: "unchanged" });
  expect(await listSkills(workspace)).toHaveLength(1);
  expect(await listSkillRevisions(workspace, name)).toHaveLength(2);
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 3 });

  const fresh = procedureDiscovery(workspace).bind(current);
  expect(
    await fresh.invoke("find_procedures", { task: "daemon health" }, { toolCallId: "lookup" }),
  ).toMatchObject({
    kind: "untrusted",
    data: {
      procedures: [{ name, description: "Check daemon health." }],
    },
  });
  const result = await fresh.invoke("read_procedure", { name }, { toolCallId: "read" });
  expect(result).toMatchObject({ kind: "untrusted", data: { name } });
  expect(JSON.stringify(result)).toContain(health);
  expect(JSON.stringify(result)).not.toContain("kate-learning");
  await rollbackSkill(workspace, name, { expected: updated.sha256! });
  expect((await readSkill(workspace, name)).content).toBe(initial.content);
});

test("scheduled review passes over routine reads and learns requested steps in observed order", async () => {
  const { paths, workspace, run } = setup();
  await run("Check daemon health", [health]);
  await run("Check model and then daemon health", [model, health]);
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "saved" });
  const [skill] = await listSkills(workspace);
  const { content } = await readSkill(workspace, skill!.name);
  expect(content!.indexOf(model)).toBeGreaterThan(0);
  expect(content!.indexOf(health)).toBeGreaterThan(content!.indexOf(model));
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "no-eligible" });
});

test("a routine read the scheduled review passed over can still be learned on request", async () => {
  const { paths, workspace, db, run } = setup();
  await run("Check daemon health", [health]);
  await run("Check the session voice", [voice]);
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "no-eligible" });
  expect(db.query("SELECT * FROM reviewed").all()).toEqual([]);
  const beforeDispatchId = await run("Kate, learn that", []);
  const request = { ...explicit, beforeDispatchId };
  expect(await reviewBrainTask(paths, request, current)).toEqual({ status: "saved" });
  expect((await listSkills(workspace)).map(({ name }) => name)).toEqual(["check-session-voice"]);
  expect(db.query("SELECT * FROM reviewed").all()).toHaveLength(1);
});

test("scheduled review patches the learned procedure naming exactly those tools and preserves unrelated bytes", async () => {
  const { paths, workspace, run } = setup();
  const withBody = (name: string, description: string, body: string) =>
    learned(name, description).replace("Retain this unrelated step.", body);
  const alias = "inspect-operator";
  const old = withBody(alias, "Look at how the daemon is doing.", "Call `get_daemon_health`.");
  const broader = withBody(
    "inspect-session",
    "Look at the daemon and the session.",
    "Call `get_daemon_health` and `get_session_voice`.",
  );
  // Prose that describes the same check names no tool, so it is neither matched nor changed.
  const prose = learned("daemon-notes", "Check daemon health and operator availability.");
  await writeSkill(workspace, alias, old, "absent");
  await writeSkill(workspace, "inspect-session", broader, "absent");
  await writeSkill(workspace, "daemon-notes", prose, "absent");
  await run("Is the operator up?", [health, health], recheck());
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "updated" });
  const edited = await readSkill(workspace, alias);
  expect(edited.content!.startsWith(old)).toBe(true);
  expect(edited.content).toContain("at most once");
  expect((await readSkill(workspace, "inspect-session")).content).toBe(broader);
  expect((await readSkill(workspace, "daemon-notes")).content).toBe(prose);
  expect(await listSkills(workspace)).toHaveLength(3);
});

test.each(["hidden", "unrelated", "ambiguous"])(
  "skips %s matches without creating a duplicate",
  async (reason) => {
    const { paths, run, workspace } = setup();
    const names = reason === "ambiguous" ? ["read-model", "report-model"] : [modelSkill];
    const texts = new Map<string, string>();
    for (const name of names) {
      const text = learned(name, "Check the current model.").replace(
        "Retain this unrelated step.",
        reason === "ambiguous" ? "Call `get_current_model`." : "Retain this unrelated step.",
      );
      texts.set(name, text);
      await writeSkill(
        workspace,
        name,
        reason === "hidden"
          ? text.replace("metadata:", '"disable-model-invocation": true\nmetadata:')
          : text,
        "absent",
      );
    }
    await run("Check the model", [model]);
    expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "unchanged" });
    expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "no-eligible" });
    expect(await listSkills(workspace)).toHaveLength(names.length);
    if (reason !== "hidden")
      for (const name of names)
        expect((await readSkill(workspace, name)).content).toBe(texts.get(name)!);
  },
);

test("archive, human authors and bundled names survive later matching evidence", async () => {
  const { paths, workspace, run } = setup();
  await run("Check the model", [model]);
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "saved" });
  await archiveSkill(workspace, modelSkill);
  await run("Check the model", [model]);
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "unchanged" });
  expect(await listSkills(workspace)).toHaveLength(0);

  for (const [name, author] of [
    ["check-session-voice", "owner"],
    ["music-playback", "kate-learning"],
  ] as const) {
    const directory = join(workspace, ".agents", "skills", name);
    mkdirSync(directory, { recursive: true });
    const content = `---\nname: ${name}\ndescription: Check the session voice and daemon health.\nmetadata:\n  author: ${author}\n---\nUse \`get_session_voice\` and \`get_daemon_health\`. Keep this.\n`;
    writeFileSync(join(directory, "SKILL.md"), content);
    await run(name === "music-playback" ? "Check daemon health" : "Check the session voice", [
      name === "music-playback" ? health : voice,
    ]);
    expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "unchanged" });
    expect((await readSkill(workspace, name)).content).toBe(content);
  }
  expect(await listSkills(workspace)).toHaveLength(2);
});

test("an invalid target, excluded learn request, unconfirmed action or rejected scope cannot publish", async () => {
  const { paths, workspace, run, db } = setup();
  await run("Check the current model", [model]);
  for (const invalid of [
    { ...explicit, threadGeneration: 2 },
    { ...explicit, ownerId: "other" },
    { ...explicit, sessionId: "other" },
  ])
    expect(await reviewBrainTask(paths, invalid, current)).toEqual({ status: "no-eligible" });
  expect(
    await reviewBrainTask(paths, { kind: "proactive" } as BrainReviewTrigger, current),
  ).toEqual({ status: "invalidated" });
  // The learning tool's dispatch must be the latest admitted, eligible one.
  await run("Check the current model", [model]);
  const excluded = await run("Kate, learn that", [], { excluded: true });
  expect(
    await reviewBrainTask(paths, { ...explicit, beforeDispatchId: excluded }, current),
  ).toEqual({ status: "no-eligible" });
  const older = await run("Learn that", []);
  await run("Check the current model", [model]);
  expect(await reviewBrainTask(paths, { ...explicit, beforeDispatchId: older }, current)).toEqual({
    status: "no-eligible",
  });
  await run("Check model", [model], { result: { kind: "result", status: "queued" } });
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "no-eligible" });
  expect(db.query("SELECT * FROM reviewed").all()).toEqual([]);
  expect(await listSkills(workspace)).toHaveLength(0);
});

test.each(["reset", "deletion", "newer request", "lost owner", "newer proof", "another review"])(
  "refuses publication after %s while waiting for the skill lock",
  async (change) => {
    const { paths, workspace, run, ledger, db } = setup();
    await run("Check the current model", [model]);
    let live = true;
    let writing!: ReturnType<typeof reviewBrainTask>;
    await withWriteLock(workspace, 0, async () => {
      writing = reviewBrainTask(paths, explicit, () => live);
      // writeSkill prepares the target directory before waiting for this lock.
      const directory = join(workspace, ".agents", "skills", modelSkill);
      await until(() => existsSync(directory), "the skill to be prepared");
      switch (change) {
        case "reset":
          ledger.commitSessionReset({
            ...command(sessionId, 1, "reset"),
            type: "SessionReset",
            payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
          });
          break;
        case "deletion": {
          const { confirmationToken } = ledger.createDeletionPreview(ownerId, {
            scope: { kind: "session", sessionId },
          });
          ledger.prepareDeletion(
            {
              ...command(sessionId, 1, "delete"),
              type: "HistoryDeleteSession",
              payload: { targetSessionId: sessionId, confirmationToken },
            },
            ownerId,
          );
          break;
        }
        case "newer request":
          await run("Check voice", [voice]);
          break;
        case "lost owner":
          live = false;
          break;
        case "another review":
          await acknowledge(db, workspace, (await nextBrainEvidence(db))!.sourceRef, {
            skipped: true,
          });
          break;
        case "newer proof":
          ledger.database.exec(`
          UPDATE brain_learning_actions SET tool='get_session_voice' WHERE tool='get_current_model';
          UPDATE session_events SET envelope_json=json_set(envelope_json,'$.payload.message','get_session_voice')
            WHERE event_type='TaskProgress' AND envelope_json ->> '$.payload.message'='get_current_model'
        `);
          break;
      }
    });
    expect(await writing).toEqual({ status: "invalidated" });
    expect((await readSkill(workspace, modelSkill)).content).toBeNull();
    expect(db.query("SELECT * FROM reviewed").all()).toHaveLength(
      change === "another review" ? 1 : 0,
    );
    expect(db.query("SELECT * FROM skill_writes").all()).toEqual([]);
  },
);

test("a stale scheduled review cannot consume a recovered read in a fresh profile", async () => {
  const { paths, run } = setup();
  const workspace = join(paths.workspace, "isolated");
  const profile = {
    ...paths,
    workspace,
    statePath: join(workspace, ".overseer-learning", "reviewed.sqlite"),
  };
  await run("Check the model", [voice, model]);
  let valid = true;
  expect(
    await reviewBrainTask(profile, scheduled, () => {
      const active = valid;
      valid = false;
      return active;
    }),
  ).toEqual({ status: "invalidated" });
  expect(await reviewBrainTask(profile, explicit, current)).toEqual({ status: "saved" });
  expect(await reviewBrainTask(profile, scheduled, current)).toEqual({ status: "no-eligible" });
});

test("a failed review exposes no diagnostics and leaves the task available", async () => {
  const { paths, run } = setup();
  await run("Check the model", [model]);
  expect(
    await reviewBrainTask({ ...paths, statePath: paths.workspace }, explicit, current),
  ).toEqual({ status: "failed" });
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "saved" });
});

test("a proven operator readiness recheck adds one conditional step without teaching polling", async () => {
  const { paths, workspace, run } = setup();
  await run("Check daemon health", [health]);
  expect(await reviewBrainTask(paths, explicit, current)).toEqual({ status: "saved" });
  const name = "check-daemon-health";
  const original = await readSkill(workspace, name);
  const retry = () =>
    run("Check daemon health and operator availability", [health, health], {
      snapshots: [{ status: "connecting" }, { status: "available" }],
    });
  const first = await retry();
  expect(await reviewBrainTask(paths, proactive(first), current)).toEqual({ status: "updated" });
  const updated = await readSkill(workspace, name);
  expect(updated.content?.startsWith(original.content!)).toBe(true);
  expect(updated.content).toContain("connecting");
  expect(updated.content).toContain("at most once");
  expect(updated.content).toContain("Do not poll");
  expect(updated.content).not.toContain("synthetic");
  expect(await reviewBrainTask(paths, proactive(first), current)).toEqual({
    status: "no-eligible",
  });
  await retry();
  expect(await reviewBrainTask(paths, scheduled, current)).toEqual({ status: "unchanged" });
  expect((await listSkillRevisions(workspace, name)).length).toBe(2);
});

test("a grounded owner correction teaches which read answers the question", async () => {
  const { paths, workspace, run } = setup();
  await run("Check the session voice", [voice]);
  const corrected = await run("No — the other one", [markTool, model], {
    sequence: [{ kind: "result", status: "correction-recorded" }, results[model]],
    args: [{ previousRead: voice }],
  });
  expect(await reviewBrainTask(paths, proactive(corrected), current)).toEqual({ status: "saved" });
  const saved = await readSkill(workspace, modelSkill);
  expect(saved.content).toContain(model);
  expect(saved.content).toContain("saved session voice cannot establish");
  expect(saved.content).not.toContain(voice);
  expect(saved.content).not.toContain("other one");
  expect(saved.content).not.toContain(markTool);

  // The same wording without the Brain's marker is an ordinary read and teaches nothing proactively.
  await run("Check the session voice", [voice]);
  const unmarked = await run("No — the other one", [model]);
  expect(await reviewBrainTask(paths, proactive(unmarked), current)).toEqual({
    status: "no-eligible",
  });
});

test("a correction is recorded only of what the record shows", async () => {
  const { paths, run } = setup();
  const correcting = async (options = {}) => ({
    ...scope,
    dispatchId: await run("No, the other one. ".repeat(40), [], options),
    taskId: "any",
    connectionEpoch: 1,
    contextEpoch: 1,
  });
  await run("Check the session voice", [voice]);
  const by = await correcting();
  expect(await canCorrect(paths, by, voice)).toBe(true);
  expect(await canCorrect(paths, by, model)).toBe(false);
  expect(await canCorrect(paths, { ...by, ownerId: "somebody" }, voice)).toBe(false);

  await run("Check the voice and the model", [voice, model]);
  expect(await canCorrect(paths, await correcting(), voice)).toBe(false);
  await run("Check the session voice", [voice]);
  expect(await canCorrect(paths, await correcting({ excluded: true }), voice)).toBe(false);
});

test("optional scheduled triage skips only explicit routine verdicts and is called once", async () => {
  expect(TRIAGE_DEADLINE_MS).toBe(60_000);
  for (const [verdict, status, skills] of [
    ["routine", "unchanged", 0],
    ["review", "saved", 1],
    ["uncertain", "saved", 1],
  ] as const) {
    const { paths, workspace, run, db } = setup();
    await run("Check model and then daemon health", [model, health]);
    let calls = 0;
    const triage: EvidenceTriage = async (proof) => {
      calls++;
      expect(proof.request).toBe("Check daemon health and requested model and effort");
      return verdict;
    };
    expect(await reviewBrainTask(paths, scheduled, current, { triage })).toEqual({ status });
    expect(calls).toBe(1);
    expect(await listSkills(workspace)).toHaveLength(skills);
    expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 1 });
    if (verdict === "routine") {
      expect(await reviewBrainTask(paths, scheduled, current, { triage })).toEqual({
        status: "no-eligible",
      });
      expect(calls).toBe(1);
    }
  }
});

test("triage invalid output, errors, timeouts and aborts fail open to normal review with one call", async () => {
  const cases: [string, (signal: AbortSignal) => unknown][] = [
    ["invalid", () => "skip"],
    [
      "throws",
      () => {
        throw new Error("triage unavailable");
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error("triage unavailable");
      },
    ],
  ];
  for (const [name, hook] of cases) {
    const { paths, workspace, run } = setup();
    await run("Check model and then daemon health", [model, health]);
    let calls = 0;
    const triage = (() => {
      calls++;
      return hook(new AbortController().signal);
    }) as EvidenceTriage;
    expect(await reviewBrainTask(paths, scheduled, current, { triage })).toEqual({
      status: "saved",
    });
    expect(calls, name).toBe(1);
    expect(await listSkills(workspace), name).toHaveLength(1);
  }

  const timeout = setup();
  await timeout.run("Check model and then daemon health", [model, health]);
  let timedOutCalls = 0;
  let timedOutSignal: AbortSignal | undefined;
  const result = await reviewBrainTask(timeout.paths, scheduled, current, {
    triageDeadlineMs: 25,
    triage: (proof, { signal }) => {
      timedOutCalls++;
      timedOutSignal = signal;
      expect(proof.sourceRef).toBeString();
      return new Promise(() => {});
    },
  });
  expect(result).toEqual({ status: "saved" });
  expect(timedOutCalls).toBe(1);
  expect(timedOutSignal?.aborted).toBe(true);

  const aborted = setup();
  await aborted.run("Check model and then daemon health", [model, health]);
  const controller = new AbortController();
  let abortedCalls = 0;
  const pending = reviewBrainTask(aborted.paths, scheduled, current, {
    triageSignal: controller.signal,
    triage: () => {
      abortedCalls++;
      queueMicrotask(() => controller.abort());
      return new Promise(() => {});
    },
  });
  expect(await pending).toEqual({ status: "saved" });
  expect(abortedCalls).toBe(1);
  expect(await listSkills(aborted.workspace)).toHaveLength(1);

  const preAborted = setup();
  await preAborted.run("Check model and then daemon health", [model, health]);
  let preAbortedCalls = 0;
  expect(
    await reviewBrainTask(preAborted.paths, scheduled, current, {
      triageSignal: AbortSignal.abort(),
      triage: () => {
        preAbortedCalls++;
        return "routine";
      },
    }),
  ).toEqual({ status: "saved" });
  expect(preAbortedCalls).toBe(0);
});

test("runTriage without a hook falls back to review", async () => {
  expect(await runTriage({} as never, undefined)).toBe("review");
});
