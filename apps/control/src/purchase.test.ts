/**
 * The question before the last click of a purchase. The daemon, its sockets and its cards are real,
 * the models are scripted, and the shop is a made-up one on this machine.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { type ActionApproval, PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { askToBuy, askToBuyTool, codingTask, purchaseRule } from "./purchase.ts";
import { controlPrompts } from "./prompts/index.ts";
import { type Call, type Card, codingLane, startTypedWork } from "./typed-work-fixture.ts";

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
    expect(asked[0]!.details?.details).toEqual([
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
  });

  test.each([
    ["JPY", 1200, "JPY 1,200"],
    ["KWD", 1.234, "KWD 1.234"],
    ["EUR", 0, "EUR 0.00"],
  ])("shows %s in its own digits", async (currency, total, shown) => {
    const { asked } = await put({ ...ORDER, currency, total });
    expect(asked[0]!.purchase).toEqual({ shop: ORDER.shop, price: shown });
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
    expect(card.reason).toContain("An order is about to be placed: EUR 23.40 at Paper & Twine.");
    expect(shop.orders).toBe(0);

    pocket.elsewhere(pocket.approval(await pocket.sees(card.approvalId)));
    await isDone(work);
    expect(shop.orders).toBe(1);
    expect(answers).toMatchObject([
      { kind: "approved", clicks: 1, says: expect.stringContaining("for one click") },
    ]);
    expect(work.workers[0]!.prompt).toContain(purchaseRule);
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

  test("buys nothing when the card expires", async () => {
    const { shop, work, mac, answers, buys, start } = await shopping();
    work.helpWith((tools) => buys(tools));
    const desk = await mac();
    start(desk);
    await desk.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await isDone(work);
    expect(shop.orders).toBe(0);
    expect(answers).toMatchObject([{ kind: "denied" }]);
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
const countCards = (on: { socket: { messages: Record<string, unknown>[] } }) =>
  new Set(
    on.socket.messages
      .filter(({ type }) => type === "action.approval")
      .flatMap(({ approval }) => (approval as Card | null)?.approvalId ?? []),
  ).size;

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
    for (const text of [work.stored(), ...requests.map((request) => request.text)])
      expect(text).not.toContain("4242");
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
    const waiting = () =>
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
    expect(waiting()).toEqual(nothing);

    const buys = desk.say("buy", "Order two blue notebooks", [], [[PURCHASE_CARD_TOOL, ORDER]]);
    desk.approve(await desk.card());
    expect((await buys)[1]!.text).toContain("for one click");
    expect(jobs).toHaveLength(1);
    expect(waiting()).toEqual(nothing);

    await work.restart();
    await codingLane(work.ledger, jobs).start();
    const again = await mac();
    await again.say("later", "How is it going?", [], ["answers"]);
    expect(jobs).toHaveLength(1);
    expect(waiting()).toEqual(nothing);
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
