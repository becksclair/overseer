import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorAvailability } from "@overseer/operator-contract";
import {
  notifyDaemonToolApprovalsChanged,
  type DaemonApprovalCommand,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import {
  DaemonToolPolicy,
  daemonPolicyToolNames,
  type DaemonToolResult,
} from "./daemon-tool-policy.ts";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";
import { startBoundSession } from "./test-support.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";

const originalScope: DaemonToolScope = {
  sessionId: "voice",
  taskId: "task",
  dispatchId: "dispatch",
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "owner",
};

test("the current model read accepts only bounded host metadata and empty arguments", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const policy = new DaemonToolPolicy(ledger);
    const name = "get_current_model";
    expect(daemonPolicyToolNames).toContain(name);
    for (const trigger of ["user", "read-only"] as const) {
      const general = policy.bind(trigger, () => originalScope);
      expect(general.tools.map((tool) => tool.name)).not.toContain(name);
      expect(general.invoke(name, {})).toMatchObject({ kind: "denied" });
    }
    const read = policy.bindCurrentModelRead();
    const call = { toolCallId: "fixture" };
    const requestedModel = { model: "gpt-6.1-terra", effort: "high" } as const;
    expect(await read.invoke(name, {}, { ...call, requestedModel })).toEqual({
      kind: "untrusted",
      source: "current-model",
      data: requestedModel,
    });
    expect(await read.invoke(name, requestedModel, { ...call, requestedModel })).toMatchObject({
      kind: "denied",
    });
    for (const metadata of [
      undefined,
      { ...requestedModel, model: "gpt-6 <label>" },
      { ...requestedModel, model: "gpt-" + "x".repeat(61) },
      { ...requestedModel, effort: "unknown" },
      { ...requestedModel, label: "unexpected" },
    ]) {
      expect(
        await read.invoke(name, {}, { ...call, requestedModel: metadata as typeof requestedModel }),
      ).toEqual({
        kind: "denied",
        reason: "Current request unavailable",
      });
    }
  } finally {
    ledger.close();
  }
});

test("the session voice read is offered only through its own binding, for an active session", async () => {
  const directory = mkdtempSync(join(tmpdir(), "session-voice-"));
  const path = join(directory, "ledger.sqlite");
  let ledger = new Ledger(path);
  try {
    const name = "get_session_voice";
    expect(daemonPolicyToolNames).toContain(name);
    for (const trigger of ["user", "read-only"] as const) {
      const general = new DaemonToolPolicy(ledger).bind(trigger, () => originalScope);
      expect(general.tools.map((tool) => tool.name)).not.toContain(name);
      expect(general.invoke(name, {})).toMatchObject({ kind: "denied" });
    }
    const call = { toolCallId: "fixture" };
    const unavailable = { kind: "denied", reason: "Session voice unavailable" };
    expect(
      await new DaemonToolPolicy(ledger).bindSessionVoiceRead("absent").invoke(name, {}, call),
    ).toEqual(unavailable);

    // A session from before persona snapshots keeps the Base voices its migration froze.
    ledger.operatorDriver = "t3";
    const epoch = startBoundSession(ledger, "legacy", "gemini", "desktop", {
      voiceSessionId: "legacy",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-legacy",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    ledger.appendEvent("legacy", epoch, {
      eventId: "legacy-owner-ready",
      source: "system",
      ingestionPolicy: "exclude",
      type: "SessionReady",
      payload: { owner: "desktop", resumed: false },
    });
    const legacy = { ...DEFAULT_VOICE_SETTINGS, schema_version: 1 } as Record<string, unknown>;
    delete legacy.persona_id;
    ledger.database
      .query(
        "UPDATE voice_settings_defaults SET schema_version = 1, settings_json = ? WHERE singleton = 1",
      )
      .run(JSON.stringify(legacy));
    ledger.database.exec("DROP TABLE session_persona_snapshots; PRAGMA user_version = 21");
    ledger.close();
    ledger = new Ledger(path);
    expect(ledger.personaSnapshot("legacy")).toMatchObject({ id: "base", revision: 1 });
    const read = new DaemonToolPolicy(ledger).bindSessionVoiceRead("legacy");
    expect(read.tools.map((tool) => tool.name)).toEqual([name]);
    expect(await read.invoke(name, {}, call)).toEqual({
      kind: "untrusted",
      source: "session-voice",
      data: { provider: "gemini", voice: "Kore" },
    });
    for (const args of [{ sessionId: "other" }, { provider: "openai" }, undefined, []])
      expect(await read.invoke(name, args, call)).toMatchObject({ kind: "denied" });
    expect(await read.invoke("get_current_model", {}, call)).toMatchObject({ kind: "denied" });
    for (const snapshot of ['{"voices":"Kore"}', '{"voices":{"gemini":["Kore"]}}', "null"]) {
      ledger.database
        .query("UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = ?")
        .run(snapshot, "legacy");
      expect(await read.invoke(name, {}, call)).toEqual(unavailable);
    }
    ledger.database
      .query("DELETE FROM session_persona_snapshots WHERE session_id = ?")
      .run("legacy");
    expect(await read.invoke(name, {}, call)).toEqual(unavailable);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reminders and daemon health require a live enrolled owner at offer and invoke", () => {
  const ledger = new Ledger(":memory:");
  try {
    const deviceId = crypto.randomUUID();
    const enrollment = ledger.createAndroidEnrollmentTicket({
      origin: "https://overseer.example.test/",
      displayName: "Reminder fixture",
    });
    ledger.enrollAndroidDevice({
      ticket: JSON.parse(enrollment.payload).ticket,
      deviceId,
      credential: "a".repeat(43),
      displayName: "Reminder fixture",
    });
    const epoch = ledger.startSessionConnection("voice", "openai", "android", undefined, deviceId);
    ledger.appendEvent("voice", epoch, {
      eventId: "reminder-owner-ready",
      source: "system",
      ingestionPolicy: "exclude",
      type: "SessionReady",
      payload: { owner: "android", resumed: false },
    });
    const scope = { ...originalScope, connectionEpoch: epoch };
    let operator: OperatorAvailability = { status: "unavailable", reason: "credential-missing" };
    let snapshots = 0;
    const policy = new DaemonToolPolicy(ledger, {
      availabilitySnapshot: () => {
        snapshots++;
        return operator;
      },
    });
    const reads = spyOn(ledger.reminders, "foregroundList");
    const active = policy.bind("user", () => scope);
    const restricted = policy.bind("read-only", () => scope);

    const ownerReads = ["list_reminders", "get_daemon_health"] as const;
    for (const name of ownerReads) {
      expect(active.tools.map((tool) => tool.name)).toContain(name);
      expect(restricted.tools.map((tool) => tool.name)).not.toContain(name);
      expect(restricted.invoke(name, {})).toMatchObject({ kind: "denied" });
      expect(active.invoke(name, { ownerId: "forged" })).toMatchObject({ kind: "denied" });
    }
    expect(snapshots).toBe(0);
    expect(active.invoke("get_daemon_health", {})).toEqual({
      kind: "result",
      ok: true,
      operator: { status: "unavailable" },
    });
    operator = { status: "failed" };
    expect(active.invoke("get_daemon_health", {})).toEqual({
      kind: "result",
      ok: true,
      operator: { status: "failed" },
    });
    expect(reads).not.toHaveBeenCalled();
    expect(active.invoke("list_reminders", {})).toMatchObject({
      kind: "untrusted",
      source: "reminders",
    });
    expect(reads).toHaveBeenCalledTimes(1);

    ledger.revokeAndroidDevice(deviceId);
    const stale = policy.bind("user", () => scope);
    for (const name of ownerReads) {
      expect(active.invoke(name, {})).toMatchObject({ kind: "denied" });
      expect(stale.tools.map((tool) => tool.name)).not.toContain(name);
      expect(stale.invoke(name, {})).toMatchObject({ kind: "denied" });
    }
    expect(snapshots).toBe(2);
    expect(reads).toHaveBeenCalledTimes(1);
  } finally {
    ledger.close();
  }
});

function response(
  approvalId: string,
  commandId: string,
  decision: "approve" | "deny" = "approve",
): DaemonApprovalCommand {
  return {
    protocolVersion: 1,
    sessionId: originalScope.sessionId,
    provider: "openai",
    connectionEpoch: originalScope.connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: originalScope.taskId,
    source: "desktop",
    ingestionPolicy: "exclude",
    createdAt: "2026-12-11T00:00:00.000Z",
    type: "ApprovalRespond",
    payload: { approvalId, decision },
  };
}

function approvalFrom(result: DaemonToolResult) {
  if (result.kind !== "approval-required") throw new Error("Expected an approval proposal");
  return result.approval;
}

test("upgrading a populated schema 36 ledger preserves the reminder and watch data", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-approval-upgrade-"));
  const path = join(root, "overseer.sqlite");
  let ledger = new Ledger(path);
  try {
    const reminder = ledger.reminders.create(
      { title: "Periodic fixture", cron: "0 9 * * *", timezone: "UTC", missedRunPolicy: "skip" },
      Date.parse("2026-12-11T00:00:00Z"),
    ).reminder;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Synthetic alert", action: "badge" });
    const delivered = await broker.ingest({
      source: "build",
      kind: "failed",
      title: "",
      summary: "Fixture",
    });
    if (!delivered) throw new Error("Missing watch event fixture");
    ledger.database.exec("DROP TABLE daemon_tool_approvals; PRAGMA user_version = 36");
    ledger.close();

    ledger = new Ledger(path);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(ledger.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect<unknown>(ledger.reminders.scheduled()).toEqual([reminder]);
    const reopened = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    expect(reopened.listRules()).toEqual([rule]);
    expect(reopened.unreadBadges()).toEqual([delivered]);

    const policy = new DaemonToolPolicy(ledger);
    const tool = policy.bind("user", () => originalScope);
    expect(tool.invoke("remove_watch_rule", { ruleId: rule.id })).toMatchObject({
      kind: "approval-required",
      approval: { ruleName: rule.name },
    });
  } finally {
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("the read capability is real and the effect is denied, reviewed or revised by policy", () => {
  const ledger = new Ledger(":memory:");
  try {
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const first = broker.addRule({ name: "Build failures", action: "badge" });
    const second = broker.addRule({ name: "Review requests", action: "nudge" });
    const policy = new DaemonToolPolicy(ledger);
    const read = policy.bind("read-only", () => originalScope);
    const user = policy.bind("user", () => originalScope);
    expect(read.tools.map(({ name }) => name)).toEqual(["list_watch_rules"]);
    expect(read.invoke("list_watch_rules", {})).toEqual({ kind: "result", rules: [first, second] });
    expect(read.invoke("remove_watch_rule", { ruleId: first.id }).kind).toBe("denied");
    expect(user.invoke("remove_watch_rule", { ruleId: first.id, approval: true }).kind).toBe(
      "denied",
    );
    expect(
      ledger.database.query("SELECT COUNT(*) AS count FROM daemon_tool_approvals").get(),
    ).toEqual({
      count: 0,
    });

    const previous = approvalFrom(user.invoke("remove_watch_rule", { ruleId: first.id }));
    expect(previous).toMatchObject({
      args: { ruleId: first.id },
      ruleName: first.name,
    });
    expect(approvalFrom(user.invoke("remove_watch_rule", { ruleId: first.id }))).toEqual(previous);
    expect(user.invoke("remove_watch_rule", { ruleId: crypto.randomUUID() })).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("not found"),
    });
    expect(() =>
      policy.respond(response(previous.approvalId, "missing-edit"), () => originalScope),
    ).toThrow(/stale/);
    const restored = approvalFrom(user.invoke("remove_watch_rule", { ruleId: first.id }));
    const latest = approvalFrom(user.invoke("remove_watch_rule", { ruleId: second.id }));
    expect(latest.approvalId).not.toBe(restored.approvalId);
    expect(() =>
      policy.respond(response(restored.approvalId, "stale"), () => originalScope),
    ).toThrow(/stale/);
    const denied = response(latest.approvalId, "deny", "deny");
    expect(policy.respond(denied, () => originalScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "succeeded" },
    });
    expect(() =>
      policy.respond(response(latest.approvalId, "replay"), () => originalScope),
    ).toThrow(/consumed/);
    expect(broker.listRules()).toEqual([first, second]);
  } finally {
    ledger.close();
  }
});

test("a proposed removal waits for the owner's durable decision and reports it", async () => {
  const ledger = new Ledger(":memory:");
  try {
    let now = Date.now();
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const add = (name: string) => broker.addRule({ name, action: "badge" });
    const fast = add("Fast");
    const slow = add("Slow");
    const expiring = add("Expiring");
    const cancelled = add("Cancelled");
    const policy = new DaemonToolPolicy(ledger, { now: () => now });
    const user = policy.bind("user", () => originalScope);
    const propose = (rule: { id: string }) =>
      approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id })).approvalId;
    const live = { isCurrent: () => true };

    // A decision recorded before anyone waits is still reported.
    const first = propose(fast);
    policy.respond(response(first, "fast-approve"), () => originalScope);
    expect(await policy.awaitDecision(first, live)).toEqual({
      kind: "approval",
      approvalId: first,
      outcome: "removed",
    });

    const second = propose(slow);
    const waiting = policy.awaitDecision(second, live);
    await Bun.sleep(30);
    policy.respond(response(second, "slow-deny", "deny"), () => originalScope);
    expect(await waiting).toEqual({ kind: "approval", approvalId: second, outcome: "denied" });

    // Expiry ends the wait, and the owner can no longer approve.
    const third = propose(expiring);
    const expiry = policy.awaitDecision(third, live);
    await Bun.sleep(30);
    now += 3 * 60 * 1_000;
    // Waiters sleep until their real deadline; a test that moves its clock wakes them itself.
    notifyDaemonToolApprovalsChanged(ledger.database, third);
    expect(await expiry).toEqual({ kind: "approval", approvalId: third, outcome: "expired" });
    expect(() => policy.respond(response(third, "late-approve"), () => originalScope)).toThrow(
      /expired/,
    );

    // A cancelled or replaced run stops waiting without an outcome.
    now = Date.now();
    const fourth = propose(cancelled);
    const controller = new AbortController();
    const aborted = policy.awaitDecision(fourth, { ...live, signal: controller.signal });
    controller.abort();
    expect(await aborted).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("no longer active"),
    });
    expect(await policy.awaitDecision(fourth, { isCurrent: () => false })).toMatchObject({
      kind: "denied",
    });
    expect(broker.listRules()).toEqual([slow, expiring, cancelled]);

    // A decided approval reaches only a run that is still current.
    expect(await policy.awaitDecision(second, { isCurrent: () => false })).toMatchObject({
      kind: "denied",
    });

    // A claim left unsettled ends the wait at expiry as uncertain, without retrying the effect.
    ledger.database
      .query("UPDATE daemon_tool_approvals SET status = 'claimed' WHERE approval_id = ?")
      .run(fourth);
    const stuck = policy.awaitDecision(fourth, live);
    await Bun.sleep(30);
    now += 3 * 60 * 1_000;
    notifyDaemonToolApprovalsChanged(ledger.database);
    expect(await stuck).toEqual({ kind: "approval", approvalId: fourth, outcome: "indeterminate" });
    expect(broker.listRules()).toEqual([slow, expiring, cancelled]);
  } finally {
    ledger.close();
  }
});

test("a cancelled call withdraws its approval while the task stays current", async () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.startSessionConnection(originalScope.sessionId, "openai", "desktop");
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const user = policy.bind("user", currentScope);
    const propose = () =>
      approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id })).approvalId;

    const cancelled = propose();
    const controller = new AbortController();
    const wait = { signal: controller.signal, isCurrent: () => true };
    const waiting = policy.awaitDecision(cancelled, wait);
    controller.abort();
    expect(await waiting).toMatchObject({ kind: "denied" });
    expect(policy.currentCard(originalScope, originalScope)).toBeNull();
    expect(() => policy.respond(response(cancelled, "too-late"), currentScope)).toThrow(/stale/);
    expect(broker.listRules()).toEqual([rule]);

    // A call cancelled before it starts waiting is withdrawn too, and a new call gets a new card.
    const unawaited = propose();
    expect(unawaited).not.toBe(cancelled);
    await policy.awaitDecision(unawaited, wait);
    expect(() => policy.respond(response(unawaited, "unawaited"), currentScope)).toThrow(/stale/);

    // An answer that came first keeps its result and receipt.
    const answered = propose();
    const confirm = response(answered, "in-time");
    policy.respond(confirm, currentScope);
    expect(await policy.awaitDecision(answered, wait)).toMatchObject({ kind: "denied" });
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    expect(policy.currentCard(originalScope, originalScope)).toMatchObject({ outcome: "removed" });
  } finally {
    ledger.close();
  }
});

test("a rule that changes or disappears ends the wait without touching a claimed answer", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const currentScope = () => originalScope;
    const store = new WatchRuleStore(ledger.database);
    const broker = new WatchRulesBroker({ store });
    const now = Date.now();
    const policy = new DaemonToolPolicy(ledger, { now: () => now });
    const user = policy.bind("user", currentScope);
    const live = { isCurrent: () => true };
    for (const replaced of [true, false]) {
      const rule = broker.addRule({ name: "Sample rule", action: "badge" });
      const { approvalId } = approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));
      const waiting = policy.awaitDecision(approvalId, live);
      store.removeRule(rule.id);
      if (replaced) store.addRule({ ...rule, action: "nudge" });
      // The clock is fixed, so only the rule can end this wait. Whoever edits a rule wakes waiters.
      notifyDaemonToolApprovalsChanged(ledger.database);
      expect(await waiting).toEqual({
        kind: "denied",
        reason: "The watch rule changed before the owner answered",
      });

      store.removeRule(rule.id);
      store.addRule(rule);
      expect(() =>
        policy.respond(response(approvalId, `restored-${replaced}`), currentScope),
      ).toThrow(/stale/);
      expect(broker.findRule(rule.id)).toEqual(rule);
    }

    const answeredRule = broker.addRule({ name: "Answered rule", action: "badge" });
    const answered = approvalFrom(
      user.invoke("remove_watch_rule", { ruleId: answeredRule.id }),
    ).approvalId;
    const confirm = response(answered, "answered");
    policy.respond(confirm, currentScope);
    expect(await policy.awaitDecision(answered, live)).toMatchObject({ outcome: "removed" });
    expect(policy.lookup(confirm, originalScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
  } finally {
    ledger.close();
  }
});

test("an idle approval reads nothing while it waits and wakes as soon as the answer commits", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const policy = new DaemonToolPolicy(ledger);
    const user = policy.bind("user", currentScope);
    const rule = broker.addRule({ name: "Idle rule", action: "badge" });
    const { approvalId } = approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));
    let resolvedAt = 0;
    const waiting = policy.awaitDecision(approvalId, { isCurrent: () => true }).then((result) => {
      resolvedAt = performance.now();
      return result;
    });

    const reads: string[] = [];
    const query = ledger.database.query.bind(ledger.database);
    const prepare = ledger.database.prepare.bind(ledger.database);
    const count = (sql: string) => {
      if (/^\s*SELECT/iu.test(sql)) reads.push(sql);
    };
    const spies = [
      spyOn(ledger.database, "query").mockImplementation(((sql: string) => {
        count(sql);
        return query(sql);
      }) as typeof ledger.database.query),
      spyOn(ledger.database, "prepare").mockImplementation(((sql: string) => {
        count(sql);
        return prepare(sql);
      }) as typeof ledger.database.prepare),
    ];
    try {
      // The old loop read the row ten times a second; an idle wait now reads nothing.
      await Bun.sleep(350);
      expect(reads).toEqual([]);

      policy.respond(response(approvalId, "idle-deny", "deny"), currentScope);
      const committedAt = performance.now();
      reads.length = 0;
      expect(await waiting).toEqual({ kind: "approval", approvalId, outcome: "denied" });
      expect(resolvedAt - committedAt).toBeLessThan(5);
      expect(reads).toHaveLength(1);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  } finally {
    ledger.close();
  }
});

test("an approval is limited to the exact active owner, task, generation, connection and expiry", () => {
  const ledger = new Ledger(":memory:");
  try {
    let now = 0;
    let liveScope = originalScope;
    const currentScope = () => liveScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Build failures", action: "badge" });
    const policy = new DaemonToolPolicy(ledger, { now: () => now });
    const user = policy.bind("user", currentScope);
    const approval = approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));
    const confirmed = response(approval.approvalId, "confirm");
    for (const change of [
      { sessionId: "other-session" },
      { taskId: "other-task" },
      { dispatchId: "reused-task-dispatch" },
      { threadGeneration: 2 },
      { contextEpoch: 2 },
      { connectionEpoch: 2 },
      { ownerId: "other-owner" },
    ]) {
      liveScope = { ...originalScope, ...change };
      expect(user.invoke("list_watch_rules", {}).kind).toBe("denied");
      expect(() => policy.respond(confirmed, currentScope)).toThrow(/current|stale/);
    }

    liveScope = originalScope;
    now = approval.expiresAt;
    expect(() => policy.respond(confirmed, currentScope)).toThrow(/expired/);
    expect(broker.listRules()).toEqual([rule]);
  } finally {
    ledger.close();
  }
});

test("an approval never removes or displays a rule that changed under the same ID and name", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.startSessionConnection(originalScope.sessionId, "openai", "desktop");
    const currentScope = () => originalScope;
    const store = new WatchRuleStore(ledger.database);
    const broker = new WatchRulesBroker({ store });
    const policy = new DaemonToolPolicy(ledger);
    const user = policy.bind("user", currentScope);
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const replaceRule = (replacement: typeof rule) => {
      store.removeRule(rule.id);
      store.addRule(replacement);
    };
    const propose = () => approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));

    for (const [index, change] of [
      { containsText: "different scope" },
      { kinds: ["failed"] },
      { action: "nudge" as const },
      { active: false },
      { createdAt: "2026-12-11T00:00:00.000Z" },
    ].entries()) {
      replaceRule(rule);
      const approval = propose();
      expect(policy.currentCard(originalScope, originalScope)).toMatchObject({
        state: "pending",
        approvalId: approval.approvalId,
      });

      const changed = { ...rule, ...change };
      replaceRule(changed);
      expect(policy.currentCard(originalScope, originalScope)).toBeNull();
      const confirm = response(approval.approvalId, `changed-${index}`);
      expect(policy.respond(confirm, currentScope)).toMatchObject({
        duplicate: false,
        outcome: { status: "failed" },
      });
      expect(broker.listRules()).toEqual([changed]);

      // The refused approval stays spent, even once the displayed rule is back.
      replaceRule(rule);
      expect(policy.respond(confirm, currentScope)).toMatchObject({
        duplicate: true,
        outcome: { status: "failed" },
      });
      expect(() =>
        policy.respond(response(approval.approvalId, `retry-${index}`), currentScope),
      ).toThrow(/consumed/);
      expect(broker.listRules()).toEqual([rule]);
    }

    const stale = propose();
    replaceRule({ ...rule, containsText: "different scope" });
    const fresh = propose();
    expect(fresh.approvalId).not.toBe(stale.approvalId);
    expect(() => policy.respond(response(stale.approvalId, "stale"), currentScope)).toThrow(
      /stale/,
    );
    expect(policy.respond(response(fresh.approvalId, "fresh"), currentScope)).toMatchObject({
      outcome: { status: "succeeded" },
    });
    expect(broker.listRules()).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("an approval that expires after its claim is spent without removing the rule", () => {
  const ledger = new Ledger(":memory:");
  try {
    let now = 0;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const policy = new DaemonToolPolicy(ledger, { now: () => now });
    const approval = approvalFrom(
      policy.bind("user", () => originalScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    let checks = 0;
    const expiresBeforeEffect = () => {
      if (++checks === 2) now = approval.expiresAt;
      return originalScope;
    };
    expect(
      policy.respond(response(approval.approvalId, "confirm"), expiresBeforeEffect),
    ).toMatchObject({ duplicate: false, outcome: { status: "failed" } });
    expect(checks).toBe(2);
    expect(broker.listRules()).toEqual([rule]);
  } finally {
    ledger.close();
  }
});

test("upgrading schema 53 keeps old receipts and refuses pending approvals without a revision", () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-approval-revisions-"));
  const path = join(root, "overseer.sqlite");
  let ledger = new Ledger(path);
  try {
    ledger.startSessionConnection(originalScope.sessionId, "openai", "desktop");
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    let policy = new DaemonToolPolicy(ledger);
    const propose = () =>
      approvalFrom(
        policy.bind("user", currentScope).invoke("remove_watch_rule", { ruleId: rule.id }),
      );
    const denied = response(propose().approvalId, "denied-before", "deny");
    policy.respond(denied, currentScope);
    const unbound = propose();

    ledger.database.exec(
      "ALTER TABLE daemon_tool_approvals DROP COLUMN rule_hash; PRAGMA user_version = 53",
    );
    ledger.close();
    ledger = new Ledger(path);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    policy = new DaemonToolPolicy(ledger);
    const restored = new WatchRuleStore(ledger.database);

    expect(policy.lookup(denied, originalScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    expect(policy.currentCard(originalScope, originalScope)).toBeNull();
    expect(policy.respond(response(unbound.approvalId, "unbound"), currentScope)).toMatchObject({
      outcome: { status: "failed" },
    });
    expect(restored.listRules()).toEqual([rule]);
    expect(policy.respond(response(propose().approvalId, "fresh"), currentScope)).toMatchObject({
      outcome: { status: "succeeded" },
    });
    expect(restored.listRules()).toEqual([]);
  } finally {
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("Reset hides the old action card but preserves exact receipt lookup", () => {
  const ledger = new Ledger(":memory:");
  try {
    const { sessionId } = originalScope;
    ledger.startSessionConnection(sessionId, "openai", "desktop");
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Synthetic alert", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const tool = policy.bind("user", () => originalScope);
    const approval = approvalFrom(tool.invoke("remove_watch_rule", { ruleId: rule.id }));
    const decision = response(approval.approvalId, "decline-before-reset", "deny");
    policy.respond(decision, () => originalScope);

    const owner = {
      ...originalScope,
      connectionEpoch: ledger.resumeSessionConnection(sessionId, "openai", "desktop"),
    };
    expect(policy.currentCard(owner, undefined)).toMatchObject({
      state: "resolved",
      outcome: "denied",
    });
    ledger.commitSessionReset({
      ...decision,
      commandId: "reset",
      eventId: "event-reset",
      connectionEpoch: owner.connectionEpoch,
      taskId: undefined,
      type: "SessionReset",
      payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    });
    expect(policy.currentCard(owner, undefined)).toBeNull();
    expect(policy.lookup(decision, owner)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
  } finally {
    ledger.close();
  }
});

test("two ledger connections can use a watch approval only once", () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-approval-"));
  const path = join(root, "overseer.sqlite");
  const ledger = new Ledger(path);
  const second = new Ledger(path);
  try {
    ledger.database.exec(`
      CREATE TABLE deletion_count (n INTEGER NOT NULL);
      INSERT INTO deletion_count VALUES (0);
      CREATE TRIGGER count_deletions AFTER DELETE ON watch_rules
        BEGIN UPDATE deletion_count SET n = n + 1; END;
    `);
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const firstCaller = new DaemonToolPolicy(ledger);
    const secondCaller = new DaemonToolPolicy(second);
    const approval = approvalFrom(
      firstCaller.bind("user", currentScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    const confirm = response(approval.approvalId, "confirm");
    expect(() => secondCaller.lookup(confirm, originalScope)).toThrow(/no committed receipt/);
    expect(broker.listRules()).toEqual([rule]);
    expect(secondCaller.respond(confirm, currentScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "succeeded" },
    });
    expect(firstCaller.lookup(confirm, originalScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    expect(() => firstCaller.lookup(confirm, { ...originalScope, ownerId: "other-owner" })).toThrow(
      /stale/,
    );
    expect(() =>
      firstCaller.respond(response(approval.approvalId, "duplicate"), currentScope),
    ).toThrow(/consumed/);
    expect(ledger.database.query("SELECT n FROM deletion_count").get()).toEqual({ n: 1 });
    expect(broker.listRules()).toEqual([]);
  } finally {
    second.close();
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("a failed post-effect receipt rolls back the removal and seals the revision as failed", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.database.exec(`
      CREATE TRIGGER fail_removal_receipt BEFORE UPDATE ON daemon_tool_approvals
      WHEN NEW.status = 'removed' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `);
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const user = policy.bind("user", currentScope);
    const approval = approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));
    const confirm = response(approval.approvalId, "confirm");
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "failed" },
    });
    ledger.database.exec("DROP TRIGGER fail_removal_receipt");
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "failed" },
    });
    expect(broker.listRules()).toEqual([rule]);
    const fresh = approvalFrom(user.invoke("remove_watch_rule", { ruleId: rule.id }));
    expect(fresh.approvalId).not.toBe(approval.approvalId);
    expect(policy.respond(response(fresh.approvalId, "fresh"), currentScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "succeeded" },
    });
    expect(broker.listRules()).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a commit error reconciles a rolled-back deletion before recording failure", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.database.exec(`
      CREATE TABLE commit_fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE commit_fixture_child (
        parent_id INTEGER NOT NULL REFERENCES commit_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER fail_removal_commit AFTER DELETE ON watch_rules
        BEGIN INSERT INTO commit_fixture_child VALUES (1); END;
    `);
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const approval = approvalFrom(
      policy.bind("user", currentScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    const confirm = response(approval.approvalId, "confirm");
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "failed" },
    });
    expect(policy.lookup(confirm, originalScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "failed" },
    });
    expect(ledger.database.inTransaction).toBe(false);
    expect(broker.listRules()).toEqual([rule]);
  } finally {
    ledger.close();
  }
});

test("an unavailable receipt leaves the attempt indeterminate and lookup never executes it", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.beginConnection(originalScope.sessionId, "openai", "desktop");
    ledger.database.exec(`
      CREATE TRIGGER fail_command_receipt BEFORE UPDATE ON command_receipts
        WHEN NEW.command_id = 'confirm' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `);
    const currentScope = () => originalScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Sample rule", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const approval = approvalFrom(
      policy.bind("user", currentScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    const confirm = response(approval.approvalId, "confirm");
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: false,
      outcome: { status: "indeterminate" },
    });
    ledger.database.exec("DROP TRIGGER fail_command_receipt");
    expect(policy.lookup(confirm, originalScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "indeterminate" },
    });
    expect(policy.respond(confirm, currentScope)).toMatchObject({
      duplicate: true,
      outcome: { status: "indeterminate" },
    });
    expect(() =>
      ledger.commitCommand({ ...confirm, type: "SessionRelease", taskId: undefined, payload: {} }),
    ).toThrow(/command_id_reuse/);
    const preview = ledger.createDeletionPreview(originalScope.ownerId, {
      scope: { kind: "session", sessionId: originalScope.sessionId },
    });
    expect(() =>
      ledger.prepareDeletion(
        {
          ...confirm,
          type: "HistoryDeleteSession",
          taskId: undefined,
          payload: {
            targetSessionId: originalScope.sessionId,
            confirmationToken: preview.confirmationToken,
          },
        },
        originalScope.ownerId,
      ),
    ).toThrow(/command_id_reuse/);
    expect(() =>
      policy.respond(response(approval.approvalId, "confirm", "deny"), currentScope),
    ).toThrow(/command_id_reuse/);
    expect(
      policy.bind("user", currentScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    ).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("reconciliation"),
    });
    expect(broker.listRules()).toEqual([rule]);
  } finally {
    ledger.close();
  }
});

test("history deletion clears native approvals only for the deleted session", () => {
  const ledger = new Ledger(":memory:");
  try {
    const connectionEpoch = ledger.beginConnection(originalScope.sessionId, "openai", "desktop");
    const otherScope = {
      ...originalScope,
      dispatchId: "other-dispatch",
      sessionId: "other-session",
    };
    ledger.beginConnection(otherScope.sessionId, "openai", "desktop");
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const rule = broker.addRule({ name: "Synthetic alert", action: "badge" });
    const policy = new DaemonToolPolicy(ledger);
    const first = approvalFrom(
      policy.bind("user", () => originalScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    const second = approvalFrom(
      policy.bind("user", () => otherScope).invoke("remove_watch_rule", { ruleId: rule.id }),
    );
    const approvalResponse = response(first.approvalId, "deny-before-deletion", "deny");
    policy.respond(approvalResponse, () => originalScope);
    const preview = ledger.createDeletionPreview(originalScope.ownerId, {
      scope: { kind: "session", sessionId: originalScope.sessionId },
    });
    const { operation } = ledger.prepareDeletion(
      {
        ...approvalResponse,
        connectionEpoch,
        commandId: "delete-session",
        eventId: "event-delete-session",
        taskId: undefined,
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: originalScope.sessionId,
          confirmationToken: preview.confirmationToken,
        },
      },
      originalScope.ownerId,
    );
    expect(() =>
      policy.respond(
        { ...response(second.approvalId, "delete-session"), sessionId: otherScope.sessionId },
        () => otherScope,
      ),
    ).toThrow(/command_id_reuse/);
    ledger.finalizeDeletion(operation.deletionOperationId);
    expect(ledger.database.query("SELECT approval_id FROM daemon_tool_approvals").all()).toEqual([
      { approval_id: second.approvalId },
    ]);
    expect(ledger.commandResult(approvalResponse)?.outcome.status).toBe("succeeded");
    expect(broker.listRules()).toEqual([rule]);
  } finally {
    ledger.close();
  }
});

test("control service rejects a watch broker on a different database connection", async () => {
  const ledger = new Ledger(":memory:");
  let service: ReturnType<typeof createControlService> | undefined;
  try {
    expect(() => {
      service = createControlService({ ledger, watchRules: new WatchRulesBroker(), port: 0 });
    }).toThrow(/must share the ledger/);
  } finally {
    await service?.close();
    ledger.close();
  }
});
