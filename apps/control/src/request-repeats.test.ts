/**
 * What a follow-up of Overseer's own may do again with a plugin: a real connection to a made-up
 * plugin, the real cards, and a request whose runs and additions the test counts itself.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./brain-driver-fixture.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { askToBuy } from "./purchase.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const TIERS = ["allow_low_risk", "full_access"] as const;
const PHOTO = { media: { mime_type: "text/plain", data_base64: "TWVudQ==" }, caption: "Here" };

async function request(permissionTier: (typeof TIERS)[number]) {
  const directory = mkdtempSync(join(tmpdir(), "overseer-repeats-"));
  const ledger = new Ledger(join(directory, "ledger.sqlite"));
  const messenger = await installMessenger(directory, ledger);
  ledger.plugins.upsertInstallation({ plugin: "messenger", enabled: true, permissionTier });
  const connectionEpoch = ledger.startSessionConnection("mac", "openai", "desktop");
  const approvals = new PluginApprovals(ledger);
  cleanups.push(async () => {
    approvals.close();
    await messenger.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const scope = {
    sessionId: "mac",
    connectionEpoch,
    ownerId: "desktop",
    taskId: "task-1",
    dispatchId: "ask",
    threadGeneration: 1,
    contextEpoch: 1,
  };
  const progress = { run: 0, additions: 0 };
  let cards = 0;
  let answer: "approve" | "deny" | undefined = "approve";
  let reason = "";
  let approve: ((decision: "approve" | "deny") => unknown) | undefined;
  let isOver = false;
  const bind = (asker: DaemonToolScope) =>
    approvals.bind(
      asker,
      () => !isOver,
      () => "ready",
      () => {
        const card = approvals.currentCard(asker);
        if (!card) return;
        cards += 1;
        const decision = answer;
        ({ reason } = card);
        approve = (given) =>
          approvals.respond(
            {
              ...command(asker.sessionId, asker.connectionEpoch, `answer-${cards}`),
              type: "ApprovalRespond",
              taskId: asker.taskId,
              payload: { approvalId: card.approvalId, decision: given },
            },
            asker,
            false,
          );
        if (decision) queueMicrotask(() => approve?.(decision));
      },
      { progress: () => ({ ...progress }), goesOn: () => true },
    );
  const authorize = bind(scope);
  type Asks = { from?: typeof authorize; worker?: string; changed?: string; shop?: string };
  const asksToBuy = (total = 23.4, { from = authorize, worker, ...more }: Asks = {}) =>
    askToBuy(
      from,
      {
        shop: "Paper & Twine",
        ...more,
        items: [{ name: "Blue notebook", quantity: 2 }],
        total,
        currency: "EUR",
      },
      undefined,
      worker,
    );
  return {
    /** What reached the plugin. */
    calls: messenger.calls,
    received: messenger.received,
    cards: () => cards,
    reason: () => reason,
    declines: () => void (answer = "deny"),
    approves: () => void (answer = "approve"),
    looksAway: () => void (answer = undefined),
    /** Answers the card that they had looked away from. */
    approvesNow: () => approve?.("approve"),
    sentBack: () => void (progress.run += 1),
    /** The request has ended, and the owner lets the work of a call go on in the background. */
    ends: () => void (isOver = true),
    ownerAdds: () => void (progress.additions += 1),
    /** Asks before the last click of a purchase. */
    handOver: authorize.handOver!,
    lookAfter: authorize.lookAfter!,
    asksToBuy,
    /** The same from a request in another conversation. */
    asksElsewhere() {
      const epoch = ledger.startSessionConnection("phone", "openai", "desktop");
      return asksToBuy(undefined, {
        from: bind({ ...scope, sessionId: "phone", connectionEpoch: epoch, taskId: "task-2" }),
      });
    },
    /** Runs a tool, and returns what the model is told if it did not run. */
    async use(tool: string, args: object = {}, by?: string) {
      const id = { plugin: "messenger", server: "messenger" };
      const { followUpLimit } = authorize;
      try {
        await messenger.workers.pool.callTool(id, tool, args, {
          // As a helper's own tools pass its calls on.
          authorize: by
            ? Object.assign(
                (call: Parameters<typeof authorize>[0]) => authorize({ ...call, by }),
                followUpLimit && {
                  followUpLimit: (call: Parameters<typeof followUpLimit>[0]) =>
                    followUpLimit({ ...call, by }),
                },
              )
            : authorize,
        });
      } catch (error) {
        return (error as Error).message;
      }
    },
  };
}

const NOTE = { text: "Dentist at six" };
const idOf = (answer: unknown) => JSON.stringify(answer).match(/daemon:plugin:[\w-]+/u)![0];

describe.each(TIERS)("in a follow-up under %s", (tier) => {
  test("what the owner has not asked for again is not done again", async () => {
    const at = await request(tier);
    await at.use("remember", NOTE);
    at.sentBack();
    expect(await at.use("remember", NOTE)).toContain("already made exactly this call");
    expect(at.calls).toEqual(["remember Dentist at six"]);
    expect(at.cards()).toBe(0);
  });

  test("the owner decides about a repeat once they have said something since", async () => {
    const at = await request(tier);
    await at.use("remember", NOTE);
    at.ownerAdds();
    at.sentBack();
    at.declines();
    expect(await at.use("remember", NOTE)).toContain("chose not to go ahead");
    expect(at.cards()).toBe(1);
    expect(at.reason()).toContain("The same request already did exactly this once.");
    // Their answer to the card is their latest word.
    at.sentBack();
    expect(await at.use("remember", NOTE)).toContain("already asked the owner");
    expect(at.cards()).toBe(1);
    at.ownerAdds();
    at.approves();
    expect(await at.use("remember", NOTE)).toBeUndefined();
    expect(at.cards()).toBe(2);
    expect(at.calls).toHaveLength(2);
    at.sentBack();
    expect(await at.use("remember", NOTE)).toContain("already made exactly this call");
  });

  test("one run can make the same call twice, as in any request", async () => {
    const at = await request(tier);
    at.sentBack();
    await at.use("next");
    await at.use("next");
    expect(at.calls).toEqual(["next", "next"]);
    // The plugin does not say what it does, so without full access each one has its card.
    expect(at.cards()).toBe(tier === "full_access" ? 0 : 2);
  });

  test("a call in other words runs as its tier says", async () => {
    const at = await request(tier);
    await at.use("remember", NOTE);
    at.sentBack();
    expect(await at.use("remember", { text: "Dentist appointment 18:00" })).toBeUndefined();
    expect(at.cards()).toBe(0);
  });
});

test("what the owner declined is not put on another card until they say something", async () => {
  const at = await request("allow_low_risk");
  at.declines();
  expect(await at.use("attach", PHOTO)).toContain("chose not to go ahead");
  // Within the run it is as it always was.
  await at.use("attach", PHOTO);
  expect(at.cards()).toBe(2);

  at.sentBack();
  expect(await at.use("attach", PHOTO)).toContain("already asked the owner for exactly this");
  expect(at.cards()).toBe(2);
  at.ownerAdds();
  at.approves();
  expect(await at.use("attach", PHOTO)).toBeUndefined();
  expect(at.cards()).toBe(3);
  expect(at.reason()).toContain("You declined exactly this before");
  await until(() => at.received.length === 1);
});

describe("a purchase", () => {
  test("is approved for one click, until the owner says something new", async () => {
    const at = await request("full_access");
    expect((await at.asksToBuy()).kind).toBe("approved");
    // Neither the same run nor a follow-up gets another click for it.
    for (const next of [() => {}, at.sentBack]) {
      next();
      expect(await at.asksToBuy()).toMatchObject({
        kind: "denied",
        reason: expect.stringContaining("already approved this order"),
      });
    }
    expect(at.cards()).toBe(1);

    at.ownerAdds();
    expect((await at.asksToBuy()).kind).toBe("approved");
    expect(at.cards()).toBe(2);
    expect(at.reason()).toContain("You already approved EUR 23.40 at Paper & Twine");
  });

  test("has its own card in another request, also while the first one is open", async () => {
    const at = await request("full_access");
    at.looksAway();
    void at.asksToBuy();
    expect(at.cards()).toBe(1);
    at.approves();
    expect((await at.asksElsewhere()).kind).toBe("approved");
    expect(at.cards()).toBe(2);
  });

  test("can be handed over only by whom the owner answered, and before they say something new", async () => {
    const at = await request("full_access");
    const approvalId = idOf(await at.asksToBuy());
    expect(at.handOver({ approvalId, from: "helper" })).toContain("another job's");
    at.ownerAdds();
    expect(at.handOver({ approvalId, to: "helper" })).toContain("Ask them again");
  });

  test("that they declined stays declined, until they say something new", async () => {
    const at = await request("full_access");
    at.declines();
    expect((await at.asksToBuy()).kind).toBe("denied");
    at.approves();
    expect(await at.asksToBuy()).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("chose not to go ahead"),
    });
    expect(at.cards()).toBe(1);

    at.ownerAdds();
    expect((await at.asksToBuy()).kind).toBe("approved");
    // Nothing was approved before, so the card warns of no other order.
    expect(at.reason()).not.toContain("already approved");
  });

  test("for another total is another question, also in the same run", async () => {
    const at = await request("full_access");
    at.declines();
    await at.asksToBuy(23.4);
    at.approves();
    expect((await at.asksToBuy(19)).kind).toBe("approved");
    expect(at.cards()).toBe(2);
  });
});

describe("after the request has ended, with full access", () => {
  const CLICK = { text: "Confirm" };
  const click = (at: Awaited<ReturnType<typeof request>>, by?: string) =>
    at.use("remember", CLICK, by);

  test("a call goes on as long as nothing was bought", async () => {
    const at = await request("full_access");
    at.declines();
    await at.asksToBuy();
    at.ends();
    expect(await click(at, "worker-1")).toBeUndefined();
    expect(at.calls).toHaveLength(1);
  });

  test("what could pay again needs a card once a purchase was approved", async () => {
    const at = await request("full_access");
    expect((await at.asksToBuy()).kind).toBe("approved");
    // Until the request ends, nobody can tell this click from the one that was approved.
    expect(await at.use("next", {}, "worker-1")).toBeUndefined();
    at.ends();
    // Nobody is there to answer one any more.
    expect(await at.use("next", {}, "worker-1")).toContain("approved a purchase in the same");
    expect(at.cards()).toBe(1);
    expect(at.calls).toEqual(["next"]);
    // What reads, or stays within the plugin by its own word, goes on.
    expect(await at.use("look", { text: "orders" }, "worker-1")).toBeUndefined();
    expect(await click(at, "worker-1")).toBeUndefined();
  });

  test("whoever has the approved click can still make it, until a look has begun", async () => {
    const at = await request("full_access");
    const approvalId = idOf(await at.asksToBuy());
    at.ends();
    expect(await at.use("next")).toBeUndefined();
    expect(at.lookAfter(approvalId)).toBeFunction();
    expect(await at.use("next")).toContain("approved a purchase in the same request");
    expect(at.calls).toEqual(["next"]);
  });

  test("the job that has the approval goes on after its click, to see what came of it", async () => {
    const at = await request("full_access");
    await at.asksToBuy(23.4, { worker: "worker-1" });
    at.ends();
    for (const _ of ["the click", "the list of orders"])
      expect(await at.use("next", {}, "worker-1")).toBeUndefined();
    expect(at.cards()).toBe(1);
  });
});

test("once a look has begun, another click needs a new card while the request still runs", async () => {
  const at = await request("full_access");
  const approvalId = idOf(await at.asksToBuy());
  await at.use("next");
  expect(at.lookAfter(approvalId)).toBeFunction();
  at.declines();
  for (const by of [undefined, "worker-1"])
    expect(await at.use("next", {}, by)).toContain("chose not to go ahead");
  expect(at.cards()).toBe(3);
  expect(at.reason()).toContain("You approved a purchase in the same request");
  expect(at.calls).toEqual(["next"]);
  at.approves();
  expect(await at.use("next")).toBeUndefined();
});

describe("once a look has begun, no approval from before lets anybody click", () => {
  const changed = "Delivery was added. That click was not made.";
  type At = Awaited<ReturnType<typeof request>>;
  /** Asks at the first price, and returns the ID of the approval. */
  const asks = async (at: At, total: number, more: Parameters<At["asksToBuy"]>[1] = {}) => {
    const answer = await at.asksToBuy(total, more);
    expect(answer.kind).toBe("approved");
    return idOf(answer);
  };
  function handsOver(at: At, approvalId: string, from: string | undefined, to: string) {
    const hands = at.handOver({ approvalId, to, ...(from && { from }) });
    if (typeof hands !== "function") throw new Error(hands);
    hands();
  }
  /** Whether a click of `by` goes out without another card. */
  async function clicks(at: At, by?: string) {
    const before = at.calls.filter((name) => name === "next").length;
    at.declines();
    await at.use("next", {}, by);
    at.approves();
    return at.calls.filter((name) => name === "next").length > before;
  }

  test.each([
    ["the price changed", { changed }],
    ["the price changed, which goes unsaid", {}],
    ["the shop is called something else since", { changed, shop: "paper-and-twine.example" }],
  ])("after %s", async (_, more) => {
    for (const looksAtFirst of [false, true]) {
      const at = await request("full_access");
      const first = await asks(at, 23.4);
      const second = await asks(at, 27.9, more);
      expect(at.lookAfter(looksAtFirst ? first : second)).toBeFunction();
      expect(await clicks(at)).toBe(false);
    }
  });

  test("after it was handed over and the price changed", async () => {
    const at = await request("full_access");
    const first = await asks(at, 23.4);
    handsOver(at, first, undefined, "worker-1");
    const second = await asks(at, 27.9, { worker: "worker-1", changed });
    expect(await clicks(at, "worker-1")).toBe(true);
    expect(at.lookAfter(second)).toBeFunction();
    for (const by of ["worker-1", undefined]) expect(await clicks(at, by)).toBe(false);
  });

  test("after another worker found the price changed", async () => {
    const at = await request("full_access");
    await asks(at, 23.4, { worker: "worker-1" });
    await asks(at, 12, { worker: "worker-3", shop: "Pens & Co" });
    const second = await asks(at, 27.9, { worker: "worker-2", changed });
    expect(await clicks(at, "worker-2")).toBe(true);
    expect(at.lookAfter(second)).toBeFunction();
    for (const by of ["worker-1", "worker-2"]) expect(await clicks(at, by)).toBe(false);
  });

  test("also of another order, whoever has it, used or not", async () => {
    for (const isHandedOver of [false, true])
      for (const isUsed of [false, true]) {
        const at = await request("full_access");
        const first = await asks(at, 23.4, { worker: "worker-1" });
        const other = await asks(at, 12, { worker: "worker-2", shop: "Pens & Co" });
        expect(await clicks(at, "worker-1")).toBe(true);
        if (isUsed) expect(await clicks(at, "worker-2")).toBe(true);
        if (isHandedOver) handsOver(at, other, "worker-2", "worker-3");
        expect(at.lookAfter(first)).toBeFunction();
        // What only reads, or stays within the plugin by its own word, goes on.
        expect(await at.use("look", { text: "orders" }, "worker-2")).toBeUndefined();
        expect(await at.use("remember", NOTE, "worker-2")).toBeUndefined();
        for (const by of ["worker-1", "worker-2", "worker-3", undefined])
          expect(await clicks(at, by)).toBe(false);
      }
  });

  test("also if nothing was submitted yet, which costs a card", async () => {
    const at = await request("full_access");
    const approvalId = await asks(at, 23.4, { worker: "worker-1" });
    expect(at.lookAfter(approvalId)).toContain("its click was not made");
    // Another worker did something, and nobody can tell that this was not the click.
    expect(await clicks(at, "worker-2")).toBe(true);
    expect(at.lookAfter(approvalId)).toBeFunction();
    expect(await clicks(at, "worker-1")).toBe(false);
    const cards = at.cards();
    expect(await at.use("next", {}, "worker-1")).toBeUndefined();
    expect(at.cards()).toBe(cards + 1);
  });

  test("but one that is answered after that is good for one call of its job", async () => {
    const at = await request("full_access");
    const first = await asks(at, 23.4, { worker: "worker-1" });
    expect(await clicks(at, "worker-1")).toBe(true);
    at.looksAway();
    const asked = at.asksToBuy(12, { worker: "worker-2" });
    await until(() => at.cards() === 2);
    expect(at.lookAfter(first)).toBeFunction();
    at.approvesNow();
    const second = idOf(await asked);
    expect(await clicks(at, "worker-1")).toBe(false);
    // What stays within the plugin by its own word is not that call.
    expect(await at.use("remember", NOTE, "worker-2")).toBeUndefined();
    expect(await clicks(at, "worker-2")).toBe(true);
    expect(await clicks(at, "worker-2")).toBe(false);
    // Handing it over does not make it good for another.
    handsOver(at, second, "worker-2", "worker-3");
    expect(await clicks(at, "worker-3")).toBe(false);
  });

  test("until the owner approves it anew", async () => {
    const at = await request("full_access");
    expect(at.lookAfter(await asks(at, 23.4))).toBeFunction();
    expect(await clicks(at)).toBe(false);
    at.ownerAdds();
    await asks(at, 23.4);
    expect(await clicks(at)).toBe(true);
    expect(await clicks(at)).toBe(false);
  });
});
