import { afterEach, expect, test } from "bun:test";
import type { ObjectiveCreate, SourceLabel } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import {
  exchange,
  excludeTask,
  recordInThread,
  reset,
  startSession,
} from "./main-conversation-fixture.ts";
import { ThreadObjectives } from "./objective-access.ts";
import { everythingBehind, PART_NOT_SHOWN } from "./objective-changes.ts";

const mail: SourceLabel = { kind: "mail", ref: "mail-7", name: "Car shop" };
const ledgers: Ledger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
});

function open() {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  startSession(ledger, "today");
  startSession(ledger, "call");
  /** One request to Kate in a session. */
  const request = (sessionId: string, text: string) => ({
    objectives: new ThreadObjectives(ledger, { sessionId, lane: "work" }),
    by: { turn: { sessionId, id: exchange(ledger, sessionId, text, "I will.") }, sources: [] },
  });
  const create = (text: string, input: Partial<ObjectiveCreate> = {}, sessionId = "today") => {
    const { objectives, by } = request(sessionId, text);
    const seenOpen = objectives.list({ isOpen: true }).objectives.map(({ id }) => id);
    const next = { kind: "waiting" as const, for: "person" as const, text: "The shop answers" };
    const made = objectives.change("create", by, {
      title: text,
      goal: `${text}: done`,
      next,
      seenOpen,
      ...input,
    });
    if (!made.ok) throw new Error(JSON.stringify(made));
    return made.objective;
  };
  const read = (id: string) => ledger.objectives.read(id)!;
  return { ledger, request, create, read };
}

test("what a thread reads of an objective stands behind what it writes later, also after a restart", () => {
  const { ledger, request, create, read } = open();
  const car = create("Find a rental car");
  const said = exchange(ledger, "today", "The red car costs 80", "Noted.");
  const evidence = [{ id: "red", text: "The red car costs 80", sources: [mail] }];
  const learned = ledger.objectives.update(
    car.id,
    { expectedRevision: 1, evidence, latest: { text: "A red one is free", evidence: ["red"] } },
    { by: "kate", turn: { sessionId: "today", id: said }, sources: [] },
  );
  expect(learned.ok).toBe(true);
  const trip = create("Plan the trip", {}, "today");

  const asked = request("call", "How is the car going?");
  const { objective, origin, sources } = asked.objectives.read(car.id)!;
  expect(objective.latest!.text).toBe("A red one is free");
  expect(origin).toMatchObject({ text: "Find a rental car" });
  // What it draws on goes into the thread, without the ID of the mail.
  expect(sources).toEqual([{ kind: "mail" }, { kind: "session" }]);

  // The next request of the thread has it all from the ledger.
  const { objectives, by } = request("call", "Put it into the trip");
  const latest = { text: "The red car costs 80" };
  const { revision: expectedRevision } = read(trip.id);
  const written = objectives.change("update", by, trip.id, { expectedRevision, latest });
  expect(written).toMatchObject({ ok: true });
  expect(read(trip.id).latest!.from).toContainEqual(everythingBehind(car.id));

  recordInThread(ledger, "call", "message", {
    message: { role: "user", content: [{ type: "text", text: "Later" }] },
  });
  excludeTask(ledger, "today", said);
  expect(JSON.stringify([read(car.id), read(trip.id)])).not.toContain("red car");
  expect(
    ledger.database.query("SELECT 1 FROM leg_reads WHERE source_session_id = ?").all(car.id),
  ).toEqual([]);
});

test("nothing that was taken back meanwhile is written, nor for a thread that is over", () => {
  for (const how of ["forgotten", "reset"]) {
    const { ledger, request, create, read } = open();
    const car = create("Find a rental car");
    const trip = create("Plan the trip");
    const said = exchange(ledger, "today", "The red car costs 80", "Noted.");
    ledger.objectives.update(
      car.id,
      { expectedRevision: 1, latest: { text: "The red car costs 80" } },
      { by: "kate", turn: { sessionId: "today", id: said }, sources: [] },
    );
    const { objectives, by } = request("call", "How is it going?");
    objectives.read(car.id);
    if (how === "reset") reset(ledger, "call");
    else excludeTask(ledger, "today", said);
    const before = read(trip.id);
    const latest = { text: "The red car costs 80" };
    const change = { expectedRevision: before.revision, latest };
    expect(objectives.change("update", by, trip.id, change)).toEqual({
      ok: false,
      reason: "source_unavailable",
      sources: [],
    });
    expect(read(trip.id)).toEqual(before);
    if (how === "reset") expect(objectives.read(car.id)).toBeUndefined();
  }
});

test("a thread learns that a part is kept out, and its own words stay out of that", () => {
  const { ledger, request, create, read } = open();
  const car = create("Find a rental car");
  ledger.objectives.update(
    car.id,
    { expectedRevision: 1, latest: { text: "The code is qz4711" } },
    { by: "kate", sources: "kept-out" },
  );
  const { objectives, by } = request("call", "How is it going?");
  const listed = objectives.list();
  const opened = objectives.read(car.id)!;
  for (const { sources } of [listed, opened]) expect(sources).toEqual([{ kind: "session" }]);
  expect(JSON.stringify([listed, opened])).not.toContain("qz4711");
  expect(opened.objective).toMatchObject({
    title: "Find a rental car",
    latest: { text: PART_NOT_SHOWN },
  });

  // A refusal shows it as well, by the same rule.
  const latest = { text: "Asked the shop again" };
  const stale = objectives.change("update", by, car.id, { expectedRevision: 1, latest });
  expect(stale).toMatchObject({
    reason: "conflict",
    current: { latest: { text: PART_NOT_SHOWN } },
  });
  objectives.change("update", by, car.id, { expectedRevision: 2, latest });
  expect(read(car.id).latest).toMatchObject({ ...latest, sources: [{ kind: "session" }] });
});
