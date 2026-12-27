/**
 * A memory of what a rule was saved from, once that rule was removed or changed. The runtime, the
 * ledger and what is saved are the real ones, with a scripted Brain and an invented memory service.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { limitCall } from "./call-limits.ts";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { formatHindsightMemories } from "./live-context-briefing.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const MAC = "mac";
const RULE = "Sign with the boathouse.";
const ORDER = "From now on, always sign with the boathouse.";
const SAVED = "That is in your standing rules now.";
const saves = (): Step[] => [
  ["list_standing_instructions"],
  ["add_standing_instruction", { text: RULE }],
  { says: SAVED },
];
const PEER = "kate-dev";
const fail = () => {
  throw new Error("Unexpected capture error");
};

type Item = {
  claim_id: string;
  text: string;
  derivation?: string;
  source_fact_ids?: string[];
};

/** A memory service that gives back everything that was saved, and what a test adds to it. */
function memoryService() {
  const items: Item[] = [];
  const own = { domain: `private:${PEER}`, owner: PEER };
  const operation_id = crypto.randomUUID();
  const transport: CollectiveFetch = async (url, { body }) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/identity"))
      return Response.json({
        role: "capture",
        peer_id: PEER,
        scope: "development",
        bank_id: "synthetic",
        private_only: true,
      });
    if (pathname.endsWith("/recall"))
      return Response.json({
        bank_id: "synthetic",
        viewer: PEER,
        domains: [own.domain],
        items: items.map((item) => ({ ...own, ...item })),
      });
    if (!pathname.endsWith("/retain"))
      return Response.json({
        bank_id: "synthetic",
        operation_id,
        status: "completed",
        terminal: true,
      });
    const sent = JSON.parse(String(body)).items as {
      content: string;
      document_id: string;
      metadata: { record: string };
    }[];
    for (const { content, document_id, metadata } of sent) {
      const { text: _, ...record } = JSON.parse(metadata.record) as Record<string, string>;
      items.push({
        claim_id: document_id,
        text: `SOURCE PROVENANCE\n${JSON.stringify(record)}\nByline.\nORIGINAL CONTENT\n${content}`,
      });
    }
    return Response.json(
      {
        bank_id: "synthetic",
        operation_id,
        document_ids: sent.map(({ document_id }) => document_id),
      },
      { status: 202 },
    );
  };
  return { items, transport };
}

const TALE = "And then the tide came in. ".repeat(50).trim();

/**
 * The owner asks for a rule, typed or on a call, among other words. All of it is saved. With a tale
 * before it, the order is in a stretch of its own.
 */
async function asksForRule(way: "typed" | "spoken" | "spoken after a tale") {
  const service = memoryService();
  let hindsight!: HindsightIntegration;
  const work = await startTypedWork((ledger) => {
    hindsight = configureHindsight(
      ledger.database,
      {
        OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid",
        OVERSEER_HINDSIGHT_DEV_PEER_ID: PEER,
        OVERSEER_HINDSIGHT_DEV_BANK_ID: "synthetic",
        OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
        OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
        OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
      },
      fail,
      "development",
      service.transport,
    )!;
    return {
      openAiRealtime: new FakePhoneLines(),
      hindsight,
      judgeRuleChange: async () => true,
    };
  });
  const { ledger, runtime } = work;
  const mac = await work.owner(MAC);
  if (way === "typed") {
    await mac.say("weather", "How is the weather?", [], [{ says: "Dry." }]);
    await mac.say("order", ORDER, [], saves());
    await mac.say("thanks", "Thanks.", [], [{ says: "Any time." }]);
  } else {
    let saidAt = 0;
    const says = (providerSessionId: string, text: string, role: "user" | "assistant" = "user") => {
      const turn = { providerSessionId, role, startMs: (saidAt += 1_000) };
      runtime.recordVoiceTurn({ voiceSessionId: MAC, ...turn, text, sources: [] });
      return turn;
    };
    await openCall(runtime, MAC, mac.socket.epoch);
    says("line-1", "How is the weather?");
    await openCall(runtime, MAC, mac.socket.epoch, { desktopAttemptId: crypto.randomUUID() });
    says("line-2", "Good morning.");
    if (way === "spoken after a tale")
      for (const part of ["One.", "Two."]) says("line-2", `${part} ${TALE}`, "assistant");
    const said = [says("line-2", ORDER)];
    work.follow(saves());
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: "line-2",
      providerCallId: "order",
      instruction: ORDER,
      said,
      name: "delegate_to_operator",
    });
    await until(() => outcomes(ledger, MAC).length === 1);
  }
  expect(ledger.standingInstructions.list().map(({ text }) => text)).toEqual([RULE]);

  const stop = startLedgerCapture(ledger, hindsight, fail);
  await until(
    () => service.items.length === { typed: 6, spoken: 4, "spoken after a tale": 7 }[way],
  );
  const { id, revision } = ledger.standingInstructions.list()[0]!;
  return {
    ...work,
    ...service,
    stop,
    rule: { id, revision },
    recalled: () => hindsight.recallBackground("Anything"),
    /** What each memory says of the rules that were saved from it. */
    async marks() {
      const found = await hindsight.recallBackground("Anything");
      return found.map(({ text, rulesRemoved = 0, rulesChanged = 0 }) => [
        text,
        rulesRemoved,
        rulesChanged,
      ]);
    },
  };
}

/** The same as `marks` gives for what was typed. */
const marked = (count: number) => [
  ["How is the weather?", 0, 0],
  ["Dry.", 0, 0],
  [ORDER, count, 0],
  [SAVED, count, 0],
  ["Thanks.", 0, 0],
  ["Any time.", 0, 0],
];

test("the request for a rule and its answer are marked in memory once the rule was removed", async () => {
  const work = await asksForRule("typed");
  const store = work.ledger.standingInstructions;
  expect(await work.marks()).toEqual(marked(0));
  store.change({ action: "delete", ...work.rule }, "owner");
  expect(await work.marks()).toEqual(marked(1));

  // What is kept out of memory by now tells nothing of itself.
  work.ledger.conversation.withhold(MAC);
  expect(await work.marks()).toEqual(marked(0));
  await work.stop();
});

test("the same goes for what was said on a call, and only for that call", async () => {
  const work = await asksForRule("spoken");
  const store = work.ledger.standingInstructions;
  store.change({ action: "delete", ...work.rule }, "owner");
  expect((await work.marks()).toSorted()).toEqual(
    [
      ["How is the weather?", 0, 0],
      [`Good morning.\n${ORDER}`, 1, 0],
      [ORDER, 1, 0],
      [SAVED, 1, 0],
    ].toSorted(),
  );
  await work.stop();
});

test("what is kept out later moves no mark to the stretch before", async () => {
  const work = await asksForRule("spoken after a tale");
  const store = work.ledger.standingInstructions;
  store.change({ action: "delete", ...work.rule }, "owner");
  const marks = [
    ["How is the weather?", 0, 0],
    ["Good morning.", 0, 0],
    [`One. ${TALE}`, 0, 0],
    [ORDER, 1, 0],
    [`Two. ${TALE}`, 1, 0],
    [ORDER, 1, 0],
    [SAVED, 1, 0],
  ].toSorted();
  expect((await work.marks()).toSorted()).toEqual(marks);

  // The tale no longer counts, so by today's rules the first stretch would reach the order.
  const { database } = work.ledger;
  limitCall(database, MAC, "line-2", "context", 0);
  expect((await work.marks()).toSorted()).toEqual(marks);

  // Not even if nothing is left that tells where it ended.
  const first = work.items.find(({ text }) => text.endsWith(`One. ${TALE}`))!;
  const { original_id: id } = JSON.parse(first.text.split("\n")[1]!);
  database.query("DELETE FROM hindsight_retain_receipts WHERE request_id <> ?").run(id);
  database.exec("DELETE FROM hindsight_speech_positions");
  expect((await work.marks()).filter(([, removed]) => removed)).toEqual([]);
  await work.stop();
});

const summary = (text: string, ...from: string[]): Item => ({
  claim_id: text,
  text,
  derivation: "consolidated_observation",
  source_fact_ids: from,
});
/** What another service saved, or what somebody saved there under a name of ours. */
const written = (text: string, record: object) =>
  `SOURCE PROVENANCE\n${JSON.stringify(record)}\nByline.\nORIGINAL CONTENT\n${text}`;

test("a memory is the owner's own only where the ledger shows it", async () => {
  const work = await asksForRule("typed");
  const [asked, dry, order, saved] = work.items as [Item, Item, Item, Item, ...Item[]];
  const known = JSON.parse(order.text.split("\n")[1]!);
  work.items.push(
    summary("Of both", asked.claim_id, order.claim_id),
    summary("Of a summary of ours", "Of both", asked.claim_id),
    summary("Of nothing named"),
    summary("Of something that was not found", asked.claim_id, "elsewhere"),
    summary("Of something strange", asked.claim_id, "forged"),
    summary("Of itself", "Of itself"),
    { claim_id: "forged", text: written("Forged", { ...known, original_id: "someone" }) },
    { claim_id: "other", text: written("Other", { ...known, system: "elsewhere" }) },
    { claim_id: "bare", text: "Bare" },
  );
  const own = async () => (await work.recalled()).flatMap(({ text, isOwn }) => (isOwn ? text : []));
  const replies = [dry, saved, work.items[5]!].map(({ text }) => text.split("\n").at(-1)!);
  const ours = [
    "How is the weather?",
    replies[0]!,
    ORDER,
    replies[1]!,
    "Thanks.",
    replies[2]!,
    "Of both",
    "Of a summary of ours",
  ];
  expect(await own()).toEqual(ours);

  // A reply from before sources were recorded can repeat what somebody wrote.
  work.ledger.database.exec("DELETE FROM source_labels WHERE source LIKE 'brain:%'");
  expect(await own()).toEqual(ours.filter((text) => !replies.includes(text)));
  await work.stop();
});

test("a summary has the marks of what it was made from, and every reader is told", async () => {
  const work = await asksForRule("typed");
  const store = work.ledger.standingInstructions;
  const text = "Sign with the boathouse, and with the year.";
  store.change({ action: "update", ...work.rule, text }, "owner");
  const sources = work.items.map(({ claim_id }) => claim_id);
  work.items.splice(0, 0, {
    claim_id: "summary",
    text: "Bex signs with the boathouse.",
    derivation: "consolidated_observation",
    source_fact_ids: sources.slice(2, 4),
  });
  work.items.splice(1, 0, {
    claim_id: "other",
    text: "Bex asks about the weather.",
    derivation: "consolidated_observation",
    source_fact_ids: sources.slice(0, 2),
  });
  expect((await work.marks()).slice(0, 2)).toEqual([
    ["Bex signs with the boathouse.", 0, 1],
    ["Bex asks about the weather.", 0, 0],
  ]);
  const [changed] = await work.recalled();
  const say = (locale?: "es-ES") => formatHindsightMemories([changed!], { locale })[0]!.text;
  expect(say()).toBe(
    "(memory; summary; a standing rule that was saved from this was changed later, and the current list has it as it stands now) Bex signs with the boathouse.",
  );
  expect(say("es-ES")).toContain("se cambió después, y la lista actual la recoge");
  await work.stop();
});
