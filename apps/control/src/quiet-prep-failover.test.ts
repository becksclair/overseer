import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorModelSelection,
  OperatorResult,
  OperatorUnavailableReason,
} from "@overseer/operator-contract";
import { BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import {
  FAILOVER_REASONS,
  migrateQuietPrepFailovers,
  purgeQuietPrepFailovers,
  type QuietPrepClaims,
  QuietPrepFailovers,
  type QuietPrepInvocation,
} from "./quiet-prep-failover.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { type QuietPrepBrain, type QuietPrepFallback, runQuietPrepChild } from "./quiet-prep.ts";

const CONVERSATION = "Her: Irma's birthday is on Saturday the 29th.\nKate: Anything planned?";
const QUOTE = '"Irma\'s birthday is on Saturday the 29th."';
const BRIEF = 'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)';
const CODEX: OperatorModelSelection = { instanceId: "openai-codex", model: "m", options: [] };
const ANTHROPIC: OperatorModelSelection = { instanceId: "anthropic", model: "m", options: [] };

const invocation = (providerCallId = "overseer_call-1"): QuietPrepInvocation => ({
  sessionId: "session-1",
  providerSessionId: "provider-session-1",
  providerCallId,
  connectionEpoch: 1,
});

function store() {
  const database = new Database(":memory:", { strict: true });
  migrateQuietPrepFailovers(database);
  let now = 1_000;
  const claims = new QuietPrepFailovers(database, () => now++);
  const rows = () =>
    database.query("SELECT * FROM quiet_prep_failovers ORDER BY claimed_at").all() as Array<
      Record<string, unknown>
    >;
  return { database, claims, rows };
}

describe("quietPrep failover receipts", () => {
  test("one claim per emission; the route changes once and only from the primary; the first outcome stands", () => {
    const { claims, rows } = store();
    const id = claims.claim(invocation(), "openai-codex")!;
    expect(id).toBeString();
    expect(claims.claim(invocation(), "openai-codex")).toBeUndefined();
    expect(claims.claim({ ...invocation(), connectionEpoch: 2 }, "anthropic")).toBeUndefined();
    // A different emission, or the same id in another session, is a new invocation.
    expect(claims.claim(invocation("overseer_call-2"), "openai-codex")).toBeString();
    expect(claims.claim({ ...invocation(), sessionId: "session-2" }, "openai-codex")).toBeString();

    expect(claims.reroute(id, "credential-missing", "anthropic")).toBeTrue();
    expect(claims.reroute(id, "credential-missing", "anthropic")).toBeFalse();
    claims.settle(id, "accepted");
    claims.settle(id, "completed");
    claims.settle(id, "failed");
    expect(rows()[0]).toMatchObject({
      route: "fallback",
      primary_reason: "credential-missing",
      fallback_provider: "anthropic",
      outcome: "completed",
    });
    expect(() => claims.claim(invocation("bad id!"), "openai-codex")).toThrow();
  });

  test("a restart abandons open claims, which are then duplicates, and purge follows the session", () => {
    const { database, claims, rows } = store();
    const open = claims.claim(invocation("overseer_open"), "openai-codex")!;
    const accepted = claims.claim(invocation("overseer_accepted"), "openai-codex")!;
    claims.settle(accepted, "accepted");
    const done = claims.claim(invocation("overseer_done"), "openai-codex")!;
    claims.settle(done, "completed");

    const restarted = new QuietPrepFailovers(database);
    expect(restarted.abandonUnsettled()).toBe(2);
    expect(Object.fromEntries(rows().map((row) => [row.provider_call_id, row.outcome]))).toEqual({
      overseer_open: "abandoned",
      overseer_accepted: "abandoned",
      overseer_done: "completed",
    });
    expect(restarted.claim(invocation("overseer_open"), "openai-codex")).toBeUndefined();
    expect(restarted.reroute(open, "unreachable", "anthropic")).toBeFalse();

    purgeQuietPrepFailovers(database, "session-1");
    expect(rows()).toEqual([]);
  });

  test("the table refuses unknown providers, reasons and a fallback route without its provider", () => {
    const { database } = store();
    const insert = (
      provider: string,
      route: string,
      reason: string | null,
      backup: string | null,
    ) =>
      database
        .query(
          `INSERT INTO quiet_prep_failovers (claim_id, session_id, provider_session_id,
           provider_call_id, connection_epoch, primary_provider, route, primary_reason,
           fallback_provider, claimed_at) VALUES (?, 's', 'p', ?, 1, ?, ?, ?, ?, 1)`,
        )
        .run(crypto.randomUUID(), crypto.randomUUID(), provider, route, reason, backup);
    expect(() => insert("t3", "primary", null, null)).toThrow();
    expect(() => insert("anthropic", "fallback", null, "openai-codex")).toThrow();
    expect(() => insert("anthropic", "fallback", "quota", "openai-codex")).toThrow();
    expect(() => insert("anthropic", "fallback", "unreachable", null)).toThrow();
    expect(() => insert("anthropic", "fallback", "policy", "openai-codex")).not.toThrow();
  });

  test("the ledger adds the table to an older schema and removes a session's claims with its history", () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-quiet-prep-failover-"));
    const path = join(root, "overseer.sqlite");
    let ledger = new Ledger(path);
    try {
      ledger.beginConnection("session-1", "openai", "desktop");
      ledger.database.exec("DROP TABLE quiet_prep_failovers; PRAGMA user_version = 45");
      ledger.close();
      ledger = new Ledger(path);
      expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      const claims = new QuietPrepFailovers(ledger.database);
      claims.claim(invocation(), "openai-codex");
      claims.claim({ ...invocation(), sessionId: "session-2" }, "openai-codex");

      const preview = ledger.createDeletionPreview("owner", {
        scope: { kind: "session", sessionId: "session-1" },
      });
      const { operation } = ledger.prepareDeletion(
        {
          protocolVersion: 1,
          sessionId: "session-1",
          provider: "openai",
          connectionEpoch: 1,
          eventId: "event-delete",
          commandId: "delete-session",
          source: "desktop",
          ingestionPolicy: "exclude",
          createdAt: "2026-12-12T00:00:00.000Z",
          type: "HistoryDeleteSession",
          payload: { targetSessionId: "session-1", confirmationToken: preview.confirmationToken },
        },
        "owner",
      );
      ledger.finalizeDeletion(operation.deletionOperationId);
      expect(ledger.database.query("SELECT session_id FROM quiet_prep_failovers").all()).toEqual([
        { session_id: "session-2" },
      ]);
    } finally {
      ledger.close();
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("only an absent or expired credential fails over: invalid and unreachable can hide a failed store", () => {
    expect([...FAILOVER_REASONS].toSorted()).toEqual(["credential-expired", "credential-missing"]);
  });
});

type Script =
  | { unavailable: OperatorUnavailableReason }
  | { rejected: string }
  | { accepted: OperatorEvent["kind"] };

/** A provider that answers each child's prompt from its script and counts what was sent. */
function scripted(
  script: Script,
  hooks: { create?: () => void; dispatch?: () => void; discard?: () => void } = {},
) {
  const sent: string[] = [];
  const created: string[] = [];
  const brain: QuietPrepBrain = {
    createEphemeral: async (id) => {
      hooks.create?.();
      created.push(id);
      return {
        async events() {
          return (async function* () {
            if ("accepted" in script) {
              yield { kind: "assistant-text", text: QUOTE } as OperatorEvent;
              yield { kind: script.accepted } as OperatorEvent;
            }
          })();
        },
        async dispatch(action: { commandId: string }): Promise<OperatorResult> {
          const { commandId } = action;
          hooks.dispatch?.();
          if ("unavailable" in script)
            return { kind: "rejected", commandId, reason: "no usable brain credential", ...script };
          if ("rejected" in script) return { kind: "rejected", commandId, reason: script.rejected };
          sent.push(commandId);
          return { kind: "accepted", commandId } as OperatorResult;
        },
      } as unknown as OperatorContract;
    },
    discard: async () => hooks.discard?.(),
    probe: async () => {},
  };
  return { brain, sent, created };
}

function run(
  primary: QuietPrepBrain,
  fallback: Partial<QuietPrepFallback> & Pick<QuietPrepFallback, "brain" | "claims">,
  options: { current?: () => boolean; signal?: AbortSignal } = {},
) {
  return runQuietPrepChild({
    brain: primary,
    model: CODEX,
    conversation: CONVERSATION,
    earlierBriefs: [],
    signal: options.signal ?? new AbortController().signal,
    current: options.current ?? (() => true),
    fallback: {
      model: ANTHROPIC,
      primaryProvider: "openai-codex",
      invocation: invocation(),
      policyBlocked: () => false,
      ...fallback,
    },
  });
}

describe("quietPrep static fallback", () => {
  test.each<OperatorUnavailableReason>(["credential-missing", "credential-expired"])(
    "a primary refused as %s before sending moves the child to the fallback once",
    async (reason) => {
      const { claims, rows } = store();
      const primary = scripted({ unavailable: reason });
      const backup = scripted({ accepted: "completed" });
      expect(await run(primary.brain, { brain: backup.brain, claims })).toEqual({
        completed: true,
        brief: BRIEF,
        sources: "unknown",
      });
      expect([primary.sent, backup.sent.length]).toEqual([[], 1]);
      expect(rows()).toMatchObject([
        { route: "fallback", primary_reason: reason, fallback_provider: "anthropic" },
      ]);
      expect(rows()[0]!.outcome).toBe("completed");

      // The same emission again, redelivered: claimed already, so neither provider is tried.
      expect(await run(primary.brain, { brain: backup.brain, claims })).toEqual({
        completed: false,
        unsent: true,
      });
      expect([primary.created.length, backup.created.length, backup.sent.length]).toEqual([
        1, 1, 1,
      ]);
    },
  );

  test.each<[string, Script, string | null]>([
    ["a primary that completes", { accepted: "completed" }, "completed"],
    ["a run that fails after acceptance", { accepted: "failed" }, "failed"],
    ["a run cancelled after acceptance", { accepted: "cancelled" }, "failed"],
    ["a rejection that is not a credential refusal", { rejected: "quota" }, "failed"],
  ])("%s never reaches the fallback", async (_case, script, outcome) => {
    const { claims, rows } = store();
    const backup = scripted({ accepted: "completed" });
    await run(scripted(script).brain, { brain: backup.brain, claims });
    expect(backup.created).toEqual([]);
    expect(rows()).toMatchObject([{ route: "primary", outcome }]);
  });

  test.each<[string, OperatorUnavailableReason]>([
    ["openai-codex", "credential-invalid"],
    ["anthropic", "credential-invalid"],
    ["openai-codex", "unreachable"],
  ])(
    "%s refused as %s, which a failed credential store can also produce, is recorded and held",
    async (provider, reason) => {
      const { claims, rows } = store();
      const backup = scripted({ accepted: "completed" });
      await run(scripted({ unavailable: reason }).brain, {
        brain: backup.brain,
        claims,
        primaryProvider: provider,
      });
      expect(backup.created).toEqual([]);
      expect(rows()).toMatchObject([{ primary_reason: reason, outcome: "refused" }]);
    },
  );

  test("a process setting stops both providers: before any claim, or at the refusal even if it clears", async () => {
    const before = store();
    const primary = scripted({ accepted: "completed" });
    const backup = scripted({ accepted: "completed" });
    expect(
      await run(primary.brain, {
        brain: backup.brain,
        claims: before.claims,
        policyBlocked: () => true,
      }),
    ).toEqual({ completed: false, unsent: true });
    expect([primary.created, backup.created, before.rows()]).toEqual([[], [], []]);

    // Clear at the first check, set at the refusal, clear again afterwards: the refusal stays policy.
    const at = store();
    const checks = [false, true];
    await run(scripted({ unavailable: "credential-missing" }).brain, {
      brain: backup.brain,
      claims: at.claims,
      policyBlocked: () => checks.shift() ?? false,
    });
    expect(backup.created).toEqual([]);
    expect(at.rows()).toMatchObject([
      { route: "primary", primary_reason: "policy", outcome: "refused" },
    ]);

    // Set as the refusal arrives and cleared while the primary's thread is discarded: still policy.
    const during = store();
    let ambient = false;
    const flickering = scripted(
      { unavailable: "credential-missing" },
      { dispatch: () => (ambient = true), discard: () => (ambient = false) },
    );
    await run(flickering.brain, {
      brain: backup.brain,
      claims: during.claims,
      policyBlocked: () => ambient,
    });
    expect(backup.created).toEqual([]);
    expect(during.rows()).toMatchObject([{ primary_reason: "policy", outcome: "refused" }]);

    // Clear as the refusal arrives and set while the thread is discarded: the fresh read holds it.
    const after = store();
    let late = false;
    const settling = scripted(
      { unavailable: "credential-missing" },
      { discard: () => (late = true) },
    );
    await run(settling.brain, {
      brain: backup.brain,
      claims: after.claims,
      policyBlocked: () => late,
    });
    expect(backup.created).toEqual([]);
    expect(after.rows()).toMatchObject([{ primary_reason: "policy", outcome: "refused" }]);
  });

  test("the fallback's own refusal ends the child: no second hop, no retry", async () => {
    const { claims, rows } = store();
    const primary = scripted({ unavailable: "credential-missing" });
    const backup = scripted({ unavailable: "credential-missing" });
    expect(await run(primary.brain, { brain: backup.brain, claims })).toEqual({ completed: false });
    expect([primary.created.length, backup.created.length]).toEqual([1, 1]);
    expect(rows()).toMatchObject([{ route: "fallback", outcome: "refused" }]);
  });

  test("without a stable key, or when the claim cannot be stored, nothing is sent anywhere", async () => {
    const { claims } = store();
    for (const key of [undefined, invocation(""), invocation("a b"), invocation("x".repeat(129))]) {
      const primary = scripted({ accepted: "completed" });
      await run(primary.brain, { brain: primary.brain, claims, invocation: key });
      expect(primary.created).toEqual([]);
    }
    const broken = store();
    broken.database.close();
    const primary = scripted({ accepted: "completed" });
    expect(await run(primary.brain, { brain: primary.brain, claims: broken.claims })).toEqual({
      completed: false,
      unsent: true,
    });
    expect(primary.created).toEqual([]);
  });

  test("a call that changes at the refusal, or a route change that cannot be recorded, holds", async () => {
    const changed = store();
    const backup = scripted({ accepted: "completed" });
    let live = true;
    // The owner changes while the primary's admission is checked.
    const primary = scripted(
      { unavailable: "credential-missing" },
      { dispatch: () => (live = false) },
    );
    await run(
      primary.brain,
      { brain: backup.brain, claims: changed.claims },
      { current: () => live },
    );
    expect(backup.created).toEqual([]);
    expect(changed.rows()).toMatchObject([{ route: "primary", outcome: "failed" }]);

    const { claims, rows } = store();
    const unrecorded: QuietPrepClaims = {
      claim: (...args) => claims.claim(...args),
      reroute: () => {
        throw new Error("disk full");
      },
      settle: (...args) => claims.settle(...args),
      refused: (...args) => claims.refused(...args),
    };
    await run(scripted({ unavailable: "credential-missing" }).brain, {
      brain: backup.brain,
      claims: unrecorded,
    });
    expect(backup.created).toEqual([]);
    expect(rows()).toMatchObject([{ route: "primary", outcome: null }]);
  });

  test("a provider that throws closes its claim as failed and the error still surfaces", async () => {
    const { claims, rows } = store();
    const broken: QuietPrepBrain = {
      createEphemeral: async () => {
        throw new Error("spawn failed");
      },
      discard: async () => {},
      probe: async () => {},
    };
    await expect(
      run(broken, { brain: scripted({ accepted: "completed" }).brain, claims }),
    ).rejects.toThrow("spawn failed");
    await Bun.sleep(0);
    expect(rows()).toMatchObject([{ route: "primary", outcome: "failed" }]);
  });
});

describe("quietPrep fallback over loopback", () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).toReversed()) await step();
  });

  async function provider(withCredential: boolean) {
    const fixture = startCodexSseFixture();
    fixture.answer(() => QUOTE);
    const manager = new BrainOperatorManager({
      credentialsFile: await fixtureCredentials(withCredential),
      systemPrompt: "Foreground.",
      baseUrl: fixture.baseUrl,
    });
    cleanup.push(
      () => manager.close(),
      () => fixture.stop(),
    );
    const model = (await manager.catalog()).providers[0]!.models[0]!;
    return {
      fixture,
      model: { instanceId: "openai-codex", model: model.id, options: [] },
      brain: {
        createEphemeral: (id, selection, prompt) => manager.createEphemeral(id, selection, prompt),
        discard: (operator) => manager.discard(operator),
        probe: () => manager.probe(),
      } satisfies QuietPrepBrain,
    };
  }

  test("a primary with no credential sends nothing; the fallback answers once; a redelivery sends nothing", async () => {
    const primary = await provider(false);
    const backup = await provider(true);
    const { claims, rows } = store();
    const once = () =>
      runQuietPrepChild({
        brain: primary.brain,
        model: primary.model,
        conversation: CONVERSATION,
        earlierBriefs: [],
        signal: new AbortController().signal,
        current: () => true,
        fallback: {
          brain: backup.brain,
          model: backup.model,
          primaryProvider: "openai-codex",
          claims,
          invocation: invocation(),
          policyBlocked: () => false,
        },
      });
    expect(await once()).toEqual({ completed: true, brief: BRIEF, sources: [] });
    expect(await once()).toEqual({ completed: false, unsent: true });
    expect([primary.fixture.requests.length, backup.fixture.requests.length]).toEqual([0, 1]);
    expect(rows()).toMatchObject([
      { route: "fallback", primary_reason: "credential-missing", outcome: "completed" },
    ]);
    // Receipts carry identifiers and enums only: nothing from the conversation or the reply.
    expect(JSON.stringify(rows())).not.toContain("Irma");
  });
});
