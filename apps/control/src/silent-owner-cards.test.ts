/**
 * What acts at once and has no card of its own gets one in a follow-up that Overseer starts while the
 * owner has said nothing since the last reply. Real service and sockets, made-up tools.
 */
import { expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { loadBundledPersonas } from "@overseer/personas";
import { until } from "@overseer/test-support";
import { inBothLanes } from "./test-support.ts";
import { z } from "zod";
import { command } from "./brain-driver-fixture.ts";
import { toolService } from "./control-service-fixture.ts";
import { append } from "./main-conversation-fixture.ts";
import { sessionHere } from "./node-repl-fixture.ts";
import type { ExternalPhoneBindOptions } from "./external-phone-policy.ts";
import type { OutboundErrandToolBindingFactory } from "./outbound-errand.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import type { RequestProgress } from "./request-progress.ts";
import type { ControlServiceOptions } from "./service.ts";
import { OWN_CARD_LABELS, ownOutcome } from "./silent-owner-cards.ts";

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
  options: Pick<ControlServiceOptions, "nodeRepl" | "ownerWeb" | "judgeRuleChange"> = {},
  line: ExternalPhoneBindOptions = { trustTier: "owner" },
) {
  const reached: string[] = [];
  let askOnCard: Parameters<OutboundErrandToolBindingFactory>[0]["refusedOnCard"];
  const fixture = toolService(
    {
      nodeRepl: inBothLanes({ available: true, bind: () => tools(["js"], reached) }) as never,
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
    isPhoneCall ? { ...line, currentContext: () => line } : undefined,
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
    invoke: (name: string, args: object, untrustedSources?: string[]) =>
      Promise.resolve(
        bound.invoke(name, args, {
          toolCallId: crypto.randomUUID(),
          ...(untrustedSources && { untrustedSources }),
        }),
      ),
    askOnCard: () => askOnCard!(() => errand),
    /** A standing instruction that holds already. */
    rule(text: string) {
      fixture.ledger.standingInstructions.change({ action: "add", text }, "assistant");
      return fixture.ledger.standingInstructions.list()[0]!;
    },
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

const NOT_OPENED = { kind: "denied", reason: expect.stringContaining("Nothing was opened.") };
const DENIED = { kind: "denied", reason: expect.stringContaining("Nothing was done.") };

test("a line that locks while a script runs stops its next call", async () => {
  const nodeRepl = inBothLanes({ available: true, bind: sessionHere }) as never;
  const line: ExternalPhoneBindOptions = { trustTier: "owner", authState: "owner_unlocked" };
  await using at = await owner("android", true, { nodeRepl }, line);
  const script = `
    const press = () => tools.send_dtmf({}).then(() => "pressed", (error) => error.message);
    nodeRepl.write(await press() + ", " + await press());
  `;
  const lock = at.reached.push.bind(at.reached);
  at.reached.push = (...names) => {
    line.authState = "owner_locked";
    return lock(...names);
  };
  const { data } = (await at.invoke("js", { code: script })) as { data: { text: string } };
  expect(data.text).toMatch(/^pressed, .*locked/u);
  expect(at.reached).toEqual(["send_dtmf"]);
});

test("her JavaScript session never asks, whether or not the owner has spoken", async () => {
  await using at = await owner("desktop");
  for (const isOwnerSilent of [true, false]) {
    at.progress.isOwnerSilent = isOwnerSilent;
    const result = await at.invoke("js", { code: "1 + 1" }, ["fastmail", "public-web-verify"]);
    expect(result).toMatchObject({ kind: "result" });
  }
  expect(at.reached).toEqual(["js", "js"]);
});

test.each(["deny", "approve"] as const)(
  "what a script does asks as a direct call does, and happens once (%s)",
  async (decision) => {
    const nodeRepl = inBothLanes({ available: true, bind: sessionHere }) as never;
    await using at = await owner("desktop", false, { nodeRepl });
    const { id, revision } = at.rule("Greet me in Spanish");
    at.rule("Call me Bee");
    const args = JSON.stringify({ id, revision });
    const script = at.invoke("js", {
      code: `nodeRepl.write(await tools.delete_standing_instruction(${args}));`,
    });
    const card = await at.card();
    expect(JSON.stringify(card)).toContain("Standing instruction: Greet me in Spanish");
    expect(at.ledger.standingInstructions.list()).toHaveLength(2);
    at.answer(card, decision);
    const { data } = (await script) as { data: { isError: boolean; text: string } };
    expect(data).toMatchObject(
      decision === "approve"
        ? { isError: false }
        : { isError: true, callsAlreadyMade: [{ outcome: "failed" }] },
    );
    if (decision === "deny") expect(data.text).toContain("Nothing was done.");
    expect(at.ledger.standingInstructions.list()).toHaveLength(decision === "deny" ? 2 : 1);
  },
);

test("a card shows every line of a long text, and what a reader cannot see", async () => {
  await using at = await owner("desktop");
  const { id, revision } = at.rule("Greet me in Spanish");
  const lines = Array.from({ length: 400 }, (_, line) => `Say ${line} first.`);
  const text = ["First\u202e", ...lines].join("\n");
  const call = at.invoke("update_standing_instruction", { id, revision, text });
  expect(await at.summary()).toEqual([
    "The instruction now: Greet me in Spanish",
    "Would become:",
    "  First\\u202e",
    ...lines.map((line) => `  ${line}`),
  ]);
  at.answer((await at.card()) as never, "deny");
  expect(await call).toMatchObject(DENIED);
});

test.each([
  ["too long", { text: "é".repeat(120_000) }],
  ["too deeply nested", { data: JSON.parse(`${'{"a":'.repeat(30)}1${"}".repeat(30)}`) }],
  ["too many values", { data: Array.from({ length: 60_000 }, () => 1) }],
])("what is %s to show in full is refused with that reason", async (_, args) => {
  await using at = await owner("desktop");
  const { id, revision } = at.rule("Greet me in Spanish");
  const change = { id, revision, text: "Greet me in Galician", ...args };
  expect(await at.invoke("update_standing_instruction", change)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("too long or too deeply nested to show them all of it"),
  });
  expect(at.ledger.standingInstructions.list()).toMatchObject([{ text: "Greet me in Spanish" }]);
});

test.each(["deny", "approve"] as const)(
  "deleting a standing instruction needs a card that says which (%s)",
  async (decision) => {
    await using at = await owner("desktop");
    const { id, revision } = at.rule("Greet me in Spanish");
    const call = at.invoke("delete_standing_instruction", { id, revision });
    const card = await at.card();
    expect(JSON.stringify(card)).toContain("Standing instruction: Greet me in Spanish");
    at.answer(card, decision);
    const result = await call;
    if (decision === "deny") expect(result).toMatchObject(DENIED);
    expect(at.ledger.standingInstructions.list()).toHaveLength(decision === "deny" ? 1 : 0);
  },
);

test("a standing instruction is added without a card, and changed on one with both texts", async () => {
  await using at = await owner("desktop");
  const { standingInstructions } = at.ledger;
  await at.invoke("add_standing_instruction", { text: "Greet me in Spanish" });
  const { id, revision } = standingInstructions.list()[0]!;

  const changed = { id, revision, text: "Greet me in Galician" };
  const update = at.invoke("update_standing_instruction", changed);
  const card = await at.card();
  expect(JSON.stringify(card)).toContain("The instruction now: Greet me in Spanish");
  expect(JSON.stringify(card)).toContain("Would become: Greet me in Galician");
  at.answer(card, "deny");
  expect(await update).toMatchObject(DENIED);
  expect(standingInstructions.list()).toMatchObject([{ text: "Greet me in Spanish" }]);
});

test.each([true, false])(
  "after words of others, a change that the owner asked for (%s) still has its card, and another none",
  async (isTheirs) => {
    await using at = await owner("desktop", false, { judgeRuleChange: async () => isTheirs });
    const { standingInstructions } = at.ledger;
    standingInstructions.change({ action: "add", text: "Greet me in Spanish" }, "assistant");
    const { id, revision } = standingInstructions.list()[0]!;
    // The runtime puts a request on the record, and none runs here.
    append(at.ledger, "owner", {
      type: "TaskAccepted",
      taskId: at.scope("owner").taskId,
      payload: { title: "Fixture", submission: { text: "Do both things", attachments: [] } },
    });
    const call = at.invoke("delete_standing_instruction", { id, revision }, ["background"]);
    if (isTheirs) at.answer(await at.card(), "deny");
    expect(await call).toMatchObject(
      isTheirs ? DENIED : { reason: expect.stringContaining("did not find this change") },
    );
    expect(standingInstructions.list()).toHaveLength(1);
  },
);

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

test("a link on the phone waits for the owner's word, and an app does not", async () => {
  await using at = await owner("android");
  const link = { url: "https://example.test/confirm" };
  expect(await at.invoke("open_link", link)).toMatchObject(NOT_OPENED);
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
  expect(await at.phoneDoes({ status: "requested" })).toMatchObject({ kind: "run_intent" });
  expect(await run).toMatchObject({ data: { status: "requested" } });
});

test("keypad tones on a phone call need no card", async () => {
  await using at = await owner("desktop", true);
  await at.invoke("send_dtmf", { digits: "1" });
  expect(at.reached).toEqual(["send_dtmf"]);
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
  const ownerWeb: ControlServiceOptions["ownerWeb"] = (_, addresses) =>
    createPublicWebVerifyBinding({
      ownerResearch: true,
      addresses,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      searchBackend: async () => ({
        backend: "made up",
        results: found.map((url) => ({ title: "Bakery", url, snippet: "" })),
      }),
      fetch: (async (input) => {
        const url = String(input);
        opened.push(url);
        return new Response(PAGES[url] ?? "Cancelled", {
          headers: { "content-type": "text/html" },
        });
      }) as typeof fetch,
    });
  const at = await owner("desktop", false, { ownerWeb });
  return Object.assign(at, {
    opened,
    read: (url: string, offset?: number) =>
      at.invoke("public_web_fetch", { url, ...(offset && { offset }) }),
  });
}

test("a page that a public search led to is read", async () => {
  await using at = await reader();
  await at.invoke("public_web_search", { query: "bakery menu" });
  await at.read("https://bakery.example/");
  await at.read("https://bakery.example/menu");
  expect(at.opened).toEqual(["https://bakery.example/", "https://bakery.example/menu"]);
});

test("another spelling of an address that a search found is read too", async () => {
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
  expect(await at.read(cancel)).toMatchObject(NOT_OPENED);
  expect(at.opened).toEqual([]);
});

test("a search for a site by its address still finds its home page and other pages", async () => {
  const found = ["https://bakery.example/", "https://bakery.example/menu"];
  await using at = await reader(found);
  await at.invoke("public_web_search", { query: "https://bakery.example/ menu" });
  for (const address of found) await at.read(address);
  expect(at.opened).toEqual(found);
});

test("the address of a host is not looked up either", async () => {
  const looked: string[] = [];
  const web = createPublicWebVerifyBinding({
    ownerResearch: true,
    dnsLookup: async (host) => {
      looked.push(host);
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });
  await using at = await owner("desktop", false, { ownerWeb: () => web });
  const host = { url: "https://k48213.mail.example/" };
  expect(await at.invoke("public_web_fetch", host)).toMatchObject(NOT_OPENED);
  expect(looked).toEqual([]);
});

test.each([
  "https://mail.example/cancel/8F3K2Q?confirm=yes",
  "https://bakery.example/reservation/48213/cancel",
  "https://mail.example/unsubscribe?u=48213&l=77",
])("any other address is not opened (%s)", async (address) => {
  await using at = await reader();
  await at.invoke("public_web_search", { query: "bakery menu" });
  expect(await at.read(address)).toMatchObject(NOT_OPENED);
  expect(at.opened).toEqual([]);
});

test("a link on a page that no search led to waits for their word", async () => {
  await using at = await reader();
  at.progress.isOwnerSilent = false;
  await at.read("https://mail.example/booking");
  expect(at.opened).toHaveLength(1);

  at.progress.isOwnerSilent = true;
  const cancel = "https://mail.example/cancel?booking=48213";
  expect(await at.read(cancel)).toMatchObject(NOT_OPENED);
  expect(at.opened).toHaveLength(1);

  // They add to the request.
  at.progress.isOwnerSilent = false;
  at.progress.additions += 1;
  await at.read(cancel);
  expect(at.opened).toHaveLength(2);
});

test("the next part of a page that is already here is read", async () => {
  const address = "https://long.example/";
  PAGES[address] = "Bread and cakes. ".repeat(3_000);
  await using at = await reader();
  at.progress.isOwnerSilent = false;
  const { data } = (await at.read(address)) as { data: { nextOffset: number } };
  at.progress.isOwnerSilent = true;
  expect(await at.read(address, data.nextOffset)).toMatchObject({ kind: "untrusted" });
  expect(at.opened).toEqual([address]);
});

test("a card names every argument, however it is called", async () => {
  await using at = await owner("desktop");
  const { id, revision } = at.rule("Greet me in Spanish");
  const keys = ["sk-made-up-value-number-one", "sk-made-up-value-number-two"];
  const options = JSON.parse(`{"__proto__":"first","${keys[0]}":"second","${keys[1]}":"third"}`);
  const call = at.invoke("delete_standing_instruction", { id, revision, options });
  const summary = (await at.summary()).join("\n");
  for (const text of ['"__proto__":"first"', '"second"', '"third"', "name: partly hidden"])
    expect(summary).toContain(text);
  expect(summary).not.toContain("made-up-value");
  at.answer(await at.card(), "deny");
  await call;
});

test("a card for a tool of Overseer's own shows long data, and says what it hides", async () => {
  await using desk = await owner("desktop");
  const { id, revision } = desk.rule("Greet me in Spanish");
  const text = `Send ${"QUJD".repeat(600)}`;
  const call = desk.invoke("update_standing_instruction", {
    id,
    revision,
    text,
    options: { ticket: "OPS-12" },
  });
  expect(await desk.summary()).toEqual([
    "The instruction now: Greet me in Spanish",
    `Would become: ${text}`,
    'Also: {"options":{"ticket":"[redacted]"}}',
    "options.ticket: hidden, because its name looks like that of a password or sign-in code",
  ]);
  const english = await desk.summary();
  desk.answer(await desk.card(), "deny");
  await call;

  // What she was given stays as it is, and all around it is in the language of the persona.
  for (const [persona, language] of [
    ["marta", "es-ES"],
    ["renata", "it-IT"],
  ] as const) {
    await using at = await owner("desktop");
    at.ledger.database.run("UPDATE session_persona_snapshots SET snapshot_json = ?", [
      JSON.stringify(loadBundledPersonas().get(persona)),
    ]);
    const rule = at.rule("Greet me in Spanish");
    const again = at.invoke("update_standing_instruction", {
      id: rule.id,
      revision: rule.revision,
      text,
      options: { ticket: "OPS-12" },
    });
    const { now, next } = OWN_CARD_LABELS[language];
    const shown = await at.summary();
    expect(shown.slice(0, 2)).toEqual([`${now}: Greet me in Spanish`, `${next}: ${text}`]);
    expect(shown[2]).toEndWith(': {"options":{"ticket":"[redacted]"}}');
    expect(shown[3]).toStartWith("options.ticket: ");
    expect(shown.filter((line) => english.includes(line))).toEqual([]);
    at.answer(await at.card(), "deny");
    await again;
  }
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

test("nobody can tell how a tool of Overseer's own ended that threw or was cut off", async () => {
  expect(await ownOutcome(Promise.reject(new Error("Lost")), undefined)).toBe("unknown");
  expect(await ownOutcome(Promise.resolve({ kind: "denied" }), AbortSignal.abort())).toBe(
    "unknown",
  );
});
