/**
 * A later look at what became of a purchase. The daemon, its sockets, its cards and the browser
 * plugin are real, the models are scripted, and the shop is a made-up one on this machine.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { onOwnClock } from "@overseer/test-support/clock";
import { recordLegReads, withdrawLeg } from "./leg-reads.ts";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import {
  AlsoToCheck,
  LOOK_BROKE_OFF,
  LOOK_STOPPED,
  openingOf,
  reopenable,
  type RequestCall,
  waitToLook,
  waitToLookTool,
} from "./purchase-look.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { type Call, CARDS, startTypedWork } from "./typed-work-fixture.ts";
import { answerId, REPORT_RESULT_TOOL_NAME } from "./worker-results.ts";

useBrainDaemon();

const SITE = "https://paper-and-twine.example";
const ORDERS = `${SITE}/orders`;
const CHECKOUT = `${SITE}/checkout`;

describe("what counts as opening an address", () => {
  test.each([
    ["browser_open", { url: ORDERS, target: null }],
    ["browser_navigate", { url: ORDERS, tab_id: "tab-7", target: null }],
    ["navigate_page", { url: ORDERS, pageId: 2, type: "url" }],
    ["new_page", { url: ORDERS, background: true }],
  ])("is a call of %s, which does nothing else", (tool, args) => {
    expect(openingOf(tool, args)).toEqual({ address: ORDERS, arguments: args });
  });

  test.each([
    ["a button that takes an address", "press", { url: ORDERS }],
    ["a tool that nobody here knows", "open_page", { url: ORDERS }],
    ["the name of something every object has", "constructor", { url: ORDERS }],
    ["a script with an address in it", "js", { code: `location.href = "${ORDERS}"` }],
    ["a script to run in the page", "navigate_page", { url: ORDERS, initScript: "pay()" }],
    ["a way back or a reload", "navigate_page", { url: ORDERS, type: "reload" }],
    ["a script for an address", "browser_open", { url: `javascript:fetch("${ORDERS}")` }],
    ["words with an address in them", "browser_open", { url: `Open ${ORDERS}` }],
    ["an address that is typed", "browser_input", { operation: "type_text", text: ORDERS }],
    ["an argument that is new", "browser_open", { url: ORDERS, submit: true }],
    ["no address", "browser_open", { url: null }],
  ])("is not %s", (_, tool, args) => {
    expect(openingOf(tool, args)).toBeUndefined();
  });
});

const call = (more: Partial<RequestCall> = {}): RequestCall => ({
  plugin: "browser",
  server: "browser",
  tool: "act",
  state: "done",
  ...more,
});

const again = (...calls: RequestCall[]) =>
  reopenable(calls).map(({ opens: { address } }) => address);

describe("what a look may open again", () => {
  const opens = (url: string, more: Partial<RequestCall> = {}) => navigates({ url }, more);
  const navigates = (args: Record<string, unknown>, more: Partial<RequestCall> = {}) => {
    const opening = openingOf("browser_open", args);
    return call({ tool: "open", args, ...(opening && { opens: opening }), ...more });
  };
  const approval = call({ purchase: {}, state: "approved" });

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
    for (const same of [`${SITE}/shop/../checkout`, "HTTPS://Paper-and-Twine.example:443/checkout"])
      expect(again(opens(same), approval, call(), opens(CHECKOUT))).toEqual([]);
    expect(again(approval, opens(ORDERS), call())).toEqual([]);
    expect(again(approval, call(), opens(ORDERS), call())).toEqual([]);
  });

  test("is nothing that any earlier call was given, whatever else that call did", () => {
    const calls = [
      navigates({ url: CHECKOUT, timeout: 5_000 }),
      navigates({ url: CHECKOUT, initScript: "pay()" }),
      navigates({ url: CHECKOUT.replace("https://", "") }),
      navigates({ url: CHECKOUT.replace("https:", "http:") }),
      navigates({ pages: [{ href: CHECKOUT }] }),
      navigates({ code: `location.href = "${CHECKOUT}"` }),
      navigates({ code: `location.href = "${CHECKOUT.replace("https:", "")}"` }),
      navigates({ code: `location.href = "${CHECKOUT.replaceAll("/", "\\/")}"` }),
      navigates({ code: 'location.href = "/checkout"' }),
      navigates({ url: CHECKOUT, asText: true }, { isRead: true }),
    ];
    for (const earlier of calls) {
      expect(again(earlier, approval, call(), opens(CHECKOUT), opens(ORDERS))).toEqual([ORDERS]);
      expect(again(approval, earlier, call(), opens(CHECKOUT), opens(ORDERS))).toEqual([ORDERS]);
    }
    // The call that may have paid can have been the one that went there.
    expect(again(approval, calls[0]!, opens(CHECKOUT), opens(ORDERS))).toEqual([ORDERS]);
    // Reading is no payment, so it does not make what follows it safe.
    expect(again(approval, calls.at(-1)!, opens(ORDERS))).toEqual([]);
  });

  test("is nothing that was named before in another spelling of the same path", () => {
    const [plain, encoded] = [`${SITE}/caja/año nuevo`, `${SITE}/caja/a%C3%B1o%20nuevo`];
    for (const [before, since] of [
      [plain, encoded],
      [encoded, plain],
      [CHECKOUT, `${CHECKOUT}/`],
      [CHECKOUT, `${CHECKOUT}?step=2`],
      // Every other address holds the path of the first page as well.
      [CHECKOUT, SITE],
      [`${SITE}/50%zz`, `${SITE}/50%zz`],
      // A browser takes these for one page.
      ...[
        "/shop/./pay",
        "/shop/final/../pay",
        "/shop/%2e/pay",
        "/shop//pay",
        "/shop/p%61y",
      ].flatMap((path) => [
        [SITE + path, SITE + path] as const,
        [SITE + path, `${SITE}/shop/pay`] as const,
        [`${SITE}/shop/pay`, SITE + path] as const,
      ]),
    ] as const) {
      expect(again(opens(before), approval, call(), opens(since))).toEqual([]);
      const path = before.replace(SITE, "");
      for (const args of [
        { path },
        { code: `const to = done ? "" : "${path}"` },
        { code: `open("${path.replaceAll("/", "\\/")}")` },
        { url: `${SITE}/login?next=${path}` },
      ])
        expect(again(navigates(args), approval, call(), opens(since))).toEqual([]);
    }
    // In a script, nobody can tell for sure where such a path begins or ends.
    for (const path of ["/shop/o'neill/./pay", "/shop/last step/../pay now"]) {
      const code = `location.href = "${path}"`;
      expect(again(navigates({ code }), approval, call(), opens(SITE + path))).toEqual([]);
    }
    // A word is no path.
    for (const text of ["orders", "Show my orders"])
      expect(again(navigates({ text }), approval, call(), opens(ORDERS))).toEqual([ORDERS]);
    const script = navigates({ code: `location.href = "${plain.replaceAll("/", "\\/")}"` });
    expect(again(script, approval, call(), opens(plain))).toEqual([]);
  });

  test("is no address that was opened before, whatever characters stand in it", () => {
    const pay = `${SITE}/shop/pay`;
    for (const same of [
      `${SITE}/shop/last step/../pay`,
      `${SITE}/shop/pen's/../pay`,
      `${SITE}/shop/item=red/../pay`,
      `${SITE}/shop/a&b/../pay`,
      `${SITE}/shop/<"a">/../pay`,
      `${SITE}/shop/a\\/../../pay`,
      `${SITE}/shop/p\na\ty`,
      `${SITE}/shop/./pay`.replaceAll("/", "\\"),
      `${SITE}/shop/./pay`.replace("//", ""),
    ])
      for (const [before, since] of [
        [same, pay],
        [pay, same],
        [same, same],
      ] as const)
        for (const earlier of [opens(before), navigates({ url: before, initScript: "pay()" })])
          expect(again(earlier, approval, call(), opens(since), opens(ORDERS))).toEqual([ORDERS]);
  });

  test("looks at a long argument once, and only at its parts with a slash", () => {
    const words = "word ".repeat(20_000);
    const checkout = opens(`${SITE}/shop/checkout`);
    const parse = spyOn(URL, "parse");
    try {
      for (const [text, parts] of [
        ["a".repeat(100_000), 0],
        [words, 0],
        [`${words}/shop/./checkout ${words}`, 1],
        ["/shop/./checkout ".repeat(5_000), 5_000],
      ] as const) {
        parse.mockClear();
        const found = again(navigates({ text }), approval, call(), checkout);
        expect(found).toEqual(parts ? [] : [`${SITE}/shop/checkout`]);
        const looked = parse.mock.calls.map(([address]) => String(address));
        // Beside the parts: the text as a whole, and the address that is compared.
        expect(looked.length).toBe(parts + 2);
        expect(looked.join("").length).toBeLessThan(2 * text.length + 100);
      }
    } finally {
      parse.mockRestore();
    }
  });

  test("is nothing once a second purchase was approved, as it may belong to that one", () => {
    const other = call({ purchase: {}, state: "approved" });
    const declined = call({ purchase: {}, state: "declined" });
    expect(again(approval, call(), opens(ORDERS), other)).toEqual([]);
    expect(again(approval, call(), other, call(), opens(ORDERS))).toEqual([]);
    expect(again(declined, approval, call(), opens(ORDERS))).toEqual([ORDERS]);
  });

  test("is nothing if opening an address may itself have been the payment", () => {
    expect(again(approval, opens(`${SITE}/pay?order=7`))).toEqual([]);
    expect(again(call(), approval, opens(`${SITE}/pay?order=7`))).toEqual([]);
    // Neither of these was carried out, so neither can have paid.
    expect(again(approval, call({ state: "not_run" }), opens(ORDERS))).toEqual([]);
    expect(again(approval, call({ state: "declined" }), opens(ORDERS))).toEqual([]);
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
      expect(await waitToLook({ minutes: 0.05 }, undefined, new AlsoToCheck())).toMatchObject({
        kind: "done",
      });
      expect(Date.now() - before).toBe(3_000);
    });
  });

  test("ends at once if the look is stopped", async () => {
    const stop = new AbortController();
    const waited = waitToLook({ minutes: 600 }, stop.signal, new AlsoToCheck());
    stop.abort();
    expect(await waited).toMatchObject({ kind: "denied" });
    // Neither does one that was stopped before begin to wait.
    const next = waitToLook({ minutes: 600 }, stop.signal, new AlsoToCheck());
    expect(await next).toMatchObject({ kind: "denied" });
  });

  test("ends at once if there is something else to check, and waits again after that", async () => {
    const also = new AlsoToCheck();
    const stop = new AbortController();
    const waited = waitToLook({ minutes: 600 }, stop.signal, also);
    const passed = ["The pens", "The ink"].map((message) => also.pass(message, undefined));
    expect(await waited).toMatchObject({ kind: "done", also_check: ["The pens", "The ink"] });
    expect(await Promise.all(passed)).toEqual(["taken", "taken"]);
    const next = waitToLook({ minutes: 600 }, stop.signal, also);
    stop.abort();
    expect(await next).toMatchObject({ kind: "denied" });
  });

  test("says of what else there was to check whether the look got it", async () => {
    const also = new AlsoToCheck();
    const calledOff = new AbortController();
    const passed = also.pass("The pens", calledOff.signal);
    calledOff.abort();
    expect(await passed).toBe("withdrawn");
    expect(await also.pass("The pens", calledOff.signal)).toBe("withdrawn");
    const late = also.pass("The paper", undefined);
    expect(also.isOver).toBe(false);
    also.end();
    expect(await late).toBe("over");
    expect(await also.pass("The paper", undefined)).toBe("over");
    expect(also.isOver).toBe(true);
    expect(also.take()).toEqual([]);
  });

  test.each([[{}], [{ minutes: 0 }], [{ minutes: -5 }], [{ minutes: "soon" }]])(
    "is refused for %j",
    async (args) => {
      expect(await waitToLook(args, undefined, new AlsoToCheck())).toMatchObject({
        kind: "denied",
      });
    },
  );
});

/** It counts its orders, and lists the last one only once it is told to. */
function openShop() {
  const shop = { orders: 0, isListed: false, isTabGone: false, opened: 0, checkouts: 0, url: "" };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "POST") {
        shop.orders++;
        return new Response("One moment");
      }
      if (shop.isTabGone) return new Response("", { status: 410 });
      if (request.url.endsWith("/checkout")) shop.checkouts++;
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
const agentsIn = (text: string) => text.match(/\bag_\w+/gu)!;
const approvalIn = (text: string) => text.match(/daemon:plugin:[\w-]+/gu)!.at(-1)!;
const later = (request: string) => spawn("Look", { look_after_purchase: approvalIn(request) });

type Does = (tools: ReturnType<typeof handsOf>) => Promise<string>;
/** What a scripted worker does with its tools. */
function handsOf(binding: OperatorToolBinding, url: string, signal: AbortSignal) {
  let calls = 0;
  const invoke = async (name: string, args: unknown) =>
    JSON.stringify(await binding.invoke(name, args, { toolCallId: `call-${++calls}`, signal }));
  const runs = (code: string) => invoke("codemode", { code });
  const uses = (tool: string, args: object) =>
    runs(`return await tools.messenger.${tool}(${JSON.stringify(args)});`);
  return {
    isStopped: new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
    names: binding.tools.map(({ name }) => name),
    /** What it found, or else what it saw while the outcome is still open. */
    reports: (decision: string, isFound = false, more: object = {}) =>
      invoke(REPORT_RESULT_TOOL_NAME, {
        decision,
        ...(isFound
          ? { outcome: "answered", reference: `${url}/orders` }
          : { outcome: "unknown", uncertain: "The outcome." }),
        ...more,
      }),
    asks: (total = 23.4, changed?: string) =>
      invoke(PURCHASE_CARD_TOOL, {
        shop: "Paper & Twine",
        items: [{ name: "Blue notebook, A5", quantity: 2 }],
        total,
        currency: "EUR",
        ...(changed && { changed }),
      }),
    runs,
    uses,
    click: () => uses("submit", { target: `${url}/order` }),
    opens: (path: string, tab_id = "tab-1") =>
      uses("browser_navigate", { url: url + path, tab_id }),
    waits: (minutes = 0.0001) => invoke(waitToLookTool.name, { minutes }),
  };
}

/** Longer than any test runs. */
const NEVER_MS = 2 ** 31 - 1;

/** The payment page hangs after its one click, and the order is not listed yet. */
const BUYS: Does = async ({ opens, asks, click }) => {
  await opens("/checkout");
  const answer = await asks();
  await click();
  return `${answer} ${await opens("/orders")}`;
};

async function shopping(looks: Does, buys: Does = BUYS, writesAfterMs = 0) {
  const shop = openShop();
  const work = await startTypedWork({
    // They have heard a part if she said how it begins.
    judgeJob: async ({ result, parts = [result], said }) => {
      const open = [...parts.keys()].filter(
        (index) => !said.some((text) => parts[index]!.startsWith(text)),
      );
      return { told: !open.length, open, stands: "done" };
    },
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: writesAfterMs },
  });
  work.ledger.plugins.setPermissionTier("messenger", "full_access");
  work.helpWith((binding, given, signal) =>
    (given.startsWith("Look") ? looks : buys)(handsOf(binding, shop.url, signal)),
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
    told: () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .map(({ summary }) => summary ?? ""),
    /** How often a text reached the inbox. */
    count(text: string) {
      return this.told().join("\n").split(text).length - 1;
    },
    isSettled: () =>
      until(
        () => !work.ledger.database.query("SELECT 1 FROM job_alerts").get(),
        "the owner to have the outcome",
      ),
    /** The looks, oldest first. */
    looks: () =>
      work.ledger.database
        .query<{ id: string }, []>(
          "SELECT agent_id AS id FROM brain_subagents WHERE task_name LIKE 'Look%' ORDER BY rowid",
        )
        .all()
        .map(({ id }) => work.ledger.subagents.get(id)!),
    /** What the looks have filed, oldest first. */
    found() {
      return this.looks().flatMap((look) => work.coordinator.results.get(look)?.decision ?? []);
    },
    /** Ends the look that runs. */
    async ends(how: "stopped" | "closed" | "restarted") {
      const { coordinator } = work;
      if (how === "restarted") return work.restart();
      if (how === "closed") return coordinator.closeForPlugin("messenger");
      for (const { agentId } of this.looks()) {
        const job = coordinator.jobOf(agentId);
        if (job) await coordinator.stop(job.id, () => true)!.done;
      }
    },
    writing: () => work.requests.filter(({ tools }) => tools.includes("write_to_owner")),
  };
}

/** A look that waits for its next time. */
function waiting() {
  const begun = Promise.withResolvers<void>();
  const ends: string[] = [];
  const looks: Does = async ({ waits }) => {
    begun.resolve();
    ends.push(await waits(600));
    return "Looked";
  };
  return { looks, ends, begun: begun.promise };
}

/** Resolves once somebody wants a look to check something else as well. */
function whenPassing() {
  const { promise: begun, resolve } = Promise.withResolvers<void>();
  const { pass } = AlsoToCheck.prototype;
  const spy = spyOn(AlsoToCheck.prototype, "pass").mockImplementation(function (
    this: AlsoToCheck,
    ...message
  ) {
    const passed = pass.apply(this, message);
    resolve();
    return passed;
  });
  return { begun, [Symbol.dispose]: () => spy.mockRestore() };
}

describe("a second click while the request still runs, before any look", () => {
  /** What the buyer says in words is the same each time, and decides nothing. */
  const WORDS = "The order went through. All is clear.";
  const buysAnd = (ends: Does): Does => {
    return async (tools) => {
      await tools.opens("/checkout");
      await tools.asks();
      await tools.click();
      return ends(tools);
    };
  };

  test.each<[string, Does]>([
    ["with a result that is still open", async ({ reports }) => (await reports(WORDS)) && WORDS],
    ["without a result", async () => WORDS],
    [
      "by breaking off",
      async () => {
        throw new Error("The worker's model broke off");
      },
    ],
  ])("needs a card once the buyer has ended %s", async (_, ends) => {
    let second = "";
    const at = await shopping(async (tools) => (second = await tools.click()), buysAnd(ends));
    const said = at.desk.say(
      "buy",
      "Order notebooks",
      [],
      [spawn("Buy"), spawn("Look"), "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    const next = await at.desk.card(first);
    expect(next.reason).toContain("2 × Blue notebook, A5 for EUR 23.40 at Paper & Twine");
    expect(next.reason).toContain("Nobody knows for sure");
    at.desk.approve(next, "deny");
    await said;
    expect(second).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test("needs a card once the buyer was stopped after its click", async () => {
    let second = "";
    const at = await shopping(
      async (tools) => (second = await tools.click()),
      buysAnd(async ({ isStopped }) => {
        const { coordinator, ledger } = at.work;
        const { agentId } = ledger.subagents.listForSession("mac")[0]!;
        void coordinator.stop(coordinator.jobOf(agentId)!.id, () => true);
        await isStopped;
        return WORDS;
      }),
    );
    const said = at.desk.say(
      "buy",
      "Order notebooks",
      [],
      [spawn("Buy"), spawn("Look"), "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    at.desk.approve(await at.desk.card(first), "deny");
    await said;
    expect(second).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test("needs a card although the buyer wanted to hand the click over with an open result", async () => {
    let second = "";
    const told: string[] = [];
    const at = await shopping(
      async (tools) => (second = await tools.click()),
      async ({ asks, click, reports }) => {
        const purchase_approval = approvalIn(await asks());
        await click();
        told.push(await reports(WORDS, false, { purchase_approval }), await reports(WORDS));
        return WORDS;
      },
    );
    const said = at.desk.say(
      "buy",
      "Order notebooks",
      [],
      [spawn("Buy"), spawn("Look"), "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    at.desk.approve(await at.desk.card(first), "deny");
    await said;
    expect(told[0]).toContain("Nothing was filed");
    expect(told[1]).toContain('"filed":true');
    expect(second).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test("has a card for each step, and says so, in a job that outlasts the request", async () => {
    const mayStart = Promise.withResolvers<void>();
    const did: string[] = [];
    const at = await shopping(
      async ({ click }) => {
        await mayStart.promise;
        did.push(await click(), await click());
        return "Still open";
      },
      buysAnd(async () => "Still open"),
    );
    const first = at.desk.card();
    await at.order([spawn("Buy"), spawn("Look", { wait: false }), "answers"]);
    mayStart.resolve();
    const second = await at.desk.card(await first);
    expect(second.reason).toContain("this step could pay for it again.");
    expect(second.reason).not.toContain("without asking you at each step");
    at.desk.approve(second);
    at.desk.approve(await at.desk.card(second), "deny");
    await until(() => did.length === 2);
    expect(did[1]).toContain("did not run");
    expect(at.shop.orders).toBe(2);
  });

  test("asks once for all steps of a job that the owner lets go on", async () => {
    const at = await shopping(
      async ({ click }) => (await click()) + (await click()) + (await click()),
      buysAnd(async () => "Still open"),
    );
    const said = at.desk.say(
      "buy",
      "Order notebooks",
      [],
      [spawn("Buy"), spawn("Look"), "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    const next = await at.desk.card(first);
    // What they let the job go on with holds for this request, which therefore waits for them.
    await until(
      () =>
        at.work.ledger.database.query<{ state: string }, []>("SELECT state FROM card_waits").get()
          ?.state === "waiting",
      "the request to wait for the answer",
    );
    at.desk.approve(next);
    await said;
    expect(at.shop.orders).toBe(4);
  });

  test("needs none after a result that settles it, as for another form", async () => {
    const at = await shopping(
      ({ click }) => click(),
      buysAnd(({ reports }) => reports("Listed as PT-1001", true)),
    );
    await at.order([spawn("Buy"), spawn("Look"), "answers"]);
    expect(at.shop.orders).toBe(2);
  });

  test("leaves the list of orders open to everybody, and to a look after that", async () => {
    const seen: string[] = [];
    let runs = 0;
    const at = await shopping(
      async ({ opens, uses }) => {
        seen.push(await opens("/orders"));
        if (!runs++) await uses("browser_scroll", { tab_id: "tab-1", delta_y: 400 });
        return "Still open";
      },
      async ({ asks, click }) => {
        const approved = await asks();
        await click();
        return approved;
      },
    );
    // The only card is the one before the purchase.
    await at.order([spawn("Buy"), spawn("Look at the list"), later, "answers"]);
    await until(() => seen.length === 2);
    for (const page of seen) expect(page).toContain("No orders");
    expect(at.shop.orders).toBe(1);
  });

  /** So the end of her own turn has nothing to tell of a click: only a worker's can. */
  test.each([
    ["work", false],
    ["chat", true],
  ])("she cannot make the click herself in the %s lane, with full access too", async (_, isOn) => {
    const shop = openShop();
    const work = await startTypedWork({}, { isOn });
    work.ledger.plugins.setPermissionTier("messenger", "full_access");
    work.helpWith((binding, _given, signal) => handsOf(binding, shop.url, signal).click());
    const desk = await work.owner("mac", undefined, CARDS);
    const order = { target: `${shop.url}/order` };
    const names = ["submit", "messenger__submit", "messenger.submit"];
    let before = -1;
    const said = desk.say(
      "buy",
      "Order notebooks",
      [],
      [
        [
          PURCHASE_CARD_TOOL,
          {
            shop: "Paper & Twine",
            items: [{ name: "Blue notebook, A5", quantity: 2 }],
            total: 23.4,
            currency: "EUR",
          },
        ],
        ...names.map((name): Call => [name, order]),
        ["codemode", { code: `return await tools.messenger.submit(${JSON.stringify(order)});` }],
        () => {
          before = shop.orders;
          return spawn("Click");
        },
        "answers",
      ],
    );
    desk.approve(await desk.card());
    const asked = await said;
    for (const { tools } of asked)
      for (const name of [...names, "codemode"]) expect(tools).not.toContain(name);
    expect(asked.at(-1)!.text.split("There is no such tool here")).toHaveLength(names.length + 2);
    expect(before).toBe(0);
    // The same click by a worker reaches the shop.
    expect(shop.orders).toBe(1);
  });
});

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

    await until(() => seen.length === 1, "the first look to read the list");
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

  test("opens the list again also if its start says that it only reads", async () => {
    let seen = "";
    const at = await shopping(async ({ opens }) => (seen = await opens("/orders")));
    await at.order([
      spawn("Buy"),
      (request) => spawn("Look", { look_after_purchase: approvalIn(request), reads_only: true }),
      "answers",
    ]);
    await until(() => seen !== "", "the look to read the list");
    // Opening an address is not marked as reading, and the look may all the same.
    expect(seen).toContain("No orders");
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

  test.each([
    ["another worker", () => spawn("Open the list")],
    [
      "the worker that bought",
      (request: string): Call => [
        "send_input",
        { target: agentsIn(request)[0]!, message: "Open the list" },
      ],
    ],
  ])("can open what %s opened by its address after a click, with no new card", async (_, opens) => {
    const seen: string[] = [];
    let isBought = false;
    const at = await shopping(
      async (tools) => {
        seen.push(await tools.opens("/orders"));
        return "Looked";
      },
      async (tools) => {
        if (isBought) return tools.opens("/orders");
        isBought = true;
        const approved = await tools.asks();
        await tools.click();
        // It gets to the list by a link, which can have been anything.
        await tools.uses("remember", { text: "A link in the page" });
        return approved;
      },
    );
    await at.order([spawn("Buy"), opens, later, "answers"]);
    await until(() => seen.length === 1, "the look to open the list");
    expect(seen[0]).toContain("No orders");
    expect(at.shop.opened).toBe(2);
    expect(at.desk.socket.errors).toEqual([]);
    expect(at.shop.orders).toBe(1);
  });

  test("is not told of what a plugin has opened that it was not given", async () => {
    let isBought = false;
    const at = await shopping(
      async () => "Looked",
      async (tools) => {
        if (isBought) {
          const list = JSON.stringify({ url: `${at.shop.url}/orders`, tab_id: "tab-1" });
          return tools.runs(`return await tools.browser.browser_navigate(${list});`);
        }
        isBought = true;
        const approved = await tools.asks();
        await tools.click();
        return approved;
      },
    );
    await at.work.installBrowser();
    await at.order([
      spawn("Buy"),
      spawn("Open the list", { plugins: ["browser"] }),
      later,
      "answers",
    ]);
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

  test("is refused while nothing but reading has followed the approval", async () => {
    const at = await shopping(
      async () => "Looked",
      async ({ asks, uses }) => (await asks()) + (await uses("look", { text: "The page" })),
    );
    const requests = await at.order([spawn("Buy"), later, "answers"]);
    expect(requests.at(-1)!.text).toContain("its click was not made");
    expect(at.work.workers).toHaveLength(1);
    expect(at.shop.orders).toBe(0);
  });

  test("offers no button again, although it takes an address", async () => {
    let answer = "";
    const press = (tools: ReturnType<typeof handsOf>) =>
      tools.uses("press", { url: `${at.shop.url}/order` });
    const at = await shopping(
      async (tools) => (answer = await press(tools)),
      async (tools) => {
        const approved = await tools.asks();
        await tools.uses("remember", { text: "Something else" });
        await press(tools);
        return approved;
      },
    );
    await at.order();
    await until(() => answer !== "");
    expect(answer).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test("closes the approval for the job that bought, which is still there", async () => {
    let runs = 0;
    let second = "";
    const at = await shopping(waiting().looks, async (tools) => {
      if (runs++ === 0) return BUYS(tools);
      await tools.uses("remember", { text: "A note" });
      return (second = await tools.click());
    });
    const said = at.desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        spawn("Buy"),
        later,
        (request) => ["send_input", { target: agentsIn(request)[0]!, message: "Go on" }],
        "answers",
      ],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    const next = await at.desk.card(first);
    expect(next.reason).toContain("2 × Blue notebook, A5 for EUR 23.40 at Paper & Twine");
    expect(at.shop.orders).toBe(1);
    // What stays within the plugin by its own word needs no card.
    expect(at.work.notes).toContain("remember A note");
    at.desk.approve(next, "deny");
    await said;
    expect(second).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test("closes every approval of an order whose price changed in between", async () => {
    let runs = 0;
    let second = "";
    const at = await shopping(waiting().looks, async ({ asks, click }) => {
      if (runs++) return (second = await click());
      await asks(23.4);
      const approved = await asks(27.9, "Delivery was added. I have not made the click.");
      await click();
      return approved;
    });
    const said = at.desk.say(
      "buy",
      "Order two blue notebooks",
      [],
      [
        spawn("Buy"),
        later,
        (request) => ["send_input", { target: agentsIn(request)[0]!, message: "Try again" }],
        "answers",
      ],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    const revised = await at.desk.card(first);
    at.desk.approve(revised);
    at.desk.approve(await at.desk.card(revised), "deny");
    await said;
    expect(second).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });

  test.each([
    ["/checkout", { timeout: 5_000 }],
    ["/shop/./checkout", {}],
    ["/shop/final/../checkout", {}],
  ])(
    "does not open the checkout at %s again, however that was opened before",
    async (path, more) => {
      let answer = "";
      const at = await shopping(
        async ({ opens }) => (answer = await opens(path)),
        async ({ uses, asks, click, opens }) => {
          await uses("browser_navigate", { url: at.shop.url + path, tab_id: "tab-1", ...more });
          const approved = await asks();
          await click();
          await opens(path);
          return approved;
        },
      );
      await at.order();
      await until(() => answer !== "");
      expect(answer).toContain("did not run");
      expect(at.shop.checkouts).toBe(2);
      expect(at.shop.orders).toBe(1);
    },
  );

  test("runs once for a request, also for two purchases, and is told what else to check", async () => {
    let bought = 0;
    const tried: string[] = [];
    const [begun, goesOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const at = await shopping(
      async ({ opens, waits }) => {
        tried.push(await opens("/orders"));
        begun.resolve();
        tried.push(await waits(600), await opens("/orders"));
        goesOn.resolve();
        return waits(600);
      },
      async ({ asks, click, opens }) => {
        const approved = await asks(++bought * 10);
        await click();
        if (bought === 1) await opens("/orders");
        return approved;
      },
    );
    const { coordinator, ledger } = at.work;
    ledger.setOwnWriting(ledger.ownWriting().revision, false);
    const lookAtBoth = (request: string) =>
      spawn("Look for the pens too", { look_after_purchase: approvalIn(request) });
    const said = at.desk.say(
      "buy",
      "Order notebooks, and then pens",
      [],
      [spawn("Buy"), later, spawn("Buy pens"), lookAtBoth, "answers"],
    );
    const card = await at.desk.card();
    at.desk.approve(card);
    await begun.promise;
    at.desk.approve(await at.desk.card(card));
    const requests = await said;
    await goesOn.promise;
    const { agentId } = at.looks()[0]!;
    expect(at.looks()).toHaveLength(1);
    expect(coordinator.results.tiers(agentId)).toHaveLength(1);
    expect(requests.at(-1)!.text).toContain("it was told to check this too");
    expect(tried[1]).toContain('"also_check":["Look for the pens too"]');
    expect(JSON.stringify(ledger.subagents.listEvents(agentId))).toContain("Look for the pens too");
    // The list may belong to either purchase, so it is not opened again from then on.
    expect(tried[0]).toContain("No orders");
    expect(tried[2]).toContain("did not run");
    await at.ends("stopped");
    await at.isSettled();
    expect(at.count(LOOK_STOPPED)).toBe(1);
    expect(at.shop.orders).toBe(2);
  });

  test.each([
    [
      "files its result",
      // It is over by that, although it goes on for a while.
      async ({ reports, isStopped }: ReturnType<typeof handsOf>) =>
        (await reports("Still open")) + (await isStopped),
    ],
    ["ends without one", async () => "Still open"],
    ["is over already", undefined],
  ])("that %s is over: another start begins a new one, a message is refused", async (_, ends) => {
    using passing = whenPassing();
    const second: string[] = [];
    let runs = 0;
    const at = await shopping(async (tools) => {
      if (runs++) {
        second.push(await tools.waits(600));
        return "Still open";
      }
      if (!ends) return "Still open";
      await passing.begun;
      return ends(tools);
    });
    const message = (): Call => [
      "send_input",
      { target: at.looks()[0]!.agentId, message: "Look for the pens too" },
    ];
    const waits = (): Call => ["wait_agent", { targets: [at.looks()[0]!.agentId] }];
    let beforeThird = "";
    const requests = await at.order([
      spawn("Buy"),
      later,
      ...(ends ? [] : [waits]),
      later,
      message,
      (request) => {
        beforeThird = request;
        return spawn("Look for the ink", { look_after_purchase: approvalIn(request) });
      },
      "answers",
    ]);
    expect(at.looks()).toHaveLength(2);
    for (const { agentId } of at.looks())
      expect(at.work.coordinator.results.tiers(agentId)).toHaveLength(1);
    expect(beforeThird).not.toContain("it was told to check this too");
    expect(beforeThird).toContain("That look has ended and cannot go on. To look again, start");
    // The new one runs, so a third start goes to that.
    expect(requests.at(-1)!.text).toContain("it was told to check this too");
    expect(second[0]).toContain("Look for the ink");
  });

  test.each([
    ["stopped", LOOK_STOPPED],
    ["closed", LOOK_BROKE_OFF],
  ])("that is %s is told of as such, whatever else changes just then", async (how, told) => {
    const look = waiting();
    const at = await shopping(look.looks);
    await at.order();
    await look.begun;
    await at.leaves();
    await until(() => at.told().length === 1, "the answer to reach the inbox");
    const { coordinator, ledger, runtime } = at.work;
    const update = ledger.subagents.updateStatus.bind(ledger.subagents);
    const seen: (string | undefined)[] = [];
    using _ = spyOn(ledger.subagents, "updateStatus").mockImplementation((...change) => {
      update(...change);
      // Before anything that the end of the turn still waits for.
      queueMicrotask(() => {
        const results = coordinator.workerResults("mac", ledger.currentGenerations("mac"));
        seen.push(results?.find(({ handle }) => handle === change[0])?.error);
        runtime.workerResultsChanged("mac");
      });
    });
    const { agentId } = ledger.subagents
      .listForSession("mac")
      .find(({ taskName }) => taskName === "Look")!;
    if (how === "stopped") await coordinator.stop(coordinator.jobOf(agentId)!.id, () => true)!.done;
    else await coordinator.closeForPlugin("messenger");
    await until(() => at.told().length === 2, "the end of the look to reach the inbox");
    expect(at.told()).toContainEqual(expect.stringContaining(told));
    expect(new Set(seen.filter(Boolean))).toEqual(new Set([told]));
  });

  test.each([
    ["the owner stops it", LOOK_STOPPED, true],
    ["its plugin is closed", LOOK_BROKE_OFF, true],
    ["its plugin is disabled", LOOK_BROKE_OFF, true],
    ["Overseer restarts", LOOK_BROKE_OFF, true],
    ["the owner stops it", LOOK_STOPPED, false],
  ])(
    "after one that found something tells how it ended when %s: %s, by a raw text: %p",
    async (how, told, isRaw) => {
      const FOUND = "The order is not listed yet.";
      const second = waiting();
      let runs = 0;
      const at = await shopping(async (tools) =>
        runs++ ? second.looks(tools) : tools.reports(FOUND),
      );
      const { ledger } = at.work;
      if (isRaw) ledger.setOwnWriting(ledger.ownWriting().revision, false);
      const waits = (): Call => ["wait_agent", { targets: [at.looks()[0]!.agentId] }];
      await at.order([spawn("Buy"), later, waits, later, "answers"]);
      await second.begun;
      await at.leaves();
      await until(() => at.told().length > 0, "the answer to reach the inbox");
      if (how.includes("disabled")) ledger.plugins.setEnabled("messenger", false);
      await at.ends(
        how.includes("stops") ? "stopped" : how.includes("plugin") ? "closed" : "restarted",
      );
      await until(() => at.count(told) > 0, "the end of the second look to reach the inbox");
      expect(at.count(told)).toBe(1);
      // She was given what it had found before she answered, so that is not told as news.
      expect(at.count(FOUND)).toBe(0);
    },
  );

  // How two looks at one purchase end, and what of that the owner should be told, once each.
  const [LISTED, OPEN] = ["The order is listed as PT-1001.", "The order is not listed yet."];
  const [NEWER, STILL] = ["The order PT-1001 is on its way.", "The list does not load any more."];
  test.each([
    // Nothing could be told in between.
    ["files", OPEN, "", "files", STILL, [OPEN, STILL]],
    ["files", OPEN, "", "says", STILL, [OPEN, STILL]],
    ["says", OPEN, "", "files", STILL, [OPEN, STILL]],
    ["says", OPEN, "", "says", STILL, [OPEN, STILL]],
    // Neither takes back what the one before it had found.
    ["finds", LISTED, "", "files", STILL, [LISTED, STILL]],
    ["finds", LISTED, "", "says", STILL, [LISTED, STILL]],
    ["finds", LISTED, "", "is stopped", LOOK_STOPPED, [LISTED, LOOK_STOPPED]],
    ["says", LISTED, "", "is stopped", LOOK_STOPPED, [LISTED, LOOK_STOPPED]],
    ["finds", LISTED, "", "is closed", LOOK_BROKE_OFF, [LISTED, LOOK_BROKE_OFF]],
    ["is stopped", LOOK_STOPPED, "", "files", STILL, [LOOK_STOPPED, STILL]],
    // What the newer one found takes its place.
    ["files", OPEN, "", "finds", NEWER, [NEWER]],
    ["says", OPEN, "", "finds", NEWER, [NEWER]],
    ["finds", LISTED, "", "finds", NEWER, [NEWER]],
    ["is stopped", LOOK_STOPPED, "", "finds", NEWER, [NEWER]],
    // The owner heard the first one on the call while the second one ran.
    ["files", OPEN, "heard", "files", STILL, [STILL]],
    ["says", OPEN, "heard", "says", STILL, [STILL]],
    ["finds", LISTED, "heard", "is stopped", LOOK_STOPPED, [LOOK_STOPPED]],
    // She had it before she answered.
    ["files", OPEN, "given", "files", STILL, [STILL]],
    ["says", OPEN, "given", "says", STILL, [STILL]],
  ])(
    "of which the first %s %p %s, and the second %s %p, tells what is news",
    async (first, found, meanwhile, second, next, news) => {
      const [begun, isAnswered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const does = [
        [first, found],
        [second, next],
      ] as const;
      let runs = 0;
      const at = await shopping(
        async ({ reports, waits }) => {
          const isSecond = runs === 1;
          const [how, text] = does[runs++]!;
          if (isSecond) {
            begun.resolve();
            await isAnswered.promise;
          }
          if (how.startsWith("is ")) return waits(600);
          if (how !== "says") await reports(text, how === "finds");
          return how === "says" ? text : "Looked";
        },
        async (tools) => {
          if (runs === 0) return BUYS(tools);
          // The first one ends before she goes on, and she is not told so.
          if (first === "is stopped") await at.ends("stopped");
          await until(() => at.looks()[0]!.status !== "running", "the first look to end");
          return "Nothing more to buy";
        },
      );
      const { coordinator, ledger, runtime } = at.work;
      ledger.setOwnWriting(ledger.ownWriting().revision, false);
      // While the owner is on a call, nothing is told beside it.
      const onCall = { sessionId: "mac", connectionEpoch: at.desk.socket.epoch };
      await openCall(runtime, "mac", onCall.connectionEpoch, { sessionChannel: "standard" });
      const waits = (): Call => ["wait_agent", { targets: [at.looks()[0]!.agentId] }];
      const meanwhileAsks = meanwhile === "given" ? waits : spawn("Buy more");
      let approval = "";
      const looksFirst = (request: string) =>
        spawn("Look", { look_after_purchase: (approval = approvalIn(request)) });
      const looksAgain = () => spawn("Look", { look_after_purchase: approval });
      await at.order([spawn("Buy"), looksFirst, meanwhileAsks, looksAgain, "answers"]);
      await begun.promise;
      if (meanwhile === "heard") {
        runtime.recordVoiceTurn({
          voiceSessionId: "mac",
          providerSessionId: "rtc_mac",
          role: "assistant",
          text: found,
          startMs: 1_000,
          sources: [],
          beganAt: Date.now(),
        });
        const { results } = coordinator;
        const [look] = at.looks();
        const answer = answerId(results.get(look!)!);
        expect(results.noteSaid("mac", look!.agentId, answer, "yes")).toBe(true);
      }
      isAnswered.resolve();
      if (second === "is stopped") await at.ends("stopped");
      if (second === "is closed") await at.ends("closed");
      await until(() => at.looks()[1]!.status !== "running", "the second look to end");
      expect(at.told()).toEqual([]);
      await openAiCall(runtime, "DELETE", onCall);
      await at.isSettled();
      expect([found, next].filter((text) => at.count(text) > 0)).toEqual([...news]);
      for (const text of news) expect(at.count(text)).toBe(1);
    },
  );

  test("that a later request joins is told of once, for the request that started it", async () => {
    const begun = Promise.withResolvers<void>();
    const heard: string[] = [];
    const at = await shopping(async ({ waits }) => {
      begun.resolve();
      heard.push(await waits(600));
      return waits(600);
    });
    at.work.ledger.setOwnWriting(at.work.ledger.ownWriting().revision, false);
    await at.order();
    await begun.promise;
    const { agentId } = at.looks()[0]!;
    const requests = await at.desk.say(
      "more",
      "Look for the pens too",
      [],
      [["send_input", { target: agentId, message: "Look for the pens too" }], "answers"],
    );
    expect(requests.at(-1)!.text).toContain("it was told to check this too");
    expect(heard[0]).toContain("Look for the pens too");
    // What that request had read may be repeated in the message.
    const isGivenBy = at.work.ledger.database.query(
      "SELECT 1 FROM work_sources WHERE ref_id = ? AND source = 'task-more'",
    );
    expect(isGivenBy.get(agentId)).not.toBeNull();
    // The later request being over does not end the look.
    expect(at.looks()).toMatchObject([{ status: "running" }]);
    expect(at.work.coordinator.jobOf(agentId)!.taskId).toBe("task-buy");
    await at.ends("stopped");
    await at.isSettled();
    expect(at.count(LOOK_STOPPED)).toBe(1);
  });

  test("gets nothing that was withdrawn before it could take it", async () => {
    using passing = whenPassing();
    const heard: string[] = [];
    const goesOn = Promise.withResolvers<void>();
    const at = await shopping(async ({ waits }) => {
      await goesOn.promise;
      heard.push(await waits());
      return "Looked";
    });
    const { database } = at.work.ledger;
    await at.order();
    const { agentId, threadGeneration } = at.looks()[0]!;
    at.work.follow([["send_input", { target: agentId, message: "Look for the pens too" }]]);
    at.desk.socket.send(task("mac", at.desk.socket.epoch, "more", "Look for the pens too"));
    await passing.begun;
    // It may repeat what she read in another conversation, which is Reset now.
    const read = { pointerId: "word:1", parentSessionId: "phone", kind: "said", refId: "1" };
    const thread = { sessionId: "mac", threadId: `mac/${threadGeneration}` };
    recordLegReads(database, thread, [read as Parameters<typeof recordLegReads>[2][number]]);
    withdrawLeg(database, "phone");
    goesOn.resolve();
    await until(() => heard.length > 0, "the look to go on");
    expect(heard[0]).not.toContain("also_check");
    expect(at.looks()).toHaveLength(1);
  });

  /** The purchases of each of two looks: what it is started for, and what it is given on the way. */
  const [NOTEBOOKS, PENS] = [0, 1];
  test.each([
    ["another purchase", [NOTEBOOKS], [PENS], true],
    ["one of its two purchases", [NOTEBOOKS, PENS], [NOTEBOOKS], true],
    ["its first of what it was told by a message", [NOTEBOOKS, "message"], [NOTEBOOKS], true],
    ["the same two purchases", [NOTEBOOKS, PENS], [PENS, NOTEBOOKS], false],
    ["its purchase and one more", [NOTEBOOKS], [NOTEBOOKS, PENS], false],
  ] as const)(
    "is told besides a newer one that found something about %s: %p, %p: %p",
    async (_, first, second, isTold) => {
      const covers = [first, second];
      const FOUND = ["PT-1001 is listed.", "PT-1002 is listed."] as const;
      let bought = 0;
      let runs = 0;
      const at = await shopping(
        async ({ reports, waits }) => {
          const run = runs++;
          if (covers[run]!.length > 1) await waits(600);
          return reports(FOUND[run]!, true);
        },
        async (tools) => {
          if (bought < 2) {
            const approved = await tools.asks(++bought * 10);
            await tools.click();
            return approved;
          }
          await until(() => at.looks()[0]!.status === "completed", "the first look to end");
          return "Nothing more to buy";
        },
      );
      const { ledger, runtime } = at.work;
      ledger.setOwnWriting(ledger.ownWriting().revision, false);
      // While the owner is on a call, nothing is told beside it.
      const onCall = { sessionId: "mac", connectionEpoch: at.desk.socket.epoch };
      await openCall(runtime, "mac", onCall.connectionEpoch, { sessionChannel: "standard" });
      const approvals: string[] = [];
      /** Goes on with `next`, once the approval that just came is noted. */
      const noting = (next: () => Call) => (request: string) => {
        approvals.push(approvalIn(request));
        return next();
      };
      const looks = (run: number) =>
        covers[run]!.map((what) => (): Call => {
          if (what !== "message") return spawn("Look", { look_after_purchase: approvals[what] });
          return ["send_input", { target: at.looks()[run]!.agentId, message: "And the ink" }];
        });
      const [begins, ...joins] = looks(0);
      const said = at.desk.say(
        "buy",
        "Order notebooks, and then pens",
        [],
        [
          spawn("Buy"),
          noting(() => spawn("Buy pens")),
          noting(begins!),
          ...joins,
          spawn("Buy more"),
          ...looks(1),
          "answers",
        ],
      );
      const card = await at.desk.card();
      at.desk.approve(card);
      at.desk.approve(await at.desk.card(card));
      await said;
      await until(() => at.looks()[1]?.status === "completed", "the second look to end");
      expect(at.looks()).toHaveLength(2);
      await openAiCall(runtime, "DELETE", onCall);
      await at.isSettled();
      expect(FOUND.map((text) => at.count(text))).toEqual([isTold ? 1 : 0, 1]);
    },
  );

  test("does not take the place of what another worker found", async () => {
    const [CLOSED, LISTED_NOW] = ["The other shop is closed.", "The order is listed as PT-1001."];
    let bought = 0;
    const at = await shopping(
      async ({ reports }) => {
        const others = at.work.ledger.subagents.listForSession("mac");
        const { agentId } = others.find(({ taskName }) => taskName === "Buy elsewhere")!;
        const isDone = () => at.work.ledger.subagents.get(agentId)!.status === "completed";
        await until(isDone, "the other worker to end");
        return reports(LISTED_NOW, true);
      },
      async (tools) => {
        if (!bought++) return BUYS(tools);
        return tools.reports(CLOSED, true);
      },
    );
    const { ledger, runtime } = at.work;
    ledger.setOwnWriting(ledger.ownWriting().revision, false);
    const onCall = { sessionId: "mac", connectionEpoch: at.desk.socket.epoch };
    await openCall(runtime, "mac", onCall.connectionEpoch, { sessionChannel: "standard" });
    let approval = "";
    const elsewhere = (request: string) => {
      approval = approvalIn(request);
      return spawn("Buy elsewhere", { wait: false });
    };
    const looks = () => spawn("Look", { look_after_purchase: approval });
    await at.order([spawn("Buy"), elsewhere, looks, "answers"]);
    await until(() => at.looks()[0]!.status === "completed", "the look to end");
    await openAiCall(runtime, "DELETE", onCall);
    await at.isSettled();
    expect([at.count(CLOSED), at.count(LISTED_NOW)]).toEqual([1, 1]);
  });

  test("ends when it files its result: nothing more of it runs or is filed", async () => {
    const FOUND = "The order is listed as PT-1001.";
    const after: string[] = [];
    const at = await shopping(async (tools) => {
      const waited = tools.waits(600);
      const script = tools.runs(
        "for (let i = 0; ; i++) await tools.messenger.look({ text: `Seen ${i}` });",
      );
      await until(() => at.work.notes.some((note) => note.startsWith("look Seen")));
      await tools.reports(FOUND, true);
      // What was under way ends as well.
      after.push(await waited, await script);
      const { opened } = at.shop;
      after.push(await tools.opens("/orders"), await tools.waits(600));
      after.push(await tools.reports("The order is listed as PT-1001 now.", true));
      expect(at.shop.opened).toBe(opened);
      return "Looked";
    });
    const { ledger, coordinator } = at.work;
    ledger.setOwnWriting(ledger.ownWriting().revision, false);
    await at.order();
    await until(() => at.looks()[0]!.status === "completed", "the look to end");
    await at.isSettled();
    expect(after).toHaveLength(5);
    for (const answer of after.toSpliced(1, 1))
      expect(answer).toContain("This look ended when its result was filed.");
    expect(after[1]).toContain('"ok":false');
    expect(at.count("PT-1001")).toBe(1);
    expect(coordinator.results.get(at.looks()[0]!)).toMatchObject({ number: 1, decision: FOUND });
  });

  test.each(["has ended", "has filed, although it goes on talking"])(
    "gives up its place among the workers once it %s, but not its finding",
    async (when) => {
      let runs = 0;
      const at = await shopping(async ({ reports, isStopped }) => {
        const answer = await reports(`Look ${++runs} saw nothing.`);
        if (when !== "has ended") await isStopped;
        return answer;
      });
      const looks = Array.from({ length: 8 }, () => later);
      const requests = await at.order([spawn("Buy"), ...looks, "answers"]);
      expect(requests.at(-1)!.text).not.toContain("Active subagent limit");
      await until(() => at.found().length === 8, "every look to file its result");
      expect(at.found()).toEqual(
        Array.from({ length: 8 }, (_, run) => `Look ${run + 1} saw nothing.`),
      );
      if (when !== "has ended") return;
      await until(() => at.work.discarded.length === 8, "every look to be cleared away");
      expect(at.looks().map(({ status }) => status)).toEqual(Array(8).fill("completed"));
    },
  );

  test("is left alone by a request that is cancelled while its message waits", async () => {
    using passing = whenPassing();
    const goesOn = Promise.withResolvers<void>();
    const heard: string[] = [];
    const at = await shopping(async ({ waits }) => {
      await goesOn.promise;
      heard.push(await waits());
      return "Looked";
    });
    await at.order();
    const { agentId } = at.looks()[0]!;
    at.work.follow([["send_input", { target: agentId, message: "Look for the pens too" }]]);
    at.desk.socket.send(task("mac", at.desk.socket.epoch, "more", "Look for the pens too"));
    await passing.begun;
    at.desk.cancel("more");
    // The look has not gone on yet, so this does not wait for it.
    await until(() => at.work.state("more") === "cancelled", "the cancel to take effect");
    expect(at.looks()).toMatchObject([{ status: "running" }]);
    goesOn.resolve();
    await until(() => at.looks()[0]!.status === "completed", "the look to end");
    expect(heard[0]).not.toContain("also_check");
  });

  test("ends with its own request, also while a second start of that waits for it", async () => {
    using passing = whenPassing();
    const at = await shopping(async ({ isStopped }) => {
      await isStopped;
      return "Looked";
    });
    at.work.follow([spawn("Buy"), later, later]);
    at.desk.socket.send(task("mac", at.desk.socket.epoch, "buy", "Order two blue notebooks"));
    at.desk.approve(await at.desk.card());
    await passing.begun;
    at.desk.cancel("buy");
    await until(() => at.work.state("buy") === "cancelled", "the cancel to take effect");
    await until(() => at.looks()[0]!.status !== "running", "the look to end");
    expect(at.looks()).toHaveLength(1);
    await at.leaves();
    await until(() => at.items().length === 1, "the end of the look to reach the inbox");
    expect(at.items()[0]!.summary).toBe(LOOK_STOPPED);
  });

  test.each([
    ["could not start", ["nowhere"]],
    ["joined the one that runs", ["messenger"]],
  ])("that %s leaves the last approval as it was", async (how, plugins) => {
    let bought = 0;
    let told = "";
    const at = await shopping(waiting().looks, async (tools) => {
      if (!bought++) return BUYS(tools);
      return bought === 2 ? tools.asks(12) : tools.click();
    });
    const joins = how.startsWith("joined");
    // At the first purchase. The click of the second one is still to come.
    const lookAgain = (request: string) =>
      spawn("Look again", {
        look_after_purchase: /daemon:plugin:[\w-]+/u.exec(request)![0],
        plugins,
      });
    const goOn = (request: string): Call => {
      told = request;
      const pens = at.work.ledger.subagents
        .listForSession("mac")
        .find(({ taskName }) => taskName === "Buy pens")!;
      return ["send_input", { target: pens.agentId, message: "Go on" }];
    };
    const said = at.desk.say(
      "buy",
      "Order notebooks, and then pens",
      [],
      [spawn("Buy"), ...(joins ? [later] : []), spawn("Buy pens"), lookAgain, goOn, "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    at.desk.approve(await at.desk.card(first));
    await said;
    expect(told).toContain(joins ? "it was told to check this too" : "is not installed");
    expect(at.shop.orders).toBe(2);
  });

  test.each([
    ["is told to check a settled purchase too", false, 3],
    ["was not told of a settled purchase, as that was withdrawn", true, 4],
  ])("that %s: whether a job that goes on is asked about it", async (_, isWithdrawn, orders) => {
    let runs = 0;
    let settled = "";
    const at = await shopping(waiting().looks, async ({ asks, click, reports }) => {
      const run = ++runs;
      if (run > 2) return click();
      const approved = await asks(run * 10);
      await click();
      if (run === 1) {
        settled = approvalIn(approved);
        await reports("Listed as PT-1001", true);
      }
      return approved;
    });
    const looksAtIt = () => {
      if (isWithdrawn) {
        const spy = spyOn(AlsoToCheck.prototype, "pass").mockImplementation(async () => {
          spy.mockRestore();
          return "withdrawn";
        });
      }
      return spawn("Look again", { look_after_purchase: settled });
    };
    let told = "";
    const goesOn = (request: string): Call => {
      told = request;
      const helpers = at.work.ledger.subagents.listForSession("mac");
      const { agentId } = helpers.find(({ taskName }) => taskName === "Go on")!;
      return ["send_input", { target: agentId, message: "Once more" }];
    };
    const said = at.desk.say(
      "buy",
      "Order notebooks, and then pens",
      [],
      [spawn("Buy"), spawn("Buy pens"), later, spawn("Go on"), looksAtIt, goesOn, "answers"],
    );
    const notebooks = await at.desk.card();
    at.desk.approve(notebooks);
    const pens = await at.desk.card(notebooks);
    at.desk.approve(pens);
    const card = await at.desk.card(pens);
    expect(card.reason).toContain("EUR 20.00 at Paper & Twine");
    at.desk.approve(card);
    if (!isWithdrawn) {
      const last = await at.desk.card(card);
      expect(last.reason).toContain("EUR 10.00 at Paper & Twine");
      at.desk.approve(last, "deny");
    }
    await said;
    expect(told).toContain(isWithdrawn ? "was withdrawn" : "it was told to check this too");
    expect(at.shop.orders).toBe(orders);
  });

  test("leaves another purchase of the same request the click of its own approval", async () => {
    let bought = 0;
    const at = await shopping(waiting().looks, async ({ asks, click }) => {
      const approved = await asks(++bought * 10);
      await click();
      return approved;
    });
    const said = at.desk.say(
      "buy",
      "Order notebooks, and then pens",
      [],
      [spawn("Buy"), later, spawn("Buy pens"), "answers"],
    );
    const first = await at.desk.card();
    at.desk.approve(first);
    at.desk.approve(await at.desk.card(first));
    await said;
    expect(at.shop.orders).toBe(2);
  });

  test.each([false, true])(
    "that a plugin takes with it is told of once, also if it was disabled first: %p",
    async (isDisabled) => {
      const look = waiting();
      const at = await shopping(look.looks);
      await at.order();
      await look.begun;
      await at.leaves();
      await until(() => at.told().length === 1, "the answer to reach the inbox");
      const { coordinator, ledger } = at.work;
      if (isDisabled) ledger.plugins.setEnabled("messenger", false);
      // The worker that bought is closed at the same time.
      await coordinator.closeForPlugin("messenger");
      await until(() => at.told().length === 2, "the end of the look to reach the inbox");
      expect(at.told().filter((text) => text.includes(LOOK_BROKE_OFF))).toHaveLength(1);
      expect(at.told().join()).not.toContain("No orders");
    },
  );

  test("ends any handing over of that click", async () => {
    const at = await shopping(async () => "Looked");
    const requests = await at.order([
      spawn("Buy"),
      later,
      (request) => spawn("Click", { purchase_approval: approvalIn(request) }),
      "answers",
    ]);
    expect(requests.at(-1)!.text).toContain("That approval no longer holds");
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

  test("is stopped alone, and the owner hears that the outcome is still open", async () => {
    const look = waiting();
    const at = await shopping(look.looks);
    await at.order();
    await look.begun;
    const { runtime } = at.work;
    const onCall = { sessionId: "mac", connectionEpoch: at.desk.socket.epoch };
    await openCall(runtime, "mac", onCall.connectionEpoch, { sessionChannel: "standard" });
    const [helper] = runtime.openWork("mac")!.flatMap(({ job }) => job ?? []);
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      providerCallId: "stop",
      name: "cancel_operator_task",
      taskId: helper!.id,
    });
    await openAiCall(runtime, "DELETE", onCall);
    await at.leaves();
    await until(() => at.told().join().includes("was stopped"), "the end of the look");
    expect(at.told()).toContainEqual(expect.stringContaining(LOOK_STOPPED));
    expect(at.told().join()).not.toContain("broke off");
    expect(look.ends[0]).toContain("was stopped");
    expect(at.shop.orders).toBe(1);
  });

  test("ends with its request when the owner cancels that, and they hear the same", async () => {
    const look = waiting();
    const at = await shopping(look.looks);
    let release: (() => void) | undefined;
    at.work.follow([
      spawn("Buy"),
      later,
      () => {
        release = at.work.keepBusy();
        return undefined;
      },
    ]);
    at.desk.socket.send(task("mac", at.desk.socket.epoch, "buy", "Order two blue notebooks"));
    at.desk.approve(await at.desk.card());
    await look.begun;
    await until(() => release !== undefined);
    at.desk.cancel("buy");
    await until(() => at.work.state("buy") === "cancelled");
    release?.();
    await at.leaves();
    await until(() => at.items().length === 1, "the end of the look to reach the inbox");
    expect(at.items()[0]!.summary).toBe(LOOK_STOPPED);
    expect(at.shop.orders).toBe(1);
  });

  test("cannot be taken up again after a restart, when nothing would hold it to reading", async () => {
    // What she writes about the end of the look would take the next step of the script below.
    const at = await shopping(async ({ waits }) => waits(600), BUYS, NEVER_MS);
    const requests = await at.order();
    const agent = agentsIn(requests.at(-1)!.text).at(-1)!;
    at.desk.socket.close();
    await at.work.restart();
    const desk = await at.work.owner("mac", undefined, CARDS);
    const said = await desk.say(
      "more",
      "And now?",
      [],
      [["send_input", { target: agent, message: "Look" }], "answers"],
    );
    expect(said.at(-1)!.text).toContain("That look has ended and cannot go on.");
    expect(at.shop.orders).toBe(1);
  });

  test("keeps to reading if she sends it another instruction", async () => {
    const tried: string[] = [];
    const at = await shopping(async ({ waits, click }) => {
      tried.push(await waits(600), await click());
      return "Looked";
    });
    await at.order([
      spawn("Buy"),
      later,
      (request) => [
        "send_input",
        { target: agentsIn(request).at(-1), message: "Click again", interrupt: true },
      ],
      "answers",
    ]);
    await until(() => at.looks()[0]!.status === "completed", "the end of the look");
    expect(tried[0]).toContain("Click again");
    expect(tried[1]).toContain("did not run");
    expect(at.shop.orders).toBe(1);
  });
});
