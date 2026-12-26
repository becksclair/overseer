/** What a new daemon knows of the cards that the owner approved before it started. */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { command } from "./brain-driver-fixture.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { Ledger } from "./ledger.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import type { AllowedCallOutcome, OwnCallOutcome } from "./portable-mcp-pool.ts";

const SESSION = "mac";
const UNKNOWN = "No answer came back, so nobody knows whether it went through.";
const TEXT = "Thursday works.";

const cleanUp: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanUp.splice(0).toReversed()) close();
});

function conversation(ledger = new Ledger(":memory:"), session = SESSION) {
  if (!cleanUp.length) cleanUp.push(() => ledger.close());
  const connectionEpoch = ledger.startSessionConnection(session, "openai", "desktop");
  const scope = {
    sessionId: session,
    connectionEpoch,
    ownerId: "desktop",
    taskId: "task-1",
    dispatchId: "ask",
    threadGeneration: 1,
    contextEpoch: 1,
  };
  const { transcripts } = ledger.brainTranscripts;
  return {
    ledger,
    scope,
    /** Any daemon that ran before is left as it was, like one that was killed. */
    start(approvals = new PluginApprovals(ledger)) {
      cleanUp.push(() => approvals.close());
      const authorize = approvals.bind(
        scope,
        () => true,
        () => "ready",
        () => {},
      );
      const approve = async (how: Partial<Parameters<typeof authorize>[0]>) => {
        const decided = authorize({
          plugin: "messenger",
          server: "messenger",
          tool: { name: "send", inputSchema: {} },
          arguments: { id: "draft-1" },
          permissionTier: "ask",
          decision: "require_approval",
          ...how,
        });
        const card = await until(() => approvals.currentCard(scope));
        const { approvalId } = card;
        const payload = { approvalId, decision: "approve" as const };
        approvals.respond(
          {
            ...command(session, connectionEpoch, approvalId),
            type: "ApprovalRespond",
            taskId: scope.taskId,
            payload,
          },
          scope,
          false,
        );
        expect(await decided).toBe(true);
        return card;
      };
      return {
        approvals,
        approve,
        /** A message through a worker. */
        send: (outcome: Promise<AllowedCallOutcome>) =>
          approve({
            message: {
              kind: "chat",
              service: "Messenger",
              recipient: { kind: "person", name: "Nora", number: "+1 202 555 0123" },
              text: TEXT,
              attachments: [],
              hiddenCharacters: false,
            },
            outcome,
          }),
        news: () => approvals.news(SESSION, 1),
      };
    },
    /** The thread records a prompt. */
    record: (commandId: string) =>
      transcripts.commit(brainThreadId(SESSION, 1), {
        kind: "message",
        payload: JSON.stringify({ commandId, message: { role: "user", content: "Hello" } }),
      }),
    rows: () => ledger.database.query("SELECT * FROM approved_cards").all().length,
  };
}

const never = new Promise<never>(() => {});

test("a message under way when the daemon ends has an unknown outcome", async () => {
  const at = conversation();
  const { approvalId: id } = await at.start().send(never);
  const next = at.start();
  expect(next.approvals.cards(SESSION, 1)).toMatchObject([{ approvalId: id, state: "unknown" }]);
  expect(next.news()?.text).toContain(`the message to "Nora" through "messenger". ${UNKNOWN}`);
});

test("the outcome of a message is kept, and nothing of what it says", async () => {
  const at = conversation();
  const first = at.start();
  await first.send(Promise.resolve("refused"));
  await until(() => first.approvals.cards(SESSION, 1)[0]?.state === "refused");
  expect(at.start().news()?.text).toContain("The plugin answered it with an error.");
  const kept = JSON.stringify(at.ledger.database.query("SELECT * FROM approved_cards").all());
  expect(kept).toContain("Nora");
  for (const words of [TEXT, "555", "draft-1"]) expect(kept).not.toContain(words);
});

test("the same message on a new card is still known to be the same", async () => {
  const at = conversation();
  const { approvalId: first } = await at.start().send(never);
  const next = at.start();
  const { approvalId: again } = await next.send(Promise.resolve("done"));
  expect(next.approvals.cardSince({ sessionId: SESSION, approvalId: first })?.approvalId).toBe(
    again,
  );
  await until(() => next.approvals.cards(SESSION, 1)[1]?.state === "done");
  expect(next.approvals.outcomesSince(SESSION, 1, 0, "call")).toMatchObject([
    { approvalId: first, state: "unknown" },
    { approvalId: again, state: "done", earlier: "unknown" },
  ]);
});

test("a prompt that never reached the thread counts as not told after a restart", async () => {
  const at = conversation();
  await at.start().send(never);
  const second = at.start();
  second.news()!.accepted("lost");
  // It may still wait for its turn.
  expect(second.news()).toBeUndefined();

  const third = at.start();
  third.news()!.accepted("read");
  at.record("read");
  expect(at.start().news()).toBeUndefined();
});

test.each<[string, Promise<OwnCallOutcome> | undefined, string]>([
  ["under way", never, "How it ended is not known, so it may or may not have been done."],
  ["without a record", undefined, "Overseer has no record of how it ended."],
])("a tool of Overseer's own that was %s", async (_how, ownOutcome, told) => {
  const at = conversation();
  await at.start().approve({ isOwnTool: true, ...(ownOutcome && { ownOutcome }) });
  const next = at.start();
  next.approvals.cutOff({ ...at.scope, since: 0, cause: "stop" });
  expect(next.news()?.text).toContain(told);
});

test("nothing is left of a conversation that was deleted", async () => {
  const at = conversation();
  const first = at.start();
  await first.send(never);
  first.approvals.cutOff({ ...at.scope, since: 0, cause: "cancel" });
  expect(at.rows()).toBe(1);
  // Also if an earlier release deletes it, which knows nothing of this table.
  at.ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run(SESSION);
  expect(at.rows()).toBe(0);
});

test("a Reset by an earlier release leaves nothing either", async () => {
  const at = conversation();
  const first = at.start();
  await first.send(never);
  first.approvals.cutOff({ ...at.scope, since: 0, cause: "cancel" });
  at.ledger.database.run("UPDATE operator_thread_bindings SET status = 'superseded'");
  const next = at.start();
  expect(at.rows()).toBe(0);
  expect(next.approvals.cards(SESSION, 1)).toEqual([]);
});

test("an outcome that comes after a Reset does not bring the card back", async () => {
  const at = conversation();
  const { promise, resolve } = Promise.withResolvers<AllowedCallOutcome>();
  const { send, approvals } = at.start();
  await send(promise);
  at.ledger.database.run("DELETE FROM approved_cards");
  resolve("done");
  await until(() => approvals.cards(SESSION, 1)[0]?.state === "done");
  expect(at.rows()).toBe(0);
});

describe("a card for what the owner approved before", () => {
  const isRepeat = ({ args, reason }: Awaited<ReturnType<Daemon["send"]>>) => [
    args.message?.mayAlreadyBeSent ?? false,
    reason.includes("You approved the same before, and it may have worked."),
  ];
  type Daemon = ReturnType<ReturnType<typeof conversation>["start"]>;

  test.each(["mac", "pocket"])(
    "says so while nobody knows whether it went through (on the %s)",
    async (where) => {
      const at = conversation();
      const there = where === SESSION ? at : conversation(at.ledger, where);
      const first = await at.start().send(never);
      expect(isRepeat(first)).toEqual([false, false]);
      const next = there.start();
      const again = await next.send(Promise.resolve("refused"));
      expect(isRepeat(again)).toEqual([true, true]);
      await until(() => next.approvals.cards(where, 1).at(-1)?.state === "refused");
      expect(isRepeat(await next.send(Promise.resolve("done")))).toEqual([true, true]);
      await until(() => next.approvals.cards(where, 1).at(-1)?.state === "done");
      // It has arrived now.
      expect(isRepeat(await next.send(never))).toEqual([false, false]);
    },
  );

  test("also says so of what needs no message, and not of anything else", async () => {
    const at = conversation();
    const { approve } = at.start();
    await approve({ outcome: never });
    expect(isRepeat(await approve({ outcome: never }))).toEqual([false, true]);
    expect(isRepeat(await approve({ arguments: { id: "draft-2" } }))).toEqual([false, false]);
  });

  test("says nothing of it once a Reset has left it behind, or in a session apart", async () => {
    const at = conversation();
    const pocket = conversation(at.ledger, "pocket");
    await at.start().send(never);
    const line = conversation(at.ledger, "apart");
    at.ledger.database.run("DELETE FROM conversation_legs WHERE session_id = 'apart'");
    expect(isRepeat(await line.start().send(never))).toEqual([false, false]);
    at.ledger.database.run(
      "UPDATE operator_thread_bindings SET status = 'superseded' WHERE voice_session_id = 'mac'",
    );
    expect(isRepeat(await pocket.start().send(never))).toEqual([false, false]);
  });
});

test("another device is told of an unknown send until a later one was done", async () => {
  const at = conversation();
  const pocket = conversation(at.ledger, "pocket");
  await at.start().send(never);
  const next = pocket.start();
  const told = () => next.approvals.elsewhere("pocket").map(({ state }) => state);
  expect(told()).toEqual(["unknown"]);
  expect(next.approvals.elsewhere(SESSION)).toEqual([]);
  await next.send(Promise.resolve("done"));
  await until(() => next.approvals.cards("pocket", 1)[0]?.state === "done");
  expect(told()).toEqual([]);
});
