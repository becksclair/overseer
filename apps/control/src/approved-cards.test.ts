/** What a new daemon knows of the cards that the owner approved before it started. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type PluginMcpApproval, PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { ApprovedCardStore, noteOwnerWords } from "./approved-cards.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { Ledger } from "./ledger.ts";
import { MAX_CARD_BYTES, PluginApprovals, type PluginApprovalChange } from "./plugin-approvals.ts";
import type { AllowedCallOutcome, OwnCallOutcome } from "./portable-mcp-pool.ts";
import type { OrderToJudge } from "./purchase-yes.ts";

const SESSION = "mac";
const UNKNOWN = "No answer came back, so nobody knows whether it went through.";
const TEXT = "Thursday works.";

const cleanUp: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  for (const close of cleanUp.splice(0).toReversed()) close();
});

/** A message through a worker, which can be a saved draft. */
const message = (outcome: Promise<AllowedCallOutcome>, text = TEXT, draft?: string) => ({
  message: {
    kind: "chat" as const,
    service: "Messenger",
    recipient: { kind: "person" as const, name: "Nora", number: "+1 202 555 0123" },
    text,
    attachments: [],
    hiddenCharacters: false,
  },
  outcome,
  ...(draft && { subject: [draft] }),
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
      /** The cards as the screen had them, one after the other. */
      const seen: (PluginMcpApproval | undefined)[] = [];
      const authorize = approvals.bind(
        scope,
        () => true,
        () => "ready",
        () => void seen.push(approvals.currentCard(scope)),
      );
      const request = (how: Partial<Parameters<typeof authorize>[0]>) =>
        authorize({
          plugin: "messenger",
          server: "messenger",
          tool: { name: "send", inputSchema: {} },
          arguments: { id: "draft-1" },
          permissionTier: "ask",
          decision: "require_approval",
          ...how,
        });
      /** Puts a card up, which the owner answers once `tap` is called. */
      const ask = async (
        how: Parameters<typeof request>[0],
        decision: "approve" | "deny" = "approve",
      ) => {
        const decided = request(how);
        const card = await until(() => approvals.currentCard(scope));
        const { approvalId } = card;
        const payload = { approvalId, decision };
        const tap = async () => {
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
          expect(await decided).toBe(decision === "approve");
        };
        return { card, tap };
      };
      const approve = async (how: Parameters<typeof ask>[0]) => {
        const { card, tap } = await ask(how);
        await tap();
        return card;
      };
      return {
        approvals,
        seen,
        request,
        ask,
        approve,
        message,
        send: (...what: Parameters<typeof message>) => approve(message(...what)),
        news: () => approvals.news(SESSION, 1),
      };
    },
    /** The thread records a prompt. */
    record: (commandId: string, generation = 1) =>
      transcripts.commit(brainThreadId(SESSION, generation), {
        kind: "message",
        payload: JSON.stringify({ commandId, message: { role: "user", content: "Hello" } }),
      }),
    rows: () => ledger.database.query("SELECT * FROM approved_cards").all().length,
  };
}

const never = new Promise<never>(() => {});
const size = (card: PluginMcpApproval) => Buffer.byteLength(JSON.stringify(card));

test("another plugin call cannot bypass an open decision about the same action", async () => {
  const at = conversation().start();
  const action = { arguments: { id: "archive-item" } };
  const open = await at.ask(action);
  expect(await at.request({ ...action, decision: "allow" })).toBe(false);
  expect(await at.request({ arguments: { id: "different-item" }, decision: "allow" })).toBe(true);
  await open.tap();
});

/** Which of the two records of a card cannot be written: the card itself, or the claim of its words. */
const broken = {
  card: "INSERT ON main.approved_cards",
  claim: "INSERT ON main.command_receipts WHEN NEW.command_id LIKE 'request-message:%'",
};
const breakRecord = (
  { ledger, scope }: ReturnType<typeof conversation>,
  which: keyof typeof broken,
) => {
  const { database } = ledger;
  // Words are claimed only in a conversation that a device has open.
  ledger.appendEvent(SESSION, scope.connectionEpoch, {
    eventId: "opened",
    source: "desktop",
    ingestionPolicy: "eligible",
    type: "SessionOwnerChanged",
    payload: { owner: "desktop" },
  });
  database.run(
    `CREATE TEMP TRIGGER broken BEFORE ${broken[which]} BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  return () => database.run("DROP TRIGGER broken");
};

test.each([
  ["a message", "card", message(never)],
  ["a message", "claim", message(never)],
  ["an action", "card", { outcome: never }],
  ["a tool of Overseer's own", "card", { isOwnTool: true }],
] as const)("a yes to %s is not taken while its %s cannot be written", async (_, which, call) => {
  const at = conversation();
  const { approvals, ask } = at.start();
  const { card, tap } = await ask(call);
  const receipts = () => at.ledger.database.query("SELECT * FROM command_receipts").all();
  const before = receipts();
  const repair = breakRecord(at, which);
  await expect(tap()).rejects.toThrow("Nothing was done, and the card stays open.");
  expect(approvals.currentCard(at.scope)).toEqual(card);
  expect(approvals.cards(SESSION, 1)).toMatchObject([{ state: "waiting" }]);
  expect(at.rows()).toBe(0);
  expect(receipts()).toEqual(before);

  repair();
  await tap();
  expect(at.rows()).toBe(1);
  expect(at.start().approvals.cards(SESSION, 1)).toHaveLength(1);
});

test.each(["card", "claim", "session"] as const)(
  "a no stands while the ledger fails at the %s",
  async (which) => {
    const at = conversation();
    const { approvals, ask } = at.start();
    const { tap } = await ask(message(never), "deny");
    if (which !== "session") breakRecord(at, which);
    else
      at.ledger.actionSession = () => {
        throw new Error("disk I/O error");
      };
    await tap();
    expect(approvals.currentCard(at.scope)).toBeUndefined();
    expect(approvals.cards(SESSION, 1)).toEqual([]);
  },
);

test.each(["unknown", "unreadable"] as const)(
  "a later answer does not say whether the first message arrived (%s)",
  async (state) => {
    const at = conversation();
    const before = at.start();
    await before.send(Promise.resolve(state));
    await until(() => before.approvals.cards(SESSION, 1)[0]?.state === state);
    before.news()!.accepted("first");
    at.record("first");
    const next = at.start();
    await next.send(Promise.resolve("done"));
    await until(() => next.approvals.cards(SESSION, 1)[1]?.state === "done");
    const news = next.news()!;
    expect(news.text).toContain("without an error");
    expect(news.text).toContain("both copies");
    expect(news.text).not.toContain("earlier attempt");
    expect(news.taskIds).toEqual([at.scope.taskId]);
    news.accepted("second");
    expect(next.news()).toBeUndefined();
  },
);

test.each(["refused", "not_run"] as const)(
  "after hearing about %s the operator gets only the later outcome of the same job",
  async (state) => {
    const at = conversation();
    const { send, approvals, news } = at.start();
    await send(Promise.resolve(state));
    await until(() => approvals.cards(SESSION, 1)[0]?.state === state);
    const first = news()!;
    expect(first.text).toContain(
      state === "refused" ? "with an error" : "before it reached the plugin",
    );
    first.accepted("first");
    at.record("first");
    at.scope.dispatchId = "retry";
    await send(Promise.resolve("done"));
    await until(() => approvals.cards(SESSION, 1)[1]?.state === "done");
    const later = news()!;
    expect(later.taskIds).toEqual([at.scope.taskId]);
    expect(later.text).toContain("This later attempt");
    expect(later.text).toContain("without an error");
    expect(later.text).not.toContain("both copies");
    later.accepted("second");
    expect(news()).toBeUndefined();
  },
);

test("a later request cannot update an earlier error the operator already heard", async () => {
  const at = conversation();
  const { send, approvals, news } = at.start();
  await send(Promise.resolve("refused"));
  await until(() => approvals.cards(SESSION, 1)[0]?.state === "refused");
  news()!.accepted("first");
  at.record("first");
  at.scope.taskId = "task-2";
  await send(Promise.resolve("done"));
  await until(() => approvals.cards(SESSION, 1)[1]?.state === "done");
  expect(news()).toBeUndefined();
});

test("a cut-off correction reports the plugin's answer only once", async () => {
  const at = conversation();
  const { send, approvals, news } = at.start();
  await send(Promise.resolve("not_run"));
  await until(() => approvals.cards(SESSION, 1)[0]?.state === "not_run");
  await send(Promise.resolve("done"));
  await until(() => approvals.cards(SESSION, 1)[1]?.state === "done");
  approvals.cutOff({ ...at.scope, since: 0, cause: "cancel" });
  const text = news()!.text;
  expect(text).toContain("before it reached the plugin");
  expect(text).toContain("This later attempt");
  expect(text.split("without an error")).toHaveLength(2);
  expect(text).not.toContain("both copies");
});

test.each(["recipient", "text", "plugin", "another request", "another refusal"] as const)(
  "a refused send is still reported after another attempt (%s)",
  async (change) => {
    const at = conversation();
    const { send, approve, approvals, news } = at.start();
    await send(Promise.resolve("refused"), TEXT, "draft");
    await until(() => approvals.cards(SESSION, 1)[0]?.state === "refused");
    const state = change === "another refusal" ? "refused" : "done";
    const next = message(
      Promise.resolve(state),
      change === "text" ? "Friday works." : TEXT,
      "draft",
    );
    if (change === "recipient") next.message.recipient.number = "+1 202 555 0146";
    if (change === "another request") at.scope.taskId = "task-2";
    await approve({ ...next, ...(change === "plugin" && { plugin: "another" }) });
    await until(() => approvals.cards(SESSION, 1)[1]?.state === state);
    const text = news()!.text;
    expect(text).toContain("answered it with an error");
    expect(text).not.toContain("earlier attempt");
    expect(text).not.toContain("without an error");
    expect(text.split("\n")).toHaveLength(state === "refused" ? 2 : 1);
  },
);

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
  // Whole, since a time or an id can hold any three digits.
  for (const words of [TEXT, "555 0123", "5550123", "draft-1"]) expect(kept).not.toContain(words);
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
  expect(next.approvals.outcomesSince(SESSION, 0, "call")).toMatchObject([
    { approvalId: first, state: "unknown" },
    { approvalId: again, state: "done", mayRepeat: "alike" },
  ]);
});

test("each call that was told what came of a card is not told again after a restart", async () => {
  const at = conversation();
  const first = at.start();
  const { approvalId } = await first.send(Promise.resolve("done"));
  await until(() => first.approvals.cards(SESSION, 1)[0]?.state === "done");
  const card = { sessionId: SESSION, approvalId };
  for (const call of ["mac", "phone", "mac"]) first.approvals.toldOnCall(card, call);
  const untold = () =>
    ["mac", "phone", "later"].filter(
      (call) => at.start().approvals.outcomesSince(SESSION, 0, call).length,
    );
  expect(untold()).toEqual(["later"]);
  // Builds before this one kept the last call alone.
  at.ledger.database.run("UPDATE approved_cards SET told_on_call = 'phone'");
  expect(untold()).toEqual(["mac", "later"]);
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

test("a thread that takes the place of another one is told only what it does not have", async () => {
  const at = conversation();
  const { approvals, approve } = at.start();
  const send = async (text: string, by: string) => {
    await approve(message(Promise.resolve("refused"), text));
    await until(() => approvals.cards(SESSION, 1).every(({ state }) => state === "refused"));
    approvals.news(SESSION, 1)!.accepted(by);
  };
  await send("In a prompt", "prompt");
  await send("With a tool call", "call");
  // The prompts of a thread go on in the next one, and its tool calls do not.
  at.record("prompt");
  at.record("prompt", 2);
  approvals.goOn(SESSION, 1, 2);
  expect(approvals.cards(SESSION, 1)).toEqual([]);
  const cards = approvals.cards(SESSION, 2);
  const news = approvals.news(SESSION, 2)!;
  expect(cards.map(({ told }) => told?.by)).toEqual(["prompt", undefined]);
  news.accepted("again");
  expect(approvals.news(SESSION, 2)).toBeUndefined();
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

test.each(["approve", "deny"] as const)(
  "what came of a card is still told after one of the session's other thread (%s)",
  async (decision) => {
    const at = conversation();
    const work = at.start();
    await work.send(Promise.resolve("refused"));
    await until(() => work.approvals.cards(SESSION, 1)[0]?.state === "refused");
    at.ledger.commitCommand(
      task(SESSION, at.scope.connectionEpoch, "typed", "Hello"),
      undefined,
      undefined,
      undefined,
      undefined,
      { lane: "chat" },
    );
    const [, chat] = at.ledger.currentGenerations(SESSION);
    Object.assign(at.scope, { threadGeneration: chat, taskId: "task-typed", dispatchId: "typed" });
    const { tap } = await at.start(work.approvals).ask(message(never, "See you."), decision);
    const told = () => work.news()?.text;
    expect(told()).toContain("The plugin answered it with an error.");
    await tap();
    expect(told()).toContain("The plugin answered it with an error.");
    expect(work.approvals.cards(SESSION, chat!)).toHaveLength(decision === "approve" ? 1 : 0);
  },
);

const NOTEBOOKS = {
  tool: { name: PURCHASE_CARD_TOOL, inputSchema: {} },
  plugin: "Overseer",
  isOwnTool: true as const,
  purchase: {
    shop: "Paper & Twine",
    items: "2 × Blue notebook, A5",
    price: "EUR 23.40",
    isChanged: false,
  },
};

test("a no to an order outlives a restart, also on a card that could not", async () => {
  const at = conversation();
  const before = Date.now();
  const { tap } = await at.start().ask(NOTEBOOKS, "deny");
  await tap();

  Object.assign(at.scope, { taskId: "task-2", dispatchId: "ask-again" });
  const asked: OrderToJudge[] = [];
  const next = new PluginApprovals(at.ledger, undefined, undefined, undefined, {
    saidYes: async (order) => void asked.push(order),
  });
  await (await at.start(next).ask(NOTEBOOKS, "deny")).tap();
  expect(asked[0]!.since).toBeGreaterThanOrEqual(before);
  expect(asked[0]!.onCards).toMatchObject([
    { text: "The owner declined an order: EUR 23.40 at Paper & Twine" },
  ]);
});

test("the click that an approval was for is still known after a restart, and that it is used up", async () => {
  const at = conversation();
  const before = at.start();
  await before.approve(NOTEBOOKS);
  // A plugin can call a tool of its own the same.
  await before.approve({ tool: NOTEBOOKS.tool, outcome: never });
  const next = at.start();
  next.approvals.cutOff({ ...at.scope, since: 0, cause: "stop" });
  const [bought, called] = next.news()!.text.split("\n");
  expect(bought).toContain('approved one click for a purchase, "EUR 23.40 at Paper & Twine".');
  expect(bought).toContain("for one click and is used up");
  expect(bought).toContain("never click again for it");
  expect(called).toContain(`approved the "messenger" action "${PURCHASE_CARD_TOOL}".`);
  expect(called).not.toContain("click");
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

/** Two devices, and what the operator is told of their cards. */
const reported = () => {
  const told: [string, string, PluginApprovalChange["mayRepeat"]][] = [];
  const at = conversation();
  const approvals = new PluginApprovals(at.ledger, ({ sessionId, state, mayRepeat }) => {
    told.push([sessionId, state, mayRepeat]);
  });
  const pocket = conversation(at.ledger, "pocket").start(approvals);
  return { told, at, approvals, pocket };
};

describe("a card for what the owner approved before", () => {
  const isRepeat = ({ args, reason }: Awaited<ReturnType<Daemon["send"]>>) => [
    args.message?.mayAlreadyBeSent ?? false,
    reason.includes("You approved the same before, and it may have worked."),
  ];
  type Daemon = ReturnType<ReturnType<typeof conversation>["start"]>;
  const DONE = "You approved the same before, and it has been done.";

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

  test.each(["refused", "done", "unknown"] as const)(
    "changes on the screen when the try before it ends as %s",
    async (end) => {
      const at = conversation();
      const pocket = conversation(at.ledger, "pocket").start();
      const mac = at.start(pocket.approvals);
      const { promise, resolve } = Promise.withResolvers<AllowedCallOutcome>();
      // Both are up before either is approved.
      const second = await pocket.ask(pocket.message(never));
      const first = await mac.ask(mac.message(promise));
      const other = await conversation(at.ledger, "attic")
        .start(pocket.approvals)
        .ask(pocket.message(never, "Something else."));
      expect(pocket.seen.map((card) => card && isRepeat(card))).toEqual([[false, false]]);
      await first.tap();
      expect(isRepeat(pocket.seen.at(-1)!)).toEqual([true, true]);
      expect(pocket.seen.at(-1)!.approvalId).toBe(second.card.approvalId);
      resolve(end);
      await until(() => mac.approvals.cards(SESSION, 1)[0]?.state === end);
      const last = pocket.seen.at(-1)!;
      expect(isRepeat(last)).toEqual([end !== "refused", end === "unknown"]);
      expect(last.reason.includes(DONE)).toBe(end === "done");
      // It is sent again only when it changes.
      expect(pocket.seen).toHaveLength(end === "unknown" ? 2 : 3);
      expect(isRepeat(other.card)).toEqual([false, false]);
      await second.tap();
    },
  );

  test("tells her too what became of a card that went up after the one that waits", async () => {
    const { told, at, approvals, pocket } = reported();
    const mac = at.start(approvals);
    const second = await pocket.ask(pocket.message(Promise.resolve("done")));
    await mac.send(Promise.resolve("unknown"));
    await until(() => told.some(([, state]) => state === "unknown"));
    expect(told.at(-1)).toEqual(["pocket", "waiting", "alike"]);
    await second.tap();
    await until(() => told.some(([, state]) => state === "done"));
    expect(told.at(-1)).toEqual(["pocket", "done", "alike"]);
  });

  test("tells her nothing of one that was approved after it", async () => {
    // Both within the same millisecond.
    setSystemTime(new Date());
    const { told, at, approvals, pocket } = reported();
    const { promise, resolve } = Promise.withResolvers<AllowedCallOutcome>();
    await at.start(approvals).send(promise);
    await pocket.send(Promise.resolve("unknown"));
    await until(() => told.some(([, state]) => state === "unknown"));
    resolve("done");
    await until(() => told.some(([, state]) => state === "done"));
    expect(told.at(-1)).toEqual([SESSION, "done", undefined]);
  });

  test("changes on the screen when a tool of Overseer's own has ended", async () => {
    const at = conversation();
    const pocket = conversation(at.ledger, "pocket").start();
    const { promise, resolve } = Promise.withResolvers<OwnCallOutcome>();
    const second = await pocket.ask({ isOwnTool: true });
    await at.start(pocket.approvals).approve({ isOwnTool: true, ownOutcome: promise });
    expect(isRepeat(pocket.seen.at(-1)!)).toEqual([false, true]);
    resolve("done");
    await until(() => pocket.approvals.cards(SESSION, 1)[0]?.state === "done");
    expect(pocket.seen.at(-1)!.reason).toContain(DONE);
    await second.tap();
  });

  test("does not say that a draft was done which was changed before it was approved", async () => {
    const at = conversation();
    const { send, approvals } = at.start();
    const pocket = conversation(at.ledger, "pocket").start(approvals);
    const { promise, resolve } = Promise.withResolvers<AllowedCallOutcome>();
    const waits = await pocket.ask(pocket.message(never, TEXT, "draft-1"));
    await send(promise, "Friday works.", "draft-1");
    expect(isRepeat(pocket.seen.at(-1)!)).toEqual([true, true]);
    resolve("done");
    await until(() => approvals.cards(SESSION, 1)[0]?.state === "done");
    expect(isRepeat(pocket.seen.at(-1)!)).toEqual([false, false]);
    expect(pocket.seen.at(-1)!.reason).not.toContain(DONE);
    await waits.tap();
  });

  test("goes by the order of the approvals, also if the clock went back over a restart", async () => {
    const at = conversation();
    const now = Date.now();
    setSystemTime(now);
    const first = at.start();
    await first.send(Promise.resolve("done"));
    await until(() => first.approvals.cards(SESSION, 1)[0]?.state === "done");
    setSystemTime(now - 60_000);
    const next = at.start();
    await next.send(Promise.resolve("unknown"));
    await until(() => next.approvals.cards(SESSION, 1)[1]?.state === "unknown");
    expect(isRepeat(await next.send(never))).toEqual([true, true]);
  });

  test("says nothing of an action that Overseer has no record of", async () => {
    const { approve } = conversation().start();
    await approve({ isOwnTool: true });
    expect(isRepeat(await approve({ isOwnTool: true }))).toEqual([false, false]);
    // One that it will hear of is under way.
    await approve({ isOwnTool: true, arguments: { id: "timer" }, ownOutcome: never });
    const again = await approve({ isOwnTool: true, arguments: { id: "timer" } });
    expect(isRepeat(again)).toEqual([false, true]);
  });

  test("says so of an action without a record once its work was cut off", async () => {
    const at = conversation();
    const pocket = conversation(at.ledger, "pocket").start();
    const waits = await pocket.ask({ isOwnTool: true });
    await at.start(pocket.approvals).approve({ isOwnTool: true });
    expect(pocket.seen).toHaveLength(1);
    pocket.approvals.cutOff({ ...at.scope, since: 0, cause: "cancel" });
    expect(isRepeat(pocket.seen.at(-1)!)).toEqual([false, true]);
    await waits.tap();
  });

  test("is refused if it fits only without the warning, which can become due later", async () => {
    const at = conversation();
    const pocket = conversation(at.ledger, "pocket").start();
    const { approvals, seen, request, send } = at.start(pocket.approvals);
    // The longest version reports both a delivery of this text while the card was up
    // and a different message to the same person that is still in flight.
    const waiting = await pocket.ask(message(never));
    await send(never, "Another message.");
    const earlier = pocket.seen.at(-1)!;
    expect(earlier.reason).toContain('An earlier message to "Nora"');
    await send(Promise.resolve("done"));
    await until(() => approvals.cards(SESSION, 1).at(-1)?.state === "done");
    const both = pocket.seen.at(-1)!;
    expect(both.reason).toContain(DONE);
    expect(both.reason).toContain('An earlier message to "Nora"');
    // What the worker and Kate would get of it by now says the same.
    expect(approvals.exactReason(both)).toMatch(/has been done\. An earlier message to "Nora"/u);
    const warning = size(both) - size(earlier);
    const longest = TEXT.length + MAX_CARD_BYTES - size(both);
    expect(size(await send(never, "x".repeat(longest)))).toBe(MAX_CARD_BYTES - warning);
    await waiting.tap();

    const shown = seen.length;
    const said: string[] = [];
    const asked = request({
      ...message(never, "y".repeat(longest + 1)),
      refuse: (why) => said.push(why),
      answered: ({ outcome, says }) => said.push(outcome, says),
    });
    expect(seen).toHaveLength(shown);
    expect(await asked).toBe(false);
    expect(approvals.cards(SESSION, 1)).toHaveLength(3);
    // The operator hears that nobody was asked, why, and what it can do.
    const [why, ...answer] = said;
    expect(answer).toEqual(["unshowable", why!]);
    expect(why).toContain("The owner was not asked: this is too long");
    expect(why).toContain("in a shorter form or in parts");
  });

  test("goes by what a draft said, not by what it was changed to", async () => {
    const at = conversation();
    const { send, approvals } = at.start();
    const pocket = conversation(at.ledger, "pocket").start(approvals);
    const elsewhere = () => approvals.elsewhere("pocket", 1).map(({ state }) => state);
    const done = Promise.resolve("done" as const);
    const isDone = (count: number) =>
      until(() => approvals.cards(SESSION, 1).filter((c) => c.state === "done").length === count);
    await send(Promise.resolve("unknown"), TEXT, "draft-1");
    await until(() => approvals.cards(SESSION, 1)[0]?.state === "unknown");
    // The first version may have arrived when the owner approves the second.
    expect(isRepeat(await send(done, "Friday works.", "draft-1"))).toEqual([true, true]);
    await isDone(1);
    expect(isRepeat(await send(done, "Friday it is.", "draft-1"))).toEqual([false, false]);
    await isDone(2);
    expect(elsewhere()).toEqual(["unknown"]);
    // Saved anew, the first version is another draft that says the same.
    const anew = await pocket.ask(pocket.message(done, TEXT, "draft-2"));
    expect(isRepeat(anew.card)).toEqual([true, true]);
    await anew.tap();
    await until(() => approvals.cards("pocket", 1)[0]?.state === "done");
    expect(elsewhere()).toEqual([]);
    expect(isRepeat(await send(never, TEXT, "draft-1"))).toEqual([false, false]);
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

test.each([
  ["done", true],
  ["refused", true],
  ["not_run", true],
  ["unknown", false],
  ["unreadable", false],
  ["requested", false],
] as const)(
  "an action that was cut off and ended as %s has a known outcome: %s",
  async (state, isKnown) => {
    const at = conversation();
    conversation(at.ledger, "pocket");
    const { approvals, approve } = at.start();
    await approve({ isOwnTool: true, ownOutcome: Promise.resolve(state as OwnCallOutcome) });
    await until(() => approvals.cards(SESSION, 1)[0]?.state === state);
    approvals.cutOff({ ...at.scope, since: 0, cause: "cancel" });
    expect(approvals.elsewhere("pocket", 1)).toMatchObject([{ state, isKnown }]);
  },
);

test("another device is told of an unknown send until a later one was done", async () => {
  const at = conversation();
  const pocket = conversation(at.ledger, "pocket");
  await at.start().send(never);
  const next = pocket.start();
  const told = () => next.approvals.elsewhere("pocket", 1).map(({ state }) => state);
  expect(told()).toEqual(["unknown"]);
  expect(next.approvals.elsewhere(SESSION, 1)).toEqual([]);
  await next.send(Promise.resolve("done"));
  await until(() => next.approvals.cards("pocket", 1)[0]?.state === "done");
  expect(told()).toEqual([]);
});

const opened = (database: Ledger["database"]) => new ApprovedCardStore(database);

describe("a message of the owner counts from", () => {
  type Before = { id: string; state: string; lane?: string };
  const DONE: Before = { id: "done", state: "completed" };

  test.each([
    ["itself after one that came to its end", [DONE], undefined, "new"],
    [
      "the one before it that is still going on",
      [DONE, { id: "a", state: "active" }],
      undefined,
      "a",
    ],
    [
      "the first of those that a restart cut off",
      [DONE, { id: "a", state: "cancelled" }, { id: "b", state: "failed" }],
      undefined,
      "a",
    ],
    ["itself beside other work", [{ id: "a", state: "active", lane: "work" }], undefined, "new"],
    ["the one that it sends again", [{ id: "a", state: "failed" }, DONE], "a", "a"],
  ] satisfies [string, Before[], string | undefined, string][])(
    "%s",
    (_, before, repeats, from) => {
      const { ledger } = conversation();
      const { database } = ledger;
      opened(database);
      database.run("PRAGMA foreign_keys = OFF");
      const writes = ({ id, state, lane = "chat" }: Before, sendsAgain?: string) => {
        database.run(
          `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch,
             instruction, state, lane, created_at, updated_at, queued_at)
           VALUES (?1, ?2, ?1, 1, '', ?3, ?4, '', '', iif(?3 = 'queued', '', NULL))`,
          [id, SESSION, state, lane],
        );
        noteOwnerWords(database, { sessionId: SESSION, taskId: id, lane, repeats: sendsAgain });
      };
      for (const one of before) writes(one);
      writes({ id: "new", state: "queued" }, repeats);
      expect(
        database
          .query(
            `SELECT first.task_id AS id FROM owner_words words
               JOIN owner_words first ON first.seq = words.counts_from
             WHERE words.task_id = 'new'`,
          )
          .get(),
      ).toEqual({ id: from });
    },
  );

  test("a ledger of an earlier version, which gets what it needs for that", () => {
    const { ledger } = conversation();
    const { database } = ledger;
    opened(database);
    database.run("DROP TABLE owner_words");
    database.run("ALTER TABLE approved_cards DROP COLUMN settled_by");
    noteOwnerWords(database, { sessionId: SESSION, taskId: "early", lane: "chat" });
    opened(database);
    noteOwnerWords(database, { sessionId: SESSION, taskId: "new", lane: "chat" });
    expect(database.query("SELECT task_id, counts_from FROM owner_words").all()).toEqual([
      { task_id: "new", counts_from: 1 },
    ]);
    expect(database.query("SELECT settled_by FROM approved_cards").all()).toEqual([]);
  });
});
