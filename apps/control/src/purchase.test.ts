/**
 * The question before the last click of a purchase. The daemon, its sockets and its cards are real,
 * the models are scripted, and the shop is a made-up one on this machine.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { type ActionApproval, PURCHASE_CARD_TOOL } from "@overseer/protocol";
import type { PurchaseJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { askToBuy, askToBuyTool, CLICK_HANDED, codingTask, purchaseRule } from "./purchase.ts";
import { controlPrompts } from "./prompts/index.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { type Call, type Card, codingLane, startTypedWork } from "./typed-work-fixture.ts";
import { cardOutcome } from "./worker-results.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const HOUR = 60 * 60_000;
const CARDS = { actionApprovalCards: 1, pluginApprovalCards: 1, conversationCards: 1 };
const ORDER = {
  shop: "Paper & Twine",
  items: [{ name: "Blue notebook, A5", quantity: 2 }],
  total: 23.4,
  currency: "EUR",
  delivery: "By post on Tuesday",
  pay_with: "the saved card",
};
type Order = Partial<typeof ORDER> & { changed?: string };
const HELPER: Call = [
  "spawn_agent",
  { task_name: "Notebooks", message: "Order two blue notebooks", plugins: ["messenger"] },
];

describe("what she asks", () => {
  type Asked = Parameters<NonNullable<Parameters<typeof askToBuy>[0]>>[0];
  async function put(args: object, answer = true) {
    const asked: Asked[] = [];
    const result = await askToBuy(
      async (call) => {
        asked.push(call);
        if (!answer) call.refuse?.("They said no.");
        return answer;
      },
      args,
      undefined,
    );
    return { result, asked };
  }

  test("names the shop, every item, the whole price and what else counts", async () => {
    const { asked, result } = await put({
      ...ORDER,
      items: [...ORDER.items, { name: "Gift wrap", quantity: 1 }],
      commits_to: "A yearly plan that renews on 3 March",
      changed: "The shop added gift wrap. That click was not made.",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.details?.details("en")).toEqual([
      { label: "Shop", value: "Paper & Twine" },
      { label: "Items", value: "2 × Blue notebook, A5\n1 × Gift wrap" },
      { label: "Total", value: "EUR 23.40" },
      { label: "Delivery", value: "By post on Tuesday" },
      { label: "Paid with", value: "the saved card" },
      { label: "Also commits you to", value: "A yearly plan that renews on 3 March" },
      {
        label: "Since the last question",
        value: "The shop added gift wrap. That click was not made.",
      },
    ]);
    expect(result).toMatchObject({ kind: "approved", clicks: 1 });

    const english = asked[0]!.details!.details("en");
    for (const language of ["es-ES", "it-IT"] as const) {
      const here = asked[0]!.details!.details(language);
      expect(here.map(({ value }) => value)).toEqual(
        english.map(({ value, label }) => (label === "Total" ? "23,40 EUR" : value)),
      );
      const same = here.filter(({ label }, line) => label === english[line]!.label);
      expect(same.map(({ label }) => label)).toEqual(language === "es-ES" ? ["Total"] : []);
    }
  });

  test.each([
    ["JPY", 1200, "JPY 1,200"],
    ["KWD", 1.234, "KWD 1.234"],
    ["EUR", 0, "EUR 0.00"],
  ])("shows %s in its own digits", async (currency, total, shown) => {
    const { asked } = await put({ ...ORDER, currency, total });
    expect(asked[0]!.purchase).toMatchObject({ shop: ORDER.shop, price: shown });
  });

  test("leaves the number of a card off the screen", async () => {
    for (const pay_with of [
      "Visa 4242 4242 4242 4242",
      "4242-4242-4242-4242",
      "4242424242424242",
      "4242\u00a04242\u00a04242\u00a04242",
      "4242\u20094242\u202f4242\u30004242",
      "4242\u200b4242  4242\u20114242",
      "since 2026-12-27 4242 4242 4242 4242 12/28",
    ]) {
      const { asked, result } = await put({ ...ORDER, pay_with });
      expect(asked).toEqual([]);
      expect(result).toMatchObject({ kind: "denied", reason: expect.stringContaining("number") });
    }
    // The last four digits, an order number and a telephone number are no card number.
    for (const pay_with of [
      "Visa ending in 4242",
      "invoice 1234567890123456",
      "+34 600 000 000",
      "between 2026-12-27 and 2026-12-29 at 10.30",
    ])
      expect((await put({ ...ORDER, pay_with })).asked).toHaveLength(1);
  });

  test("shows what a page wrote for its characters as those characters", async () => {
    const { asked } = await put({
      ...ORDER,
      shop: "Paper &amp; Twine",
      items: [{ name: "Notebook &quot;A5&quot;", quantity: 1 }],
      delivery: "O&#39;Neill &#x26; Sons",
      pay_with: "Visa &lt;saved&gt;",
    });
    expect(asked[0]!.details!.details("en").map(({ value }) => value)).toEqual([
      "Paper & Twine",
      '1 × Notebook "A5"',
      "EUR 23.40",
      "O'Neill & Sons",
      "Visa <saved>",
    ]);
    expect(asked[0]!.purchase!.shop).toBe("Paper & Twine");
    // Written like that, the number of a card stays off the screen too.
    for (const field of ["pay_with", "changed"]) {
      const written = { ...ORDER, [field]: "&#52;242 4242 4242 4242" };
      const { asked: shown, result } = await put(written);
      expect(shown).toEqual([]);
      expect(result).toMatchObject({ reason: expect.stringContaining("number") });
      expect(JSON.stringify(askToBuyTool.withoutSecrets(written))).not.toContain("4242");
    }
  });

  test("keeps nothing of a card number, wherever it stands", () => {
    const number = "4242 4242 4242 4242";
    const left = askToBuyTool.withoutSecrets({
      ...ORDER,
      shop: `Paper & Twine ${number}`,
      items: [{ name: `${number} and a pen`, quantity: 4242424242424242 }],
      [number]: true,
    });
    expect(JSON.stringify(left)).not.toMatch(/4242/u);
    expect(left).toMatchObject({ shop: "Paper & Twine [card number left out]", total: 23.4 });
    expect(askToBuyTool.withoutSecrets(ORDER)).toEqual(ORDER);
  });

  test.each([
    ["no items", { items: [] }],
    ["no total", { total: undefined }],
    ["a currency sign", { currency: "€" }],
    ["something the card would not show", { voucher: "SPRING" }],
  ])("asks nothing with %s, and says that nobody was asked", async (_, part) => {
    const { asked, result } = await put({ ...ORDER, ...part });
    expect(asked).toEqual([]);
    expect(result).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("was not asked yet"),
    });
  });

  test("a no is a no, and so is having nobody to ask", async () => {
    const { result } = await put(ORDER, false);
    expect(result).toEqual({
      kind: "denied",
      reason: "They said no. Do not make that click. Say that this was not bought, and why.",
    });
    expect(await askToBuy(undefined, ORDER, undefined)).toMatchObject({ kind: "denied" });
  });
});

test("a call is told of the order by the shop and the total, and not that anything was sent", () => {
  const change = {
    approvalId: "approval-buy",
    sessionId: "voice-1",
    taskId: "buy",
    threadGeneration: 1,
    plugin: "Overseer",
    tool: PURCHASE_CARD_TOOL,
    sendsMessage: false,
    isPurchase: true as const,
    to: "EUR 23.40 at Paper & Twine",
    state: "waiting" as const,
  };
  const en = controlPrompts("en").approvalCardBrief(change);
  expect(en).toContain('the last click of a purchase, "EUR 23.40 at Paper & Twine"');
  expect(en).toContain("Nothing was ordered through this card.");
  const es = controlPrompts("es-ES").approvalCardBrief(change);
  expect(es).toContain("el último clic de una compra, ");
  expect(es).toContain("EUR 23.40 at Paper & Twine");
  expect(es).toContain("Con esta tarjeta no se ha pedido nada.");
  for (const note of [en, es]) expect(note).not.toContain(PURCHASE_CARD_TOOL);
});

test.each([
  ["en", "the order may have been placed", "The purchase (EUR 5) was not made"],
  ["es-ES", "puede que el pedido se haya hecho", "La compra (EUR 5) no se ha hecho"],
  ["it-IT", "potrebbe essere partito", "L’operazione di acquisto (EUR 5) non risulta eseguita"],
] as const)("the owner reads in %s what came of a click", (locale, says, declined) => {
  const card = { id: "one", plugin: "Overseer", tool: PURCHASE_CARD_TOOL, at: "", to: "EUR 5" };
  const outcome = (state: "unknown" | "declined") =>
    cardOutcome({ ...card, sendsMessage: false, isPurchase: true, state }, locale);
  expect(outcome("unknown")).toContain(says);
  expect(outcome("unknown")).toContain("(EUR 5)");
  expect(outcome("declined")).toContain(declined);
});

/** A shop on this machine. It counts its orders, and may never show that it took one. */
function openShop() {
  const shop = { orders: 0, hangs: false, url: "" };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "POST") shop.orders++;
      return new Response(shop.hangs ? "Loading" : "Thank you for your order");
    },
  });
  onCleanup(() => http.stop(true));
  shop.url = `http://127.0.0.1:${http.port}/order`;
  return shop;
}

async function shopping(options?: Parameters<typeof startTypedWork>[0]) {
  const shop = openShop();
  const work = await startTypedWork(options);
  // No click of this plugin has a card of its own.
  work.ledger.plugins.setPermissionTier("messenger", "full_access");
  enrollPhone(work.ledger, "phone");
  const open = async (sessionId: string, deviceId?: string) => {
    const owner = await work.owner(sessionId, deviceId, CARDS);
    return {
      ...owner,
      ...cardScreen(owner.socket, sessionId, deviceId ? "android" : "desktop"),
    };
  };
  /** What each question came back with. */
  const answers: { kind: string; reason?: string; says?: string }[] = [];
  let asked = 0;
  const askWith = async (tools: OperatorToolBinding, order: Order = {}) => {
    const answer = await tools.invoke(
      PURCHASE_CARD_TOOL,
      { ...ORDER, ...order },
      { toolCallId: `ask-${++asked}` },
    );
    answers.push(answer as (typeof answers)[number]);
    return answers.at(-1)!;
  };
  const press = async (tools: OperatorToolBinding) =>
    JSON.stringify(
      await tools.invoke(
        "codemode",
        { code: `return await tools.messenger.press(${JSON.stringify({ url: shop.url })});` },
        { toolCallId: "press" },
      ),
    );
  /** A helper that does as it is told: it asks, and clicks only if that was approved. */
  const buys = async (tools: OperatorToolBinding, order?: Order) =>
    (await askWith(tools, order)).kind === "approved" ? press(tools) : "Not bought";
  type Screen = Awaited<ReturnType<typeof open>>;
  const start = (on: Screen, id = "buy") => {
    work.follow([HELPER]);
    on.socket.send(task(on.sessionId, on.socket.epoch, id, "Order two blue notebooks"));
  };
  return {
    shop,
    work,
    mac: () => open("mac"),
    phone: () => open("pocket", "phone"),
    answers,
    askWith,
    press,
    buys,
    start,
  };
}
const isDone = (work: Awaited<ReturnType<typeof shopping>>["work"], id = "buy") =>
  until(() => work.state(id) === "completed", `${id} to end`);
const shownOn = (on: { socket: { messages: Record<string, unknown>[] } }, { approvalId }: Card) =>
  on.socket.messages
    .filter(({ type }) => type === "action.approval")
    .map(({ approval }) => approval as ActionApproval | null)
    .findLast((card) => card?.approvalId === approvalId) as Extract<
    ActionApproval,
    { tool: "plugin_mcp_call"; state: "pending" }
  >;

describe("a helper with full access at the last page of a shop", () => {
  test("asks where the owner is, and an approval from their phone buys it once", async () => {
    const { shop, work, mac, phone, answers, buys, start } = await shopping();
    work.helpWith((tools) => buys(tools));
    const [desk, pocket] = [await mac(), await phone()];
    start(desk);

    const card = shownOn(desk, await desk.card());
    expect(card.args).toMatchObject({ plugin: "Overseer", mcpTool: PURCHASE_CARD_TOOL });
    for (const part of ["Paper & Twine", "2 × Blue notebook, A5", "EUR 23.40", "the saved card"])
      expect(card.args.summary).toContain(part);
    expect(card.reason).toContain("An order is ready: EUR 23.40 at Paper & Twine.");
    expect(shop.orders).toBe(0);

    pocket.elsewhere(pocket.approval(await pocket.sees(card.approvalId)));
    await isDone(work);
    expect(shop.orders).toBe(1);
    expect(answers).toMatchObject([
      { kind: "approved", clicks: 1, says: expect.stringContaining("for one click") },
    ]);
    expect(answers).toMatchObject([
      { says: expect.stringContaining("The shop's own list of orders may tell") },
    ]);
    expect(work.workers[0]!.prompt).toContain(purchaseRule);
  });

  test("buys nothing on a yes that could not be recorded", async () => {
    const { shop, work, mac, answers, buys, start } = await shopping();
    work.helpWith((tools) => buys(tools));
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    const { database } = work.ledger;
    database.run(`CREATE TEMP TRIGGER broken BEFORE INSERT ON main.approved_cards
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    desk.approve(card);
    await until(() => desk.socket.errors.length);
    expect(desk.socket.errors[0]).toContain("Nothing was done, and the card stays open.");
    expect(answers).toEqual([]);
    expect(shop.orders).toBe(0);

    database.run("DROP TRIGGER broken");
    desk.approve(card);
    await isDone(work);
    expect(answers).toMatchObject([{ kind: "approved", clicks: 1 }]);
    expect(shop.orders).toBe(1);
  });

  test("buys nothing after a no, and a second try does not ask again", async () => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools);
      return buys(tools);
    });
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    desk.approve(card, "deny");
    await isDone(work);
    expect(shop.orders).toBe(0);
    expect(answers.map(({ kind }) => kind)).toEqual(["denied", "denied"]);
    for (const { reason } of answers) {
      expect(reason).toContain("chose not to go ahead");
      expect(reason).toContain("Say that this was not bought");
    }
    expect(countCards(desk)).toBe(1);
  });

  test("buys nothing while the card has no answer, however long that takes", async () => {
    const { shop, work, mac, answers, buys, start } = await shopping();
    work.helpWith((tools) => buys(tools));
    const desk = await mac();
    start(desk);
    await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await isDone(work);
    expect(shop.orders).toBe(0);
    expect(answers).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("stays open for them") },
    ]);
  });

  test("buys nothing once it is stopped, also if the owner then approves", async () => {
    const { shop, work, mac, answers, buys, start } = await shopping();
    work.helpWith((tools) => buys(tools));
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    desk.cancel("buy");
    await until(() => work.state("buy") === "cancelled");
    await until(() => answers.length === 1);
    desk.approve(card);
    await desk.reply({ commandId: `approve-${card.approvalId}` });
    expect(answers).toMatchObject([{ kind: "denied" }]);
    expect(shop.orders).toBe(0);
  });

  test("asks again if the price has changed, and says what was approved before", async () => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools);
      return buys(tools, { total: 27.9, changed: "Delivery now costs more. It was not bought." });
    });
    const desk = await mac();
    start(desk);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    const shown = shownOn(desk, second);
    expect(shown.args.summary).toContain("EUR 27.90");
    expect(shown.args.summary).toContain("Delivery now costs more.");
    expect(shown.reason).toContain("You already approved EUR 23.40 at Paper & Twine");
    expect(shop.orders).toBe(0);
    desk.approve(second);
    await isDone(work);
    expect(shop.orders).toBe(1);
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "approved"]);
  });

  test("is told of on a call as a possible repeat, and not that an earlier one still goes on", async () => {
    const noted: string[] = [];
    class Voice extends FakePhoneRealtime {
      noteWatch({ brief }: { brief: string }) {
        return !!noted.push(brief);
      }
    }
    const { shop, work, mac, answers, askWith, start } = await shopping({
      openAiRealtime: new Voice(),
    });
    const hasEnded = Promise.withResolvers<void>();
    work.helpWith(async (tools, given) => {
      if (given === "Alpha") await askWith(tools).finally(hasEnded.resolve);
      else await hasEnded.promise.then(() => askWith(tools, { shop: "Els Tres Peixos" }));
      return "Not bought";
    });
    const desk = await mac();
    await openCall(work.runtime, "mac", desk.socket.epoch);
    start(desk);
    work.follow(
      ["Alpha", "Beta"].map((message) => [
        "spawn_agent",
        { task_name: message, message, plugins: ["messenger"] },
      ]),
    );
    const first = await desk.card();
    desk.approve(first);
    desk.approve(await desk.card(first), "deny");
    await isDone(work);
    expect(shop.orders).toBe(0);
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "denied"]);
    const waiting = noted.filter((brief) => brief.startsWith("Waiting"));
    expect(waiting.map((brief) => brief.includes("Els Tres Peixos"))).toEqual([false, true]);
    expect(waiting[1]).toContain(
      "Nothing was ordered through this card. Its buttons approve it, and so does a clear yes from them",
    );
    expect(waiting[1]).toContain(
      "Earlier in this request they approved another purchase, so let them know that this one can be a repeat.",
    );
    expect(waiting[1]).not.toMatch(/under ?way|answered|went away/u);
  });

  test("gets no second approval for the same order when the page hangs", async () => {
    const { shop, work, mac, answers, askWith, press, buys, start } = await shopping();
    shop.hangs = true;
    work.helpWith(async (tools) => {
      await askWith(tools);
      await press(tools);
      // The reason it gives does not make it another order.
      return buys(tools, { changed: "The page still loads, so I want to click again." });
    });
    const desk = await mac();
    start(desk);
    desk.approve(await desk.card());
    await isDone(work);
    expect(shop.orders).toBe(1);
    expect(answers[1]).toMatchObject({ kind: "denied" });
    expect(answers[1]!.reason).toContain("the order may have gone through");
    expect(answers[1]!.reason).toContain("do not click again");
    // It hears where else to look, and what an order that is missing there does not say.
    expect(answers[1]!.reason).toContain("The shop's own list of orders may tell");
    expect(answers[1]!.reason).toContain("may still have gone through");
    expect(answers[1]!.reason).toContain("does not show that it failed");
    expect(answers[1]!.reason).not.toContain("was not bought");
    expect(countCards(desk)).toBe(1);
  });

  test("is not told that the approval of another helper stands for it", async () => {
    const { shop, work, mac, answers, buys, start } = await shopping();
    const isBought = Promise.withResolvers<void>();
    work.helpWith(async (tools, given) => {
      if (given === "Alpha") return buys(tools).finally(isBought.resolve);
      await isBought.promise;
      return buys(tools);
    });
    const desk = await mac();
    start(desk);
    work.follow(
      ["Alpha", "Beta"].map((message) => [
        "spawn_agent",
        { task_name: message, message, plugins: ["messenger"] },
      ]),
    );
    desk.approve(await desk.card());
    await isDone(work);
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "denied"]);
    expect(answers[1]!.reason).toContain("not for you");
    expect(answers[1]!.reason).toContain("Do not make that click");
    expect(answers[1]!.reason).not.toContain("still stands");
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test.each([
    ["in another order", [2, 1]],
    ["one by one", [2, 1, 1]],
  ])("gets no second approval for the same items %s", async (_, listed) => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    const [pen, book] = [
      { name: "Pen", quantity: 1 },
      { name: "Blue notebook, A5", quantity: 2 },
    ];
    work.helpWith(async (tools) => {
      await askWith(tools, { items: [pen, book] });
      const items =
        listed.length === 2
          ? [book, pen]
          : [{ ...book, quantity: 1 }, pen, { ...book, quantity: 1 }];
      return buys(tools, { items });
    });
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    // The card has them as the shop does.
    expect(shownOn(desk, card).args.summary).toMatch(/1 × Pen[^]*2 × Blue notebook/u);
    desk.approve(card);
    await isDone(work);
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "denied"]);
    expect(shop.orders).toBe(0);
    expect(countCards(desk)).toBe(1);
  });

  test("has to ask again in the next request, and after a restart", async () => {
    const { shop, work, mac, answers, askWith, start } = await shopping();
    work.helpWith(async (tools) => (await askWith(tools)).kind);
    let desk = await mac();
    start(desk);
    const first = await desk.card();
    desk.approve(first);
    await isDone(work);

    start(desk, "again");
    const second = await desk.card(first);
    expect(shownOn(desk, second).reason).not.toContain("already approved");
    desk.approve(second, "deny");
    await isDone(work, "again");

    await work.restart();
    desk = await mac();
    start(desk, "later");
    desk.approve(await desk.card(), "deny");
    await isDone(work, "later");
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "denied", "denied"]);
    expect(shop.orders).toBe(0);
  });
});

/** The same order as another reader of the page words it, who takes it for a new question. */
const REWORDED = {
  shop: "Paper &amp; Twine (https://paper-and-twine.example)",
  items: [
    { name: "A5 notebook, blue — €9.95 each", quantity: 2 },
    { name: "Delivery (the shop's charge)", quantity: 1 },
  ],
  delivery: "Standard, on Tuesday",
  pay_with: "the card on file",
};
const WITH_SITE = { ...ORDER, shop: "Paper & Twine, paper-and-twine.example" };
const approvals = (text: string) => text.match(/daemon:plugin:[\w-]+/gu)!;
const approvalIn = (text: string) => approvals(text).at(-1)!;
const helperIn = (text: string) => text.match(/\bag_\w+/gu)!.at(-1)!;
const spawn = (more: object = {}): Call => ["spawn_agent", { ...HELPER[1], ...more }];
const handing = (request: string) => spawn({ purchase_approval: approvalIn(request) });
const waiting = (request: string): Call => ["wait_agent", { targets: [helperIn(request)] }];
const waitingForAll = (request: string): Call => [
  "wait_agent",
  { targets: [...new Set(request.match(/\bag_\w+/gu))] },
];
const ASKS: Call = [PURCHASE_CARD_TOOL, WITH_SITE];
const BOOK = { items: [{ name: "Address book", quantity: 1 }], total: 9.5 };
const RED = { ...WITH_SITE, items: [{ name: "Red notebook, A5", quantity: 2 }] };

describe("the card of a purchase stays open", () => {
  type Shopping = Awaited<ReturnType<typeof shopping>>;
  const ENDS: Record<string, (its: Shopping) => Promise<unknown>> = {
    "its hour is over": async ({ work }) => {
      setSystemTime(new Date(Date.now() + 1.1 * HOUR));
      await until(() => work.ledger.subagents.listForSession("mac")[0]!.status === "completed");
    },
    "a restart": ({ work }) => work.restart(),
    "a kill": ({ work }) => work.kill(),
  };
  const stands = ({ work }: Pick<Shopping, "work">, { approvalId }: Card) =>
    work.ledger.database
      .query<{ state: string; closed: string | null }, [string]>(
        "SELECT state, closed FROM open_cards WHERE approval_id = ?",
      )
      .get(approvalId);
  /** A helper has asked, and its call is over without an answer. */
  async function putAside(end: string, options?: Parameters<typeof shopping>[0]) {
    const its = await shopping(options);
    its.work.helpWith((tools) => its.buys(tools));
    const first = await its.mac();
    its.start(first);
    const up = await first.card();
    await ENDS[end]!(its);
    const desk = end === "its hour is over" ? first : await its.mac();
    const card = await desk.card();
    expect(card.approvalId).toBe(up.approvalId);
    expect(stands(its, card)?.state).toBe("aside");
    expect(its.shop.orders).toBe(0);
    return { ...its, desk, card };
  }
  /** Reads what was approved, and asks once more right before the click. */
  const returns =
    ({ buys }: Shopping, order: Order = {}) =>
    async (tools: OperatorToolBinding) => {
      const read = await tools.invoke("read_approved_call", {}, { toolCallId: "read" });
      expect(JSON.stringify(read)).toContain("Paper & Twine");
      return buys(tools, order);
    };

  test.each(Object.keys(ENDS))("after %s, and a yes buys it once", async (end) => {
    const its = await putAside(end);
    const { shop, work, desk, card, answers } = its;
    work.helpWith(returns(its));
    desk.approve(card);
    desk.approve(card);
    await until(() => stands(its, card)?.state === "used");
    await until(() => shop.orders > 0);
    desk.approve(card);
    // The request that a restart had cut off goes on, and none is left waiting.
    await isDone(work);
    await desk.say("later", "What time is it?", [], [{ says: "Noon." }]);
    expect(shop.orders).toBe(1);
    expect(answers.at(-1)).toMatchObject({ kind: "approved", clicks: 1 });
    expect(countCards(desk)).toBe(1);
  });

  test("and a yes to it buys nothing if the price is another one by then", async () => {
    const its = await putAside("its hour is over");
    const { shop, work, desk, card } = its;
    work.helpWith(returns(its, { total: 25.4, changed: "The total is EUR 2 higher." }));
    desk.approve(card);
    const again = await desk.card(card);
    expect(shownOn(desk, again).args.summary).toContain("EUR 25.40");
    expect(shop.orders).toBe(0);
    expect(stands(its, card)).toMatchObject({ state: "closed", closed: "changed" });
    // The page has what they approve now.
    work.helpWith(returns(its, { total: 25.4 }));
    desk.approve(again);
    await until(() => shop.orders > 0);
    await desk.say("later", "What time is it?", [], [{ says: "Noon." }]);
    expect(shop.orders).toBe(1);
  });

  test("and closes on a no, after which nothing asks again", async () => {
    const its = await putAside("a restart");
    const { shop, desk, card } = its;
    desk.approve(card, "deny");
    await until(() => stands(its, card)?.state === "closed");
    expect(stands(its, card)?.closed).toBe("declined");
    desk.approve(card);
    await desk.say("later", "What time is it?", [], [{ says: "Noon." }]);
    expect(shop.orders).toBe(0);
    expect(countCards(desk)).toBe(1);
  });

  test("and a late no also ends what they had approved before it, while that is at work", async () => {
    const { shop, work, mac, answers, askWith, start } = await shopping();
    const answered = Promise.withResolvers<void>();
    work.helpWith(async (tools) => {
      await askWith(tools);
      await askWith(tools, { items: RED.items, changed: "These are red." });
      await answered.promise;
      await askWith(tools, { changed: "The blue ones after all." });
      return "Not bought";
    });
    const desk = await mac();
    start(desk);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => answers.length === 2);
    desk.approve(second, "deny");
    await until(() => stands({ work }, second)?.state === "closed");
    answered.resolve();
    // Nothing that they approved still holds, so it takes another card.
    const third = await desk.card(second);
    expect(shownOn(desk, third).args.summary).toContain("Blue notebook");
    desk.approve(third, "deny");
    await until(() => answers.length === 3);
    expect(answers.map(({ kind }) => kind)).toEqual(["approved", "denied", "denied"]);
    expect(shop.orders).toBe(0);
  });

  /** What the first helper of the request stands at. */
  const helperState = ({ work }: Pick<Shopping, "work">) =>
    work.ledger.subagents.listForSession("mac").find(({ taskName }) => taskName === "Notebooks")!
      .status;

  test("and once its click may have been made, another job of the request gets none", async () => {
    const its = await putAside("a kill");
    const { shop, work, desk, card, press } = its;
    shop.hangs = true;
    let pressed: string | undefined;
    work.helpWith(async (tools, given) => {
      if (!given.startsWith("Try")) {
        await returns(its)(tools);
        return "The page is still loading";
      }
      await until(() => shop.orders > 0 && helperState(its) === "completed");
      return (pressed = await press(tools));
    });
    work.follow([spawn({ task_name: "Another try", message: "Try the page again" }), "answers"]);
    desk.approve(card);
    // It could pay again, so the owner has a say in it first.
    const doubt = await desk.card(card);
    expect(shownOn(desk, doubt).reason).toContain("An earlier order may already have gone through");
    desk.approve(doubt, "deny");
    await until(() => pressed);
    expect(shop.orders).toBe(1);
  });

  test("and what it bought is known to its request after another restart", async () => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools);
      await askWith(tools, BOOK);
      return "They wait for the owner";
    });
    let desk = await mac();
    start(desk);
    const notebooks = await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    const book = await desk.card(notebooks);
    // The request goes on once both are answered.
    await work.kill();
    desk = await mac();
    await desk.card();
    shop.hangs = true;
    work.helpWith((tools) => buys(tools));
    desk.approve(notebooks);
    await until(() => shop.orders === 1 && helperState({ work }) === "completed");

    await work.kill();
    desk = await mac();
    await desk.card();
    work.helpWith((tools, given) => buys(tools, given.startsWith("Order") ? {} : BOOK));
    work.follow([spawn({ task_name: "Another try" }), "answers"]);
    const cards = countCards(desk);
    desk.approve(book);
    await isDone(work);
    expect(shop.orders).toBe(2);
    expect(countCards(desk)).toBe(cards);
    expect(answers.at(-1)!.reason).toContain("already approved this order in this request");
  });

  test("and the same order in other words puts up no second card", async () => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools, WITH_SITE);
      await askWith(tools, REWORDED);
      return "It waits for the owner";
    });
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => helperState({ work }) === "completed");
    expect(answers[1]!.reason).toContain("The owner has not answered yet.");
    expect(answers[1]!.reason).toContain("2 × Blue notebook, A5");
    expect(countCards(desk)).toBe(1);

    work.helpWith((tools) => buys(tools, WITH_SITE));
    desk.approve(card);
    await until(() => shop.orders > 0);
    await until(() => helperState({ work }) === "completed");
    expect(shop.orders).toBe(1);
  });

  test("and once it is approved, nobody else asks about that order", async () => {
    const { shop, work, mac, answers, askWith, buys, start } = await shopping();
    const isAside = Promise.withResolvers<void>();
    const isApproved = Promise.withResolvers<void>();
    work.helpWith(async (tools) => {
      await askWith(tools, WITH_SITE);
      isAside.resolve();
      await isApproved.promise;
      await askWith(tools, { ...REWORDED, changed: "The shop has another name." });
      return "It is approved";
    });
    const desk = await mac();
    start(desk);
    const card = await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await isAside.promise;
    work.helpWith((tools) => buys(tools, WITH_SITE));
    desk.approve(card);
    await until(() => stands({ work }, card)?.state === "approved");
    isApproved.resolve();
    await until(() => shop.orders > 0);
    expect(answers[1]!.reason).toContain("they have already approved a card of this request");
    expect(countCards(desk)).toBe(1);
    expect(shop.orders).toBe(1);
  });

  test("beside that of another order, until who asked says that it has changed", async () => {
    const { shop, work, mac, askWith, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools);
      await askWith(tools, BOOK);
      await askWith(tools, { total: 21.4, changed: "The total is EUR 2 lower." });
      return "They wait for the owner";
    });
    const desk = await mac();
    start(desk);
    const first = await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    const second = await desk.card(first);
    expect(stands({ work }, first)?.state).toBe("aside");
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => stands({ work }, first)?.state === "closed");
    expect(stands({ work }, first)?.closed).toBe("replaced");
    // Nobody knows which one of them it was, so the owner can buy neither of them beside it.
    const third = await desk.card(second);
    expect(stands({ work }, second)?.closed).toBe("replaced");
    expect(shownOn(desk, third).args.summary).toContain("EUR 21.40");
    expect(shop.orders).toBe(0);
  });

  test("beside that of another order, also if one that they approved has changed since", async () => {
    const { shop, work, mac, askWith, buys, start } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools);
      await askWith(tools, BOOK);
      return "They wait for the owner";
    });
    const desk = await mac();
    start(desk);
    const first = await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    const second = await desk.card(first);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => stands({ work }, second)?.state === "aside");

    const changed = { total: 21.4, changed: "The total is EUR 2 lower." };
    work.helpWith((tools) => buys(tools, changed));
    desk.approve(first);
    const orders = () =>
      work.ledger.database
        .query("SELECT shown ->> 'to' AS total, state FROM open_cards ORDER BY rowid")
        .values();
    await until(() => orders()[2]?.[1] === "aside");
    expect(orders()[2]![0]).toContain("EUR 21.40");
    expect(stands({ work }, first)?.closed).toBe("changed");
    expect(stands({ work }, second)?.state).toBe("aside");
    expect(shop.orders).toBe(0);
  });

  test.each(["its hour is over", "a kill"])(
    "after %s, and a late no is a no for whoever goes on",
    async (end) => {
      const { work, mac, askWith, answers } = await shopping();
      const first = await mac();
      work.follow([ASKS, "answers"]);
      first.socket.send(task("mac", first.socket.epoch, "buy", "Order two blue notebooks"));
      const card = await first.card();
      if (end === "a kill") await work.kill();
      else setSystemTime(new Date(Date.now() + 1.1 * HOUR));
      await until(() => work.state("buy") === "queued");
      const desk = end === "a kill" ? await mac() : first;
      await desk.card();
      work.helpWith(async (tools) => (await askWith(tools, REWORDED)).kind);
      work.follow([ASKS, spawn(), "answers"]);
      desk.approve(card, "deny");
      await isDone(work);
      expect(countCards(desk)).toBe(1);
      expect(answers[0]!.reason).toContain("chose not to go ahead");
    },
  );

  test("and the request waits with it once its other job is done", async () => {
    const { work, mac, buys, shop } = await shopping();
    const isFound = Promise.withResolvers<void>();
    work.helpWith(async (tools, given) => {
      if (!given.startsWith("Find")) return buys(tools);
      await isFound.promise;
      return "The ferry leaves at noon";
    });
    work.follow([
      spawn({ wait: false }),
      spawn({ wait: false, task_name: "Ferry", message: "Find the ferry" }),
      waitingForAll,
      "answers",
    ]);
    const first = await mac();
    first.socket.send(task("mac", first.socket.epoch, "buy", "Order notebooks, find the ferry"));
    const card = await first.card();
    const waits = () => work.ledger.database.query("SELECT 1 FROM card_waits").all().length;
    expect(waits()).toBe(0);
    isFound.resolve();
    await until(() => waits() === 1);
    await work.kill();
    const desk = await mac();
    expect((await desk.card()).approvalId).toBe(card.approvalId);
    expect(work.state("buy")).not.toBe("completed");
    work.helpWith((tools) => buys(tools));
    desk.approve(card);
    await until(() => shop.orders > 0);
    await isDone(work);
    expect(shop.orders).toBe(1);
  });

  test("and a yes to it buys nothing with another account of the plugin", async () => {
    const { shop, work, mac, buys, start } = await shopping();
    const looks = async (tools: OperatorToolBinding) => {
      const code = 'return await tools.messenger.look({ text: "the cart" });';
      await tools.invoke("codemode", { code }, { toolCallId: "look" });
      return buys(tools);
    };
    work.helpWith(looks);
    start(await mac());
    await until(() => work.ledger.database.query("SELECT 1 FROM open_cards").get());
    await work.changeKey();
    work.ledger.plugins.setPermissionTier("messenger", "full_access");
    await work.kill();
    const desk = await mac();
    const card = await desk.card();
    desk.approve(card);
    const again = await desk.card(card);
    expect(stands({ work }, card)).toMatchObject({ state: "closed", closed: "account" });
    expect(shownOn(desk, again).reason).toContain("sign-in or settings");
    expect(shop.orders).toBe(0);
    desk.approve(again);
    await until(() => shop.orders > 0);
    expect(shop.orders).toBe(1);
  });

  test("and if Overseer ends with the click still open, the owner hears of it", async () => {
    const its = await putAside("its hour is over", { jobAlertTiming: { startDelayMs: 0 } });
    const { shop, work, desk, card, askWith } = its;
    await isDone(work);
    const saved = Promise.withResolvers<Uint8Array>();
    work.helpWith(async (tools) => {
      await askWith(tools);
      saved.resolve(work.ledger.database.serialize());
      return "Not yet";
    });
    desk.approve(card);
    await work.kill(await saved.promise);
    const back = await its.mac();
    const job = () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .find(({ summary }) => summary.includes("EUR 23.40 at Paper & Twine"));
    await until(job);
    expect(job()!.summary).toContain("the order may have been placed");
    const [asked] = await back.say("later", "Did that work?", [], ["answers"]);
    expect(asked!.text).toContain("never click again for it");
    expect(shop.orders).toBe(0);
  });
});

describe("she and a helper", () => {
  test("need one card if she hands the click over, and get one click for it", async () => {
    const { shop, work, mac, answers, askWith, buys } = await shopping();
    work.helpWith(async (tools) => {
      const bought = await buys(tools, REWORDED);
      // The same in its own words, and once more with another address.
      await askWith(tools, REWORDED);
      await askWith(tools, { ...REWORDED, delivery: "To the office" });
      return bought;
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [ASKS, handing, ASKS, "answers"]);
    desk.approve(await desk.card());
    const requests = await said;
    expect(work.workers[0]!.task).toContain(CLICK_HANDED);
    expect(answers).toMatchObject([
      {
        kind: "approved",
        clicks: 1,
        says: expect.stringContaining("Delivery: By post on Tuesday"),
      },
      { kind: "denied", reason: expect.stringContaining("the order may have gone through") },
      { kind: "denied", reason: expect.stringContaining("Say in `changed`") },
    ]);
    expect(answers[0]).toMatchObject({
      says: expect.stringContaining("The shop's own list of orders may tell"),
    });
    // In other words too, it hears what to do if the page hangs.
    expect(answers[2]!.reason).toContain("do not click again, reload");
    expect(answers[2]!.reason).toContain("The shop's own list of orders may tell");
    // It is not hers any more.
    expect(requests.at(-1)!.text).toContain("not for you");
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test("show no second card if she forgets to, and can still hand it over", async () => {
    const { shop, work, mac, answers, buys } = await shopping();
    work.helpWith((tools) => buys(tools, REWORDED));
    const desk = await mac();
    const said = desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        ASKS,
        spawn(),
        (request) => [
          "send_input",
          {
            target: helperIn(request),
            message: "Now make the click",
            purchase_approval: approvalIn(request),
          },
        ],
        "answers",
      ],
    );
    desk.approve(await desk.card());
    await said;
    expect(answers).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("it can hand the approval over") },
      { kind: "approved" },
    ]);
    expect(answers[0]!.reason).toContain("Do not make that click, reload");
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test("can still ask about another order that costs the same, once they know of the first", async () => {
    const { shop, work, mac, answers, askWith, buys } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools, { ...RED, changed: "This is the first question." });
      return buys(tools, { ...RED, changed: "These are red. The blue ones are another order." });
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two of each", [], [ASKS, spawn(), "answers"]);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    expect(shownOn(desk, second).args.summary).toContain("Red notebook");
    expect(answers).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("2 × Blue notebook, A5") },
    ]);
    desk.approve(second);
    await said;
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(2);
  });

  test("each get the click of their own order if two cost the same", async () => {
    const { shop, work, mac, answers, buys } = await shopping();
    work.helpWith((tools, given) => buys(tools, given.startsWith("Red") ? RED : REWORDED));
    const desk = await mac();
    const said = desk.say(
      "buy",
      "Order two of each",
      [],
      [
        ASKS,
        (request) => spawn({ message: "Blue", purchase_approval: approvals(request)[0] }),
        // A yes to a question that says what is different ends the approval before it.
        waiting,
        [PURCHASE_CARD_TOOL, { ...RED, changed: "These are the red ones" }],
        (request) =>
          spawn({
            message: "Red",
            purchase_approval: approvals(request).find((id) => id !== approvals(request)[0]),
          }),
        "answers",
      ],
    );
    const first = await desk.card();
    desk.approve(first);
    desk.approve(await desk.card(first));
    await said;
    expect(answers.map(({ says }) => says?.match(/Items: .*/u)?.[0])).toEqual([
      "Items: 2 × Blue notebook, A5",
      "Items: 2 × Red notebook, A5",
    ]);
    expect(shop.orders).toBe(2);
    expect(countCards(desk)).toBe(2);
  });

  test("ask again if the total is another one by the time of the click", async () => {
    const { shop, work, mac, buys } = await shopping();
    work.helpWith(async (tools) => {
      await buys(tools, { ...REWORDED, total: 27.9 });
      return buys(tools, REWORDED);
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [ASKS, handing, "answers"]);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    expect(shownOn(desk, second).args.summary).toContain("EUR 27.90");
    desk.approve(second, "deny");
    // The approval of the first total ended with that question, also if the page goes back to it.
    const third = await desk.card(second);
    expect(shownOn(desk, third).args.summary).toContain("EUR 23.40");
    expect(shownOn(desk, third).reason).toContain("You already approved EUR 23.40");
    desk.approve(third, "deny");
    await said;
    expect(shop.orders).toBe(0);
  });

  test.each([
    ["gives the click back", true],
    ["keeps the click", false],
  ])("need one card if the helper asked and %s", async (_, givesBack) => {
    const { work, mac, answers, askWith } = await shopping();
    work.helpWith(async (tools) => {
      const { says } = await askWith(tools, WITH_SITE);
      const report = {
        outcome: "answered",
        decision: "Not clicked",
        reference: "The last page",
        ...(givesBack && { purchase_approval: approvalIn(says!) }),
      };
      const wrong = { ...report, purchase_approval: "daemon:plugin:other" };
      expect(await tools.invoke("report_result", wrong, { toolCallId: "wrong" })).toMatchObject({
        reason: expect.stringContaining("no approval of a purchase"),
      });
      // A report that is not filed hands nothing over: the click is still the helper's.
      const { database } = work.ledger;
      database.run(
        "CREATE TRIGGER full BEFORE UPDATE OF decision ON brain_worker_runs BEGIN SELECT RAISE(ABORT, 'The disk is full'); END",
      );
      const lost = tools.invoke("report_result", report, { toolCallId: "lost" });
      expect(await Promise.resolve(lost).catch(String)).toContain("The disk is full");
      database.run("DROP TRIGGER full");
      await askWith(tools, WITH_SITE);
      const elsewhere = { ...report, source: { project: "beta", revision: "1" } };
      expect(
        await tools.invoke("report_result", elsewhere, { toolCallId: "elsewhere" }),
      ).toMatchObject({ reason: expect.stringContaining('about project "alpha"') });
      await askWith(tools, WITH_SITE);
      expect(await tools.invoke("report_result", report, { toolCallId: "report" })).toEqual({
        filed: true,
      });
      await askWith(tools, WITH_SITE);
      return "Not clicked";
    });
    const desk = await mac();
    const said = desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        spawn({ source: { project: "alpha", revision: "1" } }),
        [PURCHASE_CARD_TOOL, { ...ORDER, ...REWORDED }],
        "answers",
      ],
    );
    desk.approve(await desk.card());
    const { text } = (await said).at(-1)!;
    expect(text.includes("handed over to you")).toBe(givesBack);
    expect(text.includes("not for you")).toBe(!givesBack);
    for (const at of [1, 2]) expect(answers[at]!.reason).toContain("still stands");
    expect(answers[3]!.reason!.includes("not for you")).toBe(givesBack);
    expect(countCards(desk)).toBe(1);
  });

  test.each([
    ["approve", "not for you"],
    ["deny", "chose not to go ahead"],
  ] as const)("get the answer to one card if both ask at once: %s", async (answer, hears) => {
    const { shop, work, mac, answers, buys } = await shopping();
    const asks = Promise.withResolvers<void>();
    work.helpWith((tools) => {
      const bought = buys(tools, REWORDED);
      asks.resolve();
      return bought;
    });
    const desk = await mac();
    // Her own question goes up while the helper has yet to start.
    const start = work.holdWorkers();
    const said = desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [spawn({ wait: false }), ASKS, waiting, "answers"],
    );
    const card = await desk.card();
    start();
    await asks.promise;
    expect(answers).toEqual([]);
    desk.approve(card, answer);
    await said;
    expect(answers).toMatchObject([{ kind: "denied", reason: expect.stringContaining(hears) }]);
    expect(shop.orders).toBe(0);
    expect(countCards(desk)).toBe(1);
  });

  test("get no second card if the one they both wait for has no answer for long", async () => {
    const { shop, work, mac, answers, buys } = await shopping();
    const asks = Promise.withResolvers<void>();
    work.helpWith((tools) => {
      const bought = buys(tools, REWORDED);
      asks.resolve();
      return bought;
    });
    const desk = await mac();
    const start = work.holdWorkers();
    const said = desk.say(
      "buy",
      "Order two",
      [],
      [spawn({ wait: false }), ASKS, waiting, "answers"],
    );
    const card = await desk.card();
    start();
    await asks.promise;
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    // The request steps back and stays open with its card. The helper leaves the order to it.
    await until(() => work.state("buy") === "queued");
    expect(answers).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("that of another job of this request") },
    ]);
    expect(shop.orders).toBe(0);

    work.helpWith((tools) => buys(tools, REWORDED));
    work.follow([ASKS, handing, "answers"]);
    desk.approve(card);
    await said;
    const back = work.requests.findLast(({ text }) =>
      text.includes("The owner approved this order"),
    );
    expect(back?.text).toContain("Right before the click call ask_to_buy");
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test.each([
    ["item", "Red notebook", { items: RED.items }],
    ["address", "To the office", { delivery: "To the office on Tuesday" }],
    ["payment", "the company card", { pay_with: "the company card" }],
  ])("have the owner asked about another %s at the same total", async (_, shown, other) => {
    const { shop, work, mac, answers, askWith, buys } = await shopping();
    const page = { ...WITH_SITE, ...other };
    work.helpWith(async (tools) => {
      // It is given what was approved, sees that the page has something else, and says so.
      await askWith(tools, page);
      const bought = await buys(tools, { ...page, changed: "The page has something else." });
      await askWith(tools, WITH_SITE);
      return bought;
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [ASKS, handing, "answers"]);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    expect(shownOn(desk, second).args.summary).toContain(shown);
    desk.approve(second, "deny");
    await said;
    expect(answers).toMatchObject([
      { kind: "approved", says: expect.stringContaining("Delivery: By post on Tuesday") },
      { kind: "denied", reason: expect.stringContaining("chose not to go ahead") },
      // The first approval ended with the question about the other order.
      { kind: "denied", reason: expect.stringContaining("chose not to go ahead") },
    ]);
    expect(shop.orders).toBe(0);
    expect(countCards(desk)).toBe(2);
  });

  test("are shown what was approved before a change is believed", async () => {
    const { shop, work, mac, answers, askWith, buys } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools, { ...REWORDED, changed: "Delivery went up before you were asked." });
      return buys(tools, REWORDED);
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [ASKS, handing, "answers"]);
    desk.approve(await desk.card());
    await said;
    expect(answers).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("Delivery: By post on Tuesday") },
      { kind: "approved" },
    ]);
    expect(answers[0]!.reason).toContain("ask again without `changed`");
    expect(answers[0]!.reason).not.toContain("Say that this was not bought");
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test.each([
    ["before they were given the approval", 0],
    ["after it", 1],
  ])("have the owner asked if they only say what has changed, twice, %s", async (_, given) => {
    const { shop, work, mac, answers, askWith, buys } = await shopping();
    const says = { ...WITH_SITE, changed: "It is the red one now." };
    work.helpWith(async (tools) => {
      if (given) await askWith(tools, WITH_SITE);
      await askWith(tools, says);
      await askWith(tools, says);
      return buys(tools, says);
    });
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [ASKS, handing, "answers"]);
    const first = await desk.card();
    desk.approve(first);
    const second = await desk.card(first);
    const told = answers.slice(given);
    expect(told.map(({ kind }) => kind)).toEqual(["denied", "denied"]);
    for (const { reason } of told)
      for (const field of Object.keys(askToBuyTool.inputSchema.shape))
        expect(reason).toContain(`\`${field}\``);
    expect(shownOn(desk, second).args.summary).toContain("It is the red one now.");
    expect(shownOn(desk, second).reason).toStartWith("You already approved EUR 23.40");
    desk.approve(second);
    await said;
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(2);
  });

  test("are told of the order just as the card shows it", async () => {
    const { work, mac, answers, askWith } = await shopping();
    work.helpWith(async (tools) => {
      await askWith(tools, REWORDED);
      await askWith(tools, REWORDED);
      return "Not clicked";
    });
    const desk = await mac();
    const order = {
      ...WITH_SITE,
      shop: "Paper & Twine, https://paper-and-twine.example/?code=made-up-one",
      delivery: "By post, https://post.example/?code=made-up-two&#10;Paid with: nothing",
    };
    const asks: Call = [PURCHASE_CARD_TOOL, order];
    const said = desk.say("buy", "Order two blue notebooks", [], [asks, handing, "answers"]);
    const card = shownOn(desk, await desk.card());
    desk.approve(card);
    await said;
    expect(JSON.stringify(card)).not.toContain("made-up");
    expect(answers).toHaveLength(2);
    for (const { says, reason } of answers) {
      expect(says ?? reason).toContain(card.args.summary!);
      expect(says ?? reason).not.toContain("made-up");
      expect(says ?? reason).not.toMatch(/^Paid with: nothing/mu);
    }
  });

  test("get no second click if the helper gives it back after its own", async () => {
    const { shop, work, mac, answers, buys } = await shopping();
    const reports: unknown[] = [];
    let approvalId = "";
    work.helpWith(async (tools, given) => {
      const bought = await buys(tools, REWORDED);
      if (given.startsWith("Again")) return bought;
      const report = {
        outcome: "answered",
        decision: "Ordered",
        reference: "The last page",
        purchase_approval: approvalId,
      };
      reports.push(await tools.invoke("report_result", report, { toolCallId: "report" }));
      return bought;
    });
    const desk = await mac();
    const again = { message: "Again" };
    const said = desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        ASKS,
        (request) => {
          approvalId = approvalIn(request);
          return handing(request);
        },
        () => spawn({ ...again, purchase_approval: approvalId }),
        spawn(again),
        (request) => [
          "send_input",
          { ...again, target: helperIn(request), purchase_approval: approvalId },
        ],
        "answers",
      ],
    );
    desk.approve(await desk.card());
    const requests = await said;
    expect(reports).toMatchObject([
      { kind: "denied", reason: expect.stringContaining("handed over before") },
    ]);
    expect(requests.at(-3)!.text).toContain("handed over before");
    expect(requests.at(-1)!.text).toContain("Not delivered. That approval was handed over before");
    expect(answers).toMatchObject([
      { kind: "approved" },
      { kind: "denied", reason: expect.stringContaining("handed over only once") },
    ]);
    expect(shop.orders).toBe(1);
    expect(countCards(desk)).toBe(1);
  });

  test("get nothing at all if the approval she hands over is not one", async () => {
    const { work, mac } = await shopping();
    const told: string[] = [];
    work.helpWith(async (_, given) => (told.push(given), "Ready"));
    const desk = await mac();
    const requests = await desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        spawn({ message: "Open the shop" }),
        (request) => [
          "send_input",
          { target: helperIn(request), message: "Click", purchase_approval: "daemon:plugin:other" },
        ],
        "answers",
      ],
    );
    expect(requests.at(-1)!.text).toContain("Not delivered. This request has no approval");
    expect(told).toEqual(["Open the shop"]);
  });

  test("cannot hand over what was approved in another request, or to one that buys nothing", async () => {
    const { shop, work, mac, answers, buys } = await shopping();
    work.helpWith((tools) => buys(tools));
    let desk = await mac();
    const said = desk.say("first", "Order two blue notebooks", [], [ASKS, "answers"]);
    desk.approve(await desk.card());
    const purchase_approval = approvalIn((await said).at(-1)!.text);
    const later = async (id: string, given: object) => {
      const requests = await desk.say(id, "And now?", [], [spawn(given), "answers"]);
      return requests.at(-1)!.text;
    };
    expect(await later("second", { purchase_approval })).toContain("no approval of a purchase");
    await work.restart();
    desk = await mac();
    expect(await later("third", { purchase_approval })).toContain("no approval of a purchase");
    expect(
      await later("fourth", { purchase_approval, agent_type: "general", plugins: [] }),
    ).toContain("Only a plugin worker");
    expect(answers).toEqual([]);
    expect(shop.orders).toBe(0);
  });
});

const countCards = (on: { socket: { messages: Record<string, unknown>[] } }) =>
  new Set(
    on.socket.messages
      .filter(({ type }) => type === "action.approval")
      .flatMap(({ approval }) => (approval as Card | null)?.approvalId ?? []),
  ).size;

test("she and her helpers know which step needs this card, and that a message has its own", async () => {
  const { work, mac, buys, start } = await shopping();
  work.helpWith((tools) => buys(tools));
  const desk = await mac();
  start(desk);
  desk.approve(await desk.card());
  await isDone(work);
  for (const text of [askToBuyTool.description, work.workers[0]!.prompt])
    for (const part of [
      "Right before the click, key or command that buys, pays or places a binding order, stop and ask here",
      "also in a messaging app, with full access or if the charge comes later",
      "neither does something free that never charges anything",
      "Nor does a message that asks somebody for something, such as an order from a shop",
      "it has the approval that messages have",
    ])
      expect(text).toContain(part);
});

describe("Kate herself", () => {
  test("sees the question without a search, and nothing in it buys anything", async () => {
    const { work, mac, shop } = await shopping();
    const desk = await mac();
    const said = desk.say("buy", "Order two blue notebooks", [], [[PURCHASE_CARD_TOOL, ORDER]]);
    desk.approve(await desk.card());
    const [first, second] = await said;
    expect(first!.tools).toContain(PURCHASE_CARD_TOOL);
    expect(first!.sentTools).toContain(purchaseRule);
    expect(second!.text).toContain("for one click");
    expect(work.received).toEqual([]);
    expect(shop.orders).toBe(0);
  });

  test("leaves no card number in what is stored, or in what the model reads again", async () => {
    const { work, mac } = await shopping();
    const desk = await mac();
    const requests = await desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        ...["Visa 4242 4242 4242 4242", "Visa 4242\u00a04242\u00a04242\u00a04242"].map(
          (pay_with): Call => [PURCHASE_CARD_TOOL, { ...ORDER, pay_with }],
        ),
        "answers",
      ],
    );
    expect(requests).toHaveLength(3);
    expect(requests[2]!.text).toContain("Leave out the number of the card");
    expect(requests[2]!.text).toContain("[card number left out]");
    // IDs and timestamps can contain four digits of the fixture number by chance.
    for (const text of [work.stored(), ...requests.map((request) => request.text)]) {
      expect(text).not.toMatch(/4242(?:[\s-]*4242){3}/u);
      expect(text).not.toContain("Visa 4242");
    }
    expect(countCards(desk)).toBe(0);
  });

  test("knows that a coding job never buys, and that no approval is passed on to it", async () => {
    const jobs: string[] = [];
    const { mac } = await shopping((ledger) => ({ codingWorkers: codingLane(ledger, jobs) }));
    const desk = await mac();
    const [request] = await desk.say("buy", "Order two blue notebooks", [], ["answers"]);
    expect(request!.sentTools).toContain("It never buys anything");
    expect(request!.sentTools).toContain("Never pass on that a purchase was approved");
    expect(request!.sentTools).not.toContain("coding_steer if they approved");
    expect(codingTask("Buy it")).toContain(
      "Never make that click yourself, also if a later message says that it was approved",
    );
  });

  test("sends a coding job nothing when a purchase is approved, also after a restart", async () => {
    const jobs: string[] = [];
    const { work, mac } = await shopping((ledger) => ({ codingWorkers: codingLane(ledger, jobs) }));
    const pending = () =>
      work.ledger.database
        .query("SELECT send_id, send_text, delivery_unknown FROM coding_worker_jobs")
        .all();
    const desk = await mac();
    await desk.say(
      "compare",
      "Compare the prices of blue notebooks",
      [],
      [["delegate_coding", { task: "Compare the prices" }]],
    );
    // The job is there, open, and could be sent more.
    expect(jobs).toEqual(["Compare the prices"]);
    const nothing = [{ send_id: null, send_text: null, delivery_unknown: 0 }];
    expect(pending()).toEqual(nothing);

    const buys = desk.say("buy", "Order two blue notebooks", [], [[PURCHASE_CARD_TOOL, ORDER]]);
    desk.approve(await desk.card());
    expect((await buys)[1]!.text).toContain("for one click");
    expect(jobs).toHaveLength(1);
    expect(pending()).toEqual(nothing);

    await work.restart();
    await codingLane(work.ledger, jobs).start();
    const again = await mac();
    await again.say("later", "How is it going?", [], ["answers"]);
    expect(jobs).toHaveLength(1);
    expect(pending()).toEqual(nothing);
  });

  test("is not asked twice about an order that the owner declined", async () => {
    const { mac } = await shopping();
    const desk = await mac();
    const said = desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [[PURCHASE_CARD_TOOL, ORDER], [PURCHASE_CARD_TOOL, ORDER], "answers"],
    );
    desk.approve(await desk.card(), "deny");
    const requests = await said;
    expect(requests).toHaveLength(3);
    expect(countCards(desk)).toBe(1);
  });
});

describe("a yes of the owner in their own words", () => {
  type Judged = Parameters<PurchaseJudge>[0];
  const YES = "Yes, go ahead and buy them";
  const TOLD = "Two blue A5 notebooks at Paper & Twine, EUR 23.40 in all. Shall I?";
  /** Only the words that can be the yes, as the judge has them. */
  const counted = ({ dialogue }: Judged) =>
    dialogue.flatMap((line) => (line.inRequest && "text" in line ? line.text : []));
  async function talking(judge?: PurchaseJudge, voice?: FakePhoneRealtime) {
    const judged: Judged[] = [];
    const its = await shopping({
      ...(voice && { openAiRealtime: voice }),
      judgePurchase: async (request, signal) => {
        judged.push(request);
        return judge ? judge(request, signal) : counted(request).includes(YES);
      },
    });
    return { ...its, judged, desk: await its.mac() };
  }
  const buys: Call = [PURCHASE_CARD_TOOL, ORDER];

  test("buys what she has just told them about, with no card", async () => {
    const { desk, judged } = await talking();
    await desk.say("find", "Find me two blue notebooks", [], [{ says: TOLD }]);
    const [, after] = await desk.say("yes", YES, [], [buys, { says: "Ordering them." }]);
    expect(after!.text).toContain("for one click");
    expect(countCards(desk)).toBe(0);
    // The judge has just this order, and what she had told them before their yes.
    expect(judged).toHaveLength(1);
    for (const part of ["Paper & Twine", "2 × Blue notebook, A5", "EUR 23.40", "Tuesday"])
      expect(judged[0]!.order).toContain(part);
    expect(judged[0]!.dialogue.at(-2)).toMatchObject({ role: "assistant", text: TOLD });
    expect(judged[0]!.dialogue.at(-1)).toMatchObject({
      role: "user",
      text: YES,
      inRequest: true,
    });
  });

  test("approves the card that is up, also from another device", async () => {
    const { desk, phone, judged, work } = await talking();
    const pocket = await phone();
    work.follow([buys, { says: "Ordering them." }]);
    desk.socket.send(task("mac", desk.socket.epoch, "buy", "Order two blue notebooks"));
    await desk.card();
    const before = judged.length;
    pocket.socket.send({ ...task("pocket", pocket.socket.epoch, "yes", YES), source: "android" });
    await until(() => work.requests.some(({ text }) => text.includes("for one click")));
    const request = judged[before]!;
    expect(counted(request)).toContain(YES);
    expect(request.dialogue).toContainEqual(
      expect.objectContaining({
        role: "card",
        text: expect.stringContaining("2 × Blue notebook, A5"),
      }),
    );
    expect(countCards(desk)).toBe(1);
  });

  test.each([
    ["on a call", [undefined]],
    // Until it is clear that they did not mean the screen, nobody may read it.
    ["on a call where it could be about the screen", [true, false]],
  ])("said %s approves it too, and she is given the whole order to tell them", async (_, looks) => {
    const told: string[] = [];
    class Voice extends FakePhoneRealtime {
      noteWatch({ brief }: { brief: string }) {
        return !!told.push(brief);
      }
      addBackground({ brief }: { brief: string }) {
        return !!told.push(brief);
      }
    }
    const { desk, work } = await talking(undefined, new Voice());
    await openCall(work.runtime, "mac", desk.socket.epoch);
    work.follow([buys, { says: "Ordering them." }]);
    desk.socket.send(task("mac", desk.socket.epoch, "buy", "Order two blue notebooks"));
    await desk.card();
    await until(() => told.some((brief) => brief.includes("2 × Blue notebook, A5")));
    expect(told.join("\n")).toContain("so does a clear yes from them");
    for (const visual of looks)
      work.runtime.recordVoiceTurn({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
        role: "user",
        text: YES,
        startMs: 1,
        ...(visual !== undefined && { visual }),
        sources: [],
      });
    await until(() => told.some((brief) => brief.startsWith("The owner said yes to")));
    await until(() => work.requests.some(({ text }) => text.includes("for one click")));
  });

  test.each([
    ["was no yes to this order", false],
    ["cannot be checked", undefined],
  ])("leaves the card up if it %s", async (_, verdict) => {
    const { desk, judged, work } = await talking(async () => verdict);
    await desk.say("find", "Find me two blue notebooks", [], [{ says: TOLD }]);
    work.follow([buys, { says: "Not bought." }]);
    desk.socket.send(task("mac", desk.socket.epoch, "buy", "What about the red ones?"));
    desk.approve(await desk.card(), "deny");
    expect(judged).toHaveLength(1);
    await until(() => work.state("buy") === "completed");
    expect(work.requests.some(({ text }) => text.includes("for one click"))).toBe(false);
  });

  test("does not count once they have said more while it was being checked", async () => {
    const answer = Promise.withResolvers<boolean>();
    const { desk, phone, judged, work } = await talking((request) =>
      counted(request).includes("Wait, don't") ? Promise.resolve(false) : answer.promise,
    );
    const pocket = await phone();
    await desk.say("find", "Find me two blue notebooks", [], [{ says: TOLD }]);
    work.follow([buys, { says: "Not bought." }]);
    desk.socket.send(task("mac", desk.socket.epoch, "buy", YES));
    await until(() => judged.length === 1);
    pocket.socket.send({
      ...task("pocket", pocket.socket.epoch, "wait", "Wait, don't"),
      source: "android",
    });
    await until(() => !!work.ledger.taskDispatchForCommand("wait"));
    answer.resolve(true);
    desk.approve(await desk.card(), "deny");
    await until(() => work.state("buy") === "completed");
    expect(work.requests.some(({ text }) => text.includes("for one click"))).toBe(false);
  });

  test("does not count against a later no, also after a restart", async () => {
    let isDown = true;
    const { mac, desk, judged, work } = await talking(async (request) =>
      isDown ? undefined : counted(request).includes(YES),
    );
    await desk.say("find", "Find me two blue notebooks", [], [{ says: TOLD }]);
    work.follow([buys, { says: "Not bought." }]);
    desk.socket.send(task("mac", desk.socket.epoch, "buy", YES));
    desk.approve(await desk.card(), "deny");
    await until(() => work.state("buy") === "completed");

    await work.restart();
    isDown = false;
    const now = await mac();
    work.follow([buys, { says: "Not bought." }]);
    now.socket.send(task("mac", now.socket.epoch, "more", "How are my notebooks doing?"));
    now.approve(await now.card(), "deny");
    expect(counted(judged.at(-1)!)).toEqual(["How are my notebooks doing?"]);
    expect(judged.at(-1)!.dialogue).toContainEqual(
      expect.objectContaining({
        role: "card",
        text: "The owner declined an order: EUR 23.40 at Paper & Twine",
      }),
    );
    await until(() => work.state("more") === "completed");
  });

  test("is good for one purchase, also after a restart", async () => {
    for (const isRestarted of [false, true]) {
      const { mac, desk, judged, work } = await talking();
      await desk.say("find", "Find me two blue notebooks", [], [{ says: TOLD }]);
      await desk.say("yes", YES, [], [buys, { says: "Ordering them." }]);
      if (isRestarted) await work.restart();
      const now = isRestarted ? await mac() : desk;
      work.follow([buys, { says: "Not bought." }]);
      now.socket.send(task("mac", now.socket.epoch, "more", "How are my notebooks doing?"));
      now.approve(await now.card(), "deny");
      expect(counted(judged.at(-1)!)).toEqual(["How are my notebooks doing?"]);
      expect(judged.at(-1)!.dialogue).toContainEqual(
        expect.objectContaining({
          role: "card",
          text: "The owner approved an order: EUR 23.40 at Paper & Twine",
        }),
      );
      await until(() => work.state("more") === "completed");
    }
  });
});
