import { expect, test } from "bun:test";
import { join } from "node:path";
import { CallRecords } from "../apps/control/src/call-records.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import {
  closeAll,
  daemonEnvironment,
  requestsAndCalls,
  typedOutcome,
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
