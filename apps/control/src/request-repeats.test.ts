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
  let answer: "approve" | "deny" = "approve";
  let reason = "";
  const authorize = approvals.bind(
    scope,
    () => true,
    () => "ready",
    () => {
      const card = approvals.currentCard(scope);
      if (!card) return;
      cards += 1;
      ({ reason } = card);
      queueMicrotask(() =>
        approvals.respond(
          {
            ...command("mac", connectionEpoch, `answer-${cards}`),
            type: "ApprovalRespond",
            taskId: "task-1",
            payload: { approvalId: card.approvalId, decision: answer },
          },
          scope,
          false,
        ),
      );
    },
    { progress: () => ({ ...progress }) },
  );
  return {
    /** What reached the plugin. */
    calls: messenger.calls,
    received: messenger.received,
    cards: () => cards,
    reason: () => reason,
    declines: () => void (answer = "deny"),
    approves: () => void (answer = "approve"),
    sentBack: () => void (progress.run += 1),
    ownerAdds: () => void (progress.additions += 1),
    /** Runs a tool, and returns what the model is told if it did not run. */
    /** Asks before the last click of a purchase. */
    asksToBuy: (total = 23.4) =>
      askToBuy(
        authorize,
        {
          shop: "Paper & Twine",
          items: [{ name: "Blue notebook", quantity: 2 }],
          total,
          currency: "EUR",
        },
        undefined,
      ),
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
        reason: expect.stringContaining("already approved exactly this"),
      });
    }
    expect(at.cards()).toBe(1);

    at.ownerAdds();
    expect((await at.asksToBuy()).kind).toBe("approved");
    expect(at.cards()).toBe(2);
    expect(at.reason()).toContain("You already approved EUR 23.40 at Paper & Twine");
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
