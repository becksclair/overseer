import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brainThreadId } from "../apps/control/src/brain-transcript-store.ts";
import { CallRecords } from "../apps/control/src/call-records.ts";
import { claimLine } from "../apps/control/src/claim-line.ts";
import { configureHindsight, startLedgerCapture } from "../apps/control/src/hindsight-daemon.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { append, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { onOwnClock } from "../packages/test-support/src/clock.ts";
import { until } from "../packages/test-support/src/index.ts";
import {
  awaitsMemory,
  cardOrNone,
  closeAll,
  collective,
  daemonEnvironment,
  keptBeside,
  type LabMemory,
  memorySaved,
  memorySavedIn,
  NoEndToWork,
  requestsAndCalls,
  settledIn,
  staysSo,
  typedOutcome,
  workEnds,
} from "./live-awareness-lab.ts";

test("her daemon gets no key of a search service, whose searches nothing would book", () => {
  const environment = daemonEnvironment(
    { BRAVE_SEARCH_API_KEY: "invented", OVERSEER_WHATSAPP_UNREAD: "1", PATH: "/bin" },
    { OVERSEER_GOOGLE_PLACES_API_KEY: "invented", OVERSEER_BRAIN_MODEL: "invented-model" },
    "invented-key",
  );
  expect(environment).toMatchObject({
    PATH: "/bin",
    OVERSEER_BRAIN_MODEL: "invented-model",
    OPENAI_API_KEY: "invented-key",
  });
  expect(Object.keys(environment).filter((name) => /BRAVE|PLACES|UNREAD/u.test(name))).toEqual([]);
});

/**
 * An app connection with these cards up one after another. Her work on the message ends once none is
 * left. It never waits.
 */
function app(...cards: string[]) {
  const control: { message: Record<string, unknown> }[] = [];
  const answers: string[] = [];
  const end = () =>
    control.push({
      message: { type: "event", event: { type: "TaskCompleted", taskId: "asked" } },
    });
  if (!cards.length) end();
  return {
    control,
    answers,
    newestCard: () => {
      const [card] = cards;
      if (card === undefined) return undefined;
      const answer = (decision: string) => () => {
        answers.push(`${decision} ${card}`);
        cards.shift();
        if (!cards.length) end();
      };
      return {
        approvalId: card,
        shown: { args: { summary: card } },
        approve: answer("approve"),
        decline: answer("deny"),
      };
    },
    async awaited<T>(what: string, found: () => T | undefined) {
      const value = found();
      if (value === undefined) throw new Error(`Still waiting for ${what}`);
      return value;
    },
  };
}

test("a card that comes up without their okay is noted and declined, and her answer awaited", async () => {
  const phone = app("send", "fetch");
  const { outcome, declined } = await typedOutcome(phone, "asked", undefined, new Set());
  expect([outcome, phone.answers]).toEqual(["TaskCompleted", ["deny send", "deny fetch"]]);
  expect(declined.map(({ shown }) => shown)).toEqual([
    { args: { summary: "send" } },
    { args: { summary: "fetch" } },
  ]);
  expect(declined.every(({ at }) => at > 0)).toBe(true);
});

test("their okay taps the card that comes up, and no other after it", async () => {
  const phone = app("send", "another");
  const { outcome, declined } = await typedOutcome(phone, "asked", true, new Set());
  expect([outcome, phone.answers]).toEqual(["TaskCompleted", ["approve send", "deny another"]]);
  expect(declined.map(({ shown }) => shown)).toEqual([{ args: { summary: "another" } }]);
});

test("she may answer their okay without bringing up a card", async () => {
  expect(await typedOutcome(app(), "asked", true, new Set())).toEqual({
    outcome: "TaskCompleted",
    declined: [],
  });
});

test("a card already answered is not answered again while the daemon still shows it", async () => {
  const phone = app("send");
  const stale = phone.newestCard()!;
  phone.newestCard = () => stale;
  const answered = new Set(["send"]);
  await expect(typedOutcome(phone, "asked", undefined, answered)).rejects.toThrow("her answer");
  expect(phone.answers).toEqual([]);
});

test("a lab the wall could not clean up after closes everything and does not close quietly", async () => {
  const closed: string[] = [];
  const unclean = Promise.reject(new Error("nothing in its folders is to be read"));
  unclean.catch(() => undefined);
  const closers = [() => closed.push("first"), () => Promise.reject(new Error("its own fault"))];
  await expect(closeAll(closers, { exited: unclean })).rejects.toThrow("is to be read");
  expect(closed).toEqual(["first"]);
  await closeAll([() => closed.push("again")], { exited: Promise.resolve(0) });
  expect(closed).toEqual(["first", "again"]);
});

test("what was asked is read from the ledger of a running daemon and never written to it", async () => {
  const path = join(await freshTestDirectory("lab-ledger-"), "ledger.sqlite");
  // As the daemon has it: open, with the stores it makes as it starts.
  const daemon = new Ledger(path);
  const tables = () =>
    daemon.database.query("SELECT name FROM sqlite_master WHERE name = 'call_records'").all();
  // A ledger that lacks a store is not given one by being read.
  expect(() => requestsAndCalls(path, "session")).toThrow("readonly database");
  expect(tables()).toEqual([]);
  const records = new CallRecords(daemon.database);
  expect(requestsAndCalls(path, "session")).toEqual({
    tasks: [],
    additions: [],
    calls: records.list("session", { writing: () => false, canWrite: false }),
  });
  daemon.close();
});

/** The daemon's own memory client, and what it saves, on the lab's stand-in for the service. */
async function remembering(
  keeps: boolean,
  memories: LabMemory[] = [{ domain: "private", text: "Buys beans at Tollgate." }],
) {
  const home = await freshTestDirectory("awareness-memory-");
  const service = await collective(home, memories, keeps);
  const ledger = new Ledger(join(home, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const errors: unknown[] = [];
  const failed = (error?: unknown) => void errors.push(error ?? "capture failed");
  const ca = await Bun.file(service.env.NODE_EXTRA_CA_CERTS).text();
  const hindsight = configureHindsight(
    ledger.database,
    service.env,
    failed,
    "development",
    (url, init) => fetch(url, { ...init, tls: { ca } }),
  )!;
  const stop = startLedgerCapture(ledger, hindsight, failed);
  startSession(ledger, "call");
  return {
    service,
    ledger,
    hindsight,
    errors,
    /** The owner says this on a call that is over. */
    say(text: string) {
      const eventId = "voice:leg:user:1";
      const payload = { turnId: eventId, text };
      append(ledger, "call", {
        eventId,
        source: "openai",
        type: "UserTurnFinal",
        payload,
      });
    },
    async [Symbol.asyncDispose]() {
      await stop();
      await hindsight.close();
      ledger.close();
      service.stop();
    },
  };
}

test("the recall endpoint rejects blank queries before searching", async () => {
  await using memory = await remembering(false);
  const { env } = memory.service;
  const response = await fetch(`${env.OVERSEER_HINDSIGHT_DEV_BASE_URL}/ext/overseer/v1/recall`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN}` },
    body: JSON.stringify({ query: "  ", limit: 40 }),
    tls: { ca: await Bun.file(env.NODE_EXTRA_CA_CERTS).text() },
  });
  expect(response.status).toBe(422);
  expect(memory.service.queries).toEqual([]);
});

test("the lab searches the whole bank before the service limit, even on a second query", async () => {
  const saved = Array.from({ length: 184 }, (_, i) => ({
    domain: "private" as const,
    text: `Shop ${i} delivers bread.`,
  }));
  const shop = "El café de Mirador se paga en efectivo.";
  const address = "Mirador entrega en la calle Mayor.";
  const other = "The nursery keeps tulips in España.";
  const words = [
    ...saved,
    ...[shop, address, other].map((text) => ({ domain: "private" as const, text })),
  ];
  for (const size of [40, words.length]) {
    await using memory = await remembering(false, words.slice(-size));
    const recall = async (query: string) => {
      // Each independent question starts with no results already shown.
      const tools = memory.hindsight.bind({
        scope: { sessionId: "call", threadGeneration: 1 },
        trigger: "user",
        isCurrent: () => true,
        claimRetain: () => false,
      });
      const result = await tools.invoke("memory_recall", { query });
      if (result.kind !== "recall") throw new Error("Missing recall");
      if (size === 40) expect(result.value.page).toBeUndefined();
      else expect(result.value.page).toMatchObject({ partial: true, truncated: true, more: false });
      return result.value.results.map(({ text }) => text);
    };
    expect((await recall("Mirador, CAFE?")).slice(0, 2)).toEqual([shop, address]);
    expect((await recall("nursery")).at(0)).toBe(other);
    expect((await recall("España".normalize("NFD"))).at(0)).toBe(other);
    for (const query of ["xylophone", "¿?!"])
      expect(await recall(query)).toEqual(
        words
          .slice(-size)
          .slice(0, 40)
          .map(({ text }) => text),
      );
  }
});

test("what was said is saved through the daemon's own capture, and a later search finds it", async () => {
  await using memory = await remembering(true);
  const { service, ledger, hindsight } = memory;
  memory.say("My coffee is the Heron.");
  // Until it stands saved, the next conversation is not to begin. Words that never are say so.
  expect(awaitsMemory(ledger.database, "call")).toBe(true);
  expect(await memorySaved(ledger.database, "call", 20)).toBe(false);
  hindsight.spoke("call");
  expect(await memorySaved(ledger.database, "call")).toBe(true);

  expect(service.saved()).toEqual([{ by: "owner", text: "My coffee is the Heron." }]);

  // What was typed waits in another queue, and counts as much.
  const generation = ledger.operatorGeneration("call")!.threadGeneration;
  ledger.brainTranscripts.transcripts.commit(brainThreadId("call", generation), {
    kind: "message",
    payload: JSON.stringify({
      message: { role: "user", content: "Two bags." },
    }),
    capture: { role: "user", text: "Two bags.", sources: [] },
  });
  expect(awaitsMemory(ledger.database, "call")).toBe(true);
  await until(() => !awaitsMemory(ledger.database, "call"), "what was typed to be saved");
  expect(service.saved().map(({ text }) => text)).toContain("Two bags.");

  // So does what is on its way and has no answer yet.
  ledger.database.run(
    "INSERT INTO hindsight_retain_receipts VALUES ('sent', 'call', 1, 'capture', 'd', 'x', 'y', 'reserved')",
  );
  expect(awaitsMemory(ledger.database, "call")).toBe(true);
  const found = await hindsight.recallBackground("coffee");
  expect(found.map(({ text, sourceRole }) => [sourceRole, text])).toEqual([
    ["user", "My coffee is the Heron."],
    ["user", "Two bags."],
    [undefined, "Buys beans at Tollgate."],
  ]);
  expect(memory.errors).toEqual([]);
});

test("what she said from a connector is saved as hers, with what it draws on", async () => {
  await using memory = await remembering(true);
  const { service } = memory;
  const text = "The shop writes that Kestrel is in.";
  const line = claimLine(text, [{ kind: "connector", ref: "whatsapp" }]);
  const response = await fetch(
    `${service.env.OVERSEER_HINDSIGHT_DEV_BASE_URL}/ext/overseer/v1/retain`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${service.env.OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN}`,
      },
      body: JSON.stringify({
        items: [
          {
            content: line + text,
            document_id: "d",
            metadata: { record: JSON.stringify({ author: "kate-dev" }) },
          },
        ],
      }),
      tls: { ca: await Bun.file(service.env.NODE_EXTRA_CA_CERTS).text() },
    },
  );

  expect(response.status).toBe(202);
  expect(service.saved()).toEqual([{ by: "assistant", text, from: ["whatsapp"] }]);
});

test("a later conversation can also find the recaps and what was added to a note", () => {
  const ledger = new Ledger(":memory:");
  const records = new CallRecords(ledger.database);
  const called = (callId: string, at: string, brief?: string) => {
    records.open("call", callId, at, false);
    if (brief) records.saveBrief("call", callId, brief);
  };
  called("second", "2026-12-26T11:00:00.000Z", "They asked for an order.");
  called("first", "2026-12-26T10:00:00.000Z", "They named their coffee.");
  called("unread", "2026-12-26T12:00:00.000Z");

  expect(
    keptBeside(ledger.database, [
      ["# About\n- Draws\n", "# About\n- Draws\n- Drinks Marlin\n"],
      ["unchanged", "unchanged"],
    ]),
  ).toEqual([
    { by: "recap", text: "They named their coffee." },
    { by: "recap", text: "They asked for an order." },
    { by: "note", text: "- Drinks Marlin" },
  ]);
  ledger.close();
});

test("a scene that keeps no memory is given nothing to save it with", async () => {
  await using memory = await remembering(false);
  memory.say("My coffee is the Heron.");
  memory.hindsight.spoke("call");

  expect(memory.hindsight.captureEnabled).toBe(false);
  expect(memory.service.saved()).toEqual([]);
});

test("the daemon is seen to be done with a call when it is, and a look that breaks says so", () =>
  onOwnClock(async () => {
    const home = await freshTestDirectory("awareness-settled-");
    const path = join(home, "ledger.sqlite");
    const daemon = new Ledger(path);
    startSession(daemon, "call");
    await mkdir(join(home, "diagnostics"));
    const hungUp = { type: "call.end", session: "call", at: new Date().toISOString(), seq: 1 };
    await writeFile(
      join(home, "diagnostics", "diagnostics-2026-12-26.jsonl"),
      JSON.stringify(hungUp) + "\n",
    );
    daemon.database.run(
      "INSERT INTO job_alerts (task_id, session_id, created_at) VALUES ('notes', 'call', 'now')",
    );
    const settled = (ms: number) => settledIn(home, path, { sessionId: "call", cardsUp: 0 }, ms);
    expect(await settled(10)).toBe(false);

    // It is done between two looks.
    const seen = settled(600_000);
    await Bun.sleep(1_500);
    daemon.database.run("DELETE FROM job_alerts");
    expect(await seen).toBe(true);

    // With no time to wait for it, it is still looked at twice.
    const waits = spyOn(Bun, "sleep");
    expect(await settled(0)).toBe(true);
    expect(waits.mock.calls).toEqual([[1_000]]);
    waits.mockRestore();

    // What it would say of this is not that the daemon is still at work.
    daemon.database.run("DROP TABLE job_alerts");
    await expect(settled(10)).rejects.toThrow("no such table");
    daemon.close();
  }));

test("what is over for less than a second is not taken to be over", () =>
  onOwnClock(async () => {
    const began = Date.now();
    const after = () => Date.now() - began;
    // Between two pieces of work, and then for good.
    const isOver = async () => (after() >= 500 && after() < 1_200) || after() >= 5_000;
    const at = async (ms: number) => {
      await Bun.sleep(ms - after());
      return await staysSo(isOver);
    };
    expect(await at(0)).toBe(false);
    expect(await at(600)).toBe(false);
    expect(await at(5_000)).toBe(true);
  }));

test("what was said on a call is waited for until the daemon has saved it", () =>
  onOwnClock(async () => {
    const path = join(await freshTestDirectory("awareness-saved-"), "ledger.sqlite");
    const daemon = new Ledger(path);
    startSession(daemon, "call");
    daemon.database.run(
      "INSERT INTO hindsight_retain_receipts VALUES ('sent', 'call', 1, 'capture', 'd', 'x', 'y', 'reserved')",
    );
    const saved = memorySavedIn(path, "call");
    await Bun.sleep(1_500);
    daemon.database.run("DELETE FROM hindsight_retain_receipts");

    expect(await saved).toBe(true);
    daemon.close();
  }));

test("a card is waited for as long as her work can bring one, however slow the machine", () =>
  onOwnClock(async () => {
    const began = Date.now();
    const after = (seconds: number) => Date.now() - began >= seconds * 1_000;
    const slow = cardOrNone(
      () => (after(100) ? "card" : undefined),
      async () => true,
    );
    expect(await slow).toBe("card");

    // It came up while somebody looked whether one still could.
    let isUp = false;
    const late = cardOrNone(
      () => (isUp ? "late card" : undefined),
      async () => {
        isUp = true;
        return false;
      },
    );
    expect(await late).toBe("late card");
  }));

const noCard = () => undefined;

test("no card is waited for once none can come, and work without an end is no answer", () =>
  onOwnClock(async () => {
    const began = Date.now();
    expect(await cardOrNone(noCard, async () => Date.now() - began < 5_000)).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(6_000);

    await expect(cardOrNone(noCard, async () => true)).rejects.toBeInstanceOf(NoEndToWork);
  }));

test("work that an answer is waited for ends, or is said not to have, and breaks when a look does", () =>
  onOwnClock(async () => {
    const began = Date.now();
    expect(await workEnds(async () => Date.now() - began < 5_000)).toBe(true);
    expect(await workEnds(async () => true)).toBe(false);
    const broken = workEnds(async () => {
      throw new Error("no such table");
    });
    await expect(broken).rejects.toThrow("no such table");
  }));
