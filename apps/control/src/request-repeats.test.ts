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
  let approvals = new PluginApprovals(ledger);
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
        if (!decision) return;
        queueMicrotask(() =>
          approvals.respond(
            {
              ...command(asker.sessionId, asker.connectionEpoch, `answer-${cards}`),
              type: "ApprovalRespond",
              taskId: asker.taskId,
              payload: { approvalId: card.approvalId, decision },
            },
            asker,
            false,
          ),
        );
      },
      { progress: () => ({ ...progress }) },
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
    sentBack: () => void (progress.run += 1),
    /** The request has ended. */
    ends: () => void (isOver = true),
    ownerAdds: () => void (progress.additions += 1),
    /** Asks before the last click of a purchase. */
    handOver: authorize.handOver!,
    asksToBuy,
    /** The same from a request in another conversation. */
    asksElsewhere() {
      const epoch = ledger.startSessionConnection("phone", "openai", "desktop");
      return asksToBuy(undefined, {
        from: bind({ ...scope, sessionId: "phone", connectionEpoch: epoch, taskId: "task-2" }),
      });
    },
    /** The same request as a new daemon on the same ledger has it. */
    afterRestart() {
      approvals.close();
      approvals = new PluginApprovals(ledger);
      return bind(scope);
    },
    /** Runs a tool, and returns what the model is told if it did not run. */
    async use(tool: string, args: object = {}) {
      const id = { plugin: "messenger", server: "messenger" };
      try {
        await messenger.workers.pool.callTool(id, tool, args, { authorize });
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

describe("an approval of a purchase that the owner has answered a later question after", () => {
  const changed = "Delivery was added. That click was not made.";
  type At = Awaited<ReturnType<typeof request>>;
  /** Asks at the first price, and returns how that approval can be handed over. */
  async function approved(at: At, worker?: string) {
    const answer = await at.asksToBuy(12, { worker });
    expect(answer.kind).toBe("approved");
    const approvalId = idOf(answer);
    return () => at.handOver({ approvalId, to: "another", ...(worker && { from: worker }) });
  }
  /** A new card comes up for whoever asks at the first price again. */
  async function needsCard(at: At, worker?: string) {
    const before = at.cards();
    at.approves();
    expect((await at.asksToBuy(12, { worker })).kind).toBe("approved");
    expect(at.cards()).toBe(before + 1);
  }

  describe.each(TIERS)("under %s", (tier) => {
    test.each([[undefined], ["worker-1"]])("no longer holds after a no, for %p", async (worker) => {
      const at = await request(tier);
      const hands = await approved(at, worker);
      at.declines();
      expect(await at.asksToBuy(14, { worker, changed })).toMatchObject({
        kind: "denied",
        reason: expect.stringMatching(/chose not to go ahead.*No approval of a purchase from/u),
      });
      expect(hands()).toContain("no longer holds");
      await needsCard(at, worker);
    });

    test("is not said to be another job's, or good for whoever got it", async () => {
      for (const isHandedOver of [false, true]) {
        const at = await request(tier);
        const approvalId = idOf(await at.asksToBuy(12, { worker: "worker-1" }));
        if (isHandedOver)
          (at.handOver({ approvalId, from: "worker-1", to: "another" }) as () => void)();
        at.declines();
        await at.asksToBuy(14, { worker: "worker-2", changed });
        for (const from of [undefined, "worker-1", "another"])
          expect(at.handOver({ approvalId, to: "worker-3", ...(from && { from }) })).toContain(
            "no longer holds for any job",
          );
      }
    });

    test("leaves open what came of a click that was made with it", async () => {
      const at = await request(tier);
      await approved(at);
      await at.use("next");
      const answers = [];
      for (const [total, more] of [[14, { changed }], [12], [12]] as const) {
        at.declines();
        answers.push(await at.asksToBuy(total, more));
      }
      // The last one gets no answer at all.
      at.looksAway();
      const asked = at.asksToBuy(20);
      at.ends();
      answers.push(await asked);
      for (const answer of answers) {
        expect(answer).toMatchObject({
          kind: "denied",
          reason: expect.stringMatching(/that order may have gone through.*Buying again needs/u),
        });
        expect(JSON.stringify(answer)).not.toContain("was not bought");
      }
    });

    test("leaves the click itself to the usual cards of the plugin", async () => {
      const at = await request(tier);
      await approved(at);
      at.declines();
      await at.asksToBuy(14, { changed });
      await at.use("next");
      expect(at.cards()).toBe(tier === "full_access" ? 2 : 3);
      expect(at.calls).toEqual(tier === "full_access" ? ["next"] : []);
    });
  });

  test("no longer holds after a yes to what has changed", async () => {
    const at = await request("full_access");
    const hands = await approved(at);
    expect(await at.asksToBuy(14, { changed })).toMatchObject({ kind: "approved" });
    expect(hands()).toContain("no longer holds");
    await needsCard(at);
  });

  test("no longer holds for a job that it was handed to, whoever asked the later question", async () => {
    for (const isTakenUp of [false, true]) {
      const at = await request("full_access");
      const hands = await approved(at);
      (hands() as () => void)();
      if (isTakenUp) await at.asksToBuy(12, { worker: "another" });
      expect(at.cards()).toBe(1);
      at.declines();
      await at.asksToBuy(14, { worker: "worker-1", changed });
      await needsCard(at, "another");
    }
  });

  test("cannot be passed on by a handing over that had begun before the answer", async () => {
    const at = await request("full_access");
    const goes = (await approved(at))() as () => void;
    at.declines();
    await at.asksToBuy(14, { changed });
    goes();
    await needsCard(at, "another");
  });

  test("no longer holds after a no to another order either", async () => {
    const at = await request("full_access");
    await approved(at);
    at.declines();
    await at.asksToBuy(30, { shop: "Pens & Co" });
    await needsCard(at);
  });

  test("holds after a yes to a second order, and while a question is open", async () => {
    const at = await request("full_access");
    const hands = await approved(at);
    expect((await at.asksToBuy(30, { shop: "Pens & Co" })).kind).toBe("approved");
    at.looksAway();
    void at.asksToBuy(14, { changed });
    expect(at.cards()).toBe(3);
    expect(await at.asksToBuy(12)).toMatchObject({
      reason: expect.stringContaining("still stands"),
    });
    expect(hands()).toBeFunction();
  });

  test("is not brought back by a restart", async () => {
    const at = await request("full_access");
    const approvalId = idOf(await at.asksToBuy(12));
    at.declines();
    await at.asksToBuy(14, { changed });
    const after = at.afterRestart();
    expect(after.handOver!({ approvalId, to: "another" })).toContain("no approval of a purchase");
    at.approves();
    expect((await at.asksToBuy(12, { from: after })).kind).toBe("approved");
    expect(at.cards()).toBe(3);
  });
});
