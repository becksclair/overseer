import { afterEach, expect, test } from "bun:test";
import { task } from "../apps/control/src/brain-driver-fixture.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { startBoundSession } from "../apps/control/src/test-support.ts";
import { measureVoicePair } from "./trial-voice-timing.ts";

const ledgers: Ledger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
});

function admit(driver: "brain" | "t3", bound = true) {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.operatorDriver = driver;
  const sessionId = "fixture";
  const epoch = bound
    ? startBoundSession(ledger, sessionId, "openai", "desktop", {
        voiceSessionId: sessionId,
        threadGeneration: 1,
        contextEpoch: 1,
        agent: driver,
        opencodeSessionId: "private-thread",
        directory: "/fixture",
        providerId: "fixture",
        modelId: "fixture",
        variant: "low",
      })
    : ledger.startSessionConnection(sessionId, "openai", "desktop");
  const command = { ...task(sessionId, epoch, "command", "private-instruction"), source: "openai" };
  const delegation = {
    sessionId,
    commandId: command.commandId,
    taskId: command.taskId,
    delegationId: "delegation",
    providerSessionId: "rtc",
    providerCallId: "lookup",
  };
  const base = { source: "operator", ingestionPolicy: "eligible", taskId: command.taskId } as const;
  const commit = () =>
    ledger.commitCommand(
      command,
      () => [
        { ...base, eventId: "accepted", type: "TaskAccepted", payload: { title: "private-title" } },
      ],
      undefined,
      delegation,
    );
  commit();
  expect(commit().duplicate).toBe(true);
  const tuple = ["delegation", sessionId, "rtc", "lookup"] as const;
  const trial = { database: ledger.database, ...delegation, threadGeneration: 1, contextEpoch: 1 };
  return { ledger, trial, tuple, base, epoch, delegation };
}

function fixture(
  driver: "brain" | "t3",
  duration: number,
  scenario: "sent" | "late" | "steer" | "reconnect" = "sent",
) {
  const { ledger, trial, tuple, base, epoch, delegation } = admit(driver);
  const { sessionId, commandId, taskId } = trial;
  ledger.transitionTaskDispatch(commandId, "pending", "active");
  if (scenario === "steer")
    ledger.commitDelegationSteer({
      ...delegation,
      steerId: "steer",
      connectionEpoch: epoch,
      providerCallId: "next",
      instruction: "private-steer",
    });
  if (scenario === "reconnect") ledger.resumeSessionConnection(sessionId, "openai", "desktop");
  ledger.appendTaskEvent(commandId, {
    ...base,
    eventId: "part",
    type: "AssistantTurnFinal",
    payload: { turnId: "part", text: "private-part" },
  });
  const terminal = ledger.appendTaskEvent(commandId, {
    ...base,
    eventId: "terminal",
    type: "TaskCompleted",
    payload: { summary: "private-answer" },
  });
  if (scenario === "late") {
    ledger.createLateOutcomeCandidate({
      candidateId: "late",
      voiceSessionId: sessionId,
      delegationId: "delegation",
      taskId,
      terminalEventSequence: terminal.sequence,
      expectedThreadGeneration: 1,
      expectedContextEpoch: 1,
      outcomeKind: "search",
      originCallExpired: true,
    });
  } else {
    expect(ledger.claimDelegationCallback(...tuple)?.callbackState).toBe("sending");
    expect(ledger.completeDelegationCallback(...tuple)?.callbackState).toBe("sent");
  }
  expect(ledger.claimDelegationCallback(...tuple)).toBeNull();

  // Offset the two daemon clocks independently and leave event timestamps on a third clock.
  const stamp = (ms: number) =>
    new Date(Date.UTC(driver === "brain" ? 2024 : 2030, 0, 1) + ms).toISOString();
  const database = ledger.database;
  database.run("UPDATE delegations SET created_at = ?, updated_at = ?", [
    stamp(0),
    stamp(duration),
  ]);
  database.run("UPDATE task_dispatches SET created_at = ?, completed_at = ?", [
    stamp(0),
    stamp(duration - 20),
  ]);
  return trial;
}

test("first-use admission and a sent unavailable callback stay incomplete without a thread", () => {
  const { ledger, trial: brain, tuple, base } = admit("brain", false);
  const pair = { t3: fixture("t3", 420), brain, timeoutMs: 1000 };
  const pending = measureVoicePair(pair);
  ledger.appendTaskEvent(brain.commandId, {
    ...base,
    eventId: "unavailable",
    type: "TaskFailed",
    payload: { code: "operator_unavailable", message: "private-failure", retryable: false },
  });
  expect(ledger.claimDelegationCallback(...tuple)?.callbackState).toBe("sending");
  const sending = measureVoicePair(pair);
  expect(ledger.completeDelegationCallback(...tuple)?.callbackState).toBe("sent");
  const failed = measureVoicePair(pair);
  expect([pending.brain, sending.brain, failed.brain]).toEqual([
    { outcome: "incomplete" },
    { outcome: "ambiguous" },
    { outcome: "incomplete" },
  ]);
  for (const report of [pending, sending, failed])
    expect(report).not.toHaveProperty("brainMinusT3Ms");
});

test("pairs one durable callback per arm without exporting content, identifiers or clocks", () => {
  const t3 = fixture("t3", 420);
  const brain = fixture("brain", 340, "reconnect");
  for (const arm of [t3, brain]) arm.database.run("PRAGMA query_only=ON");
  expect(measureVoicePair({ t3, brain, timeoutMs: 1000 })).toEqual({
    t3: { outcome: "matched", callbackMs: 420 },
    brain: { outcome: "matched", callbackMs: 340 },
    brainMinusT3Ms: -80,
  });
});

test("requires the intended call, task, generation, context and driver", () => {
  const t3 = fixture("t3", 420);
  const brain = fixture("brain", 340);
  for (const change of [
    { providerSessionId: "previous" },
    { providerCallId: "previous" },
    { taskId: "other" },
    { threadGeneration: 2 },
    { contextEpoch: 2 },
    { database: t3.database },
  ]) {
    const report = measureVoicePair({ t3, brain: { ...brain, ...change }, timeoutMs: 1000 });
    expect(report.brain).toEqual({ outcome: "mismatch" });
    expect(report).not.toHaveProperty("brainMinusT3Ms");
  }
});

test("never pairs a late outcome, a steered delegation or a send at the deadline", () => {
  const t3 = fixture("t3", 420);
  for (const [scenario, outcome] of [
    ["late", "incomplete"],
    ["steer", "ambiguous"],
    ["sent", "timeout"],
  ] as const) {
    const brain = fixture("brain", 1000, scenario);
    expect(measureVoicePair({ t3, brain, timeoutMs: 1000 })).toEqual({
      t3: { outcome: "matched", callbackMs: 420 },
      brain: { outcome },
    });
  }
});

test("rejects uncertain sends, stale events, multiple admissions and clock reversals", () => {
  const t3 = fixture("t3", 420);
  const brain = fixture("brain", 340);
  const db = brain.database;
  for (const [sql, outcome] of [
    ["UPDATE delegations SET callback_state='eligible'", "incomplete"],
    ["UPDATE delegations SET callback_state='sending'", "ambiguous"],
    ["UPDATE delegations SET callback_state='indeterminate'", "ambiguous"],
    ["UPDATE delegations SET updated_at=created_at", "ambiguous"],
    ["UPDATE delegations SET terminal_event_sequence=1", "mismatch"],
    ["UPDATE task_dispatches SET state='failed'", "incomplete"],
    ["UPDATE operator_thread_bindings SET agent='t3'", "mismatch"],
    ["UPDATE voice_projection_tasks SET thread_generation=2", "mismatch"],
    ["UPDATE voice_projection_updates SET context_epoch=2 WHERE kind='accepted'", "mismatch"],
    ["UPDATE task_dispatches SET created_at=completed_at", "mismatch"],
    ["UPDATE session_events SET command_id='other' WHERE event_type='TaskAccepted'", "mismatch"],
    [
      "UPDATE session_events SET envelope_json=json_set(envelope_json,'$.taskId','old') WHERE event_type='TaskCompleted'",
      "mismatch",
    ],
    [
      "UPDATE session_events SET event_type='TaskAccepted' WHERE event_type='AssistantTurnFinal'",
      "ambiguous",
    ],
    [
      "UPDATE session_events SET event_type='TaskProgress' WHERE event_type='TaskAccepted'",
      "incomplete",
    ],
    [
      "UPDATE command_receipts SET envelope_json=json_set(envelope_json,'$.source','desktop')",
      "mismatch",
    ],
  ] as const) {
    db.run("SAVEPOINT change");
    db.run(sql);
    const report = measureVoicePair({ t3, brain, timeoutMs: 1000 });
    db.run("ROLLBACK TO change");
    db.run("RELEASE change");
    expect(report.brain, sql).toEqual({ outcome });
    expect(report).not.toHaveProperty("brainMinusT3Ms");
  }
});
