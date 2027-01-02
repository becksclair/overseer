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
import { doneBefore } from "./card-reasons.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { askToBuy } from "./purchase.ts";
import type { RequestProgress } from "./request-progress.ts";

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
  const progress: RequestProgress = { run: 0, additions: 0 };
  let cards = 0;
  let answer: "approve" | "deny" | undefined = "approve";
  /** The exact reason, and what the owner reads. */
  let [reason, shown] = ["", ""];
  let approve: ((decision: "approve" | "deny") => unknown) | undefined;
  let isOver = false;
  let isOwnerThere = false;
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
        reason = approvals.exactReason(card) ?? "";
        shown = card.reason;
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
      { progress: () => ({ ...progress }), goesOn: () => true, ownerStays: () => isOwnerThere },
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
    authorize,
    /** What reached the plugin. */
    calls: messenger.calls,
    loseAnswers: messenger.loseAnswers,
    received: messenger.received,
    cards: () => cards,
    reason: () => reason,
    shown: () => shown,
    declines: () => void (answer = "deny"),
    approves: () => void (answer = "approve"),
    looksAway: () => void (answer = undefined),
    /** Answers the card that they had looked away from. */
    approvesNow: () => approve?.("approve"),
    sentBack: () => void (progress.run += 1),
    /** The request has ended, and the owner lets the work of a call go on in the background. */
    ends: () => void (isOver = true),
    /** The same, and the owner can still answer cards. */
    endsAndOwnerStays: () => void ([isOver, isOwnerThere] = [true, true]),
    ownerAdds: () => void (progress.additions += 1),
    /** Asks before the last click of a purchase. */
    handOver: authorize.handOver!,
    /** A look begins, or why it does not. Gives back how it is undone. */
    lookAfter(approvalId: string) {
      const look = authorize.lookAfter!(approvalId, ["browser"]);
      return typeof look === "string" ? look : look.begin();
    },
    /** A second start only adds to the look that runs. */
    joinsLook(approvalId: string) {
      const look = authorize.lookAfter!(approvalId, ["browser"]);
      if (typeof look !== "string") look.joins();
    },
    installBrowser: messenger.installBrowser,
    installLists: messenger.installLists,
    turnEnds: (worker: string, isClear: boolean) => authorize.turnEnded!({ worker, isClear }),
    /** A call that was allowed and then never reached the plugin. */
    comesToNothing: (by: string, outcome = Promise.resolve<"not_run">("not_run")) =>
      authorize({
        plugin: "messenger",
        server: "messenger",
        tool: { name: "next", inputSchema: {} },
        arguments: {},
        permissionTier: "full_access",
        decision: "allow",
        by,
        outcome,
      }),
    /** Overseer has sent the request back by itself after a reply. */
    goesOnAlone: () => void Object.assign(progress, { run: progress.run + 1, isOwnerSilent: true }),
    /** What the start of a look asks first, and all that one asks that joins another. */
    mayLook: (approvalId: string) =>
      typeof authorize.lookAfter!(approvalId, ["browser"]) === "function",
    asksToBuy,
    /** The same from a request in another conversation. */
    asksElsewhere() {
      const epoch = ledger.startSessionConnection("phone", "openai", "desktop");
      const elsewhere = { sessionId: "phone", taskId: "task-2", dispatchId: "ask-2" };
      return asksToBuy(undefined, {
        from: bind({ ...scope, ...elsewhere, connectionEpoch: epoch }),
      });
    },
    /** The same request as a new daemon on the same ledger has it. */
    afterRestart() {
      approvals.close();
      approvals = new PluginApprovals(ledger);
      return bind(scope);
    },
    /** Runs a tool, and returns what the model is told if it did not run. */
    async use(tool: string, args: object = {}, by?: string, plugin = "messenger") {
      const id = { plugin, server: plugin };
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

test("with full access, a follow-up uses the tool again without a card, but asks about a repeat", async () => {
  const at = await request("full_access");
  await at.use("add_entry", NOTE);
  expect(at.cards()).toBe(0);
  at.sentBack();
  await at.use("add_entry", { text: "Choir at one" });
  expect(at.cards()).toBe(0);

  // Of the very same call the card says that it was made before.
  at.ownerAdds();
  at.sentBack();
  await at.use("add_entry", NOTE);
  expect(at.cards()).toBe(1);
  expect(at.shown()).toBe(
    `Kate is ready to use "add_entry" in "messenger". It needs your OK this time. ${doneBefore.en}`,
  );
});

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

describe("with full access, after a message whose answer got lost", () => {
  const SIX = { text: "Dentist at six.", proof: "v1" };
  /** The same message, as a later run writes it. */
  const AGAIN = { text: "Dentist at six!", proof: "v2" };
  async function lost() {
    const at = await request("full_access");
    at.loseAnswers();
    expect(await at.use("send_message", SIX)).toContain("may or may not have been sent");
    at.loseAnswers("");
    at.sentBack();
    return at;
  }
  const sends = (at: Awaited<ReturnType<typeof lost>>) =>
    at.calls.filter((call) => call.startsWith("send_message"));

  test.each([
    ["with another punctuation", AGAIN],
    ["as it was", SIX],
  ])("a later run looks whether it arrived before it sends it %s", async (_, message) => {
    const at = await lost();
    const told = await at.use("send_message", message);
    expect(told).toContain("Dentist at six.");
    expect(told).toContain("first look in the app");
    expect(sends(at)).toHaveLength(1);

    // She has seen that it is not there.
    await at.use("look", { text: "sent" });
    expect(await at.use("send_message", message)).toBeUndefined();
    expect(sends(at)).toHaveLength(2);
    expect(at.cards()).toBe(0);
    // That one was answered, so nothing is open any more.
    at.sentBack();
    expect(await at.use("send_message", message)).toContain("already made exactly this call");
  });

  test("the owner decides if nobody has looked", async () => {
    const at = await lost();
    await at.use("send_message", AGAIN);
    at.declines();
    expect(await at.use("send_message", AGAIN)).toContain("chose not to go ahead");
    expect(at.cards()).toBe(1);
    expect(at.reason()).toContain("This message may already have been sent to this person.");
    expect(sends(at)).toHaveLength(1);
  });

  test("an error of the plugin is read once more before the message goes again", async () => {
    const at = await request("full_access");
    // It arrived, and then the plugin gave up waiting.
    const late = { text: "Late dentist at six", proof: "v1" };
    expect(await at.use("send_message", late)).toBeUndefined();
    at.sentBack();
    const told = await at.use("send_message", late);
    expect(told).toContain("Timed out while waiting");
    expect(told).toContain("first look in the app");
    expect(sends(at)).toHaveLength(1);

    // One that says that nothing went out needs no look, and no card, to be put right.
    const refused = await request("full_access");
    await refused.use("send_message", { text: "Refused at six", proof: "v1" });
    refused.sentBack();
    const corrected = { text: "Dentist at six", proof: "v1" };
    expect(await refused.use("send_message", corrected)).toContain("No such chat");
    expect(await refused.use("send_message", corrected)).toBeUndefined();
    expect(refused.cards()).toBe(0);
    expect(sends(refused)).toHaveLength(2);
  });

  test("anything else goes on as before", async () => {
    const at = await lost();
    expect(await at.use("add_entry", NOTE)).toBeUndefined();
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
  expect(at.reason()).toContain("This step could pay for it again.");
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
    expect(at.handOver({ approvalId: second, from: "worker-2", to: "worker-3" })).toContain(
      "no longer holds",
    );
  });

  test("and of those answered after that, only the last one counts, if it was a yes", async () => {
    const other = { shop: "Pens & Co" };
    for (const isHandedOver of [false, true])
      for (const isApproved of [false, true]) {
        const at = await request("full_access");
        expect(at.lookAfter(await asks(at, 23.4))).toBeFunction();
        const second = await asks(at, 12, { ...other, worker: "worker-1" });
        const buyer = isHandedOver ? "worker-2" : "worker-1";
        if (isHandedOver) handsOver(at, second, "worker-1", buyer);
        if (!isApproved) at.declines();
        // A yes counts for the job that asked, also to a question that does not say what changed.
        const last = isApproved ? "worker-3" : buyer;
        const answer = await at.asksToBuy(14, { ...other, worker: last });
        expect(answer.kind).toBe(isApproved ? "approved" : "denied");
        for (const by of ["worker-1", "worker-2"]) expect(await clicks(at, by)).toBe(false);
        expect(await clicks(at, "worker-3")).toBe(isApproved);
        expect(await clicks(at, "worker-3")).toBe(false);
      }
  });

  test("and the question about a purchase says the same as the gate", async () => {
    const at = await request("full_access");
    expect(at.lookAfter(await asks(at, 23.4))).toBeFunction();
    for (const _ of ["closed by the look", "used up since"]) {
      const cards = at.cards();
      // It is not told that the approval stands, but gets a card, which warns of the first order.
      await asks(at, 23.4);
      expect(at.cards()).toBe(cards + 1);
      expect(at.reason()).toContain("You already approved EUR 23.40 at Paper & Twine");
      // As long as it can still be used, it stands for that one click in both.
      expect(await at.asksToBuy(23.4)).toMatchObject({
        reason: expect.stringContaining("still stands"),
      });
      expect(at.cards()).toBe(cards + 1);
      expect(await clicks(at)).toBe(true);
      expect(await clicks(at)).toBe(false);
    }
  });

  test("unless its start came to nothing, which leaves everything as it was", async () => {
    const at = await request("full_access");
    const first = await asks(at, 23.4, { worker: "worker-1" });
    await asks(at, 12, { worker: "worker-2", shop: "Pens & Co" });
    expect(await clicks(at, "worker-1")).toBe(true);
    const undo = at.lookAfter(first) as () => void;
    // It may still begin, so nothing goes out until that is known.
    expect(await clicks(at, "worker-2")).toBe(false);
    undo();
    expect(await clicks(at, "worker-2")).toBe(true);
    // What an earlier look closed stays closed.
    expect(at.lookAfter(first)).toBeFunction();
    (at.lookAfter(first) as () => void)();
    for (const by of ["worker-1", "worker-2"]) expect(await clicks(at, by)).toBe(false);
  });

  test("while an approval given since then outlives a start that only joins that look", async () => {
    const at = await request("full_access");
    const first = await asks(at, 23.4, { worker: "worker-1" });
    expect(await clicks(at, "worker-1")).toBe(true);
    expect(at.lookAfter(first)).toBeFunction();
    await asks(at, 12, { worker: "worker-2", shop: "Pens & Co" });
    expect(at.mayLook(first)).toBe(true);
    expect(await clicks(at, "worker-1")).toBe(false);
    expect(await clicks(at, "worker-2")).toBe(true);
    expect(await clicks(at, "worker-2")).toBe(false);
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

describe("once the job with the approval has ended its turn after a possible click", () => {
  type At = Awaited<ReturnType<typeof request>>;
  const NAMED = "2 × Blue notebook for EUR 23.40 at Paper & Twine";
  const ONE_CARD = "for the rest of this request without asking at each step";
  /** Whether a step of `by` goes out, and how many cards that took. */
  async function step(at: At, by?: string, plugin?: string, tool = "next", args = {}) {
    const [cards, calls] = [at.cards(), at.calls.length];
    await at.use(tool, args, by, plugin);
    return [at.calls.length > calls ? "went" : "stayed", at.cards() - cards];
  }
  async function buys(at: At, worker: string, isClear?: boolean, more: { shop?: string } = {}) {
    const answer = await at.asksToBuy(23.4, { worker, ...more });
    expect(answer.kind).toBe("approved");
    expect(await step(at, worker)).toEqual(["went", 0]);
    if (isClear !== undefined) at.turnEnds(worker, isClear);
    return idOf(answer);
  }

  /** Two steps of the same job. The owner approves whatever comes up. */
  async function goesOn(at: At, by: string, plugin?: string, tool = "next", args = {}) {
    expect(await step(at, by, plugin, tool, args)).toEqual(["went", 1]);
    const isPromised = at.reason().includes(ONE_CARD);
    expect(await step(at, by, plugin, tool, args)).toEqual(["went", isPromised ? 0 : 1]);
    return isPromised;
  }

  test("no other job can click again without a card if the outcome is open", async () => {
    for (const by of ["buyer", "other", undefined]) {
      const at = await request("full_access");
      const approvalId = await buys(at, "buyer", false);
      at.declines();
      expect(await step(at, by)).toEqual(["stayed", 1]);
      expect(at.reason()).toContain(NAMED);
      expect(at.reason()).toContain("its outcome is not known");
      expect(at.reason()).toContain("This step could pay for it again.");
      expect(at.handOver({ approvalId, from: "buyer", to: "other" })).toContain("no longer holds");
      // A no lets nothing through after it.
      expect(await step(at, by)).toEqual(["stayed", 1]);
    }
  });

  test("nothing changes if its result settles the job", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", true);
    for (const by of ["buyer", "other", undefined]) expect(await step(at, by)).toEqual(["went", 0]);
    // What it does later says nothing more about the purchase.
    at.turnEnds("buyer", false);
    expect(await step(at, "other")).toEqual(["went", 0]);
  });

  test("nothing changes while that turn still runs, or once another job has ended its own", async () => {
    const at = await request("full_access");
    await buys(at, "buyer");
    at.turnEnds("other", false);
    for (const by of ["buyer", "other", undefined]) expect(await step(at, by)).toEqual(["went", 0]);
  });

  test("one yes covers the rest of that job with that plugin, and nothing else", async () => {
    const at = await request("full_access");
    await at.installBrowser();
    await at.asksToBuy(23.4, { worker: "buyer" });
    for (const plugin of ["messenger", "browser"]) await step(at, "buyer", plugin);
    at.turnEnds("buyer", false);
    expect(await step(at, "other")).toEqual(["went", 1]);
    expect(at.reason()).toContain(`the same job goes on with "messenger" ${ONE_CARD}`);
    for (const tool of ["next", "click", "post"])
      expect(await step(at, "other", undefined, tool, NOTE)).toEqual(["went", 0]);
    at.sentBack();
    expect(await step(at, "other", undefined, "click", { text: "Continue" })).toEqual(["went", 0]);
    at.declines();
    expect(await step(at, "other", "browser", "click", { text: "Pay" })).toEqual(["stayed", 1]);
    expect(await step(at, "third", undefined, "click", { text: "Pay" })).toEqual(["stayed", 1]);
  });

  test("the same order is still not asked about twice", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", false);
    for (const worker of ["buyer", "other"])
      expect(await at.asksToBuy(23.4, { worker })).toMatchObject({
        kind: "denied",
        reason: expect.stringMatching(/the order may have gone through/iu),
      });
    expect(at.cards()).toBe(1);
  });

  test("a yes covers no purchase that its card did not name", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", false);
    expect(await step(at, "other")).toEqual(["went", 1]);
    await buys(at, "second buyer", false, { shop: "Pens & Co" });
    at.declines();
    expect(await step(at, "other")).toEqual(["stayed", 1]);
    expect(at.reason()).toContain("EUR 23.40 at Pens & Co");
    expect(at.reason()).not.toContain("Paper & Twine");
    expect(await step(at, "third")).toEqual(["stayed", 1]);
    expect(at.reason()).toContain(`${NAMED}; 2 × Blue notebook for EUR 23.40 at Pens & Co`);
  });

  test("another plugin goes on, as the click was not made with it", async () => {
    const at = await request("full_access");
    await at.installBrowser();
    await buys(at, "buyer", false);
    expect(await step(at, "other", "browser")).toEqual(["went", 0]);
  });

  test("another plugin that the buyer uses in a later turn goes on as well", async () => {
    const at = await request("full_access");
    await at.installBrowser();
    await buys(at, "buyer", false);
    expect(await step(at, "buyer", "browser")).toEqual(["went", 0]);
    at.turnEnds("buyer", false);
    at.declines();
    expect(await step(at, "other", "browser")).toEqual(["went", 0]);
    expect(await step(at, "other")).toEqual(["stayed", 1]);
  });

  /** What each job is told of the approval, and whether it can be handed over, are one answer. */
  const STANDS = /still stands|can hand the approval over|you get that approval/u;
  test("the question about the purchase says what became of the approval", async () => {
    for (const isClear of [true, false]) {
      const at = await request("full_access");
      const approvalId = await buys(at, "buyer", isClear);
      const hands = at.handOver({ approvalId, from: "buyer", to: "other" });
      if (isClear) expect(hands).toBeFunction();
      else expect(hands).toContain("is used up");
      for (const worker of ["buyer", "other", undefined])
        for (const changed of [undefined, "Nothing, I think."]) {
          const answer = await at.asksToBuy(23.4, { worker, ...(changed && { changed }) });
          expect(answer.kind).toBe("denied");
          expect(JSON.stringify(answer)).toMatch(/may have gone through/u);
          if (isClear) expect(JSON.stringify(answer)).toMatch(STANDS);
          else {
            expect(JSON.stringify(answer)).toContain("is used up");
            expect(JSON.stringify(answer)).not.toMatch(STANDS);
          }
        }
      expect(at.cards()).toBe(1);
    }
  });

  test("whoever got the click and used it without asking first does not get it again", async () => {
    const at = await request("full_access");
    const approvalId = idOf(await at.asksToBuy());
    (at.handOver({ approvalId, to: "buyer" }) as () => void)();
    expect(await step(at, "buyer")).toEqual(["went", 0]);
    at.turnEnds("buyer", false);
    for (const worker of ["buyer", undefined]) {
      const answer = await at.asksToBuy(23.4, { worker });
      expect(answer).toMatchObject({
        kind: "denied",
        reason: expect.stringContaining("is used up"),
      });
      expect(at.handOver({ approvalId, to: "third", ...(worker && { from: worker }) })).toContain(
        "is used up",
      );
    }
    at.declines();
    expect(await step(at, "buyer")).toEqual(["stayed", 1]);
    // There is something to look after, although it never asked.
    expect(at.mayLook(approvalId)).toBeTrue();
  });

  test.each([
    ["look", NOTE],
    ["remember", NOTE],
    ["browser_scroll", { tab_id: "1", delta_y: 400 }],
    ["browser_navigate", { tab_id: "1", url: "http://127.0.0.1:1/orders" }],
  ])("%s has no card, and is not taken for the click", async (tool, args) => {
    for (const isClear of [true, false]) {
      const at = await request("full_access");
      await at.asksToBuy(23.4, { worker: "buyer" });
      await at.use(tool, args, "buyer");
      await at.comesToNothing("buyer");
      at.turnEnds("buyer", isClear);
      expect(await step(at, "other")).toEqual(["went", 0]);
      // The click is still to be made, and its approval stands.
      expect(await step(at, "buyer")).toEqual(["went", 0]);
      at.turnEnds("buyer", false);
      at.declines();
      expect((await step(at, "other", undefined, tool, args))[1]).toBe(0);
      expect(await step(at, "other")).toEqual(["stayed", 1]);
    }
  });

  test("a call that does more than scroll or open an address has a card", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", false);
    at.declines();
    const scroll = { tab_id: "1", delta_y: 400, script: "pay()" };
    expect(await step(at, "other", undefined, "browser_scroll", scroll)).toEqual(["stayed", 1]);
    const opens = { tab_id: "1", url: "http://127.0.0.1:1/orders", timeout: 5 };
    expect(await step(at, "other", undefined, "browser_navigate", opens)).toEqual(["stayed", 1]);
  });

  test("a purchase that was handed over counts for the job that got it", async () => {
    for (const isClear of [true, false]) {
      const at = await request("full_access");
      const approvalId = idOf(await at.asksToBuy(23.4, { worker: "first" }));
      // By handing it over it says that this was not the click, whatever it had filed before.
      await step(at, "first");
      if (!isClear) at.turnEnds("first", true);
      (at.handOver({ approvalId, from: "first", to: "buyer" }) as () => void)();
      at.turnEnds("first", false);
      expect(await step(at, "other")).toEqual(["went", 0]);
      // It has done nothing yet.
      at.turnEnds("buyer", false);
      expect(await step(at, "other")).toEqual(["went", 0]);
      expect((await at.asksToBuy(23.4, { worker: "buyer" })).kind).toBe("approved");
      expect(at.cards()).toBe(1);
      await step(at, "buyer");
      at.turnEnds("buyer", isClear);
      at.declines();
      expect(await step(at, "other")).toEqual(isClear ? ["went", 0] : ["stayed", 1]);
    }
  });

  test("the approval of another purchase lets its own job click", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", false);
    await buys(at, "second buyer", undefined, { shop: "Pens & Co" });
    at.declines();
    expect(await step(at, "third")).toEqual(["stayed", 1]);
  });

  test("a purchase that is settled lets its job click for no other", async () => {
    const at = await request("full_access");
    await buys(at, "buyer", true);
    await buys(at, "second buyer", false, { shop: "Pens & Co" });
    at.declines();
    expect(await step(at, "buyer")).toEqual(["stayed", 1]);
    expect(at.reason()).toContain("EUR 23.40 at Pens & Co");
  });

  test("a no to a later question does not take the open one off the record", async () => {
    const at = await request("full_access");
    await buys(at, "buyer");
    at.declines();
    expect((await at.asksToBuy(12, { worker: "buyer", shop: "Pens & Co" })).kind).toBe("denied");
    at.turnEnds("buyer", false);
    expect(await step(at, "other")).toEqual(["stayed", 1]);
    expect(at.reason()).toContain(NAMED);
  });

  test("a yes also holds after a look has begun, and ends with the request", async () => {
    const at = await request("full_access");
    await at.installBrowser();
    expect(at.lookAfter(await buys(at, "buyer", false))).toBeFunction();
    expect(await step(at, "other")).toEqual(["went", 1]);
    expect(at.reason()).toContain(NAMED);
    expect(await step(at, "other")).toEqual(["went", 0]);
    // From a look on every other browser counts too, and each has its own card.
    expect(await step(at, "other", "browser")).toEqual(["went", 1]);
    expect(at.reason()).toContain(`the same job goes on with "browser" ${ONE_CARD}`);
    expect(await step(at, "other", "browser")).toEqual(["went", 0]);
    at.ends();
    expect(await step(at, "other")).toEqual(["stayed", 0]);
  });

  // "Buy the notebooks and add them to my expenses." The shop's page hangs after the click.
  test("what has nothing to do with the shop goes on, also during a look and after the request", async () => {
    const at = await request("full_access");
    await at.installLists();
    const adds = (text: string) => step(at, "other", "lists", "add_row", { text });
    const approvalId = await buys(at, "buyer", false);
    expect(await adds("Notebooks")).toEqual(["went", 0]);
    expect(at.lookAfter(approvalId)).toBeFunction();
    expect(await adds("Pens")).toEqual(["went", 0]);
    at.declines();
    expect(await step(at, "other")).toEqual(["stayed", 1]);
    at.ends();
    expect(await adds("Ink")).toEqual(["went", 0]);
    expect(await step(at, "other")).toEqual(["stayed", 0]);
  });

  test("no yes covers more than its step if a card comes up at each step anyway", async () => {
    const at = await request("allow_low_risk");
    await at.asksToBuy(23.4, { worker: "buyer" });
    await at.use("next", {}, "buyer");
    at.turnEnds("buyer", false);
    for (const text of ["one", "two"]) {
      expect(await step(at, "other", undefined, "click", { text })).toEqual(["went", 1]);
      expect(at.reason()).toContain(NAMED);
      expect(at.reason()).not.toContain(ONE_CARD);
    }
  });

  test("a yes lets the job go on in a follow-up of her own too", async () => {
    const at = await request("full_access");
    await at.asksToBuy(23.4, { worker: "buyer" });
    await at.use("next", {}, "buyer");
    at.turnEnds("buyer", false);
    at.goesOnAlone();
    expect(await step(at, "other", undefined, "click", { text: "one" })).toEqual(["went", 1]);
    expect(at.reason()).toContain(ONE_CARD);
    expect(await step(at, "other", undefined, "click", { text: "two" })).toEqual(["went", 0]);
  });

  describe("a card promises what its yes gives", () => {
    test("once the request has ended and the owner can still answer", async () => {
      const at = await request("full_access");
      await buys(at, "buyer", false);
      at.endsAndOwnerStays();
      expect(await goesOn(at, "other")).toBeFalse();
      expect(at.reason()).toContain(NAMED);
    });

    test("for a tool that has no card of its own in a plugin that has cards", async () => {
      const at = await request("allow_low_risk");
      await at.asksToBuy(23.4, { worker: "buyer" });
      await at.use("next", {}, "buyer");
      at.turnEnds("buyer", false);
      expect(await goesOn(at, "other", undefined, "post", NOTE)).toBeFalse();
      expect(at.reason()).toContain(NAMED);
    });

    test("during a look at one purchase, if another one was settled", async () => {
      const at = await request("full_access");
      await buys(at, "buyer", true);
      const approvalId = await buys(at, "second buyer", false, { shop: "Pens & Co" });
      expect(at.lookAfter(approvalId)).toBeFunction();
      expect(await goesOn(at, "other")).toBeTrue();
      expect(at.reason()).toContain("EUR 23.40 at Pens & Co");
      expect(at.reason()).not.toContain("Paper & Twine");
      // The settled one is no reason to ask by itself, and no reason to let another job through.
      at.declines();
      expect(await step(at, "third")).toEqual(["stayed", 1]);
    });

    test("during a look at one purchase, if another one is open in another plugin", async () => {
      const at = await request("full_access");
      await at.installBrowser();
      await at.asksToBuy(23.4, { worker: "buyer" });
      await step(at, "buyer", "browser");
      at.turnEnds("buyer", false);
      const approvalId = await buys(at, "second buyer", false, { shop: "Pens & Co" });
      expect(at.lookAfter(approvalId)).toBeFunction();
      expect(await goesOn(at, "other")).toBeTrue();
      expect(at.reason()).toContain(`${NAMED}; 2 × Blue notebook for EUR 23.40 at Pens & Co`);
    });

    test("during a look at a purchase that its job had called settled", async () => {
      const at = await request("full_access");
      const undo = at.lookAfter(await buys(at, "buyer", true)) as () => void;
      expect(await goesOn(at, "other")).toBeTrue();
      expect(at.reason()).toContain(NAMED);
      at.declines();
      expect(await step(at, "third")).toEqual(["stayed", 1]);
      const list = { tab_id: "1", url: "http://127.0.0.1:1/orders" };
      expect(await step(at, "third", undefined, "browser_navigate", list)).toEqual(["stayed", 1]);
      undo();
      expect(await step(at, "third")).toEqual(["went", 0]);
    });

    test.each([
      ["a second look", "lookAfter"],
      ["the look that runs", "joinsLook"],
    ] as const)("once %s is at the settled one as well", async (_, looks) => {
      const at = await request("full_access");
      const settled = await buys(at, "buyer", true);
      at.lookAfter(await buys(at, "second buyer", false, { shop: "Pens & Co" }));
      expect(await goesOn(at, "other")).toBeTrue();
      at[looks](settled);
      expect(await goesOn(at, "other")).toBeTrue();
      expect(at.reason()).toContain(NAMED);
      expect(at.reason()).not.toContain("Pens & Co");
    });

    test.each([true, false])(
      "once the look that runs is at one approved since then as well, settled: %p",
      async (isClear) => {
        const at = await request("full_access");
        at.lookAfter(await buys(at, "buyer", false));
        expect(await goesOn(at, "other")).toBeTrue();
        at.joinsLook(await buys(at, "second buyer", isClear, { shop: "Pens & Co" }));
        expect(await goesOn(at, "other")).toBeTrue();
        expect(at.reason()).toContain("EUR 23.40 at Pens & Co");
        expect(at.reason()).not.toContain("Paper & Twine");
      },
    );

    test("after the start of a second look came to nothing", async () => {
      const at = await request("full_access");
      const settled = await buys(at, "buyer", true);
      at.lookAfter(await buys(at, "second buyer", false, { shop: "Pens & Co" }));
      expect(await goesOn(at, "other")).toBeTrue();
      const undo = at.lookAfter(settled) as () => void;
      undo();
      expect(await step(at, "other")).toEqual(["went", 0]);
      at.declines();
      expect(await step(at, "third")).toEqual(["stayed", 1]);
    });

    test("during a look, if nobody can tell what became of an approval that she kept", async () => {
      const at = await request("full_access");
      await at.asksToBuy(12, { shop: "Pens & Co" });
      expect(at.lookAfter(await buys(at, "buyer", false))).toBeFunction();
      expect(await goesOn(at, "other")).toBeFalse();
    });
  });

  test("a call that never reached the plugin was no click, also if that is known only later", async () => {
    for (const isClear of [true, false]) {
      const at = await request("full_access");
      const approvalId = idOf(await at.asksToBuy(23.4, { worker: "buyer" }));
      const outcome = Promise.withResolvers<"not_run">();
      await at.comesToNothing("buyer", outcome.promise);
      at.turnEnds("buyer", isClear);
      outcome.resolve("not_run");
      await outcome.promise;
      expect(at.mayLook(approvalId)).toBeFalse();
      expect(await step(at, "other")).toEqual(["went", 0]);
      const again = await at.asksToBuy(23.4, { worker: "buyer" });
      expect(again).toMatchObject({ reason: expect.stringContaining("still stands") });
      expect(at.handOver({ approvalId, from: "buyer", isClear: false })).toBeFunction();
      // The click is still to be made, and counts once it is.
      expect(await step(at, "buyer")).toEqual(["went", 0]);
      at.turnEnds("buyer", false);
      at.declines();
      expect(await step(at, "other")).toEqual(["stayed", 1]);
    }
  });

  test("a plugin goes on in which nothing of the buyer had run", async () => {
    const at = await request("full_access");
    await at.installBrowser();
    await at.asksToBuy(23.4, { worker: "buyer" });
    await at.comesToNothing("buyer");
    await step(at, "buyer", "browser");
    at.turnEnds("buyer", false);
    expect(await step(at, "other")).toEqual(["went", 0]);
    at.declines();
    expect(await step(at, "other", "browser")).toEqual(["stayed", 1]);
  });

  test("a click is handed over only with a result that settles whether it was made", async () => {
    const at = await request("full_access");
    const approvalId = await buys(at, "buyer");
    const hands = (isClear: boolean) => at.handOver({ approvalId, from: "buyer", isClear });
    expect(hands(false)).toContain("nobody can tell whether the click was made");
    expect(hands(true)).toBeFunction();
    at.turnEnds("buyer", false);
    at.declines();
    expect(await step(at, "other")).toEqual(["stayed", 1]);
    // Whoever did nothing with it can hand it over with any result.
    const next = idOf(await (at.approves(), at.asksToBuy(12, { worker: "third" })));
    expect(at.handOver({ approvalId: next, from: "third", isClear: false })).toBeFunction();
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

test("an earlier decline does not turn a thread answer into another card or allow duplicate delivery", async () => {
  const at = await request("allow_low_risk");
  const answer = {
    plugin: "devspace",
    server: "devspace",
    tool: { name: "t3_pending_request", inputSchema: {} },
    arguments: {
      action: "respond",
      threadId: "fixture",
      requestId: "question",
      answers: { format: "plain" },
    },
    permissionTier: "ask" as const,
  };
  // An old version asked on the first run.
  at.declines();
  expect(await at.authorize({ ...answer, decision: "require_approval" })).toBeFalse();
  expect(at.cards()).toBe(1);
  at.goesOnAlone();
  expect(await at.authorize({ ...answer, decision: "allow" })).toBeTrue();
  at.sentBack();
  expect(await at.authorize({ ...answer, decision: "allow" })).toBeFalse();
  expect(at.cards()).toBe(1);
});
