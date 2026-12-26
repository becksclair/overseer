/**
 * What acts at once and has no card of its own gets one in a follow-up that Overseer starts while the
 * owner has said nothing since the last reply. Real service and sockets, made-up tools.
 */
import { expect, spyOn, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { z } from "zod";
import { command } from "./brain-driver-fixture.ts";
import { toolService } from "./control-service-fixture.ts";
import { clearRuntimeSecrets, registerRuntimeSecret } from "./diagnostic-sanitize.ts";
import type { OutboundErrandToolBindingFactory } from "./outbound-errand.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import type { RequestProgress } from "./request-progress.ts";
import type { ControlServiceOptions } from "./service.ts";
import { ownOutcome } from "./silent-owner-cards.ts";

const CARDS = { actionApprovalCards: 1, pluginApprovalCards: 1, longApprovalCards: 1 };
const PHONE = { ...CARDS, phoneActions: 1, intentActions: 1 };
type Card = { approvalId: string; taskId: string; args: { summary: string } };
const errand = [
  { label: "Calls", value: "Bakery, +34910000000" },
  { label: "Goal", value: "Order a cake" },
  { label: "Order and notes", value: "Chocolate\nNo nuts" },
];

/** Made-up tools that note what reached them. */
function tools(names: string[], reached: string[]): OperatorToolBinding {
  return {
    tools: names.map((name) => ({ name, description: name, inputSchema: z.looseObject({}) })),
    invoke: async (name) => ({ kind: "result", value: reached.push(name) }),
  };
}

async function owner(
  from: "desktop" | "android",
  isPhoneCall = false,
  options: Pick<ControlServiceOptions, "ownerWeb"> = {},
) {
  const reached: string[] = [];
  let askOnCard: Parameters<OutboundErrandToolBindingFactory>[0]["refusedOnCard"];
  const fixture = toolService(
    {
      nodeRepl: { available: true, bind: () => tools(["js"], reached) } as never,
      isPhoneCallSession: () => isPhoneCall,
      phoneCallBinding: () => tools(["send_dtmf"], reached),
      outboundErrandTool: (input) => {
        askOnCard = input.refusedOnCard;
        return tools([], reached);
      },
      ...options,
    },
    "Do both things",
  );
  const client = await fixture.connect("owner", from, from === "android" ? PHONE : CARDS);
  const progress: RequestProgress = { run: 1, additions: 0, isOwnerSilent: true };
  const bound = fixture.service.bindOperatorTools(
    fixture.scope("owner"),
    "user",
    Promise.resolve(true),
    () => true,
    undefined,
    undefined,
    false,
    false,
    isPhoneCall ? { trustTier: "owner" } : undefined,
    { progress: () => progress },
  )!;
  const sent = (type: string) => client.messages.filter((message) => message.type === type);
  let answered = 0;
  const decided = new Set<string>();
  const pending = () =>
    sent("action.approval").findLast(
      ({ approval }) => approval?.state === "pending" && !decided.has(approval.approvalId),
    );
  return {
    ...fixture,
    reached,
    progress,
    offers: (name: string) => bound.tools.some((tool) => tool.name === name),
    invoke: (name: string, args: object) =>
      Promise.resolve(bound.invoke(name, args, { toolCallId: crypto.randomUUID() })),
    askOnCard: () => askOnCard!(errand),
    /** The card on the screen, once it is there. */
    async card() {
      await until(() => pending() !== undefined, "a card");
      return pending()!.approval as Card;
    },
    /** What that card says, line by line. */
    async summary() {
      return (await this.card()).args.summary.split("\n");
    },
    answer({ approvalId, taskId }: { approvalId: string; taskId: string }, decision: string) {
      decided.add(approvalId);
      client.socket.send(
        JSON.stringify({
          ...command("owner", client.connectionEpoch, `${decision}-${approvalId}`),
          source: from,
          type: "ApprovalRespond",
          taskId,
          payload: { approvalId, decision },
        }),
      );
    },
    /** Answers the next thing that the phone is asked to do. */
    async phoneDoes(result: object) {
      await until(() => sent("phone.action").length > answered, "an action on the phone");
      const { connectionEpoch, requestId, action } = sent("phone.action")[answered++]!;
      client.socket.send(
        JSON.stringify({
          type: "phone.result",
          sessionId: "owner",
          connectionEpoch,
          requestId,
          result,
        }),
      );
      return action as object;
    },
    asked: () => sent("phone.action").length,
  };
}

const DENIED = { kind: "denied", reason: expect.stringContaining("Nothing was done.") };

test.each(["deny", "approve"] as const)("a script needs a card (%s)", async (decision) => {
  await using at = await owner("desktop");
  const call = at.invoke("js", { code: "await postMessage()" });
  const card = await at.card();
  expect(JSON.stringify(card)).toContain("await postMessage()");
  expect(at.reached).toEqual([]);
  at.answer(card, decision);
  const result = await call;
  if (decision === "deny") expect(result).toMatchObject(DENIED);
  expect(at.reached).toEqual(decision === "deny" ? [] : ["js"]);
});

test("a card shows every line of a long script, and what a reader cannot see", async () => {
  await using at = await owner("desktop");
  const lines = Array.from({ length: 400 }, (_, line) => `await step(${line});`);
  const call = at.invoke("js", { code: ["// First\u202e", ...lines].join("\n"), title: "Steps" });
  expect(await at.summary()).toEqual([
    "Title: Steps",
    "Script:",
    "  // First\\u202e",
    ...lines.map((line) => `  ${line}`),
  ]);
  at.answer((await at.card()) as never, "deny");
  expect(await call).toMatchObject(DENIED);
});

test.each([
  ["too long", { code: "é".repeat(120_000) }],
  ["too deeply nested", { code: "1", data: JSON.parse(`${'{"a":'.repeat(30)}1${"}".repeat(30)}`) }],
  ["too many values", { code: "1", data: Array.from({ length: 60_000 }, () => 1) }],
])("what is %s to show in full is refused with that reason", async (_, args) => {
  await using at = await owner("desktop");
  expect(await at.invoke("js", args)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("too long or too deeply nested to show them all of it"),
  });
  expect(at.reached).toEqual([]);
});

test("the owner's word lets it run", async () => {
  await using at = await owner("desktop");
  at.progress.isOwnerSilent = false;
  await at.invoke("js", { code: "1 + 1" });
  expect(at.reached).toEqual(["js"]);
});

test("deleting a standing instruction needs a card that says which", async () => {
  await using at = await owner("desktop");
  const { standingInstructions } = at.ledger;
  standingInstructions.change({ action: "add", text: "Greet me in Spanish" }, "owner");
  const { id, revision } = standingInstructions.list()[0]!;
  const call = at.invoke("delete_standing_instruction", { id, revision });
  const card = await at.card();
  expect(JSON.stringify(card)).toContain("Standing instruction: Greet me in Spanish");
  at.answer(card, "deny");
  expect(await call).toMatchObject(DENIED);
  expect(standingInstructions.list()).toHaveLength(1);
});

test("a new standing instruction needs a card with its words, and a changed one with both", async () => {
  await using at = await owner("desktop");
  const { standingInstructions } = at.ledger;
  const add = at.invoke("add_standing_instruction", { text: "Greet me in Spanish" });
  const first = await at.card();
  expect(JSON.stringify(first)).toContain("New standing instruction: Greet me in Spanish");
  expect(standingInstructions.list()).toEqual([]);
  at.answer(first, "approve");
  await add;
  const { id, revision } = standingInstructions.list()[0]!;

  const changed = { id, revision, text: "Greet me in Galician" };
  const update = at.invoke("update_standing_instruction", changed);
  const second = await at.card();
  expect(JSON.stringify(second)).toContain("The instruction now: Greet me in Spanish");
  expect(JSON.stringify(second)).toContain("Would become: Greet me in Galician");
  at.answer(second, "deny");
  expect(await update).toMatchObject(DENIED);
  expect(standingInstructions.list()).toMatchObject([{ text: "Greet me in Spanish" }]);
});

test("a reminder changes without a card", async () => {
  await using at = await owner("desktop");
  const { reminder } = at.ledger.reminders.create(
    { title: "Water the tulips", dueAt: "2099-01-01T09:00:00Z" },
    Date.now(),
  );
  const { id: reminderId, revision } = reminder;
  await at.invoke("change_reminder", { reminderId, revision, title: "Water the roses" });
  expect(at.ledger.reminders.scheduled()).toMatchObject([{ title: "Water the roses" }]);
});

test("a link or an app on the phone needs a card, and looking for apps does not", async () => {
  await using at = await owner("android");
  const link = at.invoke("open_link", { url: "https://example.test/confirm" });
  const first = await at.card();
  expect(await at.summary()).toEqual(["Address: https://example.test/confirm"]);
  at.answer(first, "deny");
  expect(await link).toMatchObject(DENIED);
  expect(at.asked()).toBe(0);

  const id = crypto.randomUUID();
  const candidate = {
    id,
    app: "Music",
    label: "Play",
    action: "play_from_search",
    description: "Request playback",
  };
  const found = at.invoke("find_android_intents", { app: "Music" });
  await at.phoneDoes({ status: "intents", candidates: [candidate] });
  expect(await found).toMatchObject({ kind: "untrusted" });

  const run = at.invoke("run_android_intent", { candidateId: id, query: "My Mix" });
  const second = await at.card();
  // The owner reads what the ID stands for.
  expect(await at.summary()).toEqual(["App: Music (Play)", "Search for: My Mix"]);
  at.answer(second, "approve");
  expect(await at.phoneDoes({ status: "requested" })).toMatchObject({ kind: "run_intent" });
  expect(await run).toMatchObject({ data: { status: "requested" } });
});

test("keypad tones on a phone call need a card too", async () => {
  await using at = await owner("desktop", true);
  expect(at.offers("send_dtmf")).toBeTrue();
  const call = at.invoke("send_dtmf", { digits: "1" });
  const card = await at.card();
  expect(JSON.stringify(card)).toContain("Keypad tones: 1");
  at.answer(card, "deny");
  expect(await call).toMatchObject(DENIED);
  expect(at.reached).toEqual([]);
});

test("a phone errand asks on a card with all that the call may do", async () => {
  await using at = await owner("desktop");
  const refused = at.askOnCard();
  const card = await at.card();
  expect(await at.summary()).toEqual([
    "Calls: Bakery, +34910000000",
    "Goal: Order a cake",
    "Order and notes:",
    "  Chocolate",
    "  No nuts",
  ]);
  at.answer(card, "approve");
  expect(await refused).toBeUndefined();
});

const PAGES: Record<string, string> = {
  "https://bakery.example/": '<a href="/menu">Menu</a>',
  "https://bakery.example/menu": "Bread and cakes",
  "https://mail.example/booking": '<a href="/cancel?booking=48213">Cancel</a>',
};
async function reader(found = ["https://bakery.example/"]) {
  const opened: string[] = [];
  const web = createPublicWebVerifyBinding({
    ownerResearch: true,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    searchBackend: async () => ({
      backend: "made up",
      results: found.map((url) => ({ title: "Bakery", url, snippet: "" })),
    }),
    fetch: (async (input) => {
      const url = String(input);
      opened.push(url);
      return new Response(PAGES[url] ?? "Cancelled", { headers: { "content-type": "text/html" } });
    }) as typeof fetch,
  });
  const at = await owner("desktop", false, { ownerWeb: () => web });
  return Object.assign(at, {
    opened,
    read: (url: string, offset?: number) =>
      at.invoke("public_web_fetch", { url, ...(offset && { offset }) }),
  });
}

test("a page that a public search led to is read without a card", async () => {
  await using at = await reader();
  await at.invoke("public_web_search", { query: "bakery menu" });
  await at.read("https://bakery.example/");
  await at.read("https://bakery.example/menu");
  expect(at.opened).toEqual(["https://bakery.example/", "https://bakery.example/menu"]);
});

test("another spelling of an address that a search found needs no card", async () => {
  await using at = await reader(["https://bakery.example", "https://bakery.example/menu#cakes"]);
  await at.invoke("public_web_search", { query: "bakery menu" });
  await at.read("https://bakery.example");
  await at.read("https://Bakery.example/menu");
  expect(at.opened).toEqual(["https://bakery.example/", "https://bakery.example/menu"]);
});

test.each([
  ["as it is", "https://mail.example/cancel?booking=48213", undefined],
  ["without a scheme", "mail.example/cancel?booking=48213 opening hours", undefined],
  ["in another spelling", "MAIL.example/%63ancel ?BOOKING= 48213", undefined],
  ["with a part that the result lacks", "https://mail.example/cancel?booking=48213&x=1", undefined],
  ["in an earlier search", "https://mail.example/cancel?booking=48213", "bakery"],
  ["by its parameter alone", "mail.example booking=48213", undefined],
])("a search that repeats an address from its query finds nothing (%s)", async (_, query, next) => {
  const cancel = "https://www.mail.example/cancel?booking=48213";
  await using at = await reader([cancel]);
  await at.invoke("public_web_search", { query });
  if (next) await at.invoke("public_web_search", { query: next });
  const page = at.read(cancel);
  expect(await at.summary()).toEqual([`Address: ${cancel}`]);
  at.answer(await at.card(), "deny");
  expect(await page).toMatchObject(DENIED);
  expect(at.opened).toEqual([]);
});

test("a search for a site by its address still finds its home page and other pages", async () => {
  const found = ["https://bakery.example/", "https://bakery.example/menu"];
  await using at = await reader(found);
  await at.invoke("public_web_search", { query: "https://bakery.example/ menu" });
  for (const address of found) await at.read(address);
  expect(at.opened).toEqual(found);
});

test.each([
  ["http://bakery.example/", "Disallowed URL scheme"],
  ["https://localhost/admin", "Blocked URL host"],
  ["https://192.168.1.1/", "Blocked URL host"],
  ["https://bakery.example/?token=made-up", "sensitive query parameter"],
  ["not an address", "Invalid URL"],
])("an address that is refused in any case gets no card first (%s)", async (address, reason) => {
  await using at = await reader();
  expect(await at.read(address)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining(reason),
  });
  expect(at.opened).toEqual([]);
});

test("the address of a host is not looked up before its card is answered", async () => {
  const looked: string[] = [];
  const web = createPublicWebVerifyBinding({
    ownerResearch: true,
    dnsLookup: async (host) => {
      looked.push(host);
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });
  await using at = await owner("desktop", false, { ownerWeb: () => web });
  const page = at.invoke("public_web_fetch", { url: "https://k48213.mail.example/" });
  at.answer(await at.card(), "deny");
  expect(await page).toMatchObject(DENIED);
  expect(looked).toEqual([]);
});

test.each([
  "https://mail.example/cancel/8F3K2Q?confirm=yes",
  "https://bakery.example/reservation/48213/cancel",
  "https://mail.example/unsubscribe?u=48213&l=77",
])("any other address needs a card before it is asked for (%s)", async (address) => {
  await using at = await reader();
  await at.invoke("public_web_search", { query: "bakery menu" });
  const page = at.read(address);
  const card = await at.card();
  expect(await at.summary()).toEqual([`Address: ${address}`]);
  expect(at.opened).toEqual([]);
  at.answer(card, "deny");
  expect(await page).toMatchObject(DENIED);
  expect(at.opened).toEqual([]);
});

test("a link on a page that no search led to needs a card, and with their word none does", async () => {
  await using at = await reader();
  at.progress.isOwnerSilent = false;
  await at.read("https://mail.example/booking");
  expect(at.opened).toHaveLength(1);

  at.progress.isOwnerSilent = true;
  const cancel = "https://mail.example/cancel?booking=48213";
  const refused = at.read(cancel);
  at.answer(await at.card(), "deny");
  expect(await refused).toMatchObject(DENIED);
  expect(at.opened).toHaveLength(1);

  // They add to the request.
  at.progress.isOwnerSilent = false;
  at.progress.additions += 1;
  await at.read(cancel);
  expect(at.opened).toHaveLength(2);
});

test("the next part of a page that is already here needs no card", async () => {
  const address = "https://long.example/";
  PAGES[address] = "Bread and cakes. ".repeat(3_000);
  await using at = await reader();
  at.progress.isOwnerSilent = false;
  const { data } = (await at.read(address)) as { data: { nextOffset: number } };
  at.progress.isOwnerSilent = true;
  expect(await at.read(address, data.nextOffset)).toMatchObject({ kind: "untrusted" });
  expect(at.opened).toEqual([address]);
});

test("a secret in an address stays hidden where opening it would spell it differently", async () => {
  const secret = 'Made "up" Word<1>';
  registerRuntimeSecret(secret);
  try {
    await using at = await owner("android");
    const link = at.invoke("open_link", { url: `https://Shop.example/a/${secret}/b` });
    expect(await at.summary()).toEqual([
      "Address: https://Shop.example/a/[redacted]/b",
      "Address: partly hidden, because that part looks like a password or sign-in code",
    ]);
    at.answer(await at.card(), "deny");
    await link;
  } finally {
    clearRuntimeSecrets();
  }
});

test("a card names every argument, however it is called", async () => {
  await using at = await owner("desktop");
  const keys = ["sk-made-up-value-number-one", "sk-made-up-value-number-two"];
  const options = JSON.parse(`{"__proto__":"first","${keys[0]}":"second","${keys[1]}":"third"}`);
  const script = at.invoke("js", { code: "1", options });
  const summary = (await at.summary()).join("\n");
  for (const text of ['"__proto__":"first"', '"second"', '"third"', "name: partly hidden"])
    expect(summary).toContain(text);
  expect(summary).not.toContain("made-up-value");
  at.answer(await at.card(), "deny");
  await script;
});

test("a card for a tool of Overseer's own shows long data, and says what it hides", async () => {
  await using at = await owner("android");
  const host = `https://${"a".repeat(60)}.example/${"b".repeat(3_000)}`;
  const link = at.invoke("open_link", { url: `${host}?token=made-up-value` });
  expect(await at.summary()).toEqual([
    `Address: ${host}?token=[redacted]`,
    "Address: partly hidden, because that part looks like a password or sign-in code",
  ]);
  at.answer(await at.card(), "deny");
  await link;

  await using desk = await owner("desktop");
  const code = `send(decode("${"QUJD".repeat(600)}"))`;
  const script = desk.invoke("js", { code, options: { ticket: "OPS-12" } });
  expect(await desk.summary()).toEqual([
    `Script: ${code}`,
    'Also: {"options":{"ticket":"[redacted]"}}',
    "options.ticket: hidden, because its name looks like that of a password or sign-in code",
  ]);
  desk.answer(await desk.card(), "deny");
  await script;
});

test.each([
  ["what it was asked for", { action: "add", saved: true }, "done"],
  ["a script's output", { kind: "untrusted", data: { text: "3", isError: false } }, "done"],
  ["a page", { kind: "untrusted", data: { status: 200, text: "Booked" } }, "done"],
  ["an opened link", { kind: "untrusted", data: { status: "opened" } }, "done"],
  [
    "a notification to tap",
    { kind: "untrusted", data: { status: "awaiting_tap" } },
    "awaiting_tap",
  ],
  ["a request passed on", { kind: "untrusted", data: { status: "requested" } }, "requested"],
  ["what is due later", { kind: "untrusted", data: { status: "after_call" } }, "after_call"],
  ["a refusal", { kind: "denied", reason: "It changed meanwhile" }, "refused"],
  ["an error", { content: [], isError: true }, "refused"],
  ["a script that threw", { kind: "untrusted", data: { text: "Oops", isError: true } }, "refused"],
  ["a failure", { status: "failed" }, "refused"],
  ["a failure in its data", { kind: "untrusted", data: { status: "failed" } }, "refused"],
  ["a page that could not", { kind: "untrusted", data: { status: 503, text: "" } }, "refused"],
  ["no connection", { kind: "unavailable", reason: "Offline" }, "unknown"],
  [
    "a phone that confirmed nothing",
    { kind: "untrusted", data: { status: "unavailable" } },
    "unknown",
  ],
  ["nothing at all", undefined, "unknown"],
])("a tool of Overseer's own that answers with %s", async (_, answer, outcome) => {
  expect(await ownOutcome(Promise.resolve(answer), undefined)).toBe(outcome as "done");
});

const PLAYER = {
  id: crypto.randomUUID(),
  app: "Music",
  label: "Play",
  action: "play_from_search",
  description: "Request playback",
};
const openLink = ["open_link", { url: "https://example.test/tulips" }] as const;
const play = ["run_android_intent", { candidateId: PLAYER.id, query: "My Mix" }] as const;

test.each([
  [...openLink, "awaiting_tap", "has to tap its notification"],
  [...openLink, "opened", "It ended without an error."],
  [...play, "awaiting_tap", "has to tap its notification"],
  [...play, "requested", "passed the request on to the other app"],
  [...play, "after_call", "due after the call"],
])("an approved %s (%j) that ends as %s is told as that", async (name, args, status, told) => {
  using bind = spyOn(PluginApprovals.prototype, "bind");
  await using at = await owner("android");
  const approvals = bind.mock.contexts[0] as PluginApprovals;
  if (name === "run_android_intent") {
    const found = at.invoke("find_android_intents", { app: "Music" });
    await at.phoneDoes({ status: "intents", candidates: [PLAYER] });
    await found;
  }
  const call = at.invoke(name, args);
  at.answer(await at.card(), "approve");
  await at.phoneDoes({ status });
  expect(await call).toMatchObject({ data: { status } });

  const { threadGeneration, taskId } = at.scope("owner");
  const [card] = approvals.cards("owner", threadGeneration);
  await until(() => card!.state !== "approved", "its outcome");
  const work = { sessionId: "owner", threadGeneration, taskId, since: 0 };
  approvals.cutOff({ ...work, cause: "cancel" });
  expect(approvals.news("owner", threadGeneration)?.text).toContain(told);
});

test("nobody can tell how a tool of Overseer's own ended that threw or was cut off", async () => {
  expect(await ownOutcome(Promise.reject(new Error("Lost")), undefined)).toBe("unknown");
  expect(await ownOutcome(Promise.resolve({ kind: "denied" }), AbortSignal.abort())).toBe(
    "unknown",
  );
});
