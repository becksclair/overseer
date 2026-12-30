/**
 * The owner writes that they need not see the message any more, and approves the old card of it at
 * about the same time. Whatever comes first, one yes sends one message. Only what they write once
 * all of that is over is a new wish, and goes out on their word alone.
 */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import {
  type Call,
  type Card,
  CARDS,
  openRequestsIn,
  repeatsApproved,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";

useBrainDaemon();

const EIGHT = "See you at eight";
const NINE = "See you at nine";
const sends = (text: string): Call => [
  "codemode",
  {
    code: `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "k-1" })});`,
  },
];
const JOB: Call = [
  "spawn_agent",
  {
    task_name: "nora",
    message: "Text her",
    plugins: ["messenger"],
    owner_asked: { see_first: true },
  },
];

/** The plugin is called after the tap and answers after that. The helper has the change once they wrote. */
const EVENTS = ["taps", "is called", "answers", "writes", "changes"] as const;
type Happens = (typeof EVENTS)[number] | "reports";
const COMES_AFTER: Partial<Record<Happens, Happens>> = {
  "is called": "taps",
  answers: "is called",
  changes: "writes",
};
const ordersOf = (left: readonly Happens[], so: readonly Happens[] = []): (readonly Happens[])[] =>
  left.length
    ? left.flatMap((next) => {
        const before = COMES_AFTER[next];
        if (before && !so.includes(before)) return [];
        const others = left.filter((other) => other !== next);
        return ordersOf(others, [...so, next]);
      })
    : [so];
/** The helper is at work on their yes until it reports, which it does in the last four only. */
const ORDERS = [
  ...ordersOf(EVENTS),
  ["taps", "is called", "answers", "reports", "writes", "changes"] as const,
  ["taps", "is called", "answers", "writes", "reports", "changes"] as const,
  ["taps", "is called", "writes", "answers", "reports", "changes"] as const,
  ["writes", "taps", "is called", "answers", "reports", "changes"] as const,
];

/** What the helper sends after the change, and how the change reaches it. */
type Change = { text: string; says: (agentId: string) => (request: string) => Call };
const tellsIt =
  (owner_asked: object): Change["says"] =>
  (target) =>
  () => ["send_input", { target, message: "About second", interrupt: true, owner_asked }];
const tells = tellsIt({ see_first: false });
/** They have given the new words themselves. */
const messages = [{ to: "+12025550101", text: NINE }];
const passesOn: Change["says"] = () => (request) => {
  const [open] = openRequestsIn(request.replaceAll('\\"', '"'));
  return ["change_request", { request_id: open!.request_id, see_first: false }];
};

/** `isAside`: the call that had put up the card is over, so the helper makes it again on their yes. */
async function inThisOrder(
  order: readonly Happens[],
  { text, says }: Change,
  { isAside = false, isLost = false } = {},
) {
  const work = await startTypedWork({}, undefined, false, true);
  const { database, plugins, subagents } = work.ledger;
  plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier: "full_access",
  });
  const can = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
  let desk = await work.owner("mac", undefined, can);
  const sent = () => work.notes.filter((note) => note.startsWith("send_message ")).length;
  const shown = () =>
    new Set(
      desk.socket.messages.flatMap(
        ({ approval }) => (approval as Card | undefined)?.approvalId ?? [],
      ),
    );
  const asks = (id: string, steps: Step[]) => {
    work.followForWords([...steps, { says: "Done." }]);
    const input = task("mac", desk.socket.epoch, id, `About ${id}`);
    desk.socket.send({ ...input, source: "desktop" });
  };
  const isOver = (id: string) => until(() => work.state(id) === "completed", `the end of ${id}`);
  const happened = new Set<Happens>();

  const begins: Step[] = [sends(EIGHT)];
  const repeats = isAside ? repeatsApproved() : [];
  const changed: Step[] = [sends(text)];
  /** Keeps a turn going until something else has happened. */
  const idles: Call = ["codemode", { code: "return 1;" }];
  const helps: Step = (request) => {
    work.followInWorkers([helps]);
    const isChanged = request.includes("About second");
    const isRepeat = request.includes("The owner has now approved the message");
    const next = (isChanged ? changed : isRepeat ? repeats : begins).shift();
    if (next) return typeof next === "function" ? next(request) : (next as Call);
    return isChanged || happened.has("reports") ? undefined : idles;
  };
  work.followInWorkers([helps]);
  asks("first", [JOB]);
  const first = await desk.card();
  await isOver("first");
  const [{ agentId } = { agentId: "" }] = subagents.listForSession("mac");
  if (isAside) {
    await work.restart();
    desk = await work.owner("mac", undefined, can);
    await until(() => shown().has(first.approvalId), "the old card");
  }

  if (isLost) work.loseAnswers();
  const [shows, answers] = [work.holdShown(), work.holdAnswers()];
  const has = (one: Happens, by: Happens) => order.indexOf(one) < order.indexOf(by);
  const isApproved = has("taps", "changes");
  const count = (rows: string) => database.query(`SELECT 1 FROM ${rows}`).all().length;
  // The request is over with the report, so all she can do is tell the helper herself.
  const passes = (order.includes("reports") ? tells : says)(agentId);
  const decides: Step = (request) => {
    if (!happened.has("changes")) {
      work.follow([decides]);
      return ["list_agents", {}];
    }
    work.follow([["wait_agent", { targets: [agentId] }], { says: "Done." }]);
    return passes(request);
  };
  const wrote = () => work.requests.filter((one) => one.text.includes("About second"));
  const happens: Record<Happens, () => unknown> = {
    taps() {
      desk.approve(first);
      if (isApproved)
        return until(() => count("open_cards WHERE state IN ('approved', 'used')") > 0, "the yes");
    },
    "is called"() {
      shows();
      if (has("is called", "changes")) return until(() => sent() > 0, "the call");
    },
    answers() {
      answers();
      if (has("answers", "changes"))
        return until(() => count("approved_cards WHERE state != 'approved'") > 0, "the outcome");
    },
    reports: () => until(() => subagents.get(agentId)!.status === "completed", "the report"),
    writes() {
      asks("second", [decides]);
      return until(() => wrote().length > 0, "what they wrote");
    },
    async changes() {
      await until(() => wrote().some(({ got }) => /^(change_request|send_input)/.test(got)), "it");
      if (!isApproved) await until(() => count("open_cards WHERE state = 'closed'") > 0, "the end");
    },
  };
  for (const one of order) {
    happened.add(one);
    await happens[one]();
  }

  await until(() => shown().size > 1 || sent() > Number(isApproved), "the next message");
  const came = { isApproved, unseen: sent(), cards: shown().size, sent: 0 };
  if (came.cards > 1) {
    const next = await desk.card();
    expect(next.reason).toMatch(/^You (approved an earlier card of this work|may already have)/u);
    desk.approve(next);
    await until(() => sent() > came.unseen, "what they approved");
  }
  await isOver("second");
  came.sent = sent();
  return came;
}

const named = (orders: readonly (readonly Happens[])[]) =>
  orders.map((order) => [order.join(", "), order] as const);
/** With a call that still waits, their yes sends the message at once. */
const AT_ONCE = ORDERS.filter((order) => order[order.indexOf("taps") + 1] === "is called");

describe.each([
  ["at once", "and the answer arrives", AT_ONCE, NINE, passesOn, {}],
  ["at once", "and the answer is lost", AT_ONCE, NINE, passesOn, { isLost: true }],
  ["at once", "and the same words are sent again", AT_ONCE, EIGHT, passesOn, { isLost: true }],
  ["at once", "and she tells the helper herself", AT_ONCE, NINE, tells, {}],
  ["at once", "and she tells it their exact words", AT_ONCE, NINE, tellsIt({ messages }), {}],
  [
    "at once",
    "and she tells it their exact words, to go out unseen",
    AT_ONCE,
    NINE,
    tellsIt({ messages, see_first: false }),
    {},
  ],
  ["by its helper", "and the answer arrives", ORDERS, NINE, passesOn, { isAside: true }],
  [
    "by its helper",
    "and the answer is lost",
    ORDERS,
    NINE,
    passesOn,
    { isAside: true, isLost: true },
  ],
] as const)("with the old card sent %s %s", (_, _and, orders, text, says, how) => {
  test.each(named(orders))("%s", async (_name, order) => {
    const { isApproved, unseen, cards, sent } = await inThisOrder(order, { text, says }, how);
    // The first message is known to be out and its helper is done. What they write then can only be
    // about another one, as when they add "and tell her this too, just send it". To ask about that
    // would be a card that nobody needs. If nobody knows whether the first is out, one is needed.
    if (order.indexOf("reports") === 3 && !("isLost" in how))
      return expect({ unseen, cards, sent }).toEqual({ unseen: 2, cards: 1, sent: 2 });
    // A card that was taken away before they tapped it approves nothing.
    expect(cards).toBe(isApproved ? 2 : 1);
    expect(unseen).toBeLessThanOrEqual(1);
    expect(sent).toBeLessThanOrEqual(cards);
  });
});
