import { expect, spyOn, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorAvailability } from "@overseer/operator-contract";
import { DaemonToolPolicy, daemonPolicyToolNames } from "./daemon-tool-policy.ts";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { startBoundSession } from "./test-support.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { scope as originalScope } from "./daemon-tool-fixture.ts";

ownClock();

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

    // A session from before persona snapshots uses the chosen default without rewriting its old snapshot.
    ledger.operatorDriver = "t3";
    const epoch = startBoundSession(ledger, "legacy", "openai", "desktop", {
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
    expect(ledger.personaSnapshot("legacy").id).toBe("sky");
    const read = new DaemonToolPolicy(ledger).bindSessionVoiceRead("legacy");
    expect(read.tools.map((tool) => tool.name)).toEqual([name]);
    expect(await read.invoke(name, {}, call)).toEqual({
      kind: "untrusted",
      source: "session-voice",
      data: { provider: "openai", voice: ledger.personaPackage("sky").voices.openai },
    });
    for (const args of [{ sessionId: "other" }, { provider: "openai" }, undefined, []])
      expect(await read.invoke(name, args, call)).toMatchObject({ kind: "denied" });
    expect(await read.invoke("get_current_model", {}, call)).toMatchObject({ kind: "denied" });
    for (const snapshot of ['{"voices":"marin"}', '{"voices":{"openai":["marin"]}}', "null"]) {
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
  } finally {
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("a watch rule is removed at once, and only by a live request of the owner", () => {
  const ledger = new Ledger(":memory:");
  try {
    let liveScope = originalScope;
    const currentScope = () => liveScope;
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    const first = broker.addRule({ name: "Build failures", kinds: ["failed"], action: "badge" });
    const second = broker.addRule({ name: "Review requests", action: "nudge" });
    const policy = new DaemonToolPolicy(ledger);
    const read = policy.bind("read-only", currentScope);
    const user = policy.bind("user", currentScope);
    const remove = (binding: typeof user, args: object = { ruleId: first.id }) =>
      binding.invoke("remove_watch_rule", args);

    expect(read.tools.map(({ name }) => name)).toEqual(["list_watch_rules"]);
    expect(read.invoke("list_watch_rules", {})).toEqual({ kind: "result", rules: [first, second] });
    expect(remove(read).kind).toBe("denied");
    expect(remove(user, { ruleId: first.id, approval: true }).kind).toBe("denied");
    expect(remove(user, { ruleId: crypto.randomUUID() })).toMatchObject({
      reason: "Watch rule was not found",
    });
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
      expect(remove(user).kind).toBe("denied");
    }
    liveScope = originalScope;
    expect(broker.listRules()).toEqual([first, second]);

    // All that it was comes back, so the owner can be told and make it again.
    expect(remove(user)).toEqual({ kind: "result", removed: first });
    expect(broker.listRules()).toEqual([second]);
  } finally {
    ledger.close();
  }
});
