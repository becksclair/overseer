/**
 * A memory of what a rule was saved from, once that rule was removed or changed. The runtime, the
 * ledger and what is saved are the real ones, with a scripted Brain and an invented memory service.
 */
import { expect, test } from "bun:test";
import { FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { FIREWORKS_GLM_MODEL } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { brainThreadId } from "./brain-transcript-store.ts";
import { passage } from "./explorer-sweep.ts";
import { Ledger } from "./ledger.ts";
import { currentThread } from "./operator-lanes.ts";
import { keepLookedUpOut } from "./looked-up-passwords.ts";
import { limitCall } from "./call-limits.ts";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { formatHindsightMemories } from "./live-context-briefing.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { CARDS, startTypedWork, type Step } from "./typed-work-fixture.ts";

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

function configured(
  ledger: import("./ledger.ts").Ledger,
  service: ReturnType<typeof memoryService>,
) {
  return configureHindsight(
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
}

const TALE = "And then the tide came in. ".repeat(50).trim();

/** How many memories each way of asking makes. */
const SAVES = {
  typed: 6,
  spoken: 4,
  "spoken after a tale": 7,
  "spoken before a change of model": 7,
};

/**
 * The owner asks for a rule, typed or on a call, among other words. All of it is saved. With a tale
 * before it, the order is in a stretch of its own, which a change of model saves from another thread
 * than the one before.
 */
async function asksForRule(way: keyof typeof SAVES) {
  const service = memoryService();
  let hindsight!: HindsightIntegration;
  const work = await startTypedWork((ledger) => {
    hindsight = configured(ledger, service);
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
    if (way !== "spoken")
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

  const changesModel = way === "spoken before a change of model";
  let open = changesModel ? { providerSessionId: "line-2", isSettled: true } : undefined;
  const stop = startLedgerCapture(ledger, hindsight, fail, () => open);
  if (changesModel) {
    // The last stretch and its two records wait for the end of the call.
    await until(() => service.items.length === SAVES[way] - 2);
    const send = async (method: string, path: string, body: object) => {
      const at = `http://127.0.0.1:${runtime.port}/v1/${path}`;
      expect((await fetch(at, { method, body: JSON.stringify(body) })).status).toBeLessThan(300);
    };
    await send("DELETE", "openai/calls", { sessionId: MAC, connectionEpoch: mac.socket.epoch });
    await send("PATCH", `sessions/${MAC}/operator-model`, {
      instanceId: FIREWORKS_PROVIDER,
      model: FIREWORKS_GLM_MODEL,
      effort: "low",
    });
    open = undefined;
    hindsight.spoke(MAC);
  }
  await until(() => service.items.length === SAVES[way]);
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

const STRETCHES = ["spoken after a tale", "spoken before a change of model"] as const;
test.each(STRETCHES)("what is kept out moves no mark to the stretch before: %s", async (way) => {
  const work = await asksForRule(way);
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

test("what follows a memory comes back without the password that was looked up", async () => {
  const service = memoryService();
  let hindsight!: HindsightIntegration;
  const work = await startTypedWork((ledger) => ({
    hindsight: (hindsight = configured(ledger, service)),
  }));
  const owner = await work.owner(MAC, undefined, { ...CARDS, chatApprovalCards: 1 });
  keepLookedUpOut({ reference: "op://v/kiln/password", value: "Marigold-Kiln-58" });
  await owner.say(
    "ask",
    "How do I open the kiln planner?",
    [],
    [{ says: "Sign in with Marigold-Kiln-58 and open the week." }],
  );
  const stop = startLedgerCapture(work.ledger, hindsight, fail);
  try {
    await until(() => service.items.length === 2);
    service.items.pop();
    const found = await hindsight.recallBackground("kiln");
    expect(found.map(({ text }) => text)).toEqual([
      "How do I open the kiln planner?",
      "Sign in with [password] and open the week.",
    ]);
  } finally {
    await stop();
  }
});

for (const isOn of [true, false])
  test(`calendar correction travels with a single older hit in ${isOn ? "chat" : "work"}`, async () => {
    const service = memoryService();
    let hindsight!: HindsightIntegration;
    const work = await startTypedWork(
      (ledger) => ({ hindsight: (hindsight = configured(ledger, service)) }),
      { isOn },
    );
    const owner = await work.owner(MAC, undefined, { ...CARDS, chatApprovalCards: 1 });
    await owner.say(
      "book",
      "When is the pottery class?",
      [],
      [{ says: "Your pottery class is on Monday." }],
    );
    await owner.say(
      "correct",
      "The studio moved it to Thursday.",
      [],
      [{ says: "Thursday it is." }],
    );
    await owner.say("also", "What about the kiln?", [], [{ says: "It is ready." }]);
    for (const [role, text] of [
      ["user", "Now they have confirmed Friday instead."],
      ["assistant", "The class is on Friday."],
    ] as const) {
      work.ledger.brainTranscripts.transcripts.commit(
        currentThread(work.ledger.database, { sessionId: MAC, lane: isOn ? "chat" : "work" })!,
        {
          kind: "message",
          payload: JSON.stringify({ message: { role, content: text } }),
          capture: { role, text, sources: role === "assistant" ? [{ kind: "web" }] : [] },
        },
      );
    }
    const stop = startLedgerCapture(work.ledger, hindsight, fail);
    try {
      await until(() => service.items.length === 8);
      const all = hindsight.bind({
        scope: { sessionId: MAC, threadGeneration: 1 },
        trigger: "user",
        claimRetain: () => false,
        isCurrent: () => true,
      });
      const full = await all.invoke("memory_recall", { query: "pottery" });
      if (full.kind !== "recall") throw Error("missing recall");
      expect(JSON.stringify(full.value).split("moved it to Thursday").length).toBe(2);
      const friday = service.items.find((item) => item.text.endsWith("confirmed Friday instead."))!;
      const onlyOld = service.items.find((item) =>
        item.text.endsWith("Your pottery class is on Monday."),
      )!;
      const justAsked = service.items.find((item) =>
        item.text.endsWith("The studio moved it to Thursday."),
      )!;
      const current = hindsight.bind({
        scope: { sessionId: MAC, threadGeneration: 1 },
        trigger: "user",
        commandId: "correct",
        claimRetain: () => false,
        isCurrent: () => true,
      });
      service.items.splice(0, service.items.length, justAsked, onlyOld);
      const first = await current.invoke("memory_recall", { query: "pottery" });
      if (first.kind !== "recall") throw Error("missing recall");
      expect(first.value.results.map((r) => r.text)).toEqual(["Your pottery class is on Monday."]);
      expect(first.value.results[0]!.context).toBeUndefined();
      expect(first.value.page?.continuation).toBeString();
      service.items.splice(0, service.items.length, friday);
      const call = await hindsight.recallBackground("pottery");
      expect(call.find((r) => r.text === "The class is on Friday.")).toMatchObject({
        speaker: "Kate",
        listener: "Bex",
        sources: [{ kind: "web" }],
      });
      expect(call.filter((r) => r.sourceRole === "user").flatMap((r) => r.sources ?? [])).toEqual(
        [],
      );
      expect(call[0]?.sources).toBeUndefined();
      expect(call.find((r) => r.text.includes("confirmed Friday"))).toMatchObject({
        sourceRole: "user",
        eventTime: expect.any(String),
      });
      service.items.splice(0, service.items.length, onlyOld);
      const seen = await owner.say(
        "ask",
        "What day is pottery?",
        [],
        [["memory_recall", { query: "pottery" }], { says: "Friday." }],
      );
      expect(seen.at(-1)?.isChat).toBe(isOn);
      const last = JSON.parse(seen.at(-1)!.text).findLast(
        (m: { role: string }) => m.role === "tool",
      );
      const result = String(last?.content);
      expect(result).toContain("on Monday");
      expect(result).toContain("moved it to Thursday");
      expect(result).toContain("confirmed Friday instead.");
      expect(result).not.toContain("The class is on Friday.");
      expect(result).toContain("eventTime");
      expect(result).toContain("sourceRole");
      expect(result).not.toContain("What day is pottery?");
    } finally {
      await stop();
    }
  });

const countHits = (text: string) => text.split("Hit ").length - 1;

test("a crowded page keeps ranked hits, including a correction ranked last on both kinds of call read", async () => {
  const service = memoryService();
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  ledger.startSessionConnection(MAC, "openai", "desktop");
  const hindsight = configured(ledger, service);
  const commit = (role: "user" | "assistant", text: string) =>
    ledger.brainTranscripts.transcripts.commit(brainThreadId(MAC, 1), {
      kind: "message",
      payload: JSON.stringify({ message: { role, content: text } }),
      capture: { role, text, sources: [] },
    });
  const correction = "No, pottery is on Thursday.";
  for (let i = 0; i < 40; i++) {
    commit("assistant", `Hit ${i} pottery on Monday. ` + "word ".repeat(80));
    for (let n = 1; n <= 3; n++) {
      commit("user", i === 0 && n === 3 ? correction : `Other question ${i}.${n}.`);
      commit("assistant", "The detailed answer " + "weather ".repeat(80));
    }
  }
  const stop = startLedgerCapture(ledger, hindsight, fail);
  try {
    await until(() => service.items.length === 280);
    const hits = service.items.filter((item) => item.text.includes("Hit "));
    const last = service.items.find((item) => item.text.endsWith(correction))!;
    for (const lowRank of [false, true]) {
      service.items.splice(
        0,
        service.items.length,
        ...(lowRank ? [...hits.slice(0, 39), last] : hits),
      );
      const tools = hindsight.bind({
        scope: { sessionId: MAC, threadGeneration: 1 },
        trigger: "user",
        claimRetain: () => false,
        isCurrent: () => true,
      });
      const result = await tools.invoke("memory_recall", { query: "pottery" });
      if (result.kind !== "recall") throw Error("missing recall");
      const page = JSON.stringify(result.value);
      const excerpt = passage("memory", page, "Hit 0 pottery", 16_000, "memory_recall");
      const found = await hindsight.recallBackground("pottery");
      const call = (maxItems: number) =>
        formatHindsightMemories(found, {
          maxItems,
          ...(maxItems === 12 && { maxBytes: Infinity, wholeBytes: 2600 }),
        })
          .map((r) => r.text)
          .join("\n");
      const startup = call(12),
        mid = call(8);
      expect([countHits(mid), countHits(startup), countHits(page)]).toEqual([
        8,
        12,
        lowRank ? 39 : 40,
      ]);
      expect(countHits(excerpt)).toBeGreaterThanOrEqual(25);
      for (const text of [page, excerpt, mid, startup])
        expect(text.split(correction)).toHaveLength(2);
    }
  } finally {
    await stop();
    ledger.close();
  }
});
