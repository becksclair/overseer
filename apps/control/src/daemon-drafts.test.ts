import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonDrafts,
  draftRevisionHash,
  notifyDaemonDraftsChanged,
  type DraftDelivery,
  type DraftEditCommand,
  type DraftRespondCommand,
  type DraftRevision,
  type DraftTransport,
} from "./daemon-drafts.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";

const scope: DaemonToolScope = {
  sessionId: "voice",
  taskId: "task",
  dispatchId: "dispatch",
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "owner",
};
const current = () => scope;
const message = {
  recipient: { name: "Fixture Contact", address: "fixture@example.invalid" },
  subject: "Fixture subject",
  body: "Fixture body.",
};

/** Records every delivery; nothing leaves the process. */
function fixtureTransport(
  reply: (delivery: DraftDelivery) => ReturnType<DraftTransport["send"]> = async (delivery) => ({
    status: "sent",
    messageRef: `fixture:${delivery.draftId}:${delivery.revision}`,
  }),
) {
  const calls: Array<{ delivery: DraftDelivery; key: string }> = [];
  const transport: DraftTransport = {
    channel: "fixture",
    send(delivery, key) {
      calls.push({ delivery, key });
      return reply(delivery);
    },
  };
  return { transport, calls };
}

function envelope(commandId: string) {
  return {
    protocolVersion: 1,
    sessionId: scope.sessionId,
    provider: "openai",
    connectionEpoch: scope.connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: scope.taskId,
    source: "desktop",
    ingestionPolicy: "exclude",
    createdAt: "2026-12-11T00:00:00.000Z",
  } as const;
}

function send(
  draft: DraftRevision,
  commandId: string,
  action: "send" | "cancel" = "send",
): DraftRespondCommand {
  return {
    ...envelope(commandId),
    type: "DraftRespond",
    payload: {
      draftId: draft.draftId,
      revision: draft.revision,
      revisionHash: draft.revisionHash,
      action,
    },
  };
}

function edit(draft: DraftRevision, commandId: string, body: string): DraftEditCommand {
  return {
    ...envelope(commandId),
    type: "DraftEdit",
    payload: {
      draftId: draft.draftId,
      baseRevision: draft.revision,
      revisionHash: draft.revisionHash,
      subject: message.subject,
      body,
    },
  };
}

function open(transport?: DraftTransport, now?: () => number) {
  const ledger = new Ledger(":memory:");
  ledger.beginConnection(scope.sessionId, "openai", "desktop");
  return { ledger, drafts: new DaemonDrafts(ledger, transport, now) };
}

function proposed(drafts: DaemonDrafts, body = message.body) {
  const draft = drafts.propose(scope, { ...message, body });
  if (draft === "uncertain") throw new Error("Expected a draft");
  return draft;
}

const decision = (drafts: DaemonDrafts, draft: DraftRevision) =>
  drafts.awaitDecision(draft.draftId, { isCurrent: () => true });

test("an older ambiguous address is neither displayed, editable nor sent even with its original hash", async () => {
  const { transport, calls } = fixtureTransport();
  const { ledger, drafts } = open(transport);
  try {
    const revision = proposed(drafts);
    const address = "one@example.invalid,two@example.invalid";
    const old = { ...message, recipient: { ...message.recipient, address } };
    const revisionHash = draftRevisionHash(transport.channel, old);
    ledger.database
      .query("UPDATE daemon_drafts SET revision_hash = ?, recipient_address = ? WHERE draft_id = ?")
      .run(revisionHash, address, revision.draftId);
    const legacy = { ...revision, revisionHash };
    expect(drafts.currentCard(scope, scope)).toBeNull();
    expect(() => drafts.edit(edit(legacy, "edited", "New body"), current)).toThrow();
    expect(await drafts.respond(send(legacy, "sent"), current)).toMatchObject({
      outcome: { status: "failed" },
    });
    expect(calls).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("the owner's Send delivers the displayed revision exactly once", async () => {
  const { transport, calls } = fixtureTransport();
  const { ledger, drafts } = open(transport);
  try {
    const draft = proposed(drafts);
    expect(drafts.propose(scope, message)).toEqual(draft);
    expect(drafts.currentCard(scope, scope)).toEqual({
      state: "pending",
      ...draft,
      taskId: scope.taskId,
      channel: "fixture",
      ...message,
    });
    expect(calls).toEqual([]);

    const forged = send(draft, "forged-hash");
    await expect(
      drafts.respond(
        { ...forged, payload: { ...forged.payload, revisionHash: "0".repeat(64) } },
        current,
      ),
    ).rejects.toThrow(/stale/);
    const confirm = send(draft, "send-once");
    const [first, racing] = await Promise.allSettled([
      drafts.respond(confirm, current),
      drafts.respond(send(draft, "send-twice"), current),
    ]);
    expect(first).toMatchObject({
      status: "fulfilled",
      value: { duplicate: false, outcome: { status: "succeeded" } },
    });
    expect(racing).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringMatching(/stale/) }),
    });
    expect(calls).toEqual([
      {
        delivery: { channel: "fixture", draftId: draft.draftId, revision: 1, ...message },
        key: `${draft.draftId}:1`,
      },
    ]);
    expect(await drafts.respond(confirm, current)).toMatchObject({ duplicate: true });
    expect(drafts.lookup(confirm, scope)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    expect(await decision(drafts, draft)).toEqual({
      kind: "draft",
      draftId: draft.draftId,
      revision: 1,
      outcome: "sent",
    });
    expect(calls).toHaveLength(1);
  } finally {
    ledger.close();
  }
});

test("an edit makes a new revision and the old one can no longer be sent", async () => {
  const { transport, calls } = fixtureTransport();
  const { ledger, drafts } = open(transport);
  try {
    const draft = proposed(drafts);
    expect(() =>
      drafts.edit(
        {
          ...edit(draft, "bad-hash", "Edited."),
          payload: {
            ...edit(draft, "bad-hash", "Edited.").payload,
            revisionHash: "0".repeat(64),
          },
        },
        current,
      ),
    ).toThrow(/stale/);
    expect(() => drafts.edit(edit(draft, "no-change", message.body), current)).toThrow(
      /does not change/,
    );
    const change = edit(draft, "edit", "Edited body.");
    expect(drafts.edit(change, current)).toMatchObject({ duplicate: false });
    expect(drafts.edit(change, current)).toMatchObject({ duplicate: true });
    expect(drafts.lookup(change, scope)).toMatchObject({ outcome: { status: "succeeded" } });

    const card = drafts.currentCard(scope, scope);
    if (card?.state !== "pending") throw new Error("Expected the edited draft");
    expect(card).toMatchObject({ revision: 2, recipient: message.recipient, body: "Edited body." });
    expect(card.revisionHash).not.toBe(draft.revisionHash);
    await expect(drafts.respond(send(draft, "send-old"), current)).rejects.toThrow(/stale/);
    expect(() => drafts.edit(edit(draft, "edit-old", "Again."), current)).toThrow(/stale/);
    expect(calls).toEqual([]);

    await drafts.respond(send(card, "send-edited"), current);
    expect(calls.map(({ delivery }) => delivery)).toEqual([
      {
        channel: "fixture",
        draftId: draft.draftId,
        revision: 2,
        ...message,
        body: "Edited body.",
      },
    ]);
    expect(await decision(drafts, draft)).toMatchObject({ revision: 2, outcome: "sent" });
  } finally {
    ledger.close();
  }
});

test("a claimed send is refused if its content, channel, expiry or owner changed", async () => {
  const { transport, calls } = fixtureTransport();
  let now = 1_000;
  const { ledger, drafts } = open(transport, () => now);
  try {
    const rerouted = new DaemonDrafts(ledger, { ...transport, channel: "other" }, () => now);
    const editedCard = (name: string) => {
      const draft = proposed(drafts, `Proposed ${name}.`);
      drafts.edit(edit(draft, `edit-${name}`, `Edited ${name}.`), current);
      const card = drafts.currentCard(scope, scope);
      if (card?.state !== "pending") throw new Error("Expected the edited draft");
      return card;
    };
    const refuses = async (
      card: DraftRevision,
      commandId: string,
      { via = drafts, scopeNow = current as () => DaemonToolScope | undefined } = {},
    ) => {
      const confirm = send(card, commandId);
      expect(await via.respond(confirm, scopeNow)).toMatchObject({
        duplicate: false,
        outcome: { status: "failed" },
      });
      expect(await drafts.respond(confirm, current)).toMatchObject({
        duplicate: true,
        outcome: { status: "failed" },
      });
      await expect(drafts.respond(send(card, `${commandId}-retry`), current)).rejects.toThrow(
        /stale/,
      );
    };

    for (const [column, value] of [
      ["channel", "other"],
      ["recipient_name", "Other Contact"],
      ["recipient_address", "other@example.invalid"],
      ["subject", null],
      ["body", "Never displayed."],
    ] as const) {
      const card = editedCard(column);
      ledger.database
        .query(`UPDATE daemon_drafts SET ${column} = ? WHERE draft_id = ? AND revision = 2`)
        .run(value, card.draftId);
      await refuses(card, `send-${column}`, { via: column === "channel" ? rerouted : drafts });
    }
    await refuses(editedCard("rerouted"), "send-rerouted", { via: rerouted });

    const onSecondCheck = (change: () => DaemonToolScope | undefined) => {
      let checks = 0;
      return () => (++checks === 2 ? change() : scope);
    };
    await refuses(editedCard("handoff"), "send-handoff", {
      scopeNow: onSecondCheck(() => ({ ...scope, ownerId: "other-owner" })),
    });
    const expiring = editedCard("expiring");
    await refuses(expiring, "send-expiring", {
      scopeNow: onSecondCheck(() => {
        now = expiring.expiresAt;
        return scope;
      }),
    });
    expect(calls).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("cancel, expiry, replacement and another owner never reach the transport", async () => {
  const { transport, calls } = fixtureTransport();
  let now = 1_000;
  const { ledger, drafts } = open(transport, () => now);
  try {
    const cancelled = proposed(drafts);
    expect(await drafts.respond(send(cancelled, "cancel", "cancel"), current)).toMatchObject({
      outcome: { status: "succeeded" },
    });
    expect(await decision(drafts, cancelled)).toMatchObject({ outcome: "cancelled" });

    const replaced = proposed(drafts, "First proposal.");
    const replacement = proposed(drafts, "Second proposal.");
    expect(replacement.draftId).not.toBe(replaced.draftId);
    await expect(drafts.respond(send(replaced, "send-replaced"), current)).rejects.toThrow(/stale/);
    expect(await decision(drafts, replaced)).toEqual({
      kind: "denied",
      reason: "Draft was replaced",
    });

    const otherTask = { ...scope, taskId: "other-task" };
    await expect(drafts.respond(send(replacement, "other-task"), () => otherTask)).rejects.toThrow(
      /outside the current task/,
    );
    const nextEpoch = { ...scope, connectionEpoch: 2 };
    await expect(drafts.respond(send(replacement, "next-epoch"), () => nextEpoch)).rejects.toThrow(
      /outside the current task/,
    );
    const otherOwner = { ...scope, ownerId: "other-owner" };
    await expect(
      drafts.respond(send(replacement, "other-owner"), () => otherOwner),
    ).rejects.toThrow(/stale or unavailable/);
    expect(drafts.currentCard(otherOwner, otherOwner)).toBeNull();

    now += 10 * 60 * 1_000;
    await expect(drafts.respond(send(replacement, "expired"), current)).rejects.toThrow(/expired/);
    expect(await decision(drafts, replacement)).toMatchObject({ outcome: "expired" });
    expect(drafts.currentCard(scope, scope)).toBeNull();
    expect(calls).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a draft whose model call ended is withdrawn, but a claimed send still settles", async () => {
  const held = Promise.withResolvers<void>();
  const { transport, calls } = fixtureTransport(async (delivery) => {
    if (delivery.body === "Claimed first.") await held.promise;
    return { status: "sent", messageRef: "fixture:held" };
  });
  const { ledger, drafts } = open(transport);
  try {
    const abandoned = proposed(drafts);
    expect(await drafts.awaitDecision(abandoned.draftId, { isCurrent: () => false })).toEqual({
      kind: "denied",
      reason: "Tool binding is no longer active",
    });
    expect(drafts.currentCard(scope, scope)).toBeNull();
    await expect(drafts.respond(send(abandoned, "send-abandoned"), current)).rejects.toThrow(
      /stale/,
    );
    expect(calls).toEqual([]);

    const claimed = proposed(drafts, "Claimed first.");
    const sending = drafts.respond(send(claimed, "send-claimed"), current);
    expect(await drafts.awaitDecision(claimed.draftId, { isCurrent: () => false })).toMatchObject({
      kind: "denied",
    });
    held.resolve();
    expect(await sending).toMatchObject({ outcome: { status: "succeeded" } });
    expect(drafts.lookup(send(claimed, "send-claimed"), scope)).toMatchObject({
      outcome: { status: "succeeded" },
    });
    expect(calls).toHaveLength(1);
  } finally {
    held.resolve();
    ledger.close();
  }
});

test("an aborted call withdraws its draft while the task stays current", async () => {
  const { transport, calls } = fixtureTransport();
  const { ledger, drafts } = open(transport);
  try {
    const draft = proposed(drafts);
    const controller = new AbortController();
    const waiting = drafts.awaitDecision(draft.draftId, {
      signal: controller.signal,
      isCurrent: () => true,
    });
    controller.abort();
    expect(await waiting).toMatchObject({ kind: "denied" });
    expect(drafts.currentCard(scope, scope)).toBeNull();
    await expect(drafts.respond(send(draft, "send-aborted"), current)).rejects.toThrow(/stale/);
    expect(calls).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a send that never settles stops the model's wait, and its later result still lands", async () => {
  const held = Promise.withResolvers<void>();
  const { transport, calls } = fixtureTransport(async () => {
    await held.promise;
    return { status: "sent", messageRef: "fixture:late" };
  });
  let now = 1_000;
  const { ledger, drafts } = open(transport, () => now);
  try {
    const draft = proposed(drafts);
    const confirm = send(draft, "slow-send");
    const sending = drafts.respond(confirm, current);
    const waiting = decision(drafts, draft);
    now += 60 * 1_000;
    // Waiters sleep until their real deadline; a test that moves its clock wakes them itself.
    notifyDaemonDraftsChanged(ledger.database, draft.draftId);
    expect(await waiting).toEqual({
      kind: "draft",
      draftId: draft.draftId,
      revision: 1,
      outcome: "indeterminate",
    });
    expect(drafts.lookup(confirm, scope)).toMatchObject({ outcome: { status: "indeterminate" } });
    await expect(drafts.respond(send(draft, "resend"), current)).rejects.toThrow(/stale/);

    held.resolve();
    expect(await sending).toMatchObject({ outcome: { status: "succeeded" } });
    expect(drafts.lookup(confirm, scope)).toMatchObject({ outcome: { status: "succeeded" } });
    expect(await decision(drafts, draft)).toMatchObject({ outcome: "sent" });
    expect(calls).toHaveLength(1);
  } finally {
    held.resolve();
    ledger.close();
  }
});

test("an idle draft reads nothing while it waits and wakes as soon as an edit or send commits", async () => {
  const held = Promise.withResolvers<void>();
  const { transport } = fixtureTransport(async (delivery) => {
    await held.promise;
    return { status: "sent", messageRef: `fixture:${delivery.draftId}` };
  });
  const { ledger, drafts } = open(transport);
  try {
    const draft = proposed(drafts);
    let resolvedAt = 0;
    const waiting = decision(drafts, draft).then((result) => {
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
      // The old loop read the draft ten times a second; an idle wait now reads nothing.
      await Bun.sleep(350);
      expect(reads).toEqual([]);

      // An edit wakes the waiter, which re-reads once and waits on the new revision.
      drafts.edit(edit(draft, "idle-edit", "Edited while idle."), current);
      reads.length = 0;
      await Bun.sleep(0);
      expect(reads.filter((sql) => sql.includes("daemon_drafts"))).toHaveLength(1);
      await Bun.sleep(200);
      expect(reads.filter((sql) => sql.includes("daemon_drafts"))).toHaveLength(1);

      const card = drafts.currentCard(scope, scope);
      if (card?.state !== "pending") throw new Error("Expected the edited draft");
      const sending = drafts.respond(send(card, "idle-send"), current);
      // The claim wakes the waiter, which sees the send in flight and keeps waiting quietly.
      await Bun.sleep(200);
      reads.length = 0;
      held.resolve();
      expect(await sending).toMatchObject({ outcome: { status: "succeeded" } });
      const committedAt = performance.now();
      expect(await waiting).toMatchObject({ revision: 2, outcome: "sent" });
      expect(resolvedAt - committedAt).toBeLessThan(5);
      expect(reads.filter((sql) => sql.includes("FROM daemon_drafts WHERE draft_id"))).toHaveLength(
        1,
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  } finally {
    held.resolve();
    ledger.close();
  }
});

test("a rejected send fails and an unknown one stays indeterminate without a retry", async () => {
  let reply: "reject" | "throw" = "reject";
  const { transport, calls } = fixtureTransport(async () => {
    if (reply === "throw") throw new Error("connection reset");
    return { status: "rejected", reason: "fixture refusal" };
  });
  const { ledger, drafts } = open(transport);
  try {
    const rejected = proposed(drafts);
    expect(await drafts.respond(send(rejected, "rejected"), current)).toMatchObject({
      outcome: { status: "failed" },
    });
    expect(await decision(drafts, rejected)).toMatchObject({ outcome: "failed" });

    reply = "throw";
    const unknown = proposed(drafts, "Second attempt.");
    const confirm = send(unknown, "unknown");
    expect(await drafts.respond(confirm, current)).toMatchObject({
      duplicate: false,
      outcome: { status: "indeterminate" },
    });
    expect(await drafts.respond(confirm, current)).toMatchObject({
      duplicate: true,
      outcome: { status: "indeterminate" },
    });
    expect(await decision(drafts, unknown)).toMatchObject({ outcome: "indeterminate" });
    expect(drafts.currentCard(scope, scope)).toBeNull();
    expect(drafts.propose(scope, { ...message, body: "Third attempt." })).toBe("uncertain");
    expect(calls).toHaveLength(2);
  } finally {
    ledger.close();
  }
});

test("a send interrupted by process death stays indeterminate and is never resent", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-draft-crash-"));
  const path = join(root, "overseer.sqlite");
  const marker = join(root, "transport-called");
  const child = join(root, "child.ts");
  await Bun.write(
    child,
    `
      import { Ledger } from ${JSON.stringify(join(import.meta.dir, "ledger.ts"))};
      import { DaemonDrafts } from ${JSON.stringify(join(import.meta.dir, "daemon-drafts.ts"))};
      const [path, marker, scopeJson, messageJson] = process.argv.slice(2);
      const scope = JSON.parse(scopeJson);
      const ledger = new Ledger(path);
      ledger.beginConnection(scope.sessionId, "openai", "desktop");
      const drafts = new DaemonDrafts(ledger, {
        channel: "fixture",
        async send() {
          await Bun.write(marker, "called");
          return new Promise(() => {});
        },
      });
      const draft = drafts.propose(scope, JSON.parse(messageJson));
      console.log(JSON.stringify(draft));
      void drafts.respond({
        protocolVersion: 1, sessionId: scope.sessionId, provider: "openai",
        connectionEpoch: scope.connectionEpoch, eventId: "event-crash", commandId: "crash",
        taskId: scope.taskId, source: "desktop", ingestionPolicy: "exclude",
        createdAt: "2026-12-11T00:00:00.000Z", type: "DraftRespond",
        payload: { draftId: draft.draftId, revision: 1, revisionHash: draft.revisionHash, action: "send" },
      }, () => scope);
    `,
  );
  const worker = Bun.spawn(
    [Bun.argv[0]!, child, path, marker, JSON.stringify(scope), JSON.stringify(message)],
    { stdout: "pipe", stderr: "inherit" },
  );
  let ledger: Ledger | undefined;
  try {
    const reader = worker.stdout.getReader();
    const line = new TextDecoder().decode((await reader.read()).value);
    const draft = JSON.parse(line) as DraftRevision;
    for (let attempt = 0; !(await Bun.file(marker).exists()); attempt += 1) {
      if (attempt > 200) throw new Error("The child never reached its transport");
      await Bun.sleep(25);
    }
    worker.kill("SIGKILL");
    await worker.exited;

    const { transport, calls } = fixtureTransport();
    ledger = new Ledger(path);
    const drafts = new DaemonDrafts(ledger, transport);
    const confirm = send(draft, "crash");
    expect(drafts.lookup(confirm, scope)).toEqual({
      duplicate: true,
      outcome: { status: "indeterminate", eventRefs: [] },
    });
    expect(await drafts.respond(confirm, current)).toMatchObject({
      duplicate: true,
      outcome: { status: "indeterminate" },
    });
    await expect(drafts.respond(send(draft, "retry"), current)).rejects.toThrow(/stale/);
    expect(await decision(drafts, draft)).toMatchObject({ outcome: "indeterminate" });
    expect(drafts.propose(scope, message)).toBe("uncertain");
    expect(calls).toEqual([]);
  } finally {
    worker.kill("SIGKILL");
    ledger?.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("history deletion removes draft content for the deleted session", () => {
  const { transport } = fixtureTransport();
  const { ledger, drafts } = open(transport);
  try {
    proposed(drafts);
    const preview = ledger.createDeletionPreview(scope.ownerId, {
      scope: { kind: "session", sessionId: scope.sessionId },
    });
    const { operation } = ledger.prepareDeletion(
      {
        ...envelope("delete-session"),
        taskId: undefined,
        type: "HistoryDeleteSession",
        payload: { targetSessionId: scope.sessionId, confirmationToken: preview.confirmationToken },
      },
      scope.ownerId,
    );
    ledger.finalizeDeletion(operation.deletionOperationId);
    expect(ledger.database.query("SELECT COUNT(*) AS count FROM daemon_drafts").get()).toEqual({
      count: 0,
    });
  } finally {
    ledger.close();
  }
});

test("upgrading a populated schema 43 ledger adds the draft store and keeps its data", () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-draft-upgrade-"));
  const path = join(root, "overseer.sqlite");
  let ledger = new Ledger(path);
  try {
    const reminder = ledger.reminders.create(
      { title: "Upgrade fixture", cron: "0 9 * * *", timezone: "UTC", missedRunPolicy: "skip" },
      Date.parse("2026-12-11T00:00:00Z"),
    ).reminder;
    ledger.beginConnection(scope.sessionId, "openai", "desktop");
    const generation = ledger.operatorGeneration(scope.sessionId);
    ledger.database.exec("DROP TABLE daemon_drafts; PRAGMA user_version = 43");
    ledger.close();
    ledger = new Ledger(path);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(ledger.database.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
    expect(ledger.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect<unknown>(ledger.reminders.scheduled()).toEqual([reminder]);
    expect(ledger.operatorGeneration(scope.sessionId)).toEqual(generation);
    expect(
      ledger.database
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'daemon_drafts'")
        .get(),
    ).toEqual({ name: "daemon_drafts" });
  } finally {
    ledger.close();
    rmSync(root, { force: true, recursive: true });
  }
});
