/**
 * A later look at what became of a purchase. The daemon, its sockets, its cards and the browser
 * plugin are real, the models are scripted, and the shop is a made-up one on this machine.
 */
import { describe, expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { onOwnClock } from "@overseer/test-support/clock";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import {
  LOOK_BROKE_OFF,
  openingOf,
  reopenable,
  type RequestCall,
  waitToLook,
  waitToLookTool,
} from "./purchase-look.ts";
import { type Call, CARDS, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const SITE = "https://paper-and-twine.example";
const ORDERS = `${SITE}/orders`;
const CHECKOUT = `${SITE}/checkout`;

describe("what counts as opening an address", () => {
  test("is a call with one address, whatever else it says", () => {
    expect(openingOf({ url: ORDERS })?.address).toBe(ORDERS);
    expect(openingOf({ url: ORDERS, tab_id: "tab-7", target: null })).toEqual({
      address: ORDERS,
      arguments: { url: ORDERS, tab_id: "tab-7", target: null },
    });
  });

  test.each([
    ["a script with an address in it", { code: `location.href = "${ORDERS}"` }],
    ["a script in that argument", { url: `javascript:fetch("${ORDERS}")` }],
    ["words with an address in them", { url: `Open ${ORDERS}` }],
    ["an address that is typed", { operation: "type_text", text: ORDERS }],
    ["two addresses", { url: ORDERS, referrer: CHECKOUT }],
    ["no address", { url: null }],
    ["another argument's address", { options: { url: ORDERS } }],
  ])("is not %s", (_, args) => {
    expect(openingOf(args as Record<string, unknown>)).toBeUndefined();
  });
});

const call = (more: Partial<RequestCall> = {}): RequestCall => ({
  plugin: "browser",
  server: "browser",
  tool: "act",
  state: "done",
  ...more,
});

describe("what a look may open again", () => {
  const opens = (url: string, more: Partial<RequestCall> = {}) =>
    call({ tool: "open", opens: openingOf({ url })!, ...more });
  const approval = call({ purchase: {}, state: "approved" });
  const again = (...calls: RequestCall[]) =>
    reopenable(calls, approval).map(({ opens: { address } }) => address);

  test("is what was opened after the last call that can have paid", () => {
    expect(again(opens(CHECKOUT), approval, call(), opens(ORDERS))).toEqual([ORDERS]);
    expect(again(approval, call(), opens(ORDERS), opens(ORDERS))).toEqual([ORDERS]);
    // A click whose answer never came may be the one that paid.
    expect(again(approval, call({ state: "unknown" }), opens(ORDERS))).toEqual([ORDERS]);
    expect(again(approval, call({ state: "approved" }), opens(ORDERS))).toEqual([ORDERS]);
  });

  test("is nothing that was opened before it, also if it was opened again since", () => {
    expect(again(opens(CHECKOUT), approval, call(), opens(CHECKOUT))).toEqual([]);
    expect(again(opens(CHECKOUT), approval, call(), opens(`${CHECKOUT}#pay`))).toEqual([]);
    expect(again(approval, opens(CHECKOUT), call(), opens(CHECKOUT))).toEqual([]);
    expect(again(approval, opens(ORDERS), call())).toEqual([]);
    expect(again(approval, call(), opens(ORDERS), call())).toEqual([]);
  });

  test("is nothing if opening an address may itself have been the payment", () => {
    expect(again(approval, opens(`${SITE}/pay?order=7`))).toEqual([]);
    expect(again(call(), approval, opens(`${SITE}/pay?order=7`))).toEqual([]);
    // Neither of these was carried out, so neither can have paid.
    expect(again(approval, call({ state: "not_run" }), opens(ORDERS))).toEqual([]);
    expect(again(approval, call({ state: "declined" }), opens(ORDERS))).toEqual([]);
    const other = call({ purchase: {}, state: "approved" });
    expect(again(approval, other, opens(ORDERS))).toEqual([]);
  });

  test("is nothing that did not open", () => {
    for (const state of ["refused", "unknown", "not_run"] as const)
      expect(again(approval, call(), opens(ORDERS, { state }))).toEqual([]);
  });
});

describe("waiting between two looks", () => {
  test("takes as long as she says", async () => {
    await onOwnClock(async () => {
      const before = Date.now();
      expect(await waitToLook({ minutes: 0.05 }, undefined)).toMatchObject({ kind: "done" });
      expect(Date.now() - before).toBe(3_000);
    });
  });

  test("ends at once if the look is stopped", async () => {
    const stop = new AbortController();
    const waited = waitToLook({ minutes: 600 }, stop.signal);
    stop.abort();
    expect(await waited).toMatchObject({ kind: "denied" });
    // Neither does one that was stopped before begin to wait.
    expect(await waitToLook({ minutes: 600 }, stop.signal)).toMatchObject({ kind: "denied" });
  });

  test.each([[{}], [{ minutes: 0 }], [{ minutes: -5 }], [{ minutes: "soon" }]])(
    "is refused for %j",
    async (args) => {
      expect(await waitToLook(args, undefined)).toMatchObject({ kind: "denied" });
    },
  );
});

/** It counts its orders, and lists the last one only once it is told to. */
function openShop() {
  const shop = { orders: 0, isListed: false, isTabGone: false, opened: 0, url: "" };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "POST") {
        shop.orders++;
        return new Response("One moment");
      }
      if (shop.isTabGone) return new Response("", { status: 410 });
      if (!request.url.endsWith("/orders")) return new Response("Check your order");
      shop.opened++;
      return new Response(shop.isListed ? "PT-1001, order received" : "No orders");
    },
  });
  onCleanup(() => http.stop(true));
  shop.url = `http://127.0.0.1:${http.port}`;
  return shop;
}

const spawn = (message: string, more: object = {}): Call => [
  "spawn_agent",
  { task_name: message, message, plugins: ["messenger"], ...more },
];
const approvalIn = (text: string) => text.match(/daemon:plugin:[\w-]+/gu)!.at(-1)!;
const later = (request: string) => spawn("Look", { look_after_purchase: approvalIn(request) });

type Does = (tools: ReturnType<typeof handsOf>) => Promise<string>;
/** What a scripted worker does with its tools. */
function handsOf(binding: OperatorToolBinding, url: string) {
  let calls = 0;
  const invoke = async (name: string, args: unknown) =>
    JSON.stringify(await binding.invoke(name, args, { toolCallId: `call-${++calls}` }));
  const uses = (tool: string, args: object) =>
    invoke("codemode", {
      code: `return await tools.messenger.${tool}(${JSON.stringify(args)});`,
    });
  return {
    names: binding.tools.map(({ name }) => name),
    asks: () =>
      invoke(PURCHASE_CARD_TOOL, {
        shop: "Paper & Twine",
        items: [{ name: "Blue notebook, A5", quantity: 2 }],
        total: 23.4,
        currency: "EUR",
      }),
    uses,
    click: () => uses("submit", { target: `${url}/order` }),
    opens: (path: string, tab_id = "tab-1") => uses("open_page", { url: url + path, tab_id }),
    waits: (minutes = 0.0001) => invoke(waitToLookTool.name, { minutes }),
  };
}

/** The payment page hangs after its one click, and the order is not listed yet. */
const BUYS: Does = async ({ opens, asks, click }) => {
  await opens("/checkout");
  const answer = await asks();
  await click();
  return `${answer} ${await opens("/orders")}`;
};

async function shopping(looks: Does, buys: Does = BUYS) {
  const shop = openShop();
  const work = await startTypedWork({
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
  });
  work.ledger.plugins.setPermissionTier("messenger", "full_access");
  work.helpWith((binding, given) =>
    (given.startsWith("Look") ? looks : buys)(handsOf(binding, shop.url)),
  );
  const desk = await work.owner("mac", undefined, CARDS);
  /** She buys, has a worker look later, and answers. */
  async function order(calls: Parameters<typeof desk.say>[3] = [spawn("Buy"), later, "answers"]) {
    const said = desk.say("buy", "Order two blue notebooks", [], calls);
    desk.approve(await desk.card());
    return said;
  }
  return {
    shop,
    work,
    desk,
    order,
    async leaves() {
      desk.socket.close();
      await until(() => !work.runtime.appConnected("mac"));
    },
    posts: () =>
      work.ledger
        .replay("mac", 0)
        .events.filter(({ eventId }) => eventId.startsWith("own-post:"))
        .map(({ payload }) => (payload as { text: string }).text),
    items: () => work.ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
    writing: () => work.requests.filter(({ tools }) => tools.includes("write_to_owner")),
  };
}

describe("a later look", () => {
  test("goes on after her answer, reads the list again, and its result reaches the owner", async () => {
    const isAnswered = Promise.withResolvers<void>();
    const seen: string[] = [];
    const at = await shopping(async ({ opens, waits }) => {
      seen.push(await opens("/orders"));
      await isAnswered.promise;
      seen.push(await waits(), await opens("/orders"));
      return "The order is listed as PT-1001.";
    });
    const requests = await at.order();
    // Her answer is there although the look goes on, and it had come back at once.
    expect(requests.at(-1)!.text).toContain("look_after_purchase");
    expect(at.work.state("buy")).toBe("completed");
    await at.leaves();
    await until(() => at.items().length === 1, "the answer to reach the inbox");
    expect(at.writing()).toEqual([]);

    at.shop.isListed = true;
    at.work.follow([
      (request) => [
        "write_to_owner",
        { message: "It went through.", covers: [request.match(/task-buy[\w:.-]*/gu)!.at(-1)!] },
      ],
    ]);
    isAnswered.resolve();
    await until(() => at.posts().length === 1, "her own post");
    expect(at.posts()).toEqual(["It went through."]);
    expect(at.writing()[0]!.text).toContain("The order is listed as PT-1001.");
    expect(seen[0]).toContain("No orders");
    expect(seen.at(-1)).toContain("PT-1001, order received");
    expect(at.shop.orders).toBe(1);
  });

  test("cannot click, type, ask or open anything else, whatever the plugin may do", async () => {
    const tried: string[] = [];
    let names: string[] = [];
    const at = await shopping(async (tools) => {
      ({ names } = tools);
      tried.push(
        await tools.click(),
        await tools.asks(),
        await tools.uses("remember", { text: "A note" }),
        await tools.opens("/checkout"),
        await tools.opens("/orders?again=1"),
        // The same address in another tab is not the same call.
        await tools.opens("/orders", "tab-2"),
      );
      return tools.uses("look", { text: "The open tab" });
    });
    await at.order();
    await until(() => at.work.notes.includes("look The open tab"));
    expect(names).toContain(waitToLookTool.name);
    expect(names).not.toContain(PURCHASE_CARD_TOOL);
    for (const answer of [tried[0]!, ...tried.slice(2)]) {
      expect(answer).toContain("did not run");
      expect(answer).toContain("only looks at what became of a purchase");
      expect(answer).toContain("/orders");
    }
    expect(tried[1]).toContain("denied");
    expect(at.work.notes).not.toContain("remember A note");
    expect(at.shop.orders).toBe(1);
    const { prompt } = at.work.workers.at(-1)!;
    expect(prompt).toContain(`"url":"${at.shop.url}/orders"`);
    expect(prompt).not.toContain(`"url":"${at.shop.url}/checkout"`);
  });

  test("only reads the open tab if a script followed the list of orders", async () => {
    const tried: string[] = [];
    const at = await shopping(
      async ({ opens }) => {
        tried.push(await opens("/orders"));
        return "Still open";
      },
      async (tools) => {
        const answer = await BUYS(tools);
        await tools.uses("remember", { text: "A script in the page" });
        return answer;
      },
    );
    await at.order();
    await until(() => tried.length === 1);
    expect(tried[0]).toContain("may be out of date");
    expect(at.shop.opened).toBe(1);
    expect(at.work.workers.at(-1)!.prompt).toContain("There is no address that you can open again");
  });

  test("hears that the tab is gone, and is offered no other", async () => {
    let answer = "";
    const at = await shopping(async ({ opens }) => {
      at.shop.isTabGone = true;
      return (answer = await opens("/orders"));
    });
    await at.order();
    await until(() => answer !== "");
    expect(answer).toContain("There is no such tab");
    expect(answer).not.toContain("did not run");
    expect(at.work.workers.at(-1)!.prompt).toContain("do not look for another way");
  });

  test.each([
    ["an approval nobody gave", () => spawn("Look", { look_after_purchase: "daemon:plugin:none" })],
    [
      "a worker without a plugin",
      (request: string) =>
        [
          "spawn_agent",
          { task_name: "Look", message: "Look", look_after_purchase: approvalIn(request) },
        ] as Call,
    ],
    [
      "a worker that is to click as well",
      (request: string) =>
        spawn("Look", {
          look_after_purchase: approvalIn(request),
          purchase_approval: approvalIn(request),
        }),
    ],
  ])("does not start for %s", async (_, look) => {
    const at = await shopping(async () => "Looked");
    const requests = await at.order([spawn("Buy"), look, "answers"]);
    expect(requests.at(-1)!.text).toContain("No look was started.");
    expect(at.work.workers).toHaveLength(1);
  });

  test("ends any handing over of that click", async () => {
    const at = await shopping(async () => "Looked");
    const requests = await at.order([
      spawn("Buy"),
      later,
      (request) => spawn("Click", { purchase_approval: approvalIn(request) }),
      "answers",
    ]);
    expect(requests.at(-1)!.text).toContain("its click counts as made");
  });

  test.each(["restart", "kill"] as const)(
    "breaks off with a %s, and the owner hears that the outcome is open",
    async (how) => {
      const at = await shopping(async ({ waits }) => waits(600));
      await at.order();
      await at.leaves();
      await until(() => at.items().length === 1, "the answer to reach the inbox");
      await at.work[how]();
      await until(() => at.items().length === 2, "the end of the look to reach the inbox");
      const { summary } = at.items().find(({ summary: text }) => text?.includes("broke off"))!;
      expect(summary).toContain(LOOK_BROKE_OFF);
      expect(summary).not.toContain("failed");
      expect(LOOK_BROKE_OFF).toContain("the order may have gone through");
      expect(at.shop.orders).toBe(1);
    },
  );

  test("cannot be taken up again after a restart, when nothing would hold it to reading", async () => {
    const at = await shopping(async ({ waits }) => waits(600));
    const requests = await at.order();
    const agent = requests
      .at(-1)!
      .text.match(/\bag_\w+/gu)!
      .at(-1)!;
    at.desk.socket.close();
    await at.work.restart();
    const desk = await at.work.owner("mac", undefined, CARDS);
    const said = await desk.say(
      "more",
      "And now?",
      [],
      [["send_input", { target: agent, message: "Look" }], "answers"],
    );
    expect(said.at(-1)!.text).toContain("cannot be resumed");
    expect(at.shop.orders).toBe(1);
  });

  test("keeps to reading if she sends it another instruction", async () => {
    const tried: string[] = [];
    const at = await shopping(async ({ click }) => {
      tried.push(await click());
      return "Looked";
    });
    await at.order([
      spawn("Buy"),
      later,
      (request) => [
        "send_input",
        { target: request.match(/\bag_\w+/gu)!.at(-1), message: "Look once more", interrupt: true },
      ],
      "answers",
    ]);
    await until(() => tried.length >= 1);
    for (const answer of tried) expect(answer).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });
});
