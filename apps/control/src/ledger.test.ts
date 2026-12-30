import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaySession } from "@overseer/session-core";
import { HIDDEN_QUESTION } from "@overseer/provider-openai";
import { PersonaRegistry, loadBundledPersonas } from "@overseer/personas";
import { legacyBaseV1Snapshot } from "@overseer/personas/migration";
import {
  androidEnrollmentQrSchema,
  CLIENT_DELIVERY_LIMITS,
  COORDINATOR_REPORT_LIMITS,
  DEFAULT_VOICE_SETTINGS,
  TASK_STEER_TRANSCRIPT_TAIL_LIMITS,
  type VoiceSettings,
} from "@overseer/protocol";
import { DaemonToolPolicy } from "./daemon-tool-policy.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import {
  Ledger,
  type EventDraft,
  type DelegationInput,
  type TaskDispatch,
  requestTitle,
} from "./ledger.ts";
import { ledgerDatabase, openLedgerDatabase } from "./ledger-database.ts";
import { resetBoundSession, startBoundSession, t3Ledger } from "./test-support.ts";

// These tests cover first starts and upgrades, so every ledger here runs its own migrations.
const { open: openCopy } = ledgerDatabase;
ledgerDatabase.open = openLedgerDatabase;
afterAll(() => {
  ledgerDatabase.open = openCopy;
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "overseer-ledger-"));
  temporaryDirectories.push(directory);
  return join(directory, "overseer.sqlite");
}

function command(epoch: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "session-1",
    provider: "openai",
    connectionEpoch: epoch,
    eventId: "request-1",
    commandId: "command-1",
    source: "android",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-27T10:00:00.000Z",
    type: "TaskSteer",
    taskId: "task-1",
    payload: { instruction: "Build it" },
    ...overrides,
  };
}

function accepted(eventId: string): EventDraft {
  return {
    eventId,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId: "task-1",
    type: "TaskAccepted",
    payload: { title: "Build" },
  };
}

function operatorBinding(
  voiceSessionId: string,
  opencodeSessionId: string,
  threadGeneration = 1,
  contextEpoch = 1,
) {
  return {
    voiceSessionId,
    threadGeneration,
    contextEpoch,
    opencodeSessionId,
    directory: "/project",
    agent: "overseer",
    providerId: "openai",
    modelId: "gpt-5.6-terra",
    variant: "low",
  } as const;
}

function createVoiceLedger() {
  const ledger = t3Ledger(":memory:");
  const epoch = startBoundSession(
    ledger,
    "voice-1",
    "openai",
    "desktop",
    operatorBinding("voice-1", "opencode-1"),
  );
  return { ledger, epoch };
}

function resetCommand(
  connectionEpoch: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return command(connectionEpoch, {
    eventId: "reset-event-1",
    commandId: "reset-command-1",
    taskId: undefined,
    type: "SessionReset",
    payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    ...overrides,
  });
}

function deletionCommand(
  connectionEpoch: number,
  confirmationToken: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return command(connectionEpoch, {
    eventId: "delete-event-1",
    commandId: "delete-command-1",
    taskId: undefined,
    type: "HistoryDeleteSession",
    payload: { targetSessionId: "voice-1", confirmationToken },
    ...overrides,
  });
}

function snapshotRequest(
  connectionEpoch: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    snapshotId: "snapshot-1",
    voiceSessionId: "session-1",
    connectionEpoch,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    ...overrides,
  };
}

function clientDeliveryRequest(connectionEpoch: number, overrides: Record<string, unknown> = {}) {
  return {
    deliveryId: "delivery-1",
    voiceSessionId: "session-1",
    recipientId: "desktop-client-1",
    owner: "desktop",
    connectionEpoch,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    payload: {
      kind: "late_outcome",
      outcome: { policyVersion: 1, information: "The result is ready." },
    },
    ...overrides,
  };
}

function clientDeliveryFence(connectionEpoch: number, overrides: Record<string, unknown> = {}) {
  return {
    voiceSessionId: "session-1",
    recipientId: "desktop-client-1",
    owner: "desktop",
    connectionEpoch,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    ...overrides,
  };
}

function coordinatorWorkerIssue(overrides: Record<string, unknown> = {}) {
  return {
    voiceSessionId: "session-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    coordinatorOpenCodeSessionId: "opencode-coordinator",
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    workerTaskId: "worker-task-1",
    workerPrincipalId: "worker-principal-1",
    ...overrides,
  };
}

function workerReport(reportCapability: string, overrides: Record<string, unknown> = {}) {
  return {
    ...coordinatorWorkerIssue(),
    reportCapability,
    reportId: "worker-report-1",
    sequence: 1,
    kind: "status",
    summary: "Checking the focused build",
    provenance: { verificationState: "not_run", artifactRefs: [] },
    ...overrides,
  };
}

function startCoordinatorParent(ledger: Ledger): number {
  ledger.operatorDriver = "t3";
  const epoch = startBoundSession(
    ledger,
    "session-1",
    "openai",
    "desktop",
    operatorBinding("session-1", "opencode-coordinator"),
    DEFAULT_VOICE_SETTINGS,
  );
  ledger.commitCommand(command(epoch), () => [accepted("coordinator-parent-accepted")], undefined, {
    delegationId: "delegation-1",
    sessionId: "session-1",
    taskId: "task-1",
    commandId: "command-1",
    providerSessionId: "rtc-coordinator",
    providerCallId: "call-coordinator",
  });
  ledger.transitionTaskDispatch("command-1", "pending", "active");
  return epoch;
}

function lateOutcomeIdentity(
  terminalEventSequence: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    candidateId: "candidate-1",
    voiceSessionId: "session-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    terminalEventSequence,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    ...overrides,
  };
}

function lateOutcomeRequest(
  terminalEventSequence: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...lateOutcomeIdentity(terminalEventSequence),
    outcomeKind: "compile",
    originCallExpired: true,
    ...overrides,
  };
}

function lateOutcomePresentation(
  connectionEpoch: number,
  terminalEventSequence: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...lateOutcomeIdentity(terminalEventSequence),
    currentVoiceSessionId: "session-1",
    connectionEpoch,
    expectedCurrentThreadGeneration: 1,
    expectedCurrentContextEpoch: 1,
    causalDelegationIds: ["delegation-1"],
    causalTaskIds: ["task-1"],
    relevance: "direct",
    ...overrides,
  };
}

const lines = (tail: TaskDispatch["transcriptTail"]) =>
  tail!.items.map(({ role, text }) => `${role}: ${text}`);

describe("SQLite ledger", () => {
  test("validates the recorded operator target before recovering an interrupt", () => {
    const ledger = new Ledger(":memory:");
    try {
      const target = {
        projectId: "project",
        threadId: "thread",
        model: {
          instanceId: "backend",
          model: "model",
          options: [{ id: "effort", value: "high" }],
        },
      };
      ledger.recordInterrupt("task", "cancel", target, true);
      expect(ledger.unresolvedInterrupts()).toEqual([
        { taskCommandId: "task", commandId: "cancel", target, stopThread: true },
      ]);

      expect(() =>
        ledger.recordInterrupt("task", "bad-cancel", { ...target, threadId: "" }, true),
      ).toThrow();
      expect(ledger.unresolvedInterrupts()).toHaveLength(1);

      const malformed = { ...target, model: { ...target.model, options: [{ id: "effort" }] } };
      ledger.database
        .query("UPDATE operator_interrupts SET target_json = ? WHERE command_id = ?")
        .run(JSON.stringify(malformed), "cancel");
      expect(() => ledger.unresolvedInterrupts()).toThrow();
    } finally {
      ledger.close();
    }
  });

  test("captures an idempotent bounded same-epoch context snapshot", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "user-1",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "turn-1", text: "Please compile it" },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "assistant-1",
      source: "openai",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: "turn-2", text: "I will check" },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "task-accepted-1",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskAccepted",
      payload: { title: "Compile" },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "task-completed-1",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskCompleted",
      payload: { summary: "Build passed" },
    });

    const first = ledger.captureContextSnapshot(snapshotRequest(epoch));
    expect(first.duplicate).toBe(false);
    expect(first.snapshot).toMatchObject({
      snapshotId: "snapshot-1",
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      capturedThroughSequence: 4,
      tag: "overseer_context_snapshot",
      possiblyStale: true,
      dialogue: [
        { sequence: 2, role: "assistant", text: "I will check" },
        { sequence: 1, role: "user", text: "Please compile it" },
      ],
      tasks: [
        {
          sequence: 4,
          status: "completed",
          title: "Compile",
          summary: "Build passed",
        },
      ],
    });
    expect(ledger.captureContextSnapshot(snapshotRequest(epoch))).toEqual({
      duplicate: true,
      snapshot: first.snapshot,
    });
    expect(ledger.restoreContextSnapshot(snapshotRequest(epoch))).toEqual(first.snapshot);
    expect(() =>
      ledger.captureContextSnapshot(snapshotRequest(epoch, { expectedThreadGeneration: 2 })),
    ).toThrow("Stale context generation");
    ledger.close();
  });

  test("restores byte-identical snapshots after restart and fences stale connections", () => {
    const path = databasePath();
    const ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "restart-user",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "restart-turn", text: "Keep this exact" },
    });
    const captured = ledger.captureContextSnapshot(snapshotRequest(epoch)).snapshot;
    const serialized = JSON.stringify(captured);
    ledger.close();

    const reopened = t3Ledger(path);
    expect(JSON.stringify(reopened.restoreContextSnapshot(snapshotRequest(epoch)))).toBe(
      serialized,
    );
    const nextEpoch = reopened.resumeSessionConnection("session-1", "openai", "desktop");
    expect(() => reopened.restoreContextSnapshot(snapshotRequest(epoch))).toThrow(
      `Stale connection epoch ${epoch}; current epoch is ${nextEpoch}`,
    );
    reopened.close();
  });

  test("Reset creates a hard snapshot boundary and fences the prior epoch", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "before-reset",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "before", text: "old context" },
    });
    const oldRequest = snapshotRequest(epoch, { snapshotId: "old-snapshot" });
    ledger.captureContextSnapshot(oldRequest);
    const personaHash = ledger.personaSnapshot("session-1").hashes.package;
    resetBoundSession(
      ledger,
      resetCommand(epoch),
      operatorBinding("session-1", "opencode-2", 2, 2),
    );
    expect(() => ledger.restoreContextSnapshot(oldRequest)).toThrow("Stale context generation");
    expect(ledger.personaSnapshot("session-1").hashes.package).toBe(personaHash);

    ledger.appendEvent("session-1", epoch, {
      eventId: "after-reset",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "after", text: "new context" },
    });
    const fresh = ledger.captureContextSnapshot(
      snapshotRequest(epoch, {
        snapshotId: "new-snapshot",
        expectedThreadGeneration: 2,
        expectedContextEpoch: 2,
      }),
    ).snapshot;
    expect(fresh.dialogue).toEqual([{ sequence: 2, role: "user", text: "new context" }]);
    expect(JSON.stringify(fresh)).not.toContain("old context");
    ledger.close();
  });

  test("applies deterministic item and UTF-8 limits without leaking excluded events", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    for (let index = 0; index < 14; index += 1)
      ledger.appendEvent("session-1", epoch, {
        eventId: `dialogue-${index}`,
        source: "desktop",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: `turn-${index}`, text: `${index}: ${"é".repeat(1_000)}` },
      });
    ledger.appendEvent("session-1", epoch, {
      eventId: "excluded-question",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-secret",
      type: "TaskQuestion",
      payload: {
        questionId: "private-id",
        prompt: "private prompt",
        questions: [{ header: "Private", question: "secret question", options: [], custom: true }],
      },
    });
    const snapshot = ledger.captureContextSnapshot(snapshotRequest(epoch)).snapshot;
    expect(snapshot.dialogue).toHaveLength(6);
    expect(snapshot.metrics.dialogue).toMatchObject({
      includedItems: 6,
      // The sign for what was cut takes the place of a whole character.
      includedUtf8Bytes: 11_999,
      truncatedItems: 9,
    });
    expect(snapshot.dialogue.at(-1)!.text).toEndWith("…");
    expect(snapshot.tasks).toEqual([{ sequence: 15, status: "waiting_for_question" }]);
    expect(JSON.stringify(snapshot)).not.toContain("private");
    expect(JSON.stringify(snapshot)).not.toContain("secret");
    ledger.close();
  });

  test("a title says that there is more of the request", () => {
    expect(requestTitle("Book the kayak")).toBe("Book the kayak");
    expect(requestTitle("x".repeat(120))).toBe("x".repeat(120));
    expect(requestTitle("x".repeat(121))).toBe(`${"x".repeat(119)}…`);
    expect(requestTitle(`${"x".repeat(118)}🚣 and more`)).toBe(`${"x".repeat(118)}…`);
  });

  test.each([
    ["the number of turns", "", 11],
    ["their size", "é".repeat(500), 11],
  ])("never cuts between a question and its answer because of %s", (_limit, padding, most) => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    const say = (role: "User" | "Assistant", text: string) =>
      ledger.appendEvent("session-1", epoch, {
        eventId: `${role}-${text}`,
        source: "desktop",
        ingestionPolicy: "eligible",
        type: `${role}TurnFinal`,
        payload: { turnId: `${role}-${text}`, text: text + padding },
      });
    const roles = (snapshotId: string) => {
      const { dialogue, metrics } = ledger.captureContextSnapshot(
        snapshotRequest(epoch, { snapshotId }),
      ).snapshot;
      return { roles: dialogue.map(({ role }) => role), metrics: metrics.dialogue };
    };
    say("Assistant", "greeting");
    say("User", "0");
    // Something she says on her own is kept while nothing before it was cut.
    expect(roles("start").roles).toEqual(["user", "assistant"]);
    for (let index = 1; index <= 7; index++) {
      say("Assistant", `${index}`);
      say("User", `${index}`);
    }
    const cut = roles("cut");
    expect(cut.roles.at(-1)).toBe("user");
    expect(cut.roles).toHaveLength(most);
    expect(cut.metrics).toMatchObject({ includedItems: most, truncatedItems: 16 - most });
    ledger.close();
  });

  test.each([
    // Answers to one question, the text of each, and what is left of them beside the question.
    { limit: "items", answers: 12, asked: "When?", said: "Soon.", kept: 11 },
    { limit: "bytes", answers: 4, asked: "¿Cuándo?", said: "x".repeat(3_000), kept: 4 },
    { limit: "one long answer", answers: 1, asked: "When?", said: "x".repeat(13_000), kept: 1 },
    { limit: "a long question", answers: 2, asked: "é".repeat(7_000), said: "Soon.", kept: 2 },
    { limit: "one byte", answers: 1, asked: "¿Cuándo?", said: "x".repeat(11_999), kept: 1 },
  ])("keeps the question that everything else answers ($limit)", (sample) => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    const say = (role: "User" | "Assistant", index: number, text: string) =>
      ledger.appendEvent("session-1", epoch, {
        eventId: `${role}-${index}`,
        source: "desktop",
        ingestionPolicy: "eligible",
        type: `${role}TurnFinal`,
        payload: { turnId: `${role}-${index}`, text },
      });
    say("User", 0, sample.asked);
    for (let index = 0; index < sample.answers; index++) say("Assistant", index, sample.said);
    const { dialogue, metrics } = ledger.captureContextSnapshot(
      snapshotRequest(epoch, { snapshotId: "one-question" }),
    ).snapshot;
    const [question, ...answers] = dialogue.toReversed();
    expect(question?.role).toBe("user");
    expect(question?.text).toBeTruthy();
    expect([sample.asked, `${sample.asked.slice(0, question!.text.length - 1)}…`]).toContain(
      question!.text,
    );
    expect(answers).toHaveLength(sample.kept);
    expect(answers.every(({ role, text }) => role === "assistant" && text)).toBe(true);
    const bytes = dialogue.reduce((total, { text }) => total + Buffer.byteLength(text), 0);
    expect(bytes).toBeLessThanOrEqual(12_000);
    const cut = dialogue.filter(({ role, text }) =>
      role === "user" ? text !== sample.asked : text !== sample.said,
    );
    expect(metrics.dialogue).toMatchObject({
      includedItems: dialogue.length,
      includedUtf8Bytes: bytes,
      truncatedItems: sample.answers - sample.kept + cut.length,
    });
    ledger.close();
  });

  test("projects failed and cancelled tasks without their unsafe payload text, unless it is given", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    for (const [taskId, terminal] of [
      ["task-failed", "TaskFailed"],
      ["task-cancelled", "TaskCancelled"],
    ] as const) {
      ledger.appendEvent("session-1", epoch, {
        eventId: `${taskId}-accepted`,
        source: "operator",
        ingestionPolicy: "eligible",
        taskId,
        type: "TaskAccepted",
        payload: { title: taskId },
      });
      ledger.appendEvent("session-1", epoch, {
        eventId: `${taskId}-terminal`,
        source: "operator",
        ingestionPolicy: "eligible",
        taskId,
        ...(terminal === "TaskFailed"
          ? {
              type: terminal,
              payload: {
                code: "unsafe",
                message: "SECRET_FAILURE_PAYLOAD",
                retryable: false,
              },
            }
          : { type: terminal, payload: { reason: "SECRET_CANCEL_PAYLOAD" } }),
      });
    }
    const snapshot = ledger.captureContextSnapshot(snapshotRequest(epoch)).snapshot;
    const stopped =
      "The requested work stopped before it was finished. The owner did not cancel it.";
    expect(snapshot.tasks).toEqual([
      { sequence: 4, status: "cancelled", title: "task-cancelled", summary: stopped },
      { sequence: 2, status: "failed", title: "task-failed" },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("SECRET_");

    // Only the daemon knows whether the call may hear a reason, and gives each one.
    const told = ledger.captureContextSnapshot(
      snapshotRequest(epoch, { snapshotId: "with-reasons" }),
      undefined,
      ({ type }) => (type === "TaskFailed" ? "No ferry" : undefined),
    ).snapshot;
    expect(told.tasks.map(({ summary }) => summary)).toEqual([
      stopped,
      "The requested work could not be completed. What was done by then stays done. Reason: No ferry",
    ]);
    ledger.close();
  });

  test("migrates an active Reset generation at a conservative snapshot cutover", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-1"),
      DEFAULT_VOICE_SETTINGS,
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "before-migrated-reset",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "before", text: "must not cross migration" },
    });
    resetBoundSession(
      ledger,
      resetCommand(epoch),
      operatorBinding("session-1", "opencode-2", 2, 2),
    );
    ledger.database.exec(`
      UPDATE operator_thread_bindings SET context_start_sequence = NULL;
      DROP TABLE context_snapshots;
      PRAGMA user_version = 8;
    `);
    ledger.close();

    ledger = t3Ledger(path);
    ledger.appendEvent("session-1", epoch, {
      eventId: "after-v9-cutover",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "after", text: "eligible after cutover" },
    });
    const request = snapshotRequest(epoch, {
      expectedThreadGeneration: 2,
      expectedContextEpoch: 2,
    });
    const snapshot = ledger.captureContextSnapshot(request).snapshot;
    expect(snapshot.dialogue).toEqual([
      { sequence: 2, role: "user", text: "eligible after cutover" },
    ]);
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.restoreContextSnapshot(request)).toEqual(snapshot);
    ledger.close();
  });

  test("running work learns that words said on the call were followed by hidden ones", () => {
    const ledger = t3Ledger(databasePath());
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-hidden-words"),
    );
    const say = (startMs: number, text: string, isShown: boolean) =>
      ledger.appendEvent("session-1", epoch, {
        eventId: `voice:rtc-1:user:${startMs}`,
        source: "openai",
        ingestionPolicy: isShown ? "eligible" : "exclude",
        type: "UserTurnFinal",
        payload: {
          turnId: `voice:rtc-1:user:${startMs}`,
          text,
          ...(isShown && { afterHiddenQuestion: true }),
        },
      });
    say(100, "Yes, the blue one.", true);
    say(900, "No, wait, the red one.", false);
    for (const sinceHidden of [undefined, { isOutside: false }, { isOutside: true }])
      expect(ledger.saidOnCall("session-1", "rtc-1", sinceHidden).items).toEqual([
        { role: "assistant", text: HIDDEN_QUESTION },
        { role: "user", text: "Yes, the blue one.", laterWordsNotShown: true },
      ]);
    ledger.close();
  });

  test("only who has the rules is told that one from these words was removed", () => {
    const ledger = t3Ledger(databasePath());
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-removed-rule"),
    );
    const eventId = "voice:rtc-1:user:100";
    const text = "Always the blue one.";
    ledger.appendEvent("session-1", epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: eventId, text, afterHiddenQuestion: true },
    });
    const { standingInstructions } = ledger;
    const [rule] = standingInstructions.change(
      { action: "add", text: "Blue." },
      "assistant",
      [],
      [{ sessionId: "session-1", eventId }],
    ).instructions;
    standingInstructions.change({ ...rule!, action: "delete" }, "owner");

    const said = (isOutside?: boolean) =>
      ledger.saidOnCall("session-1", "rtc-1", isOutside === undefined ? undefined : { isOutside })
        .items;
    const hidden = { role: "assistant" as const, text: HIDDEN_QUESTION };
    for (const reader of [undefined, false])
      expect(said(reader)).toEqual([hidden, { role: "user", text, rulesRemoved: 1 }]);
    expect(said(true)).toEqual([hidden, { role: "user", text }]);
    ledger.close();
  });

  test("a transcript tail names a question that stays with the voice, once and in its place", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-hidden-question"),
    );
    let turns = 0;
    /** `hiddenBefore` is the number of the turn that came first after what she said in private. */
    const said = (
      role: "user" | "assistant",
      text: string,
      afterHiddenQuestion?: true,
      hiddenBefore?: number,
    ) =>
      ledger.appendEvent("session-1", epoch, {
        eventId: `turn-${(turns += 1)}`,
        source: "openai",
        ingestionPolicy: "eligible",
        type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: {
          turnId: `turn-${turns}`,
          text,
          ...(afterHiddenQuestion && { afterHiddenQuestion }),
          ...(hiddenBefore && { hiddenBefore: `turn-${hiddenBefore}` }),
        },
      });
    const commit = (id: string, options = {}, more = {}) => {
      ledger.commitCommand(
        command(epoch, {
          commandId: id,
          taskId: id,
          eventId: id,
          payload: { instruction: "Yes, please.", includeTranscriptTail: true },
          ...more,
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        options,
      );
      const dispatch = ledger.taskDispatchForCommand(id)!;
      // Only one can run at a time.
      if (dispatch.state === "pending") {
        ledger.claimTaskDispatch(id);
        ledger.transitionTaskDispatch(id, "dispatching", "completed");
      }
      return dispatch;
    };
    const OPEN = "assistant: Shall I send Nora that you are coming on Friday?";
    const LINE = `assistant: ${HIDDEN_QUESTION}`;

    said("assistant", "Shall I send Nora that you are coming on Friday?");
    said("user", "Hm, one moment.", true);
    said("user", "Yes, please.", true, 2);
    const asked = [OPEN, LINE, "user: Hm, one moment.", "user: Yes, please."];
    const first = commit("first", { afterHiddenQuestion: true });
    expect(lines(first.transcriptTail)).toEqual(asked);
    expect(first.afterHiddenQuestion).toBe(true);

    // The words are still no yes to Nora once something else is asked for.
    said("assistant", "It ends with a date.");
    said("user", "Then book the ferry.");
    const later = [...asked, "assistant: It ends with a date.", "user: Then book the ferry."];
    expect(lines(commit("second").transcriptTail)).toEqual(later);
    expect(commit("third").afterHiddenQuestion).toBeUndefined();

    ledger.close();
    ledger = t3Ledger(path);
    expect(lines(ledger.transcriptTailNow("first"))).toEqual(asked);
    expect(ledger.taskDispatchForCommand("first")!.afterHiddenQuestion).toBe(true);
    // Whoever calls the owner gets none of it, whatever the call says of their request.
    const caller = commit(
      "caller",
      { afterHiddenQuestion: true },
      { source: "openai", payload: { instruction: "Yes, please.", includeTranscriptTail: false } },
    );
    expect(caller.transcriptTail).toBeUndefined();
    expect(caller.afterHiddenQuestion).toBeUndefined();
    // One that waits takes both along.
    const held = commit("held", { queued: true, transcriptTailOf: "first" });
    expect(lines(held.transcriptTail)).toEqual(asked);
    expect(held.afterHiddenQuestion).toBe(true);

    // It counts among the lines that fit, and what gives way for it is counted as left out.
    for (let turn = 0; turn < 9; turn += 1) said("assistant", `More ${turn}.`);
    said("user", "And that too.", true);
    const { items, metrics } = commit("full").transcriptTail!;
    expect(items).toHaveLength(12);
    expect(items.at(-2)!.text).toBe(HIDDEN_QUESTION);
    expect(metrics.truncatedItems).toBe(4);

    // Said before all that fits, it is left out like the rest from then, and never put later. A
    // place that nobody knows leaves it with the words.
    said("user", "And one more.", true, 2);
    said("user", "And the last.", true, 99);
    const late = lines(commit("late").transcriptTail);
    expect(late.slice(-5)).toEqual([
      LINE,
      "user: And that too.",
      "user: And one more.",
      LINE,
      "user: And the last.",
    ]);
    expect(late.filter((line) => line === LINE)).toHaveLength(2);

    // Words that were typed are no turn, so they bring the place along. Without a known one it comes
    // right before them.
    const typed = (id: string, hiddenBefore?: string) =>
      lines(commit(id, { afterHiddenQuestion: { hiddenBefore } }).transcriptTail).slice(-3);
    expect(typed("last")).toEqual([LINE, "user: And the last.", LINE]);
    expect(typed("gone", "turn-99")).toEqual([LINE, "user: And the last.", LINE]);
    said("assistant", "Shall I order the lamp?");
    expect(typed("since", `turn-${turns}`)).toEqual([
      "user: And the last.",
      LINE,
      "assistant: Shall I order the lamp?",
    ]);
    const held2 = commit("held-2", { queued: true, transcriptTailOf: "last" });
    expect(lines(held2.transcriptTail).at(-1)).toBe(LINE);

    // Whoever may only have what was said after the line has nothing without one.
    expect(lines(ledger.transcriptTailNow("since", true))).toEqual([
      LINE,
      "assistant: Shall I order the lamp?",
    ]);
    for (let turn = 0; turn < 13; turn += 1) said("assistant", `Later ${turn}.`);
    expect(lines(commit("plain").transcriptTail)).toHaveLength(12);
    expect(lines(ledger.transcriptTailNow("plain", true))).toEqual([]);
    // If that was before all that fits, everything that fits was said since.
    said("user", "So?", true, 2);
    commit("since-long");
    expect(lines(ledger.transcriptTailNow("since-long", true))).toEqual([
      ...Array.from({ length: 11 }, (_, turn) => `assistant: Later ${turn + 2}.`),
      "user: So?",
    ]);
    ledger.close();
  });

  test("materializes a bounded immutable TaskSteer transcript tail at commit", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-tail"),
    );
    for (let index = 0; index < 14; index += 1)
      ledger.appendEvent("session-1", epoch, {
        eventId: `dialogue-${index}`,
        source: index % 2 === 0 ? "desktop" : "openai",
        ingestionPolicy: "eligible",
        type: index % 2 === 0 ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: {
          turnId: `turn-${index}`,
          text: index === 13 ? "🧪".repeat(1_000) : `dialogue ${index}`,
        },
      });
    ledger.appendEvent("session-1", epoch, {
      eventId: "excluded-question",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "excluded-task",
      type: "TaskQuestion",
      payload: {
        questionId: "SECRET_QUESTION_ID",
        prompt: "SECRET_QUESTION_PROMPT",
        questions: [
          {
            header: "Secret",
            question: "SECRET_QUESTION",
            options: [],
          },
        ],
      },
    });

    ledger.commitCommand(
      command(epoch, { payload: { instruction: "Build it", includeTranscriptTail: true } }),
    );
    const first = ledger.recoverTaskDispatches()[0]!;
    expect(first.transcriptTail?.items.slice(0, -1)).toEqual(
      Array.from({ length: 11 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        text: `dialogue ${i + 2}`,
      })),
    );
    expect(first.transcriptTail?.items.at(-1)?.role).toBe("assistant");
    expect(new TextEncoder().encode(first.transcriptTail!.items.at(-1)!.text).byteLength).toBe(
      TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes,
    );
    expect(first.transcriptTail?.metrics).toEqual({
      ...TASK_STEER_TRANSCRIPT_TAIL_LIMITS,
      includedItems: 12,
      includedUtf8Bytes: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes + 113,
      truncatedItems: 3,
    });
    expect(JSON.stringify(first.transcriptTail)).not.toContain("SECRET_");
    ledger.appendEvent("session-1", epoch, {
      eventId: "dialogue-after-commit",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "later", text: "must not alter the materialized tail" },
    });
    expect(ledger.recoverTaskDispatches()[0]?.transcriptTail).toEqual(first.transcriptTail);
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.recoverTaskDispatches()[0]?.transcriptTail).toEqual(first.transcriptTail);
    ledger.close();
  });

  test("fences requested TaskSteer tails to the active Reset context", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-before-reset"),
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "before-reset-tail",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "before", text: "SECRET_PRE_RESET" },
    });
    resetBoundSession(
      ledger,
      resetCommand(epoch),
      operatorBinding("session-1", "opencode-after-reset", 2, 2),
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "after-reset-tail",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "after", text: "current context" },
    });
    ledger.commitCommand(
      command(epoch, { payload: { instruction: "Continue", includeTranscriptTail: true } }),
    );
    const dispatch = ledger.recoverTaskDispatches()[0]!;
    expect(dispatch.transcriptTail?.items).toEqual([{ role: "user", text: "current context" }]);
    expect(JSON.stringify(dispatch.transcriptTail)).not.toContain("SECRET_PRE_RESET");
    ledger.close();
  });

  test("distinguishes omitted, empty, and unavailable TaskSteer tails atomically", () => {
    const omittedPath = databasePath();
    let omitted = t3Ledger(omittedPath);
    const omittedEpoch = startBoundSession(
      omitted,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-omitted"),
    );
    omitted.commitCommand(command(omittedEpoch));
    expect(omitted.recoverTaskDispatches()[0]?.transcriptTail).toBeUndefined();
    omitted.database.exec("PRAGMA user_version = 10");
    omitted.close();
    omitted = t3Ledger(omittedPath);
    expect(omitted.recoverTaskDispatches()[0]?.transcriptTail).toBeUndefined();
    expect(
      omitted.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    omitted.close();

    const empty = t3Ledger(":memory:");
    const emptyEpoch = startBoundSession(
      empty,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-empty"),
    );
    empty.commitCommand(
      command(emptyEpoch, { payload: { instruction: "Continue", includeTranscriptTail: true } }),
    );
    expect(empty.recoverTaskDispatches()[0]?.transcriptTail?.items).toEqual([]);
    empty.close();

    const unavailable = t3Ledger(":memory:");
    const unavailableEpoch = startBoundSession(
      unavailable,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-unavailable"),
    );
    unavailable.database.exec(`
      UPDATE operator_thread_bindings SET context_start_sequence = NULL
      WHERE voice_session_id = 'session-1' AND status = 'active';
    `);
    expect(() =>
      unavailable.commitCommand(
        command(unavailableEpoch, {
          payload: { instruction: "Continue", includeTranscriptTail: true },
        }),
      ),
    ).toThrow("transcript boundary is unavailable");
    expect(unavailable.replay("session-1", 0).events).toEqual([]);
    expect(unavailable.recoverTaskDispatches()).toEqual([]);
    unavailable.close();
  });

  test("persists validated defaults and per-session settings with revision fencing", () => {
    const ledger = t3Ledger(":memory:");
    expect(ledger.defaultSettings()).toEqual({ revision: 1, settings: DEFAULT_VOICE_SETTINGS });
    const updatedDefaults = ledger.updateDefaultSettings(1, {
      ...DEFAULT_VOICE_SETTINGS,
      realtime: {
        ...DEFAULT_VOICE_SETTINGS.realtime,
        model: "gpt-live-1.2",
      },
      operator: {
        ...DEFAULT_VOICE_SETTINGS.operator,
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });
    expect(updatedDefaults.revision).toBe(2);
    expect(() => ledger.updateDefaultSettings(1, DEFAULT_VOICE_SETTINGS)).toThrow(
      "Settings revision is 2",
    );
    expect(() =>
      ledger.updateDefaultSettings(2, {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "arbitrary" },
      }),
    ).toThrow();

    startBoundSession(
      ledger,
      "voice-settings",
      "openai",
      "desktop",
      { ...operatorBinding("voice-settings", "opencode-settings"), variant: "medium" },
      updatedDefaults.settings,
    );
    const initial = ledger.sessionSettings("voice-settings");
    expect(initial).toMatchObject({
      desiredRevision: 1,
      appliedRevision: 1,
      state: "applied",
      desired: updatedDefaults.settings,
    });
    expect(initial.desired.operator.options).toEqual([{ id: "reasoningEffort", value: "medium" }]);
    ledger.close();
  });

  test.each([
    // Kate's own voices include the one that was saved. Marta's do not include Kate's.
    ["kate-public", "voice_6b268b111f54819186c1060a73ff5165", "sky", undefined],
    ["marta-public", "voice_6b268b111f54819186c1060a73ff5165", "marta", "senda"],
  ])(
    "reads a saved %s as the owner's own persona and keeps its old sessions",
    (saved, voice, own, ownVoice) => {
      const path = databasePath();
      let ledger = t3Ledger(path);
      const settings = {
        ...DEFAULT_VOICE_SETTINGS,
        persona_id: saved,
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, voice },
      };
      ledger.startSessionConnection("before", "openai", "desktop", settings);
      ledger.database
        .query("UPDATE voice_settings_defaults SET settings_json = ?")
        .run(JSON.stringify(settings));
      ledger.close();

      ledger = t3Ledger(path);
      const defaults = ledger.defaultSettings();
      expect(defaults.settings).toEqual({
        ...settings,
        persona_id: own,
        realtime: { ...settings.realtime, voice: ownVoice ?? voice },
      });
      ledger.startSessionConnection("after", "openai", "desktop");
      expect(ledger.personaSnapshot("after").id).toBe(own);
      // What a client was given can be saved again.
      ledger.updateDefaultSettings(defaults.revision, defaults.settings);

      expect(ledger.personaSnapshot("before").id).toBe(saved);
      expect(ledger.sessionSettings("before").desired.persona_id).toBe(saved);
      ledger.resumeSessionConnection("before", "openai", "desktop");
      ledger.close();
    },
  );

  test("accepts Marta's alternate voice in settings and resolves it for DaemonToolPolicy", async () => {
    const ledger = t3Ledger(":memory:");
    try {
      const voice = "voice_6b249545b0e881918315b31f2c7ba90b";
      const martaSettings: VoiceSettings = {
        ...DEFAULT_VOICE_SETTINGS,
        persona_id: "marta",
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, voice },
      };
      expect(ledger.updateDefaultSettings(1, martaSettings)).toEqual({
        revision: 2,
        settings: martaSettings,
      });
      for (const disallowed of ["marin", "voice_deadbeef"]) {
        expect(() =>
          ledger.updateDefaultSettings(2, {
            ...martaSettings,
            realtime: { ...martaSettings.realtime, voice: disallowed },
          }),
        ).toThrow("not allowed");
      }
      const epoch = startBoundSession(
        ledger,
        "marta-session",
        "openai",
        "desktop",
        operatorBinding("marta-session", "operator-marta"),
        martaSettings,
      );
      expect(epoch).toBeGreaterThan(0);
      ledger.appendEvent("marta-session", epoch, {
        eventId: "marta-session-owner-ready",
        source: "system",
        ingestionPolicy: "exclude",
        type: "SessionReady",
        payload: { owner: "desktop", resumed: false },
      });
      expect(ledger.personaSnapshot("marta-session")).toMatchObject({
        id: "marta",
        language: "es-ES",
      });
      expect(ledger.sessionSettings("marta-session").desired.realtime.voice).toBe(voice);
      const read = new DaemonToolPolicy(ledger).bindSessionVoiceRead("marta-session");
      expect(await read.invoke("get_session_voice", {}, { toolCallId: "fixture" })).toEqual({
        kind: "untrusted",
        source: "session-voice",
        data: { provider: "openai", voice },
      });
    } finally {
      ledger.close();
    }
  });

  test("migrates v7 sessions to explicit snapshots on the current voice model", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(
      ledger,
      "legacy-voice",
      "openai",
      "desktop",
      operatorBinding("legacy-voice", "legacy-opencode"),
    );
    ledger.database.exec(`
      DROP TABLE voice_session_settings;
      DROP TABLE voice_settings_defaults;
      PRAGMA user_version = 7;
    `);
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.defaultSettings().settings.realtime.model).toBe("gpt-live-1.2");
    expect(ledger.sessionSettings("legacy-voice")).toMatchObject({
      state: "applied",
      desired: {
        realtime: { model: "gpt-live-1.2" },
        operator: DEFAULT_VOICE_SETTINGS.operator,
      },
    });
    ledger.close();
  });

  test("moves stored Realtime voice models to GPT-Live", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(
      ledger,
      "realtime-voice",
      "openai",
      "desktop",
      operatorBinding("realtime-voice", "realtime-thread"),
    );
    const stored = JSON.stringify({
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "gpt-realtime-2.1-mini" },
    });
    ledger.database
      .query("UPDATE voice_settings_defaults SET settings_json = ? WHERE singleton = 1")
      .run(stored);
    ledger.database
      .query("UPDATE voice_session_settings SET desired_json = ?, applied_json = ?")
      .run(stored, stored);
    ledger.database.exec("PRAGMA user_version = 25");
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.defaultSettings().settings).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(ledger.sessionSettings("realtime-voice")).toMatchObject({
      desired: DEFAULT_VOICE_SETTINGS,
      applied: DEFAULT_VOICE_SETTINGS,
    });
    ledger.close();
  });

  test("upgrades stored gpt-live-1.1 voice settings on a v10.25.0 (v64) ledger to v66 gpt-live-1.2", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(
      ledger,
      "live-1-1-voice",
      "openai",
      "desktop",
      operatorBinding("live-1-1-voice", "live-1-1-thread"),
    );
    const stored = JSON.stringify({
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "gpt-live-1.1" },
    });
    ledger.database
      .query("UPDATE voice_settings_defaults SET settings_json = ? WHERE singleton = 1")
      .run(stored);
    ledger.database
      .query("UPDATE voice_session_settings SET desired_json = ?, applied_json = ?")
      .run(stored, stored);
    ledger.database.exec("PRAGMA user_version = 64");
    ledger.close();

    ledger = t3Ledger(path);
    const userVersion = ledger.database
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    expect(userVersion).toBe(SCHEMA_VERSION);
    expect(ledger.defaultSettings().settings).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(ledger.sessionSettings("live-1-1-voice")).toMatchObject({
      desired: DEFAULT_VOICE_SETTINGS,
      applied: DEFAULT_VOICE_SETTINGS,
    });
    ledger.close();
  });

  test("opens a v26 ledger whose stored settings carry the removed Realtime audio settings", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(
      ledger,
      "v26-voice",
      "openai",
      "desktop",
      operatorBinding("v26-voice", "v26-thread"),
    );
    const operator = {
      provider_instance_id: "codex",
      model: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", value: "high" }],
      runtime_mode: "auto-accept-edits",
      settle_on_hangup: false,
    };
    const stored = (input: object) =>
      JSON.stringify({
        schema_version: 3,
        persona_id: "sky",
        realtime: { provider: "openai", model: "gpt-live-1.1", audio: { input } },
        operator,
      });
    const applied = stored({
      noise_reduction: null,
      turn_detection: { type: "server_vad", threshold: 0.5 },
    });
    // A live audio change that was staged but never applied.
    const desired = stored({
      noise_reduction: { type: "far_field" },
      turn_detection: { type: "semantic_vad", eagerness: "low" },
    });
    ledger.database
      .query("UPDATE voice_settings_defaults SET settings_json = ? WHERE singleton = 1")
      .run(desired);
    ledger.database
      .query(
        `UPDATE voice_session_settings
         SET desired_revision = 2, applied_revision = 1, apply_state = 'pending',
             desired_json = ?, applied_json = ?`,
      )
      .run(desired, applied);
    ledger.database.exec("PRAGMA user_version = 26");
    ledger.close();

    ledger = t3Ledger(path);
    const expected = {
      schema_version: 3,
      persona_id: "sky",
      realtime: { provider: "openai", model: "gpt-live-1.2" },
      operator,
    };
    expect(ledger.defaultSettings().settings).toEqual(expected as never);
    expect(ledger.sessionSettings("v26-voice")).toMatchObject({
      desiredRevision: 2,
      appliedRevision: 2,
      state: "applied",
      desired: expected,
      applied: expected,
    });
    const columns = [
      ...ledger.database
        .query<{ json: string }, []>("SELECT settings_json AS json FROM voice_settings_defaults")
        .all(),
      ...ledger.database
        .query<{ json: string }, []>(
          "SELECT desired_json AS json FROM voice_session_settings UNION ALL SELECT applied_json FROM voice_session_settings",
        )
        .all(),
    ];
    expect(columns).toHaveLength(3);
    for (const { json } of columns) {
      expect(json).not.toContain("audio");
      expect(json).not.toContain("turn_detection");
      expect(json).not.toContain("noise_reduction");
    }
    ledger.close();
  });

  test("migrates v2 OpenCode thinking-effort settings to the T3 operator selection", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(
      ledger,
      "v2-voice",
      "openai",
      "desktop",
      operatorBinding("v2-voice", "v2-opencode"),
    );
    const { operator: _operator, ...rest } = DEFAULT_VOICE_SETTINGS;
    const v2 = JSON.stringify({
      ...rest,
      schema_version: 2,
      // Settings of this era also carried the Realtime-only audio input settings.
      realtime: {
        ...rest.realtime,
        audio: {
          input: { noise_reduction: null, turn_detection: { type: "server_vad", threshold: 0.5 } },
        },
      },
      operator: { thinking_effort: "high" },
    });
    ledger.database
      .query("UPDATE voice_settings_defaults SET schema_version = 2, settings_json = ?")
      .run(v2);
    ledger.database
      .query(
        "UPDATE voice_session_settings SET schema_version = 2, desired_json = ?, applied_json = ?",
      )
      .run(v2, v2);
    ledger.database.exec("PRAGMA user_version = 24");
    ledger.close();

    ledger = t3Ledger(path);
    const expected = {
      ...DEFAULT_VOICE_SETTINGS.operator,
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "priority" },
      ],
    };
    expect(ledger.defaultSettings().settings).toMatchObject({
      schema_version: 3,
      operator: expected,
    });
    expect(ledger.sessionSettings("v2-voice")).toMatchObject({
      desired: { schema_version: 3, operator: expected },
      applied: { schema_version: 3, operator: expected },
    });
    ledger.close();
  });

  test("persists identity-fenced coordinator reports without directly changing parent or voice state", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    startCoordinatorParent(ledger);
    const epoch = ledger.resumeSessionConnection("session-1", "openai", "desktop");
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    expect(issued.task).toMatchObject({
      workerTaskId: "worker-task-1",
      state: "active",
      highestReportSequence: 0,
    });
    expect(issued.reportCapability.length).toBeGreaterThanOrEqual(32);
    expect(
      ledger.database
        .query<{ capability_verifier: string }, [string]>(`
          SELECT capability_verifier FROM coordinator_worker_tasks WHERE worker_task_id = ?
        `)
        .get("worker-task-1")?.capability_verifier,
    ).not.toBe(issued.reportCapability);

    const beforeReports = ledger.replay("session-1", 0).events;
    const status = workerReport(issued.reportCapability);
    expect(ledger.commitCoordinatorWorkerReport(status)).toMatchObject({
      duplicate: false,
      report: { kind: "status", sequence: 1, deliveryState: "pending" },
    });
    expect(ledger.commitCoordinatorWorkerReport(status).duplicate).toBeTrue();
    for (const mismatch of [
      { delegationId: "wrong-delegation" },
      { taskId: "wrong-task" },
      { coordinatorOpenCodeSessionId: "wrong-coordinator" },
      { expectedThreadGeneration: 2 },
      { expectedContextEpoch: 2 },
    ])
      expect(() =>
        ledger.commitCoordinatorWorkerReport(
          workerReport(issued.reportCapability, {
            ...mismatch,
            reportId: `worker-report-mismatch-${Object.keys(mismatch)[0]}`,
            sequence: 2,
          }),
        ),
      ).toThrow("identity mismatch");
    expect(() =>
      ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability, {
          reportId: "worker-report-principal",
          sequence: 2,
          workerPrincipalId: "wrong-principal",
        }),
      ),
    ).toThrow("identity mismatch");
    expect(() =>
      ledger.commitCoordinatorWorkerReport(
        workerReport("x".repeat(43), { reportId: "worker-report-capability", sequence: 2 }),
      ),
    ).toThrow("authorization failed");
    expect(() =>
      ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability, { reportId: "worker-report-sequence" }),
      ),
    ).toThrow("is not after 1");

    const secondIssue = coordinatorWorkerIssue({
      workerTaskId: "worker-task-2",
      workerPrincipalId: "worker-principal-2",
    });
    const second = ledger.issueCoordinatorWorkerTask(secondIssue);
    expect(() =>
      ledger.commitCoordinatorWorkerReport(
        workerReport(second.reportCapability, {
          workerTaskId: "worker-task-2",
          workerPrincipalId: "worker-principal-2",
          reportId: "worker-report-1",
          kind: "completed",
          summary: "Second worker finished",
        }),
      ),
    ).toThrow("report_id_reuse");
    const secondCompleted = ledger.commitCoordinatorWorkerReport(
      workerReport(second.reportCapability, {
        workerTaskId: "worker-task-2",
        workerPrincipalId: "worker-principal-2",
        reportId: "worker-report-second-completed",
        kind: "completed",
        summary: "Second worker finished",
      }),
    ).report;
    ledger.consumeCoordinatorWorkerReport({
      ...secondIssue,
      reportId: secondCompleted.reportId,
    });

    const decision = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        reportId: "worker-report-decision",
        sequence: 2,
        kind: "decision_needed",
        summary: "Need the target configuration",
      }),
    ).report;
    expect(ledger.replay("session-1", 0).events).toEqual(beforeReports);
    expect(
      ledger
        .voiceUpdateProjection({
          voiceSessionId: "session-1",
          delegationId: "delegation-1",
          taskId: "task-1",
          connectionEpoch: epoch,
          expectedThreadGeneration: 1,
          expectedContextEpoch: 1,
          afterSourceSequence: 0,
        })
        .updates.map((update) => update.kind),
    ).toEqual(["accepted"]);

    ledger.appendTaskEvent("command-1", {
      eventId: "coordinator-question",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskQuestion",
      payload: {
        questionId: "question-1",
        prompt: "Choose the target",
        questions: [
          {
            header: "Target",
            question: "Which target should the coordinator use?",
            options: [{ label: "Debug", description: "Use the debug target" }],
          },
        ],
      },
    });
    expect(
      ledger.consumeCoordinatorWorkerReport({
        ...coordinatorWorkerIssue(),
        reportId: decision.reportId,
      }).report.deliveryState,
    ).toBe("consumed");
    expect(
      ledger
        .voiceUpdateProjection({
          voiceSessionId: "session-1",
          delegationId: "delegation-1",
          taskId: "task-1",
          connectionEpoch: epoch,
          expectedThreadGeneration: 1,
          expectedContextEpoch: 1,
          afterSourceSequence: 0,
        })
        .updates.map((update) => update.kind),
    ).toEqual(["accepted", "waiting_for_question"]);

    const completed = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        reportId: "worker-report-completed",
        sequence: 3,
        kind: "completed",
        summary: "Focused build passed",
        provenance: { verificationState: "passed", artifactRefs: ["build:focused"] },
      }),
    ).report;
    expect(ledger.coordinatorWorkerTask("worker-task-1")).toMatchObject({
      state: "completed",
      highestReportSequence: 3,
    });
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("waiting_terminal");
    expect(
      ledger
        .voiceUpdateProjection({
          voiceSessionId: "session-1",
          delegationId: "delegation-1",
          taskId: "task-1",
          connectionEpoch: epoch,
          expectedThreadGeneration: 1,
          expectedContextEpoch: 1,
          afterSourceSequence: 0,
        })
        .updates.some((update) => update.terminal),
    ).toBeFalse();
    expect(() =>
      ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability, { reportId: "worker-report-late", sequence: 4 }),
      ),
    ).toThrow("is completed");
    const persistedReports = JSON.stringify(ledger.coordinatorWorkerReports("worker-task-1"));
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.coordinatorWorkerTask("worker-task-1")).toMatchObject({
      state: "completed",
      highestReportSequence: 3,
    });
    expect(
      ledger.coordinatorWorkerReports("worker-task-1").map((report) => report.reportId),
    ).toEqual(["worker-report-1", "worker-report-decision", "worker-report-completed"]);
    expect(JSON.stringify(ledger.coordinatorWorkerReports("worker-task-1"))).toBe(persistedReports);
    expect(JSON.stringify(ledger.coordinatorWorkerReports("worker-task-1"))).not.toContain(
      issued.reportCapability,
    );
    expect(
      ledger.consumeCoordinatorWorkerReport({
        ...coordinatorWorkerIssue(),
        reportId: completed.reportId,
      }).report.deliveryState,
    ).toBe("consumed");
    ledger.close();
  });

  test("blocks Reset separately for active coordinator child work and pending report delivery", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    expect(() =>
      ledger.appendTaskEvent("command-1", {
        eventId: "coordinator-parent-completed-too-early",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "Coordinator synthesis complete" },
      }),
    ).toThrow("outstanding coordinator child work");
    expect(() =>
      resetBoundSession(
        ledger,
        resetCommand(epoch),
        operatorBinding("session-1", "opencode-after-reset", 2, 2),
      ),
    ).toThrow("outstanding coordinator child work");
    expect(() =>
      ledger.createDeletionPreview("actor-1", {
        scope: { kind: "session", sessionId: "session-1" },
      }),
    ).toThrow("outstanding coordinator child work");

    const report = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        reportId: "worker-report-terminal",
        kind: "completed",
        summary: "Worker finished",
      }),
    ).report;
    expect(() =>
      resetBoundSession(
        ledger,
        resetCommand(epoch),
        operatorBinding("session-1", "opencode-after-reset", 2, 2),
      ),
    ).toThrow("coordinator report delivery");
    expect(() =>
      ledger.createDeletionPreview("actor-1", {
        scope: { kind: "session", sessionId: "session-1" },
      }),
    ).toThrow("coordinator report delivery");
    ledger.consumeCoordinatorWorkerReport({
      ...coordinatorWorkerIssue(),
      reportId: report.reportId,
    });
    ledger.appendTaskEvent("command-1", {
      eventId: "coordinator-parent-completed",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Coordinator synthesis complete" },
    });
    expect(
      ledger.claimDelegationCallback(
        "delegation-1",
        "session-1",
        "rtc-coordinator",
        "call-coordinator",
      ),
    ).not.toBeNull();
    expect(
      ledger.completeDelegationCallback(
        "delegation-1",
        "session-1",
        "rtc-coordinator",
        "call-coordinator",
      ),
    ).not.toBeNull();
    expect(
      resetBoundSession(
        ledger,
        resetCommand(epoch),
        operatorBinding("session-1", "opencode-after-reset", 2, 2),
      ).outcome.reset,
    ).toMatchObject({ threadGeneration: 2, contextEpoch: 2 });
    ledger.close();
  });

  test("recovers pending coordinator reports in deterministic parent order", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    const status = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability),
    ).report;
    const completed = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        reportId: "worker-report-completed",
        sequence: 2,
        kind: "completed",
        summary: "Worker completed the bounded task",
      }),
    ).report;
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId)).toEqual([
      status.reportId,
      completed.reportId,
    ]);
    ledger.consumeCoordinatorWorkerReport({
      ...coordinatorWorkerIssue(),
      reportId: status.reportId,
    });
    expect(ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId)).toEqual([
      completed.reportId,
    ]);
    ledger.close();
  });

  test("atomically abandons coordinator children when the parent fails or is cancelled", () => {
    for (const terminal of ["TaskFailed", "TaskCancelled"] as const) {
      const ledger = new Ledger(":memory:");
      startCoordinatorParent(ledger);
      const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
      const report = ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability),
      ).report;
      ledger.deferCoordinatorParentCompletion({
        sessionId: "session-1",
        taskId: "task-1",
        operatorSessionId: "opencode-coordinator",
        eventId: `deferred-${terminal}`,
      });
      ledger.appendTaskEvent(
        "command-1",
        terminal === "TaskFailed"
          ? {
              eventId: "parent-failed",
              source: "operator",
              ingestionPolicy: "eligible",
              type: terminal,
              payload: { code: "failed", message: "failed", retryable: false },
            }
          : {
              eventId: "parent-cancelled",
              source: "operator",
              ingestionPolicy: "eligible",
              type: terminal,
              payload: {},
            },
      );
      expect(ledger.coordinatorWorkerTask("worker-task-1")?.state).toBe("completed");
      expect(ledger.coordinatorWorkerReportDisposition(report.reportId)).toBe("parent_terminal");
      expect(ledger.pendingCoordinatorWorkerReports()).toEqual([]);
      expect(ledger.hasOutstandingCoordinatorWork("session-1", "task-1")).toBeFalse();
      expect(ledger.coordinatorParentCompletionDeferral("session-1", "task-1")).toBeUndefined();
      expect(() =>
        ledger.commitCoordinatorWorkerReport(
          workerReport(issued.reportCapability, { reportId: "late-report", sequence: 2 }),
        ),
      ).toThrow("is completed");
      ledger.close();
    }
  });

  test("fences reports for superseded coordinator bindings without lifecycle blockage", () => {
    const ledger = new Ledger(":memory:");
    startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    const report = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability),
    ).report;
    ledger.database
      .query("UPDATE operator_thread_bindings SET status = 'superseded' WHERE voice_session_id = ?")
      .run("session-1");
    expect(ledger.fenceSupersededCoordinatorReports()).toBe(1);
    expect(ledger.coordinatorWorkerReportDisposition(report.reportId)).toBe("binding_superseded");
    expect(ledger.pendingCoordinatorWorkerReports()).toEqual([]);
    expect(ledger.hasOutstandingCoordinatorWork("session-1", "task-1")).toBeFalse();
    ledger.close();
  });

  test("bounds durable nonterminal reports while reserving completion capacity", () => {
    const ledger = new Ledger(":memory:");
    startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    const finalSequence = 1_001;
    for (let sequence = 1; sequence < finalSequence; sequence += 1)
      ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability, {
          reportId: `status-${sequence}`,
          sequence,
          summary: `Status ${sequence}`,
        }),
      );
    const completed = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        reportId: `completed-${finalSequence}`,
        sequence: finalSequence,
        kind: "completed",
        summary: "Completed",
      }),
    ).report;
    expect(ledger.coordinatorWorkerReports(issued.task.workerTaskId)).toHaveLength(
      COORDINATOR_REPORT_LIMITS.maxPendingNonterminalReports + 1,
    );
    expect(
      ledger.database
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM coordinator_worker_reports WHERE worker_task_id = ?",
        )
        .get(issued.task.workerTaskId)?.count,
    ).toBe(COORDINATOR_REPORT_LIMITS.maxPendingNonterminalReports + 1);
    expect(
      ledger.database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM coordinator_report_terminal_dispositions",
        )
        .get()?.count,
    ).toBe(0);
    expect(ledger.coordinatorWorkerReportDisposition("status-1")).toBeUndefined();
    expect(ledger.pendingCoordinatorWorkerReports()).toHaveLength(
      COORDINATOR_REPORT_LIMITS.maxPendingNonterminalReports + 1,
    );
    expect(ledger.pendingCoordinatorWorkerReports().at(-1)?.reportId).toBe(completed.reportId);
    ledger.close();
  });

  test("records the synthesis boundary only when a completed report is consumed", () => {
    const ledger = new Ledger(":memory:");
    startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    const report = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, { kind: "completed" }),
    ).report;
    expect(ledger.claimCoordinatorWorkerReportDelivery(report.reportId)).toBeTrue();
    ledger.appendTaskEvent("command-1", {
      eventId: "pre-consumption-final",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: "pre", text: "Too early" },
    });
    ledger.consumeCoordinatorWorkerReport({
      ...coordinatorWorkerIssue(),
      reportId: report.reportId,
    });
    expect(ledger.hasOutstandingCoordinatorWork("session-1", "task-1")).toBeTrue();
    ledger.appendTaskEvent("command-1", {
      eventId: "post-consumption-final",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: "post", text: "Authoritative synthesis" },
    });
    expect(ledger.hasOutstandingCoordinatorWork("session-1", "task-1")).toBeFalse();
    ledger.close();
  });

  test("migrates pre-report ledgers without inferring coordinator child state", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    startCoordinatorParent(ledger);
    ledger.database.exec(`
      DROP TABLE coordinator_worker_reports;
      DROP TABLE coordinator_worker_tasks;
      PRAGMA user_version = 11;
    `);
    ledger.close();

    ledger = new Ledger(path);
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM coordinator_worker_tasks")
        .get()?.count,
    ).toBe(0);
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("waiting_terminal");
    ledger.close();
  });

  test("materializes only a bounded normalized parent completion after the call expires", () => {
    const ledger = new Ledger(":memory:");
    startCoordinatorParent(ledger);
    const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
    const child = ledger.commitCoordinatorWorkerReport(
      workerReport(issued.reportCapability, {
        kind: "completed",
        summary: "SECRET_CHILD_REPORT",
      }),
    ).report;
    expect(() => ledger.createLateOutcomeCandidate(lateOutcomeRequest(child.sequence))).toThrow(
      "eligible expired-call terminal callback",
    );
    ledger.consumeCoordinatorWorkerReport({
      ...coordinatorWorkerIssue(),
      reportId: child.reportId,
    });
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "parent-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "The project builds successfully." },
    });
    const first = ledger.createLateOutcomeCandidate(lateOutcomeRequest(terminal.sequence));
    expect(first).toMatchObject({
      duplicate: false,
      candidate: {
        state: "hidden",
        information: "The project builds successfully.",
        informationUtf8Bytes: 32,
      },
    });
    expect(ledger.createLateOutcomeCandidate(lateOutcomeRequest(terminal.sequence))).toEqual({
      duplicate: true,
      candidate: first.candidate,
    });
    expect(
      ledger.claimDelegationCallback(
        "delegation-1",
        "session-1",
        "rtc-coordinator",
        "call-coordinator",
      ),
    ).toBeNull();
    expect(
      ledger.recoverEligibleDelegations({
        sessionId: "session-1",
        providerSessionId: "rtc-coordinator",
      }),
    ).toEqual([]);
    expect(JSON.stringify(first.candidate)).not.toContain("SECRET_CHILD_REPORT");
    ledger.close();
  });

  test("keeps out why a parent failed or stopped unless it is given the reason", () => {
    for (const [name, event, information] of [
      [
        "failed",
        {
          eventId: "failed-terminal",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskFailed",
          payload: { code: "failed", message: "SECRET_FAILURE", retryable: false },
        },
        "The requested work could not be completed. What was done by then stays done.",
      ],
      [
        "cancelled",
        {
          eventId: "cancelled-terminal",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCancelled",
          payload: { reason: "SECRET_CANCELLATION" },
        },
        "The requested work stopped before it was finished. The owner did not cancel it.",
      ],
      [
        "cancelled-by-owner",
        {
          eventId: "owner-cancelled-terminal",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCancelled",
          payload: {},
        },
        "The requested work was cancelled.",
      ],
    ] as const) {
      const ledger = new Ledger(":memory:");
      startCoordinatorParent(ledger);
      const terminal = ledger.appendTaskEvent("command-1", event as EventDraft);
      const candidate = ledger.createLateOutcomeCandidate(
        lateOutcomeRequest(terminal.sequence, { candidateId: `candidate-${name}` }),
      ).candidate;
      expect(candidate).toMatchObject({ terminalKind: event.type, information });
      expect(JSON.stringify(candidate)).not.toContain("SECRET_");
      ledger.close();
    }
  });

  test("a reason for the owner's own call is part of the outcome, however long it is", () => {
    for (const reason of ["The calendar did not answer.", "🧪".repeat(600)]) {
      const ledger = new Ledger(":memory:");
      startCoordinatorParent(ledger);
      const terminal = ledger.appendTaskEvent("command-1", {
        eventId: "failed-terminal",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskFailed",
        payload: { code: "operator_failed", message: reason, retryable: false },
      });
      expect(ledger.wasToldWithoutReason(terminal)).toBe(false);
      const { information } = ledger.createLateOutcomeCandidate(
        lateOutcomeRequest(terminal.sequence),
        reason,
      ).candidate;
      expect(information).toStartWith(
        `The requested work could not be completed. What was done by then stays done. Reason: ${reason.slice(0, 20)}`,
      );
      expect(information.includes(reason) || information.endsWith("in the conversation.")).toBe(
        true,
      );
      ledger.close();
    }
  });

  test("rejects non-parent and empty late outcome sources", () => {
    for (const [name, event, expected] of [
      [
        "non-parent",
        {
          eventId: "non-parent-terminal",
          source: "system",
          ingestionPolicy: "eligible",
          type: "TaskCompleted",
          payload: { summary: "This did not come from the coordinator." },
        },
        "normalized parent terminal event",
      ],
      [
        "empty",
        {
          eventId: "empty-terminal",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCompleted",
          payload: {},
        },
        "no user-safe summary",
      ],
    ] as const) {
      const ledger = new Ledger(":memory:");
      startCoordinatorParent(ledger);
      const terminal = ledger.appendTaskEvent("command-1", event as EventDraft);
      expect(() =>
        ledger.createLateOutcomeCandidate(
          lateOutcomeRequest(terminal.sequence, { candidateId: `candidate-${name}` }),
        ),
      ).toThrow(expected);
      expect(
        ledger.database
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM late_outcome_candidates")
          .get()?.count,
      ).toBe(0);
      ledger.close();
    }
  });

  test("claims directly relevant current-context presentation exactly once", () => {
    const ledger = new Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "present-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "The search found three matching records." },
    });
    ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence, { outcomeKind: "search" }),
    );
    expect(
      ledger.claimLateOutcomePresentation(
        lateOutcomePresentation(epoch, terminal.sequence, { relevance: "vague" }),
      ),
    ).toEqual({ action: "hide", reason: "relevance_not_direct" });
    expect(
      ledger.claimLateOutcomePresentation(
        lateOutcomePresentation(epoch, terminal.sequence, { causalTaskIds: ["other-task"] }),
      ),
    ).toEqual({ action: "hide", reason: "unlinked" });
    expect(
      ledger.claimLateOutcomePresentation(
        lateOutcomePresentation(epoch, terminal.sequence, {
          currentVoiceSessionId: "session-2",
        }),
      ),
    ).toEqual({ action: "hide", reason: "session_mismatch" });
    const claimed = ledger.claimLateOutcomePresentation(
      lateOutcomePresentation(epoch, terminal.sequence),
    );
    expect(claimed).toEqual({
      action: "present",
      reason: "eligible",
      materialization: {
        policyVersion: 1,
        information: "The search found three matching records.",
      },
    });
    expect(JSON.stringify(claimed)).not.toMatch(/candidate-|delegation-|task-|session-|provider/i);
    expect(
      ledger.claimLateOutcomePresentation(lateOutcomePresentation(epoch, terminal.sequence)),
    ).toEqual({ action: "hide", reason: "already_presented" });
    expect(ledger.lateOutcomeCandidate("candidate-1")?.state).toBe("presented");
    expect(ledger.lateOutcomeDecisionTelemetry()).toMatchObject({
      policyVersion: 1,
      total: 5,
      reasons: {
        eligible: 1,
        already_presented: 1,
        relevance_not_direct: 1,
        session_mismatch: 1,
        unlinked: 1,
      },
    });
    ledger.close();
  });

  test("recovers byte-equivalently, fences automatic re-entry after Reset, and permits exact retrieval", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startCoordinatorParent(ledger);
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "restart-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "The research confirms the documented limit is 128 items." },
    });
    const created = ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence, { outcomeKind: "research" }),
    ).candidate;
    const serialized = JSON.stringify(created);
    ledger.close();

    ledger = t3Ledger(path);
    expect(JSON.stringify(ledger.lateOutcomeCandidate("candidate-1"))).toBe(serialized);
    expect(
      resetBoundSession(
        ledger,
        resetCommand(epoch),
        operatorBinding("session-1", "opencode-after-reset", 2, 2),
      ).outcome.reset,
    ).toMatchObject({ threadGeneration: 2, contextEpoch: 2 });
    expect(
      ledger.claimLateOutcomePresentation(
        lateOutcomePresentation(epoch, terminal.sequence, {
          expectedCurrentThreadGeneration: 2,
          expectedCurrentContextEpoch: 2,
        }),
      ),
    ).toEqual({ action: "hide", reason: "context_epoch_mismatch" });
    expect(
      ledger.claimLatestLateOutcomeRecovery({
        ...clientDeliveryFence(epoch, {
          expectedThreadGeneration: 2,
          expectedContextEpoch: 2,
        }),
        requestId: "8a41c4df-32e8-43fe-afc4-1b823706c943",
      }),
    ).toBeNull();
    expect(
      ledger.claimLateOutcomeExplicitRetrieval(lateOutcomeIdentity(terminal.sequence)),
    ).toEqual({
      action: "retrieve",
      reason: "explicitly_retrieved",
      materialization: {
        policyVersion: 1,
        information: "The research confirms the documented limit is 128 items.",
      },
    });
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.lateOutcomeCandidate("candidate-1")).toMatchObject({
      state: "explicitly_retrieved",
      claimedAt: expect.any(String),
    });
    expect(ledger.lateOutcomeDecisionTelemetry()).toMatchObject({
      total: 2,
      reasons: { context_epoch_mismatch: 1, explicitly_retrieved: 1 },
    });
    ledger.close();
  });

  test("a result from before a Reset, and the note for the voice with it, reach no later call", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "result-with-note",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: {
        summary: "The kayak is ordered.",
        forVoice: "Tell them that the kayak comes on Friday.",
      },
    });
    const reset = () =>
      resetBoundSession(
        ledger,
        resetCommand(epoch),
        operatorBinding("session-1", "opencode-after-reset", 2, 2),
      );
    // A Reset has to wait while a call can still be handed the result.
    expect(reset).toThrow("outstanding delegation callback");
    expect(ledger.recoverEligibleDelegations()).toHaveLength(1);

    const { information } = ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence),
    ).candidate;
    expect(information).toBe("The kayak is ordered.\n\nTell them that the kayak comes on Friday.");
    expect(ledger.hiddenLateOutcomeReentries("session-1")).toHaveLength(1);
    // The owner may read the note instead. It belongs to no task.
    ledger.appendEvent("session-1", epoch, {
      eventId: "voice-note:result-with-note",
      source: "system",
      ingestionPolicy: "exclude",
      type: "AssistantTurnFinal",
      payload: {
        turnId: "voice-note:result-with-note",
        text: "Tell them that the kayak comes on Friday.",
      },
    });

    reset();
    expect(ledger.recoverEligibleDelegations()).toEqual([]);
    expect(ledger.hiddenLateOutcomeReentries("session-1")).toEqual([]);
    const fence = clientDeliveryFence(epoch, {
      expectedThreadGeneration: 2,
      expectedContextEpoch: 2,
    });
    const requestId = "00000000-0000-4000-8000-000000000001";
    expect(ledger.claimLatestLateOutcomeRecovery({ ...fence, requestId })).toBeNull();
    expect(
      ledger.claimLatestLateOutcomeReentry({
        ...fence,
        requestId,
        candidateId: "candidate-1",
        delegationId: "delegation-1",
        taskId: "task-1",
        terminalEventSequence: terminal.sequence,
      }),
    ).toBeNull();
    const { snapshot } = ledger.captureContextSnapshot({
      snapshotId: "next-call",
      voiceSessionId: "session-1",
      connectionEpoch: epoch,
      expectedThreadGeneration: 2,
      expectedContextEpoch: 2,
    });
    expect(snapshot).toMatchObject({ dialogue: [], tasks: [] });
    ledger.close();
  });

  test("a late delivery says which task its result is of, also when another reads the same", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const originEventSequence = ledger.sessionEventSequence("session-1");
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Done." },
    });
    ledger.recoverEligibleDelegations();
    ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence, { originEventSequence }),
    );
    ledger.database.run(`
      INSERT INTO late_outcome_candidates
      SELECT 'another', session_id, delegation_id, 'another-task', terminal_event_sequence,
        origin_event_sequence, policy_version, thread_generation, context_epoch, outcome_kind,
        terminal_kind, information, information_utf8_bytes, state, created_at, updated_at,
        claimed_at
      FROM late_outcome_candidates
    `);
    const told: string[][] = [];
    ledger.onLateResult = (sessionId, result) =>
      told.push(ledger.lateResultTasks(sessionId, result));
    const request = {
      ...clientDeliveryFence(epoch),
      requestId: "00000000-0000-4000-8000-000000000001",
      candidateId: "candidate-1",
      delegationId: "delegation-1",
      taskId: "task-1",
      terminalEventSequence: terminal.sequence,
    };
    const { delivery } = ledger.claimLatestLateOutcomeReentry(request, "command-1")!;
    // It is read again from the ledger, as after a restart, and the client is told no more for it.
    const again = ledger.clientDeliveries({ ...clientDeliveryFence(epoch), afterCursor: 0 });
    expect(again.deliveries).toEqual([delivery]);
    expect(told).toEqual([["task-1"], ["task-1"]]);
    expect(JSON.stringify(delivery.payload)).not.toContain("candidate");
    ledger.close();
  });

  test("what was handed out before a Reset is not told after it, and limits no call", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const originEventSequence = ledger.sessionEventSequence("session-1");
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "The kayak is ordered." },
    });
    ledger.recoverEligibleDelegations();
    ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence, { originEventSequence }),
    );
    const request = {
      ...clientDeliveryFence(epoch),
      requestId: "00000000-0000-4000-8000-000000000001",
      candidateId: "candidate-1",
      delegationId: "delegation-1",
      taskId: "task-1",
      terminalEventSequence: terminal.sequence,
    };
    const limiting = () =>
      ledger.lateResultTasks("session-1", { information: "The kayak is ordered." });
    const { delivery } = ledger.claimLatestLateOutcomeReentry(request, "command-1")!;
    expect(limiting()).toEqual(["task-1"]);
    ledger.acknowledgeClientDelivery({
      ...clientDeliveryFence(epoch),
      throughCursor: delivery.cursor,
      receipt: "local_client",
    });

    resetBoundSession(
      ledger,
      resetCommand(epoch),
      operatorBinding("session-1", "opencode-after-reset", 2, 2),
    );
    expect(limiting()).toEqual([]);
    expect(
      ledger.claimLatestLateOutcomeReentry({
        ...request,
        ...clientDeliveryFence(epoch, { expectedThreadGeneration: 2, expectedContextEpoch: 2 }),
      }),
    ).toBeNull();
    ledger.close();
  });

  test("claims automatic re-entry once when the operator answers after media closes", () => {
    const ledger = new Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const originEventSequence = ledger.sessionEventSequence("session-1");
    ledger.appendTaskEvent("command-1", {
      eventId: "operator-reply",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: "operator-turn", text: "Automatic result" },
    });
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "automatic-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Automatic result" },
    });
    ledger.createLateOutcomeCandidate(
      lateOutcomeRequest(terminal.sequence, { originEventSequence }),
    );
    const request = {
      ...clientDeliveryFence(epoch),
      requestId: "00000000-0000-4000-8000-000000000001",
      candidateId: "candidate-1",
      delegationId: "delegation-1",
      taskId: "task-1",
      terminalEventSequence: terminal.sequence,
    };
    expect(ledger.claimLatestLateOutcomeReentry(request)).toBeNull();
    expect(ledger.claimLatestLateOutcomeReentry(request, "command-1")).toMatchObject({
      duplicate: false,
      delivery: {
        deliveryId: "late-outcome-reentry:candidate-1",
        payload: {
          kind: "late_outcome",
          outcome: { presentation: "automatic_reentry", information: "Automatic result" },
        },
      },
    });
    expect(ledger.claimLatestLateOutcomeReentry(request)).toMatchObject({ duplicate: true });
    expect(ledger.lateOutcomeCandidate("candidate-1")?.state).toBe("presented");
    ledger.close();
  });

  test.each([
    ["UserTurnFinal", "desktop"],
    ["AssistantTurnFinal", "openai"],
    ["AssistantTurnFinal", "operator"],
  ] as const)("suppresses automatic re-entry after unrelated %s from %s", (type, source) => {
    const fenced = new Ledger(":memory:");
    const fencedEpoch = startCoordinatorParent(fenced);
    const originEventSequence = fenced.sessionEventSequence("session-1");
    const turn = {
      eventId: "unrelated-turn",
      source,
      ingestionPolicy: "eligible",
      type,
      payload: { turnId: "unrelated-turn", text: "I have moved on" },
    } as const;
    if (type === "AssistantTurnFinal") fenced.appendEvent("session-1", fencedEpoch, turn);
    const fencedTerminal = fenced.appendTaskEvent("command-1", {
      eventId: "automatic-superseded-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Superseded result" },
    });
    fenced.createLateOutcomeCandidate(
      lateOutcomeRequest(fencedTerminal.sequence, { originEventSequence }),
    );
    if (type === "UserTurnFinal") fenced.appendEvent("session-1", fencedEpoch, turn);
    expect(
      fenced.claimLatestLateOutcomeReentry(
        {
          ...clientDeliveryFence(fencedEpoch),
          requestId: "00000000-0000-4000-8000-000000000002",
          candidateId: "candidate-1",
          delegationId: "delegation-1",
          taskId: "task-1",
          terminalEventSequence: fencedTerminal.sequence,
        },
        "command-1",
      ),
    ).toBeNull();
    expect(fenced.lateOutcomeCandidate("candidate-1")?.state).toBe("hidden");
    fenced.close();
  });

  test("migrates pre-late-outcome ledgers without inferring candidates", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    startCoordinatorParent(ledger);
    ledger.database.exec(`
      DROP TABLE late_outcome_decision_counts;
      DROP TABLE late_outcome_candidates;
      PRAGMA user_version = 12;
    `);
    ledger.close();

    ledger = new Ledger(path);
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM late_outcome_candidates")
        .get()?.count,
    ).toBe(0);
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("waiting_terminal");
    ledger.close();
  });

  test("durably records terminal delegation callbacks with exact tuple CAS", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "android",
      operatorBinding("session-1", "opencode-delegation"),
    );
    const delegation: DelegationInput = {
      delegationId: "delegation-1",
      sessionId: "session-1",
      taskId: "task-1",
      commandId: "command-1",
      providerSessionId: "rtc-1",
      providerCallId: "call-1",
    };
    ledger.commitCommand(
      command(epoch),
      () => [accepted("accepted-delegation")],
      undefined,
      delegation,
    );
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("waiting_terminal");
    ledger.appendTaskEvent("command-1", {
      eventId: "completed-delegation",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskCompleted",
      payload: { summary: "done" },
    });
    expect(
      ledger.recoverEligibleDelegations({ sessionId: "session-1", providerSessionId: "rtc-1" }),
    ).toMatchObject([{ terminalEventSequence: 2 }]);
    ledger.commitCommand(
      command(epoch, { commandId: "command-2", eventId: "request-2", taskId: "task-2" }),
      () => [{ ...accepted("accepted-second-delegation"), taskId: "task-2" }],
      undefined,
      {
        ...delegation,
        delegationId: "delegation-2",
        taskId: "task-2",
        commandId: "command-2",
        providerCallId: "call-2",
      },
    );
    ledger.appendTaskEvent("command-2", {
      eventId: "completed-second-delegation",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-2",
      type: "TaskCompleted",
      payload: { summary: "Also done" },
    });
    const snapshot = ledger.recoverEligibleDelegations({
      sessionId: "session-1",
      providerSessionId: "rtc-1",
    });
    expect(snapshot.map(({ delegationId }) => delegationId).toSorted()).toEqual([
      "delegation-1",
      "delegation-2",
    ]);
    expect(
      ledger.recoverEligibleDelegations({ sessionId: "session-1", providerSessionId: "rtc-2" }),
    ).toEqual([]);
    expect(
      ledger.recoverEligibleDelegations({ sessionId: "session-2", providerSessionId: "rtc-1" }),
    ).toEqual([]);
    expect(
      ledger.claimDelegationCallback("delegation-1", "session-1", "rtc-1", "wrong"),
    ).toBeNull();
    expect(
      ledger.claimDelegationCallback("delegation-1", "session-1", "rtc-1", "call-1")?.callbackState,
    ).toBe("sending");
    expect(
      ledger.completeDelegationCallback("delegation-1", "session-1", "rtc-1", "call-1")
        ?.callbackState,
    ).toBe("sent");
    ledger.close();
    ledger = t3Ledger(path);
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("sent");
    ledger.close();
  });

  test("rejects mismatched and duplicate delegation mappings atomically", () => {
    const unbound = t3Ledger(":memory:");
    const unboundEpoch = unbound.beginConnection("session-unbound", "openai", "desktop");
    expect(() =>
      unbound.commitCommand(
        command(unboundEpoch, {
          sessionId: "session-unbound",
          source: "desktop",
          eventId: "unbound-request",
          commandId: "unbound-command",
        }),
        () => [accepted("unbound-accepted")],
        undefined,
        {
          delegationId: "delegation-unbound",
          sessionId: "session-unbound",
          taskId: "task-1",
          commandId: "unbound-command",
          providerSessionId: "rtc-unbound",
          providerCallId: "call-unbound",
        },
      ),
    ).toThrow("requires an active operator binding");
    expect(unbound.replay("session-unbound", 0).events).toEqual([]);
    expect(
      unbound.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM command_receipts")
        .get()?.count,
    ).toBe(0);
    expect(
      unbound.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM delegations")
        .get()?.count,
    ).toBe(0);
    unbound.close();

    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "android",
      operatorBinding("session-1", "opencode-unique"),
    );
    const delegation: DelegationInput = {
      delegationId: "delegation-unique",
      sessionId: "session-1",
      taskId: "task-1",
      commandId: "command-1",
      providerSessionId: "rtc-unique",
      providerCallId: "call-unique",
    };
    expect(() =>
      ledger.commitCommand(command(epoch), undefined, undefined, {
        ...delegation,
        taskId: "other",
      }),
    ).toThrow();
    expect(ledger.replay("session-1", 0).events).toEqual([]);
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM voice_projection_tasks")
        .get()?.count,
    ).toBe(0);
    ledger.commitCommand(
      command(epoch),
      () => [accepted("accepted-unique")],
      undefined,
      delegation,
    );
    const second = command(epoch, {
      commandId: "command-2",
      eventId: "request-2",
      taskId: "task-2",
    });
    expect(() =>
      ledger.commitCommand(second, () => [accepted("accepted-second")], undefined, {
        ...delegation,
        delegationId: "delegation-2",
        taskId: "task-2",
        commandId: "command-2",
      }),
    ).toThrow();
    const raw = ledger.database
      .query<{ envelope_json: string }, [string]>(
        "SELECT envelope_json FROM command_receipts WHERE command_id = ?",
      )
      .get("command-1")?.envelope_json;
    expect(raw).not.toContain("delegation-unique");
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackOutputJson).toBeUndefined();
    ledger.close();
  });

  test("durably coalesces a payload-free bounded voice update projection", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-projection"),
    );
    ledger.commitCommand(command(epoch), () => [accepted("projection-accepted")], undefined, {
      delegationId: "delegation-1",
      sessionId: "session-1",
      taskId: "task-1",
      commandId: "command-1",
      providerSessionId: "rtc-1",
      providerCallId: "call-1",
    });
    for (let index = 0; index < 10_000; index += 1)
      ledger.appendTaskEvent("command-1", {
        eventId: `progress-${index}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        payload: { message: `SECRET_PROGRESS_${index}` },
      });
    for (let index = 0; index < 2; index += 1)
      ledger.appendTaskEvent("command-1", {
        eventId: `question-${index}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskQuestion",
        payload: {
          questionId: `SECRET_QUESTION_ID_${index}`,
          prompt: `SECRET_PROMPT_${index}`,
          questions: [
            {
              header: "Secret",
              question: "SECRET_QUESTION",
              options: [{ label: "Secret", description: "SECRET_OPTION" }],
            },
          ],
        },
      });
    ledger.appendTaskEvent("command-1", {
      eventId: "projection-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "SECRET_TERMINAL_SUMMARY" },
    });

    const request = {
      voiceSessionId: "session-1",
      delegationId: "delegation-1",
      taskId: "task-1",
      connectionEpoch: epoch,
      expectedThreadGeneration: 1,
      expectedContextEpoch: 1,
      afterSourceSequence: 0,
    } as const;
    const first = ledger.voiceUpdateProjection(request);
    expect(first.updates).toHaveLength(11);
    expect(first.updates.map((update) => update.kind)).toEqual([
      "accepted",
      ...Array(8).fill("progress"),
      "waiting_for_question",
      "completed",
    ]);
    expect(first.updates.filter((update) => update.terminal)).toHaveLength(1);
    expect(first.metrics).toEqual({
      retainedUpdates: 11,
      returnedUpdates: 11,
      admittedProgress: 10_000,
      coalescedProgress: 9_992,
      admittedWaiting: 2,
      coalescedWaiting: 1,
    });
    expect(JSON.stringify(first)).not.toContain("SECRET_");
    expect(ledger.delegationForTask("session-1", "task-1")?.callbackState).toBe("eligible");
    expect(() =>
      ledger.appendTaskEvent("command-1", {
        eventId: "post-terminal-progress",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        payload: { message: "late" },
      }),
    ).toThrow("already completed");
    expect(ledger.voiceUpdateProjection(request)).toEqual(first);
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.voiceUpdateProjection(request)).toEqual(first);
    const nextEpoch = ledger.resumeSessionConnection("session-1", "openai", "desktop");
    expect(() => ledger.voiceUpdateProjection(request)).toThrow("Stale connection epoch");
    const resumed = ledger.voiceUpdateProjection({ ...request, connectionEpoch: nextEpoch });
    expect(resumed.updates).toHaveLength(first.updates.length);
    for (const [index, update] of first.updates.entries())
      expect(resumed.updates[index]).toEqual({ ...update, connectionEpoch: nextEpoch });
    const cursor = resumed.updates[8]!.sourceSequence;
    const tail = ledger.voiceUpdateProjection({
      ...request,
      connectionEpoch: nextEpoch,
      afterSourceSequence: cursor,
    });
    expect(tail.updates.map((update) => update.kind)).toEqual([
      "waiting_for_question",
      "completed",
    ]);
    expect(tail.throughSourceSequence).toBe(resumed.throughSourceSequence);
    expect(() =>
      ledger.voiceUpdateProjection({
        ...request,
        connectionEpoch: nextEpoch,
        delegationId: "wrong",
      }),
    ).toThrow("Unknown or mismatched");
    ledger.close();
  });

  test("does not infer voice projections for pre-cutover delegations", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-precutover"),
    );
    ledger.commitCommand(command(epoch), () => [accepted("precutover-accepted")], undefined, {
      delegationId: "delegation-1",
      sessionId: "session-1",
      taskId: "task-1",
      commandId: "command-1",
      providerSessionId: "rtc-1",
      providerCallId: "call-1",
    });
    ledger.database.exec(`
      DROP TABLE voice_projection_updates;
      DROP TABLE voice_projection_tasks;
      PRAGMA user_version = 9;
    `);
    ledger.close();

    ledger = t3Ledger(path);
    expect(() =>
      ledger.voiceUpdateProjection({
        voiceSessionId: "session-1",
        delegationId: "delegation-1",
        taskId: "task-1",
        connectionEpoch: epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
        afterSourceSequence: 0,
      }),
    ).toThrow("Unknown or mismatched");
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM voice_projection_tasks")
        .get()?.count,
    ).toBe(0);
    ledger.close();
  });

  test("creates exclusive operator bindings and resumes only recorded sessions", () => {
    const ledger = t3Ledger(":memory:");
    const firstEpoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    expect(firstEpoch).toBe(1);
    expect(ledger.operatorBinding("voice-1")).toEqual(operatorBinding("voice-1", "opencode-1"));
    startBoundSession(
      ledger,
      "voice-2",
      "openai",
      "desktop",
      operatorBinding("voice-2", "opencode-2"),
    );
    ledger.appendEvent("voice-1", firstEpoch, {
      eventId: "voice-1-user-turn",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "turn-1", text: "Remember this before reset" },
    });
    expect(ledger.operatorBindingOwner("opencode-1")).toBe("voice-1");
    expect(ledger.operatorBindingOwner("opencode-2")).toBe("voice-2");
    expect(ledger.resumeSessionConnection("voice-1", "openai", "desktop")).toBe(2);
    expect(ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe("opencode-1");
    expect(() =>
      startBoundSession(
        ledger,
        "voice-3",
        "openai",
        "desktop",
        operatorBinding("voice-3", "opencode-1"),
      ),
    ).toThrow();
    expect(ledger.operatorBinding("voice-3")).toBeUndefined();
    expect(() => ledger.resumeSessionConnection("unknown", "openai", "desktop")).toThrow(
      "Unknown session unknown",
    );
    expect(() =>
      startBoundSession(
        ledger,
        "voice-1",
        "openai",
        "desktop",
        operatorBinding("voice-1", "opencode-3"),
      ),
    ).toThrow("already exists; resume it");
    ledger.close();
  });

  test("catalogs active generations and recoverable deletion state without backend identities", () => {
    const ledger = t3Ledger(":memory:");
    const firstEpoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    startBoundSession(
      ledger,
      "voice-2",
      "openai",
      "desktop",
      operatorBinding("voice-2", "opencode-2"),
    );
    ledger.appendEvent("voice-1", firstEpoch, {
      eventId: "voice-1-before-reset",
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "turn-before-reset", text: "History before reset" },
    });
    resetBoundSession(
      ledger,
      resetCommand(firstEpoch, { sessionId: "voice-1", source: "desktop" }),
      operatorBinding("voice-1", "opencode-reset", 2, 2),
    );
    const preview = ledger.createDeletionPreview("desktop-client", {
      scope: { kind: "session", sessionId: "voice-2" },
    });
    const prepared = ledger.prepareDeletion(
      deletionCommand(1, preview.confirmationToken, {
        sessionId: "voice-2",
        commandId: "delete-voice-2",
        eventId: "delete-event-voice-2",
        payload: {
          targetSessionId: "voice-2",
          confirmationToken: preview.confirmationToken,
        },
      }),
      "desktop-client",
    );
    ledger.recordDeletionTargetResult(prepared.operation.deletionOperationId, "opencode-2", {
      state: "indeterminate",
      error: "transport lost",
    });
    const thirdEpoch = startBoundSession(
      ledger,
      "voice-3",
      "openai",
      "desktop",
      operatorBinding("voice-3", "opencode-3"),
    );
    ledger.commitCommand(
      command(thirdEpoch, {
        sessionId: "voice-3",
        eventId: "voice-3-task-event",
        commandId: "voice-3-task-command",
      }),
      () => [accepted("voice-3-task-accepted")],
    );

    const catalog = ledger.sessionCatalogPage(undefined, { limit: 50 });
    expect(catalog.sessions).toHaveLength(3);
    expect(catalog.sessions.find(({ sessionId }) => sessionId === "voice-1")).toMatchObject({
      threadGeneration: 2,
      contextEpoch: 2,
      contextStartSequence: 1,
      hasOutstandingWork: false,
    });
    expect(catalog.sessions.find(({ sessionId }) => sessionId === "voice-2")).toMatchObject({
      hasOutstandingWork: false,
      deletion: {
        deletionOperationId: prepared.operation.deletionOperationId,
        scope: { kind: "session", sessionId: "voice-2" },
        state: "indeterminate",
        counts: { indeterminate: 1 },
      },
    });
    expect(catalog.sessions.find(({ sessionId }) => sessionId === "voice-3")).toMatchObject({
      hasOutstandingWork: true,
    });
    expect(JSON.stringify(catalog)).not.toContain("opencode-");
    expect(
      ledger.deletionOperationForRetry(prepared.operation.deletionOperationId, "desktop-client")
        .state,
    ).toBe("indeterminate");
    expect(() =>
      ledger.deletionOperationForRetry(prepared.operation.deletionOperationId, "other-client"),
    ).toThrow("actor changed");
    ledger.close();
  });

  test("legacy migration waits for the final steer and callback even after task completion", () => {
    const { ledger } = createVoiceLedger();
    try {
      const connectionEpoch = startCoordinatorParent(ledger);
      ledger.commitDelegationSteer({
        steerId: "steer-1",
        sessionId: "session-1",
        delegationId: "delegation-1",
        taskId: "task-1",
        providerSessionId: "rtc-coordinator",
        providerCallId: "steer-call",
        connectionEpoch,
        instruction: "Also check the build.",
      });
      ledger.claimDelegationSteer("steer-1");
      ledger.appendTaskEvent("command-1", {
        eventId: "done",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "Done" },
      });
      expect(ledger.retireLegacyOperators()).toEqual([
        { sessionId: "session-1", reason: "by an outstanding delegation steer" },
      ]);
      expect(ledger.operatorDriver).toBe("brain");
      expect(ledger.operatorGeneration("voice-1")).toMatchObject({
        driver: "brain",
        threadGeneration: 2,
      });
      expect(ledger.operatorGeneration("session-1")).toMatchObject({
        driver: "t3",
        threadGeneration: 1,
      });
      expect(ledger.recoverDelegationSteers()).toEqual([]);
      expect(ledger.recoverEligibleDelegations()).toEqual([]);
      expect(
        ledger.claimDelegationCallback(
          "delegation-1",
          "session-1",
          "rtc-coordinator",
          "call-coordinator",
        ),
      ).toBeNull();

      ledger.transitionDelegationSteer("steer-1", "dispatching", "completed");
      expect(ledger.retireLegacyOperators()).toEqual([
        { sessionId: "session-1", reason: "by an outstanding delegation callback" },
      ]);
      ledger.database.exec(
        "UPDATE delegations SET callback_state = 'sent' WHERE delegation_id = 'delegation-1'",
      );
      expect(ledger.retireLegacyOperators()).toEqual([]);
      expect(ledger.resumeSessionConnection("session-1", "openai", "desktop")).toBeGreaterThan(
        connectionEpoch,
      );
      for (const id of ["voice-1", "session-1"])
        expect(ledger.operatorGeneration(id)).toMatchObject({
          driver: "brain",
          threadGeneration: 2,
        });
    } finally {
      ledger.close();
    }
  });

  test("legacy migration preserves an interrupted cancellation after its dispatch settled", () => {
    const { ledger, epoch } = createVoiceLedger();
    try {
      const owner = { sessionId: "voice-1", source: "desktop" };
      ledger.commitCommand(command(epoch, owner), () => [accepted("accepted")]);
      ledger.transitionTaskDispatch("command-1", "pending", "active");
      ledger.commitCommand(
        command(epoch, {
          ...owner,
          eventId: "cancel",
          commandId: "cancel-command",
          type: "TaskCancel",
          payload: { reason: "Stop" },
        }),
      );
      ledger.claimOperatorAction("cancel-command");
      ledger.transitionTaskDispatch("command-1", "active", "cancelled");
      expect(ledger.retireLegacyOperators()).toEqual([
        { sessionId: "voice-1", reason: "by an outstanding operator action" },
      ]);
      expect(ledger.recoverOperatorActions()).toEqual([]);
      expect(ledger.database.query("SELECT state FROM operator_actions").get()).toEqual({
        state: "dispatching",
      });
      expect(ledger.operatorGeneration("voice-1")?.driver).toBe("t3");
    } finally {
      ledger.close();
    }
  });

  test("upgrade from schema 72 preserves the owner card and subscriptions and isolates a pending legacy dispatch", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = ledger.startSessionConnection("session-1", "openai", "desktop");
    ledger.commitCommand(command(epoch));
    ledger.database.exec(`
      INSERT INTO whatsapp_subscription_defaults (event_name) VALUES ('incoming');
      DROP INDEX task_dispatches_one_nonterminal;
      ALTER TABLE task_dispatches DROP COLUMN quarantined_session_id;
      DROP TABLE legacy_operator_quarantine;
      CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches ((1))
        WHERE state IN ('pending','dispatching','active','indeterminate');
      INSERT INTO hindsight_owner_card VALUES (1, 'fixture', '[]');
      PRAGMA user_version = 72;
    `);
    ledger.close();
    ledger = new Ledger(path);
    try {
      expect(ledger.retireLegacyOperators()).toMatchObject([{ sessionId: "session-1" }]);
      expect(
        ledger.database.query("SELECT event_name FROM whatsapp_subscription_defaults").all(),
      ).toContainEqual({ event_name: "incoming" });
      expect(
        ledger.database.query("SELECT scope, entries FROM hindsight_owner_card").all(),
      ).toEqual([{ scope: "fixture", entries: "[]" }]);
      expect(ledger.taskDispatchForCommand("command-1")?.state).toBe("pending");
      expect(ledger.recoverTaskDispatches()).toEqual([]);
      const next = ledger.startSessionConnection("healthy", "openai", "desktop");
      ledger.commitCommand(
        command(next, { sessionId: "healthy", eventId: "new", commandId: "local" }),
      );
      expect(ledger.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  test.each(["pending", "dispatching", "active", "indeterminate"] as const)(
    "legacy migration preserves dispatch state %s and leaves only one usable slot",
    (state) => {
      const ledger = t3Ledger();
      try {
        const epoch = ledger.startSessionConnection("session-1", "openai", "desktop");
        ledger.commitCommand(command(epoch));
        if (state !== "pending") ledger.claimTaskDispatch("command-1");
        if (state === "active" || state === "indeterminate")
          ledger.transitionTaskDispatch("command-1", "dispatching", state);
        if (state === "active") ledger.recordFollowupSend("command-1", "follow-up");
        const original = ledger.taskDispatchForCommand("command-1");
        expect(ledger.retireLegacyOperators()).toHaveLength(1);
        expect(ledger.recoverTaskDispatches()).toEqual([]);
        expect(ledger.claimTaskDispatch("command-1")).toBeNull();
        expect(ledger.taskDispatchForCommand("command-1")).toEqual(original);
        expect(() => ledger.commitSessionReset(resetCommand(epoch))).toThrow("Start a new session");
        const next = ledger.startSessionConnection("new", "openai", "desktop");
        ledger.commitCommand(
          command(next, { sessionId: "new", eventId: "local", commandId: "local" }),
        );
        expect(() =>
          ledger.commitCommand(
            command(next, {
              sessionId: "new",
              eventId: "second",
              commandId: "second",
              taskId: "second",
            }),
          ),
        ).toThrow("UNIQUE");
        expect(ledger.recoverTaskDispatches().map((task) => task.commandId)).toEqual(["local"]);
      } finally {
        ledger.close();
      }
    },
  );

  test("legacy migration isolates an ownerless old settling fence and orphaned interrupt", () => {
    const { ledger } = createVoiceLedger();
    try {
      ledger.recordInterrupt(
        "missing",
        "abort",
        {
          projectId: "project",
          threadId: "opencode-1",
          model: { instanceId: "backend", model: "model", options: [] },
        },
        true,
      );
      ledger.startSessionConnection("other", "openai", "desktop");
      ledger.database.exec(
        "UPDATE operator_runtime_state SET settling = 1, settling_session_id = NULL",
      );
      expect(ledger.retireLegacyOperators()).toHaveLength(2);
      expect(ledger.operatorSettling()).toBeFalse();
      expect(ledger.unresolvedInterrupts()).toEqual([]);
      expect(ledger.retireLegacyOperators()).toHaveLength(2);
      expect(ledger.startSessionConnection("new", "openai", "desktop")).toBe(1);
    } finally {
      ledger.close();
    }
  });

  test("legacy migration leaves deletion freezes and coordinator reports intact", () => {
    const { ledger, epoch } = createVoiceLedger();
    try {
      const preview = ledger.createDeletionPreview("owner", {
        scope: { kind: "session", sessionId: "voice-1" },
      });
      const { operation } = ledger.prepareDeletion(
        deletionCommand(epoch, preview.confirmationToken, {
          sessionId: "voice-1",
          source: "desktop",
        }),
        "owner",
      );
      startCoordinatorParent(ledger);
      const issued = ledger.issueCoordinatorWorkerTask(coordinatorWorkerIssue());
      const report = ledger.commitCoordinatorWorkerReport(
        workerReport(issued.reportCapability),
      ).report;
      expect(ledger.retireLegacyOperators()).toEqual([
        { sessionId: "session-1", reason: "by outstanding coordinator child work" },
      ]);
      expect(ledger.pendingCoordinatorWorkerReports()).toEqual([]);
      expect(() => ledger.claimCoordinatorWorkerReportDelivery(report.reportId)).toThrow(
        "quarantined",
      );
      expect(ledger.fenceSupersededCoordinatorReports()).toBe(0);
      expect(ledger.coordinatorWorkerReports(issued.task.workerTaskId)).toEqual([report]);
      expect(ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe("opencode-1");
      expect(() => ledger.resumeSessionConnection("voice-1", "openai", "desktop")).toThrow(
        "frozen for deletion",
      );
      expect(ledger.deletionOperationForRetry(operation.deletionOperationId, "owner")).toEqual(
        operation,
      );
    } finally {
      ledger.close();
    }
  });

  test("legacy settling and interrupts stay isolated across restarts without losing their targets", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    try {
      const epoch = startBoundSession(
        ledger,
        "session-1",
        "openai",
        "desktop",
        operatorBinding("session-1", "thread"),
      );
      ledger.commitCommand(command(epoch));
      ledger.transitionTaskDispatch("command-1", "pending", "cancelled");
      ledger.recordInterrupt(
        "command-1",
        "abort",
        {
          projectId: "project",
          threadId: "thread",
          model: { instanceId: "backend", model: "model", options: [] },
        },
        true,
      );
      ledger.startSessionConnection("settling", "openai", "desktop");
      ledger.setOperatorSettling("settling");
      const blocked = ledger.retireLegacyOperators();
      expect(blocked).toHaveLength(2);
      expect(ledger.operatorSettling()).toBeFalse();
      expect(ledger.sessionCatalogStatus(undefined).hasOutstandingWork).toBeTrue();
      for (const id of ["session-1", "settling"])
        expect(ledger.sessionCatalogSession(undefined, id)?.hasOutstandingWork).toBeTrue();
      expect(ledger.unresolvedInterrupts()).toEqual([]);
      const next = ledger.startSessionConnection("new", "openai", "desktop");
      ledger.setOperatorSettling("new");
      ledger.close();
      ledger = new Ledger(path);
      expect(ledger.retireLegacyOperators()).toEqual(blocked);
      expect(ledger.operatorSettlingSessionId()).toBe("new");
      expect(ledger.unresolvedInterrupts()).toEqual([]);
      expect(ledger.database.query("SELECT command_id FROM operator_interrupts").all()).toEqual([
        { command_id: "abort" },
      ]);
      ledger.setOperatorSettling(undefined);
      ledger.commitCommand(command(next, { commandId: "next", sessionId: "new", eventId: "next" }));
      expect(ledger.recoverTaskDispatches().map((task) => task.commandId)).toEqual(["next"]);
    } finally {
      ledger.close();
    }
  });

  test("migration keeps the previous task title in the owning library without carrying over the task", () => {
    const ledger = t3Ledger(":memory:");
    try {
      const epoch = startBoundSession(
        ledger,
        "phone",
        "openai",
        "android",
        operatorBinding("phone", "thread"),
        DEFAULT_VOICE_SETTINGS,
        "my-device",
      );
      ledger.appendEvent("phone", epoch, accepted("accepted"));
      ledger.appendEvent("phone", epoch, {
        eventId: "done",
        type: "TaskCompleted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        payload: { summary: "Finished" },
      });
      ledger.retireLegacyOperators();
      expect(ledger.sessionCatalogSession("my-device", "phone", true)?.library).toEqual({
        title: "Build",
        state: "ready",
      });
    } finally {
      ledger.close();
    }
  });

  test("only the owning Android library includes the current generation's task title and state", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "phone",
      "openai",
      "android",
      operatorBinding("phone", "thread"),
      DEFAULT_VOICE_SETTINGS,
      "my-device",
    );
    const item = () => ledger.sessionCatalogSession("my-device", "phone", true)?.library;
    expect(item()).toEqual({ state: "ready" });
    ledger.appendEvent("phone", epoch, accepted("accepted"));
    ledger.appendEvent("phone", epoch, {
      eventId: "approval",
      type: "TaskApprovalRequired",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      payload: { approvalId: "req", prompt: "Allow?" },
    });
    expect(item()).toEqual({ title: "Build", state: "approval" });
    expect(ledger.sessionCatalogPage("my-device", { library: true }).sessions[0]?.library).toEqual(
      item(),
    );
    expect(ledger.sessionCatalogPage("my-device", {}).sessions[0]?.library).toBeUndefined();
    expect(ledger.sessionCatalogSession("other-device", "phone", true)).toBeNull();
    ledger.appendEvent("phone", epoch, {
      eventId: "done",
      type: "TaskCompleted",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      payload: { summary: "Finished" },
    });
    expect(item()?.state).toBe("completed");
    resetBoundSession(
      ledger,
      resetCommand(epoch, { sessionId: "phone", source: "android" }),
      operatorBinding("phone", "next", 2, 2),
    );
    expect(item()).toEqual({ state: "ready" });
    ledger.close();
  });

  test("a new command reusing a cancelled task ID does not inherit its question", () => {
    const ledger = t3Ledger(":memory:");
    try {
      const epoch = startBoundSession(
        ledger,
        "session-1",
        "openai",
        "android",
        operatorBinding("session-1", "thread"),
        DEFAULT_VOICE_SETTINGS,
        "device",
      );
      ledger.commitCommand(command(epoch), () => [accepted("accepted-first")]);
      ledger.claimTaskDispatch("command-1");
      ledger.transitionTaskDispatch("command-1", "dispatching", "active");
      const operator = { source: "operator", ingestionPolicy: "eligible" } as const;
      ledger.appendTaskEvent("command-1", {
        ...operator,
        eventId: "question",
        type: "TaskQuestion",
        payload: {
          questionId: "request",
          prompt: "Which one?",
          questions: [{ header: "Choice", question: "Which one?", options: [] }],
        },
      });
      expect(ledger.resumePrompt("session-1")?.eventId).toBe("question");
      ledger.appendTaskEvent("command-1", {
        ...operator,
        eventId: "cancelled",
        type: "TaskCancelled",
        payload: {},
      });
      ledger.commitCommand(command(epoch, { commandId: "command-2", eventId: "steer-2" }), () => [
        accepted("accepted-second"),
      ]);
      expect(ledger.resumePrompt("session-1")).toBeNull();
      expect(ledger.sessionCatalogSession("device", "session-1", true)?.library?.state).toBe(
        "working",
      );
    } finally {
      ledger.close();
    }
  });

  test.each(["failed", "indeterminate", "restart"] as const)(
    "Android library matches the pending request after an approval reply marked %s",
    (outcome) => {
      const ledger = t3Ledger(":memory:");
      try {
        const epoch = startBoundSession(
          ledger,
          "session-1",
          "openai",
          "android",
          operatorBinding("session-1", "thread"),
          DEFAULT_VOICE_SETTINGS,
          "device",
        );
        ledger.commitCommand(command(epoch), () => [accepted("accepted")]);
        ledger.appendEvent("session-1", epoch, {
          eventId: "approval",
          type: "TaskApprovalRequired",
          taskId: "task-1",
          source: "operator",
          ingestionPolicy: "eligible",
          payload: { approvalId: "request", prompt: "Continue?" },
        });
        if (outcome !== "restart")
          ledger.appendEvent("session-1", epoch, {
            eventId: "progress-after-approval",
            type: "TaskProgress",
            taskId: "task-1",
            source: "operator",
            ingestionPolicy: "eligible",
            payload: { message: "Still working" },
          });
        expect(
          ledger.sessionCatalogPage("device", { library: true }).sessions[0]?.library?.state,
        ).toBe("approval");
        expect(ledger.resumePrompt("session-1")?.eventId).toBe("approval");
        ledger.commitCommand(
          command(epoch, {
            eventId: "reply-event",
            commandId: "reply",
            type: "ApprovalRespond",
            payload: { approvalId: "request", decision: "approve" },
          }),
          () => [],
        );
        ledger.claimOperatorAction("reply");
        if (outcome === "restart") ledger.recoverOperatorActions();
        else {
          ledger.transitionOperatorAction("reply", "dispatching", outcome, "Reply unavailable");
          ledger.appendEvent("session-1", epoch, {
            eventId: `control-${outcome}:reply`,
            type: "TaskProgress",
            taskId: "task-1",
            source: "operator",
            ingestionPolicy: "eligible",
            payload: { message: "Reply unavailable" },
          });
        }
        expect(ledger.resumePrompt("session-1")?.eventId ?? null).toBe(
          outcome === "failed" ? "approval" : null,
        );
        const expected = outcome === "failed" ? "approval" : "working";
        expect(ledger.pendingTaskRequest("session-1", "task-1")?.kind ?? "working").toBe(expected);
        expect(
          ledger.sessionCatalogPage("device", { library: true }).sessions[0]?.library?.state,
        ).toBe(expected);
      } finally {
        ledger.close();
      }
    },
  );

  test("uses the composite device/order index for strict keyset catalog pages", () => {
    const ledger = new Ledger(":memory:");
    const plan = ledger.database
      .query<{ detail: string }, [string, string, string, number]>(`
        EXPLAIN QUERY PLAN
        SELECT session_id FROM sessions
        WHERE android_device_id = ?
          AND (updated_at, session_id) < (?, ?)
        ORDER BY updated_at DESC, session_id DESC
        LIMIT ?
      `)
      .all("device-a", "2026-08-12T00:00:00.000Z", "cursor", 51)
      .map(({ detail }) => detail)
      .join(" ");
    expect(plan).toContain("sessions_android_device_updated_session");
    ledger.close();
  });

  test("pages through a persisted session ID longer than the cursor boundary", () => {
    const ledger = t3Ledger(":memory:");
    const oversizedSessionId = `session-${"x".repeat(1_500)}`;
    startBoundSession(
      ledger,
      oversizedSessionId,
      "openai",
      "desktop",
      operatorBinding(oversizedSessionId, `opencode-${oversizedSessionId}`),
    );
    startBoundSession(
      ledger,
      "next-session",
      "openai",
      "desktop",
      operatorBinding("next-session", "opencode-next-session"),
    );
    ledger.database
      .query("UPDATE sessions SET updated_at = ? WHERE session_id IN (?, ?)")
      .run("2026-08-12T00:00:00.000Z", oversizedSessionId, "next-session");

    const first = ledger.sessionCatalogPage(undefined, { limit: 1 });
    expect(first.sessions.map(({ sessionId }) => sessionId)).toEqual([oversizedSessionId]);
    expect(first.nextCursor?.length).toBeGreaterThan(1_024);
    const after = JSON.parse(Buffer.from(first.nextCursor ?? "", "base64url").toString("utf8"));
    const second = ledger.sessionCatalogPage(undefined, { limit: 1, after });
    expect(second.sessions.map(({ sessionId }) => sessionId)).toEqual(["next-session"]);
    ledger.close();
  });

  test("migrates v30 bindings to generations whose thread may be created later", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    resetBoundSession(
      ledger,
      resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
      operatorBinding("voice-1", "opencode-2", 2, 2),
    );
    startBoundSession(
      ledger,
      "voice-2",
      "openai",
      "desktop",
      operatorBinding("voice-2", "opencode-3"),
    );
    // Rebuild the table as schema 30 had it, including a migrated row with no boundary.
    ledger.database.exec(`
      ALTER TABLE operator_thread_bindings RENAME TO current_bindings;
      CREATE TABLE operator_thread_bindings (
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
        context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
        opencode_session_id TEXT NOT NULL UNIQUE,
        directory TEXT NOT NULL,
        agent TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        variant TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','superseded')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        context_start_sequence INTEGER CHECK (
          context_start_sequence IS NULL OR context_start_sequence >= 0
        ),
        PRIMARY KEY (voice_session_id, thread_generation),
        UNIQUE (voice_session_id, context_epoch)
      ) STRICT;
      INSERT INTO operator_thread_bindings SELECT
        voice_session_id, thread_generation, context_epoch, opencode_session_id, directory, agent,
        provider_id, model_id, variant, status, created_at, updated_at, context_start_sequence
      FROM current_bindings;
      DROP TABLE current_bindings;
      CREATE UNIQUE INDEX operator_thread_bindings_one_active
        ON operator_thread_bindings (voice_session_id) WHERE status = 'active';
      UPDATE operator_thread_bindings SET context_start_sequence = NULL
        WHERE voice_session_id = 'voice-2';
      PRAGMA user_version = 30;
    `);
    const before = ledger.database
      .query("SELECT * FROM operator_thread_bindings ORDER BY voice_session_id, thread_generation")
      .all();
    ledger.close();

    ledger = t3Ledger(path);
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    expect(
      ledger.database
        .query(
          "SELECT * FROM operator_thread_bindings ORDER BY voice_session_id, thread_generation",
        )
        .all(),
      // Schema 39 records that every generation from before it ran on T3.
    ).toEqual(
      before.map((row) =>
        Object.assign({}, row, {
          driver: "t3",
          lane: "work",
          ...((row as { thread_generation: number }).thread_generation === 1
            ? { origin: "session", predecessor: null }
            : { origin: "reset", predecessor: 1 }),
        }),
      ),
    );
    expect(
      ledger.database
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE tbl_name = 'operator_thread_bindings' AND type = 'index' AND sql IS NOT NULL",
        )
        .all(),
    ).toEqual([{ name: "operator_thread_bindings_one_active" }]);
    expect(ledger.operatorBindingHistory("voice-1")).toEqual([
      { ...operatorBinding("voice-1", "opencode-1"), status: "superseded" },
      { ...operatorBinding("voice-1", "opencode-2", 2, 2), status: "active" },
    ]);
    expect(() =>
      ledger.database.exec(`
        INSERT INTO operator_thread_bindings (
          voice_session_id, thread_generation, context_epoch, status, created_at, updated_at
        ) VALUES ('voice-2', 2, 2, 'active', 'now', 'now')
      `),
    ).toThrow("UNIQUE constraint failed");
    expect(() =>
      ledger.database.exec(`
        UPDATE operator_thread_bindings SET directory = NULL WHERE voice_session_id = 'voice-2'
      `),
    ).toThrow("CHECK constraint failed");
    ledger.database.exec("DELETE FROM sessions WHERE session_id = 'voice-2'");
    expect(ledger.operatorBindingHistory("voice-2")).toEqual([]);
    ledger.close();
  });

  test("a held claim that recovery quarantines is reported as started, so it no longer waits", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = ledger.startSessionConnection("session-1", "openai", "android");
    expect(ledger.bindOperatorThread(operatorBinding("session-1", "opencode-1"))).toBe(true);
    ledger.commitCommand(
      command(epoch),
      () => [accepted("accepted-1")],
      undefined,
      undefined,
      undefined,
      {
        queued: true,
      },
    );
    ledger.claimTaskDispatch("command-1");
    expect(ledger.recoverTaskDispatches()[0]?.state).toBe("indeterminate");
    expect(ledger.replay("session-1", 0).events.at(-1)).toMatchObject({
      type: "TaskProgress",
      payload: { started: true },
    });
    ledger.close();
  });

  test("migrates v31 dispatches to a table that holds queued tasks outside the task slot", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    const epoch = ledger.startSessionConnection("session-1", "openai", "android");
    ledger.commitCommand(command(epoch), () => [accepted("accepted-1")]);
    ledger.claimTaskDispatch("command-1");
    ledger.transitionTaskDispatch("command-1", "dispatching", "cancelled");
    ledger.commitCommand(
      command(epoch, {
        commandId: "command-2",
        eventId: "request-2",
        taskId: "task-2",
        payload: { instruction: "Ship it", includeTranscriptTail: true },
      }),
    );
    // Rebuild the table as schema 31 had it: no queued state, and no queue time.
    ledger.database.exec(`
      CREATE TABLE task_dispatches_v31 (
        command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
        instruction TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','dispatching','active','indeterminate','completed','failed','cancelled')),
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        transcript_tail_json TEXT
          CHECK (transcript_tail_json IS NULL OR json_valid(transcript_tail_json))
      ) STRICT;
      INSERT INTO task_dispatches_v31 SELECT
        command_id, session_id, task_id, connection_epoch, instruction, state, last_error,
        created_at, updated_at, completed_at, transcript_tail_json
      FROM task_dispatches;
      DROP TABLE task_dispatches;
      ALTER TABLE task_dispatches_v31 RENAME TO task_dispatches;
      CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches ((1))
        WHERE state IN ('pending','dispatching','active','indeterminate');
      CREATE INDEX task_dispatches_session ON task_dispatches(session_id);
      ALTER TABLE operator_runtime_state DROP COLUMN settling_session_id;
      UPDATE operator_runtime_state SET settling = 1;
      PRAGMA user_version = 31;
    `);
    const before = ledger.database
      .query("SELECT * FROM task_dispatches ORDER BY command_id")
      .all() as Array<Record<string, unknown>>;
    ledger.close();

    ledger = new Ledger(path);
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    for (const row of before) {
      row.queued_at = null;
      row.quarantined_session_id = null;
      row.lane = "work";
    }
    expect(
      ledger.database.query("SELECT * FROM task_dispatches ORDER BY command_id").all(),
    ).toEqual(before);
    expect(ledger.taskDispatchForCommand("command-2")?.transcriptTail).toBeDefined();
    // A cancelled turn still settling keeps its session.
    expect(ledger.operatorSettlingSessionId()).toBe("session-1");

    // A held task is stored while another holds the slot, and is claimed only once it is free.
    ledger.commitCommand(
      command(epoch, { commandId: "command-3", eventId: "request-3", taskId: "task-3" }),
      () => [],
      undefined,
      undefined,
      undefined,
      { queued: true },
    );
    expect(ledger.queuedTaskDispatches().map(({ commandId }) => commandId)).toEqual(["command-3"]);
    expect(ledger.claimTaskDispatch("command-3")).toBeNull();
    ledger.claimTaskDispatch("command-2");
    ledger.transitionTaskDispatch("command-2", "dispatching", "completed");
    expect(ledger.claimTaskDispatch("command-3")?.state).toBe("dispatching");
    expect(ledger.requeueTaskDispatch("command-3").state).toBe("queued");
    expect(() =>
      ledger.database.exec(
        "UPDATE task_dispatches SET queued_at = NULL WHERE command_id = 'command-3'",
      ),
    ).toThrow("CHECK constraint failed");
    ledger.close();
  });

  test("Reset starts a generation with no thread, which its first use binds once", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.operatorBinding("voice-1")).toEqual(operatorBinding("voice-1", "opencode-1"));
    const reset = resetCommand(epoch, {
      sessionId: "voice-1",
      source: "desktop",
    });
    const result = ledger.commitSessionReset(reset);
    expect(result.outcome.reset).toEqual({
      previousThreadGeneration: 1,
      threadGeneration: 2,
      previousContextEpoch: 1,
      contextEpoch: 2,
    });
    expect(ledger.operatorBinding("voice-1")).toBeUndefined();
    expect(ledger.operatorGeneration("voice-1")).toEqual({
      voiceSessionId: "voice-1",
      threadGeneration: 2,
      contextEpoch: 2,
      driver: "t3",
    });
    expect(ledger.operatorBindingHistory("voice-1")).toEqual([
      { ...operatorBinding("voice-1", "opencode-1"), status: "superseded" },
      {
        voiceSessionId: "voice-1",
        threadGeneration: 2,
        contextEpoch: 2,
        driver: "t3",
        status: "active",
      },
    ]);
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "stale", 1, 1))).toBe(false);
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "opencode-2", 2, 2))).toBe(true);
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "another", 2, 2))).toBe(false);
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.operatorBinding("voice-1")).toEqual(
      operatorBinding("voice-1", "opencode-2", 2, 2),
    );
    expect(ledger.commitSessionReset(reset)).toEqual({
      duplicate: true,
      outcome: result.outcome,
      events: [],
    });
    expect(ledger.resumeSessionConnection("voice-1", "openai", "desktop")).toBe(epoch + 1);
    expect(ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe("opencode-2");
    ledger.close();
  });

  test("a session frozen for deletion binds no thread", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop");
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    expect(preview.targetCount).toBe(0);
    const prepared = ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, {
        sessionId: "voice-1",
        source: "desktop",
      }),
      "actor-1",
    );
    expect(prepared.operation.targets).toEqual([]);
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "opencode-1"))).toBe(false);
    expect(ledger.operatorBindingOwner("opencode-1")).toBeUndefined();
    ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "opencode-1"))).toBe(false);
    ledger.close();
  });

  test("a thread created after a deletion preview invalidates the preview", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop");
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    expect(ledger.bindOperatorThread(operatorBinding("voice-1", "opencode-1"))).toBe(true);
    expect(() =>
      ledger.prepareDeletion(
        deletionCommand(epoch, preview.confirmationToken, {
          sessionId: "voice-1",
          source: "desktop",
        }),
        "actor-1",
      ),
    ).toThrow("Deletion thread target set changed");
    ledger.close();
  });

  test("fails Reset closed for stale identity and every durable outstanding action", () => {
    {
      const { ledger, epoch } = createVoiceLedger();
      expect(() =>
        resetBoundSession(
          ledger,
          resetCommand(epoch, {
            sessionId: "voice-1",
            source: "desktop",
            payload: { expectedThreadGeneration: 2, expectedContextEpoch: 1 },
          }),
          operatorBinding("voice-1", "opencode-2", 2, 2),
        ),
      ).toThrow("Stale Reset generation");
      ledger.resumeSessionConnection("voice-1", "openai", "desktop");
      expect(() =>
        resetBoundSession(
          ledger,
          resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
          operatorBinding("voice-1", "opencode-2", 2, 2),
        ),
      ).toThrow("Stale connection epoch");
      expect(ledger.operatorBindingHistory("voice-1")).toHaveLength(1);
      ledger.close();
    }
    {
      const { ledger, epoch } = createVoiceLedger();
      ledger.commitCommand(
        command(epoch, {
          sessionId: "voice-1",
          source: "desktop",
          eventId: "work-event",
          commandId: "work-command",
        }),
        () => [accepted("work-accepted")],
      );
      expect(() =>
        resetBoundSession(
          ledger,
          resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
          operatorBinding("voice-1", "opencode-2", 2, 2),
        ),
      ).toThrow("outstanding operator work");
      ledger.claimTaskDispatch("work-command");
      ledger.recoverTaskDispatches();
      expect(() =>
        resetBoundSession(
          ledger,
          resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
          operatorBinding("voice-1", "opencode-2", 2, 2),
        ),
      ).toThrow("outstanding operator work");
      ledger.close();
    }
    {
      const { ledger, epoch } = createVoiceLedger();
      ledger.database
        .query(
          "UPDATE voice_session_settings SET desired_revision = 2, apply_state = 'pending' WHERE session_id = ?",
        )
        .run("voice-1");
      expect(() =>
        resetBoundSession(
          ledger,
          resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
          operatorBinding("voice-1", "opencode-2", 2, 2),
        ),
      ).toThrow("pending settings update");
      ledger.close();
    }
  });

  test("blocks Reset through terminal callback delivery and operator settling", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    ledger.commitCommand(
      command(epoch, {
        sessionId: "voice-1",
        source: "desktop",
        eventId: "delegated-work",
        commandId: "delegated-command",
      }),
      () => [accepted("delegated-accepted")],
      undefined,
      {
        delegationId: "delegation-1",
        sessionId: "voice-1",
        taskId: "task-1",
        commandId: "delegated-command",
        providerSessionId: "provider-session",
        providerCallId: "provider-call",
      },
    );
    ledger.claimTaskDispatch("delegated-command");
    ledger.transitionTaskDispatch("delegated-command", "dispatching", "active");
    ledger.appendTaskEvent("delegated-command", {
      eventId: "delegated-complete",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "done" },
    });
    const reset = resetCommand(epoch, { sessionId: "voice-1", source: "desktop" });
    expect(() =>
      resetBoundSession(ledger, reset, operatorBinding("voice-1", "opencode-2", 2, 2)),
    ).toThrow("outstanding delegation callback");
    // The result is on record for the session, so another model can go on meanwhile.
    expect(ledger.whatHoldsModel("voice-1", 1)).toBeUndefined();
    expect(
      ledger.claimDelegationCallback(
        "delegation-1",
        "voice-1",
        "provider-session",
        "provider-call",
      ),
    ).not.toBeNull();
    ledger.completeDelegationCallback(
      "delegation-1",
      "voice-1",
      "provider-session",
      "provider-call",
    );
    ledger.setOperatorSettling("voice-1");
    expect(ledger.whatHoldsModel("voice-1", 1)).toContain("operator is settling");
    expect(() =>
      resetBoundSession(ledger, reset, operatorBinding("voice-1", "opencode-2", 2, 2)),
    ).toThrow("operator is settling");
    ledger.setOperatorSettling(undefined);
    expect(
      resetBoundSession(ledger, reset, operatorBinding("voice-1", "opencode-2", 2, 2)).outcome.reset
        ?.threadGeneration,
    ).toBe(2);
    expect(() =>
      ledger.voiceUpdateProjection({
        voiceSessionId: "voice-1",
        delegationId: "delegation-1",
        taskId: "task-1",
        connectionEpoch: epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
        afterSourceSequence: 0,
      }),
    ).toThrow("Stale voice projection generation 1/1");
    ledger.close();
  });

  test("commits before publication and survives reopen with deterministic replay", () => {
    const path = databasePath();
    const ledger = new Ledger(path);
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    let visibleDuringPublish = false;
    ledger.appendEvent(
      "session-1",
      epoch,
      {
        eventId: "ready-1",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionReady",
        payload: { owner: "android", resumed: false },
      },
      (published) => {
        visibleDuringPublish =
          ledger.replay("session-1", 0).events[0]?.eventId === published.eventId;
      },
    );
    ledger.appendEvent("session-1", epoch, {
      eventId: "turn-1",
      source: "android",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "turn-1", text: "hello" },
    });
    expect(visibleDuringPublish).toBeTrue();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    ledger.close();

    const reopened = new Ledger(path);
    const batch = reopened.replay("session-1", 0);
    expect(batch.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(replaySession("session-1", "openai", batch.events).turns[0]?.text).toBe("hello");
    expect(reopened.quickCheck()).toBe("ok");
    reopened.close();
  });

  test("projects owner and pending request without replaying the session history", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    ledger.appendEvent("session-1", epoch, {
      eventId: "ready-projection",
      source: "system",
      ingestionPolicy: "eligible",
      type: "SessionReady",
      payload: { owner: "android", resumed: false },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "owner-projection",
      source: "system",
      ingestionPolicy: "eligible",
      type: "SessionOwnerChanged",
      payload: { owner: "desktop" },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "question-projection",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskQuestion",
      payload: {
        questionId: "question-1",
        prompt: "Which one?",
        questions: [{ header: "Choice", question: "Which one?", options: [] }],
      },
    });
    ledger.appendEvent("session-1", epoch, {
      eventId: "approval-projection",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskApprovalRequired",
      payload: { approvalId: "approval-1", prompt: "Allow?" },
    });

    const replay = ledger.replay;
    ledger.replay = (() => {
      throw new Error("projection must not replay session history");
    }) as typeof ledger.replay;
    const queries = spyOn(ledger.database, "query");
    expect(ledger.sessionOwner("session-1")).toBe("desktop");
    expect(ledger.pendingTaskRequest("session-1", "task-1")).toEqual({
      requestId: "approval-1",
      kind: "approval",
    });
    expect(queries.mock.calls.filter(([sql]) => sql.includes("FROM session_events"))).toHaveLength(
      2,
    );
    queries.mockRestore();

    ledger.replay = replay;
    ledger.commitCommand(
      command(epoch, {
        eventId: "approval-response-event",
        commandId: "approval-response-command",
        type: "ApprovalRespond",
        payload: { approvalId: "approval-1", decision: "approve" },
      }),
      () => [],
    );
    expect(ledger.pendingTaskRequest("session-1", "task-1")).toBeNull();
    ledger.close();
  });

  test("deduplicates commands, preserves the outcome, and rejects ID reuse", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    let decisions = 0;
    const first = ledger.commitCommand(command(epoch), () => {
      decisions += 1;
      return [accepted("accepted-1")];
    });
    ledger.close();
    ledger = new Ledger(path);
    const duplicate = ledger.commitCommand(command(epoch), () => {
      decisions += 1;
      return [accepted("accepted-2")];
    });
    expect(decisions).toBe(1);
    expect(duplicate.duplicate).toBeTrue();
    expect(duplicate.outcome).toEqual(first.outcome);
    expect(ledger.replay("session-1", 0).events).toHaveLength(1);
    expect(() =>
      ledger.commitCommand(command(epoch, { payload: { instruction: "Different" } })),
    ).toThrow("command_id_reuse");
    ledger.close();
  });

  test("rolls back sequence allocation when event validation fails", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    expect(() =>
      ledger.commitCommand(command(epoch), () => [
        {
          eventId: "invalid-task-event",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          payload: { title: "Missing task ID" },
        },
      ]),
    ).toThrow("requires taskId");
    expect(ledger.replay("session-1", 0).events).toEqual([]);
    const committed = ledger.appendEvent("session-1", epoch, {
      eventId: "ready-after-rollback",
      source: "system",
      ingestionPolicy: "eligible",
      type: "SessionReady",
      payload: { owner: "android", resumed: false },
    });
    expect(committed.sequence).toBe(1);
    ledger.close();
  });

  test("fences stale connection epochs and stores monotonic client acknowledgements", () => {
    const path = databasePath();
    const ledger = new Ledger(path);
    const firstEpoch = ledger.beginConnection("session-1", "openai", "android");
    const secondEpoch = ledger.beginConnection("session-1", "openai", "desktop");
    expect(secondEpoch).toBe(firstEpoch + 1);
    expect(() =>
      ledger.appendEvent("session-1", firstEpoch, {
        eventId: "stale",
        source: "openai",
        ingestionPolicy: "eligible",
        type: "SessionReady",
        payload: { owner: "desktop", resumed: true },
      }),
    ).toThrow("Stale connection epoch");
    ledger.appendEvent("session-1", secondEpoch, {
      eventId: "current",
      source: "system",
      ingestionPolicy: "eligible",
      type: "SessionReady",
      payload: { owner: "desktop", resumed: true },
    });
    const queries = spyOn(ledger.database, "query");
    expect(ledger.acknowledge("phone-1", "session-1", 1)).toBe(1);
    expect(queries).toHaveBeenCalledTimes(1);
    queries.mockRestore();
    const changes = () => ledger.database.query("SELECT total_changes() AS n").get();
    const advanced = changes();
    expect(ledger.acknowledge("phone-1", "session-1", 0)).toBe(1);
    expect(ledger.acknowledge("phone-1", "session-1", 1)).toBe(1);
    expect(() => ledger.acknowledge("phone-1", "session-1", 2)).toThrow("Invalid acknowledgement");
    expect(changes()).toEqual(advanced);
    ledger.close();
    const reopened = new Ledger(path);
    expect(reopened.acknowledge("phone-1", "session-1", 1)).toBe(1);
    reopened.close();
  });

  test("finalizes verified session deletion with an exact content-free receipt", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    ledger.commitCommand(
      command(epoch, {
        type: "PairDevice",
        taskId: undefined,
        payload: { deviceId: "phone-1", displayName: "Phone", publicKey: "public-key" },
      }),
    );
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "session-1" },
    });
    const deletion = command(epoch, {
      eventId: "delete-request-1",
      commandId: "delete-command-1",
      type: "HistoryDeleteSession",
      taskId: undefined,
      payload: { targetSessionId: "session-1", confirmationToken: preview.confirmationToken },
    });
    const prepared = ledger.prepareDeletion(deletion, "actor-1");
    const first = ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    const duplicate = ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    expect(first.outcome.deletionEvents?.[0]?.type).toBe("HistoryDeleted");
    expect(duplicate.outcome).toEqual(first.outcome);
    expect(() => ledger.replay("session-1", 0)).toThrow("Deleted session");
    expect(() => ledger.beginConnection("session-1", "openai", "android")).toThrow(
      "cannot be reused",
    );
    const receipt = ledger.database
      .query<{ envelope_json: string | null }, [string]>(`
      SELECT envelope_json FROM command_receipts WHERE command_id = ?
    `)
      .get("command-1");
    expect(receipt?.envelope_json).toBeNull();
    const deletionReceipt = ledger.database
      .query<{ envelope_json: string | null }, [string]>(`
      SELECT envelope_json FROM command_receipts WHERE command_id = ?
    `)
      .get("delete-command-1");
    expect(deletionReceipt?.envelope_json).toBeNull();
    expect(ledger.hasFinalizedExactSessionDeletion("session-1")).toBe(false);
    expect(ledger.hasFinalizedExactSessionDeletion("session-other")).toBe(false);
    ledger.close();
  });

  test("all-history deletion fences every existing session but allows a new identity", () => {
    const ledger = new Ledger(":memory:");
    const epoch1 = ledger.beginConnection("session-1", "openai", "android");
    ledger.beginConnection("session-2", "openai", "desktop");
    const preview = ledger.createDeletionPreview("actor-1", { scope: { kind: "all" } });
    const deletion = command(epoch1, {
      eventId: "delete-all-request",
      commandId: "delete-all-command",
      type: "HistoryDeleteAll",
      taskId: undefined,
      payload: { confirmationToken: preview.confirmationToken },
    });
    const prepared = ledger.prepareDeletion(deletion, "actor-1");
    const result = ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    expect(result.outcome.deletionEvents).toHaveLength(2);
    expect(() => ledger.beginConnection("session-2", "openai", "desktop")).toThrow(
      "cannot be reused",
    );
    expect(ledger.beginConnection("session-3", "openai", "android")).toBe(1);
    expect(ledger.finalizeDeletion(prepared.operation.deletionOperationId).outcome).toEqual(
      result.outcome,
    );
    ledger.close();
  });

  test("keys deletion tombstones by command identity when event IDs are reused", () => {
    const ledger = new Ledger(":memory:");
    const epoch1 = ledger.beginConnection("session-1", "openai", "android");
    const epoch2 = ledger.beginConnection("session-2", "openai", "android");
    for (const [sessionId, epoch, commandId] of [
      ["session-1", epoch1, "delete-command-1"],
      ["session-2", epoch2, "delete-command-2"],
    ] as const) {
      const preview = ledger.createDeletionPreview("actor-1", {
        scope: { kind: "session", sessionId },
      });
      const deletion = command(epoch, {
        sessionId,
        eventId: "shared-delete-event",
        commandId,
        type: "HistoryDeleteSession",
        taskId: undefined,
        payload: { targetSessionId: sessionId, confirmationToken: preview.confirmationToken },
      });
      const prepared = ledger.prepareDeletion(deletion, "actor-1");
      ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    }
    const tombstones = ledger.database
      .query<{ tombstone_id: string; command_id: string }, []>(`
        SELECT tombstone_id, command_id FROM deletion_tombstones ORDER BY command_id
      `)
      .all();
    expect(tombstones.map(({ command_id }) => command_id)).toEqual([
      "delete-command-1",
      "delete-command-2",
    ]);
    expect(new Set(tombstones.map(({ tombstone_id }) => tombstone_id)).size).toBe(2);
    ledger.close();
  });

  test("freezes every superseded binding and resumes verified finalization after restart", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-g1"),
    );
    resetBoundSession(
      ledger,
      resetCommand(epoch, { sessionId: "voice-1", source: "desktop" }),
      operatorBinding("voice-1", "opencode-g2", 2, 2),
    );
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    const deletion = deletionCommand(epoch, preview.confirmationToken, {
      sessionId: "voice-1",
      source: "desktop",
    });
    const prepared = ledger.prepareDeletion(deletion, "actor-1");
    expect(prepared.operation.targets.map(({ opencodeSessionId }) => opencodeSessionId)).toEqual([
      "opencode-g1",
      "opencode-g2",
    ]);
    expect(() => ledger.resumeSessionConnection("voice-1", "openai", "desktop")).toThrow(
      "frozen for deletion",
    );
    expect(() => ledger.finalizeDeletion(prepared.operation.deletionOperationId)).toThrow(
      "not verified",
    );
    for (const target of prepared.operation.targets)
      ledger.recordDeletionTargetResult(
        prepared.operation.deletionOperationId,
        target.opencodeSessionId,
        {
          state: "verified-absent",
        },
      );
    expect(ledger.deletionOperation(prepared.operation.deletionOperationId)?.state).toBe(
      "backend-verified",
    );
    ledger.close();

    ledger = t3Ledger(path);
    const finalized = ledger.finalizeDeletion(prepared.operation.deletionOperationId);
    expect(finalized.outcome.deletion).toMatchObject({
      state: "finalized",
      targetCount: 2,
      counts: { pending: 0, "verified-absent": 2, failed: 0, indeterminate: 0 },
    });
    expect(() => ledger.replay("voice-1", 0)).toThrow("Deleted session");
    expect(ledger.hasFinalizedExactSessionDeletion("voice-1")).toBe(true);
    expect(ledger.deletionOperation(prepared.operation.deletionOperationId)?.targets).toEqual([]);
    ledger.close();
  });

  test("migrates a v13 ledger to empty durable deletion state without inference", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    ledger.database.exec(`
      DROP TABLE deletion_operation_targets;
      DROP TABLE deletion_operation_sessions;
      DROP TABLE deletion_operations;
      DROP TABLE deletion_previews;
      PRAGMA user_version = 13;
    `);
    ledger.close();

    ledger = new Ledger(path);
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(SCHEMA_VERSION);
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM deletion_operations")
        .get()?.count,
    ).toBe(0);
    ledger.beginConnection("session-1", "openai", "desktop");
    expect(
      ledger.createDeletionPreview("actor-1", {
        scope: { kind: "session", sessionId: "session-1" },
      }),
    ).toMatchObject({ sessionCount: 1, targetCount: 0 });
    ledger.close();
  });

  test("binds confirmation to actor, scope, snapshot, expiry, single use, and exact retries", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    const deletion = deletionCommand(epoch, preview.confirmationToken, {
      sessionId: "voice-1",
      source: "desktop",
    });
    expect(() => ledger.prepareDeletion(deletion, "actor-2")).toThrow("actor changed");
    expect(() =>
      ledger.prepareDeletion(
        deletionCommand(epoch, preview.confirmationToken, {
          sessionId: "voice-1",
          source: "desktop",
          commandId: "delete-all-command",
          type: "HistoryDeleteAll",
          payload: { confirmationToken: preview.confirmationToken },
        }),
        "actor-1",
      ),
    ).toThrow("scope changed");
    ledger.database
      .query("UPDATE deletion_previews SET expires_at = 0 WHERE token_hash IS NOT NULL")
      .run();
    expect(() => ledger.prepareDeletion(deletion, "actor-1")).toThrow("expired");

    const current = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    const confirmed = deletionCommand(epoch, current.confirmationToken, {
      sessionId: "voice-1",
      source: "desktop",
    });
    const first = ledger.prepareDeletion(confirmed, "actor-1");
    expect(ledger.prepareDeletion(confirmed, "actor-1")).toMatchObject({
      duplicate: true,
      operation: { deletionOperationId: first.operation.deletionOperationId },
    });
    expect(() => ledger.prepareDeletion(confirmed, "actor-2")).toThrow("actor changed");
    expect(() =>
      ledger.prepareDeletion(
        deletionCommand(epoch, current.confirmationToken, {
          sessionId: "voice-1",
          source: "desktop",
          commandId: "delete-command-2",
        }),
        "actor-1",
      ),
    ).toThrow("already used");
    ledger.close();
  });

  test("preserves failed and indeterminate operations until every target verifies absent", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "voice-1",
      "openai",
      "desktop",
      operatorBinding("voice-1", "opencode-1"),
    );
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    const prepared = ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, {
        sessionId: "voice-1",
        source: "desktop",
      }),
      "actor-1",
    );
    const id = prepared.operation.deletionOperationId;
    expect(
      ledger.recordDeletionTargetResult(id, "opencode-1", {
        state: "failed",
        error: "backend rejected deletion",
      }).state,
    ).toBe("failed");
    expect(ledger.deletionResult(id).outcome.status).toBe("failed");
    expect(() => ledger.finalizeDeletion(id)).toThrow("not verified");
    expect(
      ledger.recordDeletionTargetResult(id, "opencode-1", {
        state: "indeterminate",
        error: "verification timed out",
      }).state,
    ).toBe("indeterminate");
    expect(ledger.deletionResult(id).outcome.status).toBe("indeterminate");
    expect(ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe("opencode-1");
    ledger.close();
  });

  test("scopes Android delete-all snapshots and retries to the owning device", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "android-a-1",
      "openai",
      "android",
      operatorBinding("android-a-1", "opencode-a-1"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    startBoundSession(
      ledger,
      "android-a-2",
      "openai",
      "android",
      operatorBinding("android-a-2", "opencode-a-2"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    startBoundSession(
      ledger,
      "android-b",
      "openai",
      "android",
      operatorBinding("android-b", "opencode-b"),
      DEFAULT_VOICE_SETTINGS,
      "device-b",
    );
    startBoundSession(
      ledger,
      "desktop",
      "openai",
      "desktop",
      operatorBinding("desktop", "opencode-desktop"),
    );
    const globalGenerationBefore = ledger.database
      .query<{ history_generation: number }, []>(
        "SELECT history_generation FROM authority_state WHERE singleton = 1",
      )
      .get()!.history_generation;
    const preview = ledger.createDeletionPreview(
      "android:device-a",
      { scope: { kind: "all" } },
      "device-a",
    );
    expect(preview).toMatchObject({ sessionCount: 2, targetCount: 2 });
    const prepared = ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, {
        sessionId: "android-a-1",
        source: "android",
        type: "HistoryDeleteAll",
        payload: { confirmationToken: preview.confirmationToken },
      }),
      "android:device-a",
      "device-a",
    );
    expect(ledger.deletionSessionIds(prepared.operation.deletionOperationId)).toEqual([
      "android-a-1",
      "android-a-2",
    ]);
    ledger.recordDeletionTargetResult(prepared.operation.deletionOperationId, "opencode-a-1", {
      state: "indeterminate",
      error: "verification timed out",
    });
    expect(ledger.sessionCatalogPage("device-a", { limit: 50 }).sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deletion: expect.objectContaining({ state: "indeterminate" }) }),
      ]),
    );
    expect(() =>
      ledger.deletionOperationForRetry(
        prepared.operation.deletionOperationId,
        "android:device-a",
        "device-b",
      ),
    ).toThrow("not authorized for this Android device");
    expect(
      ledger.deletionOperationForRetry(
        prepared.operation.deletionOperationId,
        "android:device-a",
        "device-a",
      ).deletionOperationId,
    ).toBe(prepared.operation.deletionOperationId);
    expect(
      ledger
        .sessionCatalogPage("device-b", { limit: 50 })
        .sessions.map(({ sessionId }) => sessionId),
    ).toEqual(["android-b"]);
    expect(ledger.resumeSessionConnection("desktop", "openai", "desktop")).toBe(2);
    expect(ledger.resumeSessionConnection("android-b", "openai", "android", "device-b")).toBe(2);
    ledger.recordDeletionTargetResult(prepared.operation.deletionOperationId, "opencode-a-1", {
      state: "verified-absent",
    });
    ledger.recordDeletionTargetResult(prepared.operation.deletionOperationId, "opencode-a-2", {
      state: "verified-absent",
    });
    expect(ledger.finalizeDeletion(prepared.operation.deletionOperationId).outcome.status).toBe(
      "succeeded",
    );
    expect(ledger.sessionCatalogPage("device-a", { limit: 50 }).sessions).toEqual([]);
    expect(
      ledger
        .sessionCatalogPage("device-b", { limit: 50 })
        .sessions.map(({ sessionId }) => sessionId),
    ).toEqual(["android-b"]);
    expect(
      ledger
        .sessionCatalogPage(undefined, { limit: 50 })
        .sessions.map(({ sessionId }) => sessionId),
    ).toEqual(["desktop"]);
    expect(
      ledger.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()!.history_generation,
    ).toBe(globalGenerationBefore);
    expect(
      ledger.database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM deletion_tombstones WHERE scope = 'all'",
        )
        .get()!.count,
    ).toBe(0);
    ledger.close();
  });

  test("exposes and enforces outstanding-work blocking for an owning Android device", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "android-owned",
      "openai",
      "android",
      operatorBinding("android-owned", "opencode-owned"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    ledger.commitCommand(
      command(epoch, {
        sessionId: "android-owned",
        commandId: "android-work-command",
        eventId: "android-work-event",
        taskId: "android-work-task",
        source: "android",
      }),
    );
    expect(
      ledger.sessionCatalogPage("device-a", { limit: 50 }).sessions[0]?.hasOutstandingWork,
    ).toBeTrue();
    expect(() =>
      ledger.createDeletionPreview(
        "android:device-a",
        { scope: { kind: "session", sessionId: "android-owned" } },
        "device-a",
      ),
    ).toThrow("outstanding operator work");
    expect(() =>
      ledger.assertSessionResetAllowed(
        resetCommand(epoch, {
          sessionId: "android-owned",
          source: "android",
          commandId: "android-reset-command",
          eventId: "android-reset-event",
        }),
      ),
    ).toThrow("outstanding operator work");
    ledger.close();
  });

  test("delete-all freezes new sessions and reports content-free partial progress", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "voice-a",
      "openai",
      "desktop",
      operatorBinding("voice-a", "opencode-a"),
    );
    startBoundSession(
      ledger,
      "voice-b",
      "openai",
      "android",
      operatorBinding("voice-b", "opencode-b"),
    );
    const preview = ledger.createDeletionPreview("actor-1", { scope: { kind: "all" } });
    const prepared = ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, {
        sessionId: "voice-a",
        source: "desktop",
        type: "HistoryDeleteAll",
        payload: { confirmationToken: preview.confirmationToken },
      }),
      "actor-1",
    );
    const id = prepared.operation.deletionOperationId;
    ledger.recordDeletionTargetResult(id, "opencode-a", { state: "verified-absent" });
    const partial = ledger.recordDeletionTargetResult(id, "opencode-b", {
      state: "indeterminate",
      error: "transport closed",
    });
    expect(partial).toMatchObject({
      state: "indeterminate",
      sessionCount: 2,
      targetCount: 2,
      counts: { pending: 0, "verified-absent": 1, failed: 0, indeterminate: 1 },
    });
    expect(JSON.stringify(ledger.deletionResult(id).outcome.deletion)).not.toContain("opencode-");
    expect(() => ledger.beginConnection("voice-c", "openai", "desktop")).toThrow(
      "frozen for delete-all",
    );
    expect(ledger.operatorBinding("voice-a")).toBeDefined();
    expect(ledger.operatorBinding("voice-b")).toBeDefined();
    ledger.close();
  });

  test("freezes hidden late outcomes before either automatic or explicit delivery", () => {
    const ledger = new Ledger(":memory:");
    const epoch = startCoordinatorParent(ledger);
    const terminal = ledger.appendTaskEvent("command-1", {
      eventId: "deletion-late-terminal",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "The result arrived after the provider call expired." },
    });
    ledger.createLateOutcomeCandidate(lateOutcomeRequest(terminal.sequence));
    const preview = ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "session-1" },
    });
    ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, {
        sessionId: "session-1",
        payload: { targetSessionId: "session-1", confirmationToken: preview.confirmationToken },
      }),
      "actor-1",
    );
    expect(() =>
      ledger.claimLateOutcomePresentation(lateOutcomePresentation(epoch, terminal.sequence)),
    ).toThrow("frozen for deletion");
    expect(() =>
      ledger.claimLateOutcomeExplicitRetrieval(lateOutcomeIdentity(terminal.sequence)),
    ).toThrow("frozen for deletion");
    expect(ledger.lateOutcomeCandidate("candidate-1")?.state).toBe("hidden");
    ledger.close();
  });

  test("refuses to persist consult events", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    expect(() =>
      ledger.appendEvent("session-1", epoch, {
        eventId: "consult-1",
        source: "consult",
        ingestionPolicy: "exclude",
        type: "AssistantTurnFinal",
        payload: { turnId: "turn-1", text: "private" },
      }),
    ).toThrow("Consult events are not persisted");
    expect(() =>
      ledger.commitCommand(
        command(epoch, {
          source: "consult",
          ingestionPolicy: "exclude",
        }),
        () => [accepted("consult-derived-1")],
      ),
    ).toThrow("Consult commands are not persisted");
    expect(ledger.replay("session-1", 0).events).toEqual([]);
    ledger.close();
  });

  test("durably preserves ordered question answers before dispatch", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    ledger.commitCommand(command(epoch), () => [accepted("accepted-question-task")]);
    ledger.commitCommand(
      command(epoch, {
        eventId: "question-response-event",
        commandId: "question-response-command",
        type: "QuestionRespond",
        payload: {
          questionId: "question-1",
          answers: [["Desktop", "Android"], ["A custom answer"]],
        },
      }),
      () => [],
    );
    expect(ledger.recoverOperatorActions()).toEqual([
      {
        commandId: "question-response-command",
        sessionId: "session-1",
        taskId: "task-1",
        kind: "question_reply",
        requestId: "question-1",
        answers: [["Desktop", "Android"], ["A custom answer"]],
        state: "pending",
      },
    ]);
    ledger.close();
  });

  test("reads a newly committed action without invoking crash recovery", () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("session-1", "openai", "android");
    ledger.commitCommand(command(epoch), () => [accepted("accepted-overlap-task")]);
    for (const [commandId, questionId] of [
      ["question-response-1", "question-1"],
      ["question-response-2", "question-2"],
    ] as const) {
      ledger.commitCommand(
        command(epoch, {
          eventId: `event-${commandId}`,
          commandId,
          type: "QuestionRespond",
          payload: { questionId, answers: [["Desktop"]] },
        }),
        () => [],
      );
    }
    expect(ledger.claimOperatorAction("question-response-1")?.state).toBe("dispatching");
    expect(ledger.pendingOperatorAction("question-response-2")?.state).toBe("pending");
    expect(
      ledger.transitionOperatorAction("question-response-1", "dispatching", "completed").state,
    ).toBe("completed");
    ledger.close();
  });

  test("atomically accepts one pending operator task and deduplicates its dispatch", () => {
    const ledger = new Ledger(":memory:");
    const epoch1 = ledger.beginConnection("session-1", "openai", "desktop");
    const firstCommand = command(epoch1, {
      source: "desktop",
      eventId: "steer-1",
      commandId: "steer-command-1",
      taskId: "task-1",
    });
    ledger.commitCommand(firstCommand, () => [accepted("accepted-1")]);
    ledger.commitCommand(firstCommand, () => [accepted("must-not-run")]);
    expect(ledger.recoverTaskDispatches()).toEqual([
      expect.objectContaining({
        commandId: "steer-command-1",
        sessionId: "session-1",
        taskId: "task-1",
        state: "pending",
      }),
    ]);

    const epoch2 = ledger.beginConnection("session-2", "openai", "desktop");
    expect(() =>
      ledger.commitCommand(
        command(epoch2, {
          sessionId: "session-2",
          source: "desktop",
          eventId: "steer-2",
          commandId: "steer-command-2",
          taskId: "task-2",
        }),
        () => [{ ...accepted("accepted-2"), taskId: "task-2" }],
      ),
    ).toThrow();
    expect(ledger.replay("session-2", 0).events).toEqual([]);
    ledger.close();
  });

  test("quarantines an interrupted dispatch instead of retrying it after restart", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    const epoch = ledger.beginConnection("session-1", "openai", "desktop");
    ledger.commitCommand(
      command(epoch, {
        source: "desktop",
        eventId: "steer-1",
        commandId: "steer-command-1",
      }),
      () => [accepted("accepted-1")],
    );
    expect(ledger.claimTaskDispatch("steer-command-1")?.state).toBe("dispatching");
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.recoverTaskDispatches()[0]?.state).toBe("indeterminate");
    expect(ledger.replay("session-1", 0).events.map(({ type }) => type)).toEqual([
      "TaskAccepted",
      "TaskProgress",
    ]);
    expect(ledger.claimTaskDispatch("steer-command-1")).toBeNull();
    ledger.close();
  });

  test("restores active work and atomically releases the slot with its terminal event", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    const epoch = ledger.beginConnection("session-1", "openai", "desktop");
    ledger.commitCommand(
      command(epoch, {
        source: "desktop",
        eventId: "steer-1",
        commandId: "steer-command-1",
      }),
      () => [accepted("accepted-1")],
    );
    ledger.claimTaskDispatch("steer-command-1");
    ledger.transitionTaskDispatch("steer-command-1", "dispatching", "active");
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.recoverTaskDispatches()[0]?.state).toBe("active");
    ledger.appendTaskEvent(
      "steer-command-1",
      {
        eventId: "completed-1",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "Done" },
      },
      "completed",
    );
    expect(ledger.recoverTaskDispatches()).toEqual([]);
    expect(ledger.replay("session-1", 0).events.at(-1)?.type).toBe("TaskCompleted");
    ledger.close();
  });

  test("durably quarantines an interrupted cancellation action", () => {
    const path = databasePath();
    let ledger = new Ledger(path);
    const epoch = ledger.beginConnection("session-1", "openai", "desktop");
    ledger.commitCommand(
      command(epoch, {
        source: "desktop",
        eventId: "steer-1",
        commandId: "steer-command-1",
      }),
      () => [accepted("accepted-1")],
    );
    ledger.claimTaskDispatch("steer-command-1");
    ledger.transitionTaskDispatch("steer-command-1", "dispatching", "active");
    ledger.commitCommand(
      command(epoch, {
        source: "desktop",
        eventId: "cancel-1",
        commandId: "cancel-command-1",
        type: "TaskCancel",
        payload: { reason: "Stop" },
      }),
    );
    expect(ledger.recoverOperatorActions()[0]).toEqual(
      expect.objectContaining({ commandId: "cancel-command-1", state: "pending", kind: "abort" }),
    );
    expect(ledger.claimOperatorAction("cancel-command-1")?.state).toBe("dispatching");
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.recoverOperatorActions()[0]?.state).toBe("indeterminate");
    expect(ledger.claimOperatorAction("cancel-command-1")).toBeNull();
    ledger.close();
  });

  test("persists one idempotent same-delegation steer without creating a task lifecycle", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-steer-1"),
    );
    ledger.commitCommand(
      command(epoch, { source: "desktop", eventId: "steer-task", commandId: "task-command" }),
      () => [accepted("accepted-steer-task")],
      undefined,
      {
        delegationId: "delegation-steer",
        sessionId: "session-1",
        taskId: "task-1",
        commandId: "task-command",
        providerSessionId: "rtc-1",
        providerCallId: "call-1",
      },
    );
    ledger.claimTaskDispatch("task-command");
    ledger.transitionTaskDispatch("task-command", "dispatching", "active");

    const input = {
      steerId: "steer-1",
      sessionId: "session-1",
      delegationId: "delegation-steer",
      taskId: "task-1",
      providerSessionId: "rtc-1",
      providerCallId: "steer-call-1",
      connectionEpoch: epoch,
      instruction: "New constraint. ".repeat(128) + "Keep this as a draft until I review it.",
      afterHiddenQuestion: true,
    } as const;
    expect(ledger.commitDelegationSteer(input)).toEqual(
      expect.objectContaining({
        duplicate: false,
        steer: expect.objectContaining({ state: "pending" }),
      }),
    );
    expect(ledger.commitDelegationSteer(input)).toEqual(
      expect.objectContaining({
        duplicate: true,
        steer: expect.objectContaining({ state: "pending" }),
      }),
    );
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT count(*) AS count FROM task_dispatches")
        .get()?.count,
    ).toBe(1);
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT count(*) AS count FROM delegations")
        .get()?.count,
    ).toBe(1);
    expect(ledger.claimDelegationSteer("steer-1")).toMatchObject({
      state: "dispatching",
      instruction: input.instruction,
      afterHiddenQuestion: true,
    });
    expect(ledger.transitionDelegationSteer("steer-1", "dispatching", "completed").state).toBe(
      "completed",
    );
    expect(ledger.recoverDelegationSteers()[0]).toMatchObject({
      state: "completed",
      instruction: input.instruction,
    });
    ledger.close();
  });

  test("fails closed for stale, mismatched, duplicate-provider, and terminal steering", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-steer-2"),
    );
    ledger.commitCommand(
      command(epoch, { source: "desktop", eventId: "steer-task-2", commandId: "task-command-2" }),
      () => [accepted("accepted-steer-task-2")],
      undefined,
      {
        delegationId: "delegation-steer-2",
        sessionId: "session-1",
        taskId: "task-1",
        commandId: "task-command-2",
        providerSessionId: "rtc-2",
        providerCallId: "call-2",
      },
    );
    ledger.claimTaskDispatch("task-command-2");
    ledger.transitionTaskDispatch("task-command-2", "dispatching", "active");
    const base = {
      steerId: "steer-2",
      sessionId: "session-1",
      delegationId: "delegation-steer-2",
      taskId: "task-1",
      providerSessionId: "rtc-2",
      providerCallId: "steer-call-2",
      connectionEpoch: epoch,
      instruction: "Clarify this.",
    } as const;
    expect(() => ledger.commitDelegationSteer({ ...base, connectionEpoch: epoch - 1 })).toThrow(
      "Stale connection epoch",
    );
    expect(() => ledger.commitDelegationSteer({ ...base, taskId: "wrong-task" })).toThrow(
      "Steering delegation identity mismatch",
    );
    expect(() => ledger.commitDelegationSteer({ ...base, providerCallId: "call-2" })).toThrow(
      "must differ",
    );
    ledger.commitDelegationSteer(base);
    expect(() => ledger.commitDelegationSteer({ ...base, steerId: "steer-3" })).toThrow(
      "Duplicate steering provider call",
    );
    ledger.appendTaskEvent("task-command-2", {
      eventId: "completed-steer-task",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskCompleted",
      payload: { summary: "done" },
    });
    expect(() =>
      ledger.commitDelegationSteer({ ...base, steerId: "steer-4", providerCallId: "steer-call-4" }),
    ).toThrow("Delegation delegation-steer-2 is terminal");
    expect(ledger.claimDelegationSteer("steer-2")).toBeNull();
    ledger.close();
  });

  test("marks an in-flight steer indeterminate on recovery and refuses a second claim", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-steer-3"),
    );
    ledger.commitCommand(
      command(epoch, { source: "desktop", eventId: "steer-task-3", commandId: "task-command-3" }),
      () => [accepted("accepted-steer-task-3")],
      undefined,
      {
        delegationId: "delegation-steer-3",
        sessionId: "session-1",
        taskId: "task-1",
        commandId: "task-command-3",
        providerSessionId: "rtc-3",
        providerCallId: "call-3",
      },
    );
    ledger.claimTaskDispatch("task-command-3");
    ledger.transitionTaskDispatch("task-command-3", "dispatching", "active");
    ledger.commitDelegationSteer({
      steerId: "steer-5",
      sessionId: "session-1",
      delegationId: "delegation-steer-3",
      taskId: "task-1",
      providerSessionId: "rtc-3",
      providerCallId: "steer-call-3",
      connectionEpoch: epoch,
      instruction: "Keep going.",
    });
    expect(ledger.claimDelegationSteer("steer-5")?.state).toBe("dispatching");
    expect(ledger.recoverDelegationSteers()[0]?.state).toBe("indeterminate");
    expect(ledger.claimDelegationSteer("steer-5")).toBeNull();
    ledger.close();
  });

  test("persists fenced owning-client deliveries and only local receipt state", () => {
    const path = databasePath();
    const ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-delivery"),
      DEFAULT_VOICE_SETTINGS,
    );
    const request = clientDeliveryRequest(epoch);
    const first = ledger.enqueueClientDelivery(request);
    expect(first).toMatchObject({ duplicate: false, delivery: { cursor: 1 } });
    expect(ledger.enqueueClientDelivery(request)).toMatchObject({
      duplicate: true,
      delivery: { cursor: 1 },
    });
    expect(
      ledger.clientDeliveries({
        ...clientDeliveryFence(epoch),
        afterCursor: 0,
      }),
    ).toMatchObject({ throughCursor: 1, deliveries: [{ deliveryId: "delivery-1" }] });
    const receipt = ledger.acknowledgeClientDelivery({
      ...clientDeliveryFence(epoch),
      throughCursor: 1,
      receipt: "local_client",
    });
    expect(receipt).toMatchObject({ throughCursor: 1, receipt: "local_client" });
    expect(receipt).not.toHaveProperty("providerConsumed");
    expect(
      ledger.clientDeliveries({
        ...clientDeliveryFence(epoch),
        afterCursor: 0,
      }),
    ).toMatchObject({ acknowledgedThroughCursor: 1, throughCursor: 1, deliveries: [] });
    ledger.close();

    const recovered = t3Ledger(path);
    expect(recovered.enqueueClientDelivery(request)).toMatchObject({
      duplicate: true,
      delivery: { cursor: 1 },
    });
    expect(
      recovered.acknowledgeClientDelivery({
        ...clientDeliveryFence(epoch),
        throughCursor: 1,
        receipt: "local_client",
      }),
    ).toEqual(receipt);
    const nextEpoch = recovered.resumeSessionConnection("session-1", "openai", "desktop");
    recovered.enqueueClientDelivery(
      clientDeliveryRequest(nextEpoch, { deliveryId: "delivery-next-epoch" }),
    );
    recovered.acknowledgeClientDelivery({
      ...clientDeliveryFence(nextEpoch),
      throughCursor: 1,
      receipt: "local_client",
    });
    expect(
      recovered.database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM client_delivery_receipts WHERE session_id = 'session-1'",
        )
        .get()?.count,
    ).toBe(2);
    recovered.close();
  });

  test("atomically claims the latest current result and rebinds its unacknowledged delivery", () => {
    const path = databasePath();
    const ledger = new Ledger(path);
    const epoch = startCoordinatorParent(ledger);
    const terminal = ledger.appendTaskEvent(
      "command-1",
      {
        eventId: "late-recovery-terminal",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "The focused build passed." },
      },
      "completed",
    );
    ledger.createLateOutcomeCandidate(lateOutcomeRequest(terminal.sequence));
    const request = {
      ...clientDeliveryFence(epoch),
      requestId: "6da24166-8005-4f98-bbfc-d171378902a1",
    };
    const claimed = ledger.claimLatestLateOutcomeRecovery(request);
    expect(claimed).toMatchObject({
      duplicate: false,
      delivery: {
        deliveryId: `late-outcome-recovery:${request.requestId}`,
        payload: {
          kind: "late_outcome",
          outcome: { information: "The focused build passed." },
        },
      },
    });
    expect(ledger.claimLatestLateOutcomeRecovery(request)).toMatchObject({ duplicate: true });
    expect(ledger.lateOutcomeCandidate("candidate-1")?.state).toBe("explicitly_retrieved");
    ledger.close();

    const recovered = new Ledger(path);
    const nextEpoch = recovered.resumeSessionConnection("session-1", "openai", "desktop");
    const rebound = recovered.recoverPendingLateOutcomeDeliveries({
      ...clientDeliveryFence(nextEpoch),
      afterCursor: 0,
    });
    expect(rebound).toMatchObject([
      {
        deliveryId: `late-outcome-recovery:${request.requestId}`,
        connectionEpoch: nextEpoch,
        cursor: 1,
      },
    ]);
    expect(() =>
      recovered.claimLatestLateOutcomeRecovery({
        ...request,
        connectionEpoch: epoch,
        requestId: "eaf896c0-32de-439f-a061-6ecdf464d175",
      }),
    ).toThrow("Stale connection epoch");
    expect(() =>
      recovered.assertSessionResetAllowed(resetCommand(nextEpoch, { source: "desktop" })),
    ).toThrow("unacknowledged late result");
    recovered.acknowledgeClientDelivery({
      ...clientDeliveryFence(nextEpoch),
      throughCursor: 1,
      receipt: "local_client",
    });
    expect(
      recovered.assertSessionResetAllowed(resetCommand(nextEpoch, { source: "desktop" })),
    ).toMatchObject({ threadGeneration: 1, contextEpoch: 1 });
    const thirdEpoch = recovered.resumeSessionConnection("session-1", "openai", "desktop");
    expect(
      recovered.recoverPendingLateOutcomeDeliveries({
        ...clientDeliveryFence(thirdEpoch),
        afterCursor: 0,
      }),
    ).toEqual([]);
    recovered.close();
  });

  test("rejects cross-owner, stale generation, context, connection, and invalid receipt fences", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-delivery"),
      DEFAULT_VOICE_SETTINGS,
    );
    for (const [overrides, message] of [
      [{ owner: "android", recipientId: "android:device-1" }, "owner mismatch"],
      [{ expectedThreadGeneration: 2 }, "thread generation"],
      [{ expectedContextEpoch: 2 }, "context epoch"],
      [{ connectionEpoch: epoch + 1 }, "Stale connection epoch"],
    ] as const)
      expect(() => ledger.enqueueClientDelivery(clientDeliveryRequest(epoch, overrides))).toThrow(
        message,
      );
    ledger.enqueueClientDelivery(clientDeliveryRequest(epoch));
    expect(() =>
      ledger.acknowledgeClientDelivery({
        ...clientDeliveryFence(epoch),
        throughCursor: 2,
        receipt: "local_client",
      }),
    ).toThrow("Invalid client delivery acknowledgement");
    const nextEpoch = ledger.resumeSessionConnection("session-1", "openai", "desktop");
    expect(() =>
      ledger.acknowledgeClientDelivery({
        ...clientDeliveryFence(epoch),
        throughCursor: 1,
        receipt: "local_client",
      }),
    ).toThrow("Stale connection epoch");
    expect(
      ledger.enqueueClientDelivery(
        clientDeliveryRequest(nextEpoch, { deliveryId: "delivery-new-connection" }),
      ).delivery.cursor,
    ).toBe(1);
    ledger.close();
  });

  test("bounds unacknowledged owning-client deliveries per connection", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      operatorBinding("session-1", "opencode-delivery"),
      DEFAULT_VOICE_SETTINGS,
    );
    for (let index = 0; index < CLIENT_DELIVERY_LIMITS.maxPendingPerConnection; index += 1)
      ledger.enqueueClientDelivery(
        clientDeliveryRequest(epoch, { deliveryId: `delivery-${index}` }),
      );
    expect(() =>
      ledger.enqueueClientDelivery(clientDeliveryRequest(epoch, { deliveryId: "delivery-over" })),
    ).toThrow("pending bound");
    expect(
      ledger.clientDeliveries({
        ...clientDeliveryFence(epoch),
        afterCursor: 0,
      }).deliveries,
    ).toHaveLength(CLIENT_DELIVERY_LIMITS.maxBatch);
    ledger.close();
  });

  test("binds Android deliveries to the session's enrolled-device identity", () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(
      ledger,
      "android-session",
      "openai",
      "android",
      operatorBinding("android-session", "opencode-android-delivery"),
      DEFAULT_VOICE_SETTINGS,
      "device-1",
    );
    const request = {
      ...clientDeliveryRequest(epoch),
      voiceSessionId: "android-session",
      owner: "android",
      recipientId: "android:device-1",
    };
    expect(ledger.enqueueClientDelivery(request).delivery.recipientId).toBe("android:device-1");
    expect(() =>
      ledger.enqueueClientDelivery({
        ...request,
        deliveryId: "delivery-wrong-device",
        recipientId: "android:device-2",
      }),
    ).toThrow("owning Android device");
    ledger.close();
  });

  test("persists one-use Android enrollment, authentication, and revocation", () => {
    const path = databasePath();
    const ledger = new Ledger(path);
    const issued = ledger.createAndroidEnrollmentTicket(
      { origin: "https://overseer.example.ts/", displayName: "Bex phone" },
      1_000,
    );
    const qr = androidEnrollmentQrSchema.parse(JSON.parse(issued.payload));
    const exchange = {
      ticket: qr.ticket,
      deviceId: "8aacdf44-29aa-4a1f-bd7d-45f5d62c9c4e",
      displayName: qr.displayName,
      credential: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    expect(ledger.enrollAndroidDevice(exchange, 2_000)).toMatchObject({
      deviceId: exchange.deviceId,
      status: "active",
    });
    expect(() => ledger.enrollAndroidDevice(exchange, 2_001)).toThrow("already used");
    expect(ledger.authenticateAndroidDevice(exchange.credential)?.deviceId).toBe(exchange.deviceId);
    ledger.close();

    const recovered = new Ledger(path);
    expect(recovered.authenticateAndroidDevice(exchange.credential)?.deviceId).toBe(
      exchange.deviceId,
    );
    expect(recovered.revokeAndroidDevice(exchange.deviceId, 3_000).status).toBe("revoked");
    expect(recovered.authenticateAndroidDevice(exchange.credential)).toBeUndefined();
    expect(recovered.androidDevices()).toHaveLength(1);
    recovered.close();
  });

  test("rejects expired Android enrollment tickets without creating a device", () => {
    const ledger = new Ledger(":memory:");
    const issued = ledger.createAndroidEnrollmentTicket(
      { origin: "https://overseer.example.ts/", displayName: "Phone" },
      1_000,
    );
    const qr = androidEnrollmentQrSchema.parse(JSON.parse(issued.payload));
    expect(() =>
      ledger.enrollAndroidDevice(
        {
          ticket: qr.ticket,
          deviceId: "68acd651-8d30-4667-b0ef-907180f0ca9f",
          displayName: qr.displayName,
          credential: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
        Date.parse(qr.expiresAt) + 1,
      ),
    ).toThrow("expired");
    expect(ledger.androidDevices()).toEqual([]);
    ledger.close();
  });

  test("migrates schema 21 sessions and materialized V2 settings to Base", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    startBoundSession(ledger, "legacy-persona", "openai", "desktop", {
      voiceSessionId: "legacy-persona",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-legacy",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    const legacy = { ...DEFAULT_VOICE_SETTINGS, schema_version: 1 } as Record<string, unknown>;
    delete legacy.persona_id;
    ledger.database
      .query(
        "UPDATE voice_settings_defaults SET schema_version = 1, revision = 5, settings_json = ? WHERE singleton = 1",
      )
      .run(JSON.stringify(legacy));
    const materializedV2 = { ...DEFAULT_VOICE_SETTINGS, persona_id: "sky" };
    ledger.database
      .query(
        "UPDATE voice_session_settings SET schema_version = 2, desired_json = ?, applied_json = ? WHERE session_id = ?",
      )
      .run(JSON.stringify(materializedV2), JSON.stringify(materializedV2), "legacy-persona");
    ledger.database.exec("DROP TABLE session_persona_snapshots; PRAGMA user_version = 21");
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.defaultSettings()).toMatchObject({
      revision: 6,
      settings: { persona_id: "sky", schema_version: 3 },
    });
    expect(ledger.sessionSettings("legacy-persona").desired.persona_id).toBe("sky");
    expect(ledger.personaSnapshot("legacy-persona").id).toBe("sky");
    expect(
      ledger.database
        .query(
          "SELECT package_hash FROM session_persona_snapshots WHERE session_id='legacy-persona'",
        )
        .get(),
    ).toEqual({ package_hash: legacyBaseV1Snapshot().hashes.package });
    const personas = loadBundledPersonas();
    const revisionOf = (id: string) => personas.get(id).revision;
    expect(ledger.personaCatalog()).toEqual([
      expect.objectContaining({
        id: "kate-public",
        revision: revisionOf("kate-public"),
        language: "en",
        audience: "public",
      }),
      expect.objectContaining({ id: "marta", revision: revisionOf("marta"), language: "es-ES" }),
      expect.objectContaining({
        id: "marta-public",
        revision: revisionOf("marta-public"),
        language: "es-ES",
        audience: "public",
      }),
      expect.objectContaining({
        id: "renata",
        revision: revisionOf("renata"),
        language: "it-IT",
        voices: [
          { id: "voice_6b3305bc96b48191b9e3161f76fea45b", label: "Firenze Viva", outputGainDb: 4 },
        ],
      }),
      expect.objectContaining({
        id: "renata-public",
        revision: revisionOf("renata-public"),
        audience: "public",
      }),
      expect.objectContaining({ id: "sky", revision: revisionOf("sky") }),
    ]);
    ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run("legacy-persona");
    expect(
      ledger.database
        .query<{ count: number }, []>("SELECT count(*) AS count FROM session_persona_snapshots")
        .get()?.count,
    ).toBe(0);
    ledger.close();
  });

  test.each([
    ["14.1.1", "marta", 5, "e68ba536575620d1e9ab6346a74efad3ff509ee66d6993f5273ea4e258be2010"],
    ["14.1.1", "sky", 13, "be2b5e2dec36ee95d7836b19bf4b4d2c513cd0497023199025f945ff5ad5fdf9"],
    ["14.1.2", "marta", 5, "2aedd74c15b5239fa8cc6f5a0c7b0c2d4b0cd4f72797eafb8284402d65e5b451"],
    ["14.1.2", "sky", 13, "b053dd1de1b099a8bb8d3c38998aaeba435f24cec1286ab425b4b777cbec6448"],
  ] as const)(
    "reopens a v%s ledger with %s voice history after the menu update",
    (_version, id, revision, hash) => {
      const path = databasePath();
      const settings = { ...DEFAULT_VOICE_SETTINGS, persona_id: id };
      const bundled = loadBundledPersonas();
      const current = bundled.get(id);
      const previous = { ...current, revision, hashes: { ...current.hashes, package: hash } };
      const old = new PersonaRegistry(bundled.all().map((p) => (p.id === id ? previous : p)));
      let ledger = t3Ledger(path, settings, old);
      startBoundSession(
        ledger,
        "previous",
        "openai",
        "desktop",
        operatorBinding("previous", "old"),
        settings,
      );
      const snapshot = ledger.personaSnapshot("previous");
      ledger.close();

      ledger = new Ledger(path, settings, bundled);
      ledger.retireLegacyOperators();
      expect(ledger.operatorGeneration("previous")).toMatchObject({
        driver: "brain",
        threadGeneration: 2,
      });
      expect(ledger.personaSnapshot("previous")).toEqual(snapshot);
      ledger.startSessionConnection("current", "openai", "desktop", settings);
      expect(ledger.operatorGeneration("current")?.driver).toBe("brain");
      expect(ledger.personaSnapshot("current").revision).toBeGreaterThan(revision);
      ledger.close();
    },
  );

  test("fails startup when a persisted persona revision is reused with different content", () => {
    const path = databasePath();
    const bundled = loadBundledPersonas();
    const baseSettings = { ...DEFAULT_VOICE_SETTINGS, persona_id: "base" };
    const ledger = t3Ledger(path, baseSettings, bundled);
    startBoundSession(
      ledger,
      "hash-conflict",
      "openai",
      "desktop",
      {
        voiceSessionId: "hash-conflict",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "operator-hash",
        directory: "/project",
        agent: "overseer",
        providerId: "openai",
        modelId: "gpt-5.6-terra",
        variant: "low",
      },
      baseSettings,
    );
    ledger.close();
    const base = bundled.get("base");
    const conflicting = { ...base, hashes: { ...base.hashes, package: "f".repeat(64) } };
    const registry = new PersonaRegistry([conflicting, bundled.get("sky")]);
    expect(() => t3Ledger(path, baseSettings, registry)).toThrow("changed without a revision bump");
  });

  test("fails startup when the frozen Base revision 1 hash conflicts", () => {
    const path = databasePath();
    const settings = { ...DEFAULT_VOICE_SETTINGS, persona_id: "base" };
    const ledger = t3Ledger(path, settings);
    startBoundSession(
      ledger,
      "legacy-hash-conflict",
      "openai",
      "desktop",
      operatorBinding("legacy-hash-conflict", "operator-legacy-hash"),
      settings,
    );
    ledger.database
      .query(
        "UPDATE session_persona_snapshots SET persona_revision = 1, package_hash = ? WHERE session_id = ?",
      )
      .run("f".repeat(64), "legacy-hash-conflict");
    ledger.close();
    expect(() => t3Ledger(path, settings)).toThrow("changed without a revision bump");
  });

  test("retired Base sessions follow the owner default after restart", () => {
    const path = databasePath();
    const bundled = loadBundledPersonas();
    const settings = { ...DEFAULT_VOICE_SETTINGS, persona_id: "base" };
    let ledger = t3Ledger(
      path,
      settings,
      new PersonaRegistry([legacyBaseV1Snapshot(), bundled.get("sky")]),
    );
    startBoundSession(
      ledger,
      "persona-old",
      "openai",
      "desktop",
      {
        voiceSessionId: "persona-old",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "operator-old",
        directory: "/project",
        agent: "overseer",
        providerId: "openai",
        modelId: "gpt-5.6-terra",
        variant: "low",
      },
      settings,
    );
    const oldSnapshot = ledger.personaSnapshot("persona-old");
    ledger.close();

    ledger = t3Ledger(path, settings, bundled);
    startBoundSession(
      ledger,
      "persona-new",
      "openai",
      "desktop",
      {
        voiceSessionId: "persona-new",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "operator-new",
        directory: "/project",
        agent: "overseer",
        providerId: "openai",
        modelId: "gpt-5.6-terra",
        variant: "low",
      },
      settings,
    );
    expect(ledger.personaSnapshot("persona-old")).toEqual(oldSnapshot);
    expect(ledger.personaSnapshot("persona-new").id).toBe("sky");
    const defaults = ledger.defaultSettings();
    ledger.updateDefaultSettings(defaults.revision, { ...defaults.settings, persona_id: "renata" });
    for (const sessionId of ["persona-old", "persona-new"]) {
      expect(ledger.personaSnapshot(sessionId)).toMatchObject({
        id: "renata",
        language: "it-IT",
        displayName: "Renata",
      });
      expect(ledger.sessionSettings(sessionId).desired.persona_id).toBe("renata");
      expect(ledger.sessionChatMessages(sessionId).assistantName).toBe("Renata");
    }
    ledger.close();
  });

  test("resumes and Resets a stored Sky revision 2 snapshot byte-identically", () => {
    const path = databasePath();
    let ledger = t3Ledger(path);
    const epoch = startBoundSession(
      ledger,
      "sky-r2",
      "openai",
      "desktop",
      operatorBinding("sky-r2", "operator-sky-r2"),
      DEFAULT_VOICE_SETTINGS,
    );
    const current = ledger.personaSnapshot("sky-r2");
    const legacy = {
      ...current,
      revision: 2,
      raw: { live: "Stored Sky revision two live prompt.", operator: "Stored operator prompt." },
      effective: {
        live: "Stored Sky revision two live prompt.\n\nStored live contract.",
        operator: "Stored operator prompt.\n\nStored operator contract.",
      },
      hashes: {
        manifest: "1".repeat(64),
        live: "2".repeat(64),
        operator: "3".repeat(64),
        effectiveLive: "4".repeat(64),
        effectiveOperator: "5".repeat(64),
        package: "6".repeat(64),
      },
    };
    ledger.database
      .query(
        "UPDATE session_persona_snapshots SET persona_revision = 2, package_hash = ?, snapshot_json = ? WHERE session_id = ?",
      )
      .run(legacy.hashes.package, JSON.stringify(legacy), "sky-r2");
    ledger.close();

    ledger = t3Ledger(path);
    expect(ledger.personaSnapshot("sky-r2")).toEqual(legacy);
    const resumedEpoch = ledger.resumeSessionConnection("sky-r2", "openai", "desktop");
    resetBoundSession(
      ledger,
      resetCommand(resumedEpoch, {
        sessionId: "sky-r2",
        eventId: "sky-r2-reset-event",
        commandId: "sky-r2-reset-command",
      }),
      operatorBinding("sky-r2", "operator-sky-r2-g2", 2, 2),
    );
    expect(resumedEpoch).toBeGreaterThan(epoch);
    expect(ledger.personaSnapshot("sky-r2")).toEqual(legacy);
    ledger.close();
  });
});

test("schema 55 adds learning evidence to a schema 54 ledger and deletes it with its session", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-ledger-evidence-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "ledger.sqlite");
  let ledger = t3Ledger(path);
  const version = () => ledger.database.query("PRAGMA user_version").get();
  const schema = () =>
    ledger.database
      .query(
        "SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'brain_learning_actions' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
  const fresh = schema();
  expect(fresh).toHaveLength(2);
  expect(version()).toEqual({ user_version: SCHEMA_VERSION });

  for (const sessionId of ["voice-1", "voice-2"]) {
    const epoch = startBoundSession(
      ledger,
      sessionId,
      "openai",
      "desktop",
      operatorBinding(sessionId, `thread-${sessionId}`),
    );
    ledger.commitCommand(
      command(epoch, { sessionId, eventId: `event-${sessionId}`, commandId: `task-${sessionId}` }),
      () => [accepted(`accepted-${sessionId}`)],
    );
    ledger.transitionTaskDispatch(`task-${sessionId}`, "pending", "completed");
  }
  const prior = () =>
    ["sessions", "task_dispatches", "command_receipts", "session_events"].map((table) =>
      ledger.database.query(`SELECT * FROM ${table}`).all(),
    );
  const before = prior();
  ledger.database.exec("DROP TABLE brain_learning_actions; PRAGMA user_version = 54");
  ledger.close();

  ledger = new Ledger(path);
  try {
    expect(version()).toEqual({ user_version: SCHEMA_VERSION });
    expect(schema()).toEqual(fresh);
    expect(prior()).toEqual(before);

    const stamp = ledger.database.query(
      "INSERT INTO brain_learning_actions VALUES (?, ?, 'owner', 'source', 'action', 'get_daemon_health')",
    );
    for (const sessionId of ["voice-1", "voice-2"]) stamp.run(sessionId, `task-${sessionId}`);
    expect(() => stamp.run("voice-1", "absent")).toThrow("FOREIGN KEY");

    const epoch = ledger.resumeSessionConnection("voice-1", "openai", "desktop");
    const preview = ledger.createDeletionPreview("desktop-client", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
    const { operation } = ledger.prepareDeletion(
      deletionCommand(epoch, preview.confirmationToken, { sessionId: "voice-1" }),
      "desktop-client",
    );
    ledger.recordDeletionTargetResult(operation.deletionOperationId, "thread-voice-1", {
      state: "verified-absent",
    });
    ledger.finalizeDeletion(operation.deletionOperationId);
    expect(ledger.database.query("SELECT session_id FROM brain_learning_actions").all()).toEqual([
      { session_id: "voice-2" },
    ]);
  } finally {
    ledger.close();
  }
});

test("schema 67 adds context_pointers + FTS5 to a schema 66 ledger and purges parent & cross-session references on deletion", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-ledger-context-pointers-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "ledger.sqlite");
  let ledger = t3Ledger(path);
  const version = () => ledger.database.query("PRAGMA user_version").get();
  const schema = () =>
    ledger.database
      .query(
        "SELECT name, sql FROM sqlite_schema WHERE tbl_name IN ('context_pointers', 'context_pointers_fts') AND sql IS NOT NULL ORDER BY name",
      )
      .all();
  const fresh = schema();
  expect(fresh.map((row) => (row as { name: string }).name)).toEqual([
    "context_pointers",
    "context_pointers_fts",
    "idx_context_pointers_child",
    "idx_context_pointers_folded_id",
    "idx_context_pointers_folded_ref",
    "idx_context_pointers_kind_ref",
    "idx_context_pointers_open",
    "idx_context_pointers_parent_pointer",
    "idx_context_pointers_parent_touched",
    "idx_context_pointers_provider_session",
    "idx_context_pointers_ref",
    "idx_context_pointers_touched",
    "trg_context_pointers_fts_ad",
    "trg_context_pointers_fts_ai",
    "trg_context_pointers_fts_au",
  ]);
  expect(version()).toEqual({ user_version: SCHEMA_VERSION });

  for (const sessionId of ["voice-1", "voice-2", "phone-child-1"]) {
    startBoundSession(
      ledger,
      sessionId,
      "openai",
      "desktop",
      operatorBinding(sessionId, `thread-${sessionId}`),
    );
  }
  ledger.database.exec(
    "DROP TABLE IF EXISTS context_pointers_fts; DROP TABLE context_pointers; PRAGMA user_version = 66",
  );
  ledger.close();

  ledger = new Ledger(path);
  try {
    expect(version()).toEqual({ user_version: SCHEMA_VERSION });
    expect(schema()).toEqual(fresh);

    const p1 = ledger.contextPointers.upsertPointer({
      parentSessionId: "voice-1",
      kind: "episode",
      refId: "ep-1",
      providerSessionId: "live_u1_voice1",
      title: "Session 1 episode",
      summary: "Discussed Wave 3 pointers.",
      openLoops: ["Merge PR"],
      topics: ["wave3"],
      state: "completed",
      forkable: true,
    });
    const p2 = ledger.contextPointers.upsertPointer({
      parentSessionId: "voice-2",
      kind: "subagent",
      refId: "agent-2",
      title: "Session 2 subagent",
      summary: "Checked calendar availability.",
      state: "active",
    });
    const referencedPhonePtr = ledger.contextPointers.upsertPointer({
      parentSessionId: "voice-2",
      kind: "phone_call",
      refId: "phone-child-1",
      title: "Courier callback phone session",
      summary: "Referenced phone session stored under voice-2.",
      topics: ["courier", "callback"],
      state: "completed",
    });

    expect(ledger.contextPointers.getPointer(p1.pointerId)?.refId).toBe("ep-1");
    expect(ledger.contextPointers.getLatestForkableEpisode("voice-1")?.pointerId).toBe(
      p1.pointerId,
    );

    const deleteSession = (sessionId: string, index: number) => {
      const epoch = ledger.resumeSessionConnection(sessionId, "openai", "desktop");
      const preview = ledger.createDeletionPreview("desktop-client", {
        scope: { kind: "session", sessionId },
      });
      const { operation } = ledger.prepareDeletion(
        deletionCommand(epoch, preview.confirmationToken, {
          eventId: `delete-event-${index}`,
          commandId: `delete-command-${index}`,
          sessionId,
          payload: { targetSessionId: sessionId, confirmationToken: preview.confirmationToken },
        }),
        "desktop-client",
      );
      ledger.recordDeletionTargetResult(operation.deletionOperationId, `thread-${sessionId}`, {
        state: "verified-absent",
      });
      ledger.finalizeDeletion(operation.deletionOperationId);
    };

    deleteSession("voice-1", 1);

    // Zero orphans for deleted parent session; sibling session pointers remain intact.
    expect(ledger.contextPointers.listPointers("voice-1")).toHaveLength(0);
    expect(ledger.contextPointers.getPointer(p1.pointerId)).toBeUndefined();
    expect(
      ledger.contextPointers
        .listPointers("voice-2")
        .map((p) => p.pointerId)
        .toSorted(),
    ).toEqual([p2.pointerId, referencedPhonePtr.pointerId].toSorted());

    // Deleting the referenced child phone session purges its pointer from voice-2 AND FTS5,
    // while keeping unrelated pointers in voice-2 intact.
    deleteSession("phone-child-1", 2);
    expect(ledger.contextPointers.getPointer(referencedPhonePtr.pointerId)).toBeUndefined();
    expect(ledger.contextPointers.searchPointers("voice-2", "courier callback")).toHaveLength(0);
    expect(ledger.contextPointers.listPointers("voice-2").map((p) => p.pointerId)).toEqual([
      p2.pointerId,
    ]);
    const ftsCount = ledger.database
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM context_pointers_fts WHERE pointer_id = ?",
      )
      .get(referencedPhonePtr.pointerId)?.count;
    expect(ftsCount).toBe(0);
  } finally {
    ledger.close();
  }
});

test("reopening a pre-FTS5 v67 ledger creates context_pointers_fts and backfills existing rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-v67-fts-upgrade-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    const initial = new Ledger(dbPath);
    try {
      initial.startSessionConnection("voice-upgrade", "openai", "desktop");
      initial.contextPointers.upsertPointer({
        parentSessionId: "voice-upgrade",
        kind: "episode",
        refId: "ep-prefill",
        title: "Staging deployment notes",
        summary: "Verified staging deployment canary and rollback scripts.",
        topics: ["staging", "deployment"],
        state: "completed",
      });
      // Simulate an earlier v67 DB created before FTS5 was added.
      initial.database.exec(`
        DROP TRIGGER IF EXISTS trg_context_pointers_fts_ai;
        DROP TRIGGER IF EXISTS trg_context_pointers_fts_au;
        DROP TRIGGER IF EXISTS trg_context_pointers_fts_ad;
        DROP TABLE IF EXISTS context_pointers_fts;
        PRAGMA user_version = 67;
      `);
    } finally {
      initial.close();
    }

    const reopened = new Ledger(dbPath);
    try {
      const ftsTable = reopened.database
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_pointers_fts'",
        )
        .get();
      expect(ftsTable?.name).toBe("context_pointers_fts");
      const matches = reopened.contextPointers.searchPointers(
        "voice-upgrade",
        "staging deployment",
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]?.pointer.refId).toBe("ep-prefill");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema 68 migrates a v67 ledger cleanly to add SkyPhone errand, inbox, decision card, and auth throttle tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-ledger-v68-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    const initial = new Ledger(dbPath);
    try {
      // Simulate a v67 database prior to SkyPhone v68 tables.
      initial.database.exec(`
        DROP TABLE IF EXISTS phone_auth_throttle;
        DROP TABLE IF EXISTS phone_decision_cards;
        DROP TABLE IF EXISTS phone_inbox_items;
        DROP TABLE IF EXISTS phone_errand_effects;
        DROP TABLE IF EXISTS phone_errand_attempts;
        DROP TABLE IF EXISTS phone_errands;
        PRAGMA user_version = 67;
      `);
    } finally {
      initial.close();
    }

    const migrated = new Ledger(dbPath);
    try {
      const version = migrated.database
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();
      expect(version).toEqual({ user_version: SCHEMA_VERSION });
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(68);

      const tables = migrated.database
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'phone_%' ORDER BY name`,
        )
        .all()
        .map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "phone_auth_throttle",
          "phone_decision_cards",
          "phone_errand_attempts",
          "phone_errand_effects",
          "phone_errands",
          "phone_inbox_items",
        ]),
      );

      const errand = migrated.phoneErrands.createErrand({
        errandId: "errand_v68_test",
        originatingSessionId: "voice-v68",
        venueName: "Taller Prueba",
        normalizedPhone: "+34900111222",
        goal: "Check quote",
        state: "awaiting_venue_callback",
        createdAt: "2026-12-19T10:00:00.000Z",
      });
      expect(errand.errandId).toBe("errand_v68_test");
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrading a schema 71 ledger adds the owner card without disturbing WhatsApp subscriptions", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-ledger-v72-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const initial = new Ledger(path);
    try {
      initial.database.exec(`
        DROP TABLE IF EXISTS hindsight_owner_card;
        INSERT INTO whatsapp_subscription_defaults (event_name) VALUES ('subscription-canary');
        PRAGMA user_version = 71;
      `);
    } finally {
      initial.close();
    }

    const migrated = new Ledger(path);
    try {
      expect(
        migrated.database.query("SELECT scope, entries FROM hindsight_owner_card").all(),
      ).toEqual([]);
      expect(
        migrated.database.query("SELECT event_name FROM whatsapp_subscription_defaults").all(),
      ).toContainEqual({ event_name: "subscription-canary" });
      expect(migrated.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const shown = (ledger: Ledger) =>
  ledger.database
    .query("SELECT device_id, entry_key FROM phone_inbox_notifications ORDER BY device_id")
    .all();

test("schema 79 keeps what each phone has shown and lets the desktop app report too", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-ledger-v79-"));
  const path = join(dir, "ledger.sqlite");
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const desktop = "desktop:22222222-2222-4222-8222-222222222222";
  const add =
    "INSERT INTO phone_inbox_notifications VALUES (?, 'item:one', '2026-12-24T05:00:00Z')";
  try {
    const initial = new Ledger(path);
    try {
      const { payload } = initial.createAndroidEnrollmentTicket({
        origin: "https://lab.invalid/",
        displayName: "S26",
      });
      initial.enrollAndroidDevice({
        ticket: JSON.parse(payload).ticket,
        displayName: "S26",
        credential: "a".repeat(43),
        deviceId,
      });
      // The table as schema 78 had it.
      initial.database.exec(`
        DROP TABLE phone_inbox_notifications;
        CREATE TABLE phone_inbox_notifications (
          device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
          entry_key TEXT NOT NULL,
          posted_at TEXT NOT NULL,
          PRIMARY KEY (device_id, entry_key)
        ) STRICT;
        PRAGMA user_version = 78;
      `);
      initial.database.query(add).run(deviceId);
      expect(() => initial.database.query(add).run(desktop)).toThrow();
    } finally {
      initial.close();
    }

    const migrated = new Ledger(path);
    try {
      migrated.database.query(add).run(desktop);
      expect(shown(migrated)).toEqual([
        { device_id: deviceId, entry_key: "item:one" },
        { device_id: desktop, entry_key: "item:one" },
      ]);
      migrated.revokeAndroidDevice(deviceId);
      expect(shown(migrated)).toEqual([{ device_id: desktop, entry_key: "item:one" }]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
