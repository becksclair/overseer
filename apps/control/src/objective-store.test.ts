import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Objective,
  ObjectiveCreate,
  ObjectiveResult,
  ObjectiveUpdate,
  SourceLabel,
} from "@overseer/protocol";
import { searchPointersArgsSchema } from "./context-pointer-peek.ts";
import { renderLivePointerIndex } from "./context-pointers.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { readConversationHistory } from "./conversation-history.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import {
  append,
  beginDeletion,
  exchange,
  excludeTask,
  pointerTools,
  reset,
  startSession,
  undoObjectiveTurns,
} from "./main-conversation-fixture.ts";
import {
  everythingBehind,
  MAX_TURNS_NAMED,
  objectiveText,
  PART_NOT_SHOWN,
  stamper,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { recordSources } from "./source-labels.ts";

const NOW = "2026-03-02T09:00:00.000Z";
const at = (time: string) => new Date(time).toISOString();
const mail: SourceLabel = { kind: "mail", ref: "mail-7", name: "Lamp shop" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-objectives-"));
  const path = join(directory, "ledger.sqlite");
  let ledger = new Ledger(path);
  cleanups.push(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  startSession(ledger, "today");
  const now = { value: NOW };
  const storeOf = () => new ObjectiveStore(ledger.database, { now: () => new Date(now.value) });
  let store = storeOf();

  /** Kate, who answers a request of the owner. */
  const asked = (text: string, sources: SourceLabel[] = [], sessionId = "today") => {
    const turn = { sessionId, id: exchange(ledger, sessionId, text, "I will.") };
    return { by: "kate" as const, turn, sources };
  };
  const create = (author: ObjectiveAuthor, input: Partial<ObjectiveCreate> = {}) =>
    done(
      store.create(
        {
          title: "Return the lamp",
          goal: "The refund for the lamp has arrived",
          next: { kind: "wake", at: "2026-03-05T09:00:00Z" },
          seenOpen: store.list({ isOpen: true }).map(({ id }) => id),
          ...input,
        },
        author,
      ),
    );
  return {
    now,
    asked,
    create,
    get ledger() {
      return ledger;
    },
    get store() {
      return store;
    },
    update: (objective: Objective, changes: Omit<ObjectiveUpdate, "expectedRevision">, by = kate) =>
      done(store.update(objective.id, { expectedRevision: objective.revision, ...changes }, by)),
    restart() {
      ledger.close();
      ledger = new Ledger(path);
      store = storeOf();
    },
    pointer: ({ id }: Objective) => ledger.contextPointers.getByRef(id, "objective", id)!,
  };
}

const kate: ObjectiveAuthor = { by: "kate", sources: [] };
const owner: ObjectiveAuthor = { by: "user" };

function done<T>(result: ObjectiveResult<T>) {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.objective;
}
const refused = (result: ObjectiveResult) => (result.ok ? "accepted" : result.reason);

describe("changes", () => {
  test("an objective with its limits, steps, evidence and origin is there after a restart", () => {
    const world = open();
    const author = world.asked("Follow the return of my lamp until the money is back.", [mail]);
    const { id } = world.create(author, {
      until: "2026-04-01T00:00:00Z",
      limits: [
        {
          op: "add",
          id: "cost",
          text: "Up to €10 for postage",
          spend: { max: 10, currency: "EUR" },
        },
      ],
      evidence: [{ id: "label", text: "The shop sent a label", sources: [mail], at: NOW }],
      steps: [
        { op: "add", id: "send", text: "Send the parcel", evidence: ["label"] },
        { op: "add", id: "refund", text: "Check for the refund", dependsOn: ["send"] },
      ],
      latest: { text: "The label is here", evidence: ["label"] },
    });
    const before = world.store.read(id)!;

    world.restart();
    const objective = world.store.read(id)!;
    expect(objective).toEqual(before);
    expect(objective).toMatchObject({
      revision: 1,
      state: "active",
      nextWakeAt: at("2026-03-05T09:00:00Z"),
      limits: [{ id: "cost", spend: { max: 10, currency: "EUR" } }],
      steps: [{ id: "send", evidence: ["label"] }, { dependsOn: ["send"] }],
      evidence: [{ id: "label", sources: [mail], at: NOW, from: [author.turn] }],
      origin: author.turn,
      plan: { by: "kate", from: [author.turn], sources: [mail] },
    });
    expect(world.store.origin(objective)).toEqual({
      text: "Follow the return of my lamp until the money is back.",
      at: expect.any(String),
      isSpoken: false,
    });
    expect(world.store.list()).toMatchObject([
      { id, latest: "The label is here", progress: { done: 0, total: 2 } },
    ]);
  });

  test("it can start from a spoken turn, but not from Kate's own words", () => {
    const world = open();
    const { ledger, store } = world;
    append(ledger, "today", {
      type: "UserTurnFinal",
      eventId: "voice:call-1:item-1",
      payload: { turnId: "item-1", text: "Keep an eye on the parcel." },
    } as Parameters<typeof append>[2]);
    append(ledger, "today", {
      type: "AssistantTurnFinal",
      eventId: "reply-1",
      payload: { turnId: "item-2", text: "I will." },
    } as Parameters<typeof append>[2]);
    const spoken = world.create({
      ...kate,
      turn: { sessionId: "today", id: "voice:call-1:item-1" },
    });
    expect(store.origin(spoken)?.text).toBe("Keep an eye on the parcel.");

    const input: ObjectiveCreate = {
      title: "Parcel",
      goal: "It is here",
      next: { kind: "wake" },
      seenOpen: [spoken.id],
    };
    for (const author of [kate, { ...kate, turn: { sessionId: "today", id: "reply-1" } }])
      expect(refused(store.create(input, author))).toBe("needs_owner");
    expect(store.list()).toHaveLength(1);
  });

  test("a change from an old state is refused, so that Kate and the owner do not overwrite each other", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    world.update(first, { title: "Return the red lamp" }, owner);

    const { id, revision: expectedRevision } = first;
    const late = world.store.update(id, { expectedRevision, title: "Lamp" }, kate);
    expect(late).toMatchObject({
      ok: false,
      reason: "conflict",
      current: { title: "Return the red lamp", updatedBy: "user", revision: 2 },
    });
    const { store } = world;
    const result = { text: "Over" };
    for (const other of [
      store.pause(id, { expectedRevision }, kate),
      store.end(id, { expectedRevision, state: "done", result }, kate),
    ])
      expect(refused(other)).toBe("conflict");
    expect(store.read(id)).toMatchObject({ title: "Return the red lamp", revision: 2 });
  });

  test("a new objective needs a look at the open ones first", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const again = world.asked("Did the lamp money come?");
    const input: ObjectiveCreate = {
      title: "Lamp refund",
      goal: "The refund has arrived",
      next: { kind: "wake" },
      seenOpen: [],
    };
    expect(world.store.create(input, again)).toMatchObject({
      ok: false,
      reason: "unseen",
      open: [{ id: first.id, title: "Return the lamp" }],
    });
    expect(refused(world.store.create({ ...input, seenOpen: [first.id] }, again))).toBe("accepted");
  });

  test("only the owner sets or lifts a limit", () => {
    const world = open();
    const first = world.create(world.asked("Find a gift for under €50"), {
      limits: [{ op: "add", id: "price", text: "Under €50" }],
    });
    const { id, revision: expectedRevision } = first;
    const lift = { expectedRevision, limits: [{ op: "remove" as const, id: "price" }] };
    expect(refused(world.store.update(id, lift, kate))).toBe("needs_owner");
    expect(world.store.read(id)!.limits).toHaveLength(1);

    const next = world.update(
      first,
      {
        limits: [
          { op: "remove", id: "price" },
          { op: "add", id: "price", text: "Under €60", spend: { max: 60, currency: "EUR" } },
          { op: "add", text: "Nothing with wool" },
        ],
      },
      world.asked("€60 is fine too, but nothing with wool"),
    );
    expect(next.limits.map(({ text }) => text)).toEqual(["Under €60", "Nothing with wool"]);
  });

  const [soon, late] = [at("2026-04-01T00:00:00Z"), at("2026-05-01T00:00:00Z")];
  test.each<[string, Omit<ObjectiveUpdate, "expectedRevision">, Partial<Objective>]>([
    ["title", { title: "Return both lamps" }, { title: "Return both lamps", until: late }],
    ["goal", { goal: "Both lamps are back" }, { goal: "Both lamps are back", until: late }],
    ["end date", { until: soon }, { until: soon }],
    ["end", { until: null }, { until: undefined }],
  ])("only the owner sets another %s, and a run can ask them for it", (_, changes, expected) => {
    const world = open();
    const first = world.create(world.asked("Follow the return"), { until: late });
    const { id, revision: expectedRevision } = first;
    expect(refused(world.store.update(id, { expectedRevision, ...changes }, kate))).toBe(
      "needs_owner",
    );
    expect(world.store.read(id)).toEqual(first);

    const question = { kind: "waiting" as const, for: "owner" as const, text: "Is that right?" };
    const asking = world.update(first, { next: question });
    const yes = world.asked("Yes, do that");
    const { title, goal, until } = first;
    const changed = world.update(asking, changes, yes);
    expect({ title: changed.title, goal: changed.goal, until: changed.until }).toEqual({
      title,
      goal,
      until,
      ...expected,
    });
    expect(changed.plan.from).toEqual([...first.plan.from, yes.turn]);
  });

  test("a title that the voice model gave a task is not something the owner said", () => {
    const world = open();
    const task = "delegated-1";
    append(world.ledger, "today", {
      type: "TaskAccepted",
      payload: { title: "Follow the return and spend up to €90" },
      taskId: task,
    } as Parameters<typeof append>[2]);
    const author = { ...kate, turn: { sessionId: "today", id: task } };
    const input: ObjectiveCreate = {
      title: "Return the lamp",
      goal: "The refund has arrived",
      next: { kind: "wake" },
      seenOpen: [],
    };
    expect(refused(world.store.create(input, author))).toBe("needs_owner");

    const first = world.create(world.asked("Follow the return"));
    const limits = [{ op: "add" as const, text: "Up to €90" }];
    const { id, revision: expectedRevision } = first;
    expect(refused(world.store.update(id, { expectedRevision, limits }, author))).toBe(
      "needs_owner",
    );
  });

  test("whatever the turn has read stands behind what it writes, also where it is not named", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return", [mail]), {
      evidence: [{ id: "label", text: "A label came", sources: [] }],
    });
    expect(first.evidence).toMatchObject([{ sources: [mail] }]);

    const evidence = [{ text: "The box is by the door", sources: [] }];
    world.update(first, { evidence }, { ...kate, sources: "kept-out" });
    expect(world.store.read(first.id)!.evidence[1]).toMatchObject({
      text: "The box is by the door",
      sources: "kept-out",
    });
    // Others read nothing of it, so what they read does not draw on it.
    expect(world.pointer(first)).toMatchObject({ trust: "untrusted_external", sources: [mail] });
  });

  test("someone else's words behind it are stored so that an older version can read it", () => {
    const world = open();
    const outside: SourceLabel[] = [
      { kind: "outside", name: "Morgan" },
      { kind: "outside", isCarried: true },
    ];
    const objective = world.create(
      world.asked("Return the lamp.", [{ kind: "memory" }, ...outside]),
    );
    expect(objective.plan.sources).toEqual([
      { kind: "memory" },
      { kind: "memory", name: "Morgan" },
      { kind: "memory", name: "someone else", isCarried: true },
    ]);
    expect(world.pointer(objective).sources).toEqual([
      { kind: "memory" },
      { kind: "outside", name: "Morgan" },
      { kind: "outside", name: "someone else", isCarried: true },
    ]);
    // Read as a text, they are not the owner's own memory either.
    const told = world.update(
      objective,
      { evidence: [{ id: "lamp", text: "Morgan wants it back", sources: outside.slice(0, 1) }] },
      kate,
    );
    expect(objectiveText(told)).toContain("someone else's words: Morgan wants it back");
  });

  test("a text has the turns behind it of the evidence that it cites", () => {
    const world = open();
    const start = world.asked("Follow the return");
    const later = world.asked("The shop wrote");
    const first = world.create(start, {
      evidence: [{ id: "label", text: "A label came", sources: [mail] }],
    });
    const next = world.update(
      first,
      {
        steps: [{ op: "add", id: "send", text: "Send it", notes: "Soon", evidence: ["label"] }],
        latest: { text: "It can go back", evidence: ["label"] },
      },
      later,
    );
    const behind = { by: "kate", from: [later.turn, start.turn], sources: [mail] };
    expect(next).toMatchObject({ latest: behind, steps: [{ ...behind, notes: behind }] });
    const latest = { text: "It can go back", evidence: ["nothing"] };
    expect(refused(world.store.update(next.id, { expectedRevision: 2, latest }, kate))).toBe(
      "invalid",
    );

    // A text that was corrected still rests on what it corrected, whoever does it.
    const text = "Send the lamp";
    const op = { op: "update" as const, id: "send", text, evidence: [] };
    for (const author of [kate, owner]) {
      const again = world.update(world.store.read(next.id)!, { steps: [op] }, author);
      expect(again.steps[0]).toMatchObject({
        by: author.by,
        from: [later.turn, start.turn],
        sources: [mail],
      });
    }
  });

  test("a limit that is added rests only on the turn that added it", () => {
    const world = open();
    const start = world.asked("Find a gift for under €50");
    const first = world.create(start, { limits: [{ op: "add", id: "price", text: "Under €50" }] });
    const more = world.asked("And nothing with wool");
    const limits = [{ op: "add" as const, id: "wool", text: "Nothing with wool" }];
    const next = world.update(first, { limits }, more);
    expect(next.limits.map(({ from }) => from)).toEqual([[start.turn], [more.turn]]);
  });

  test("many turns are compared once each, and each one is kept once", () => {
    let reads = 0;
    const counted = (sessionId: string, id: number) => ({
      get sessionId() {
        reads++;
        return sessionId;
      },
      id: `turn-${id}`,
    });
    const read = ["today", "tomorrow", "today"].flatMap((sessionId) =>
      Array.from({ length: 500 }, (_, id) => counted(sessionId, id)),
    );
    const { from } = stamper({ ...kate, read }, NOW)();
    expect(from).toHaveLength(1000);
    expect(reads).toBeLessThan(10 * read.length);
  });

  test("steps cannot depend on each other in a circle, or cite evidence that is not there", () => {
    const world = open();
    const first = world.create(world.asked("Plan the trip"), {
      steps: [
        { op: "add", id: "a", text: "Book the train" },
        { op: "add", id: "b", text: "Book the hotel", dependsOn: ["a"] },
      ],
    });
    const { id, revision: expectedRevision } = first;
    for (const steps of [
      [{ op: "update" as const, id: "a", dependsOn: ["b"] }],
      [{ op: "update" as const, id: "a", evidence: ["nothing"] }],
      [{ op: "update" as const, id: "missing", status: "done" as const }],
      [{ op: "remove" as const, id: "a" }],
    ])
      expect(refused(world.store.update(id, { expectedRevision, steps }, kate))).toBe("invalid");
    expect(world.store.read(id)).toEqual(first);
  });

  test("a step whose results went out stays, so that a correction still finds them", () => {
    const world = open();
    const first = world.create(world.asked("Find the way"), {
      steps: [{ op: "add", id: "route", text: "Send the route" }],
    });
    const sent = world.update(first, {
      steps: [{ op: "output", id: "route", kind: "route", text: "Tram 4", ref: "message-9" }],
    });
    const { id, revision: expectedRevision } = sent;
    const steps = [{ op: "remove" as const, id: "route" }];
    expect(refused(world.store.update(id, { expectedRevision, steps }, kate))).toBe("invalid");
  });
});

describe("what keeps it going", () => {
  test("an open objective has a next wake or says what it waits for", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const waiting = world.update(first, {
      next: { kind: "waiting", for: "person", text: "The shop answers the mail" },
    });
    expect(waiting).toMatchObject({ state: "waiting", waitingFor: { kind: "person" } });
    expect(waiting.nextWakeAt).toBeUndefined();

    const { database } = world.ledger;
    const set = (sql: string) => () => database.run(`UPDATE objectives SET ${sql}`);
    expect(set("state = 'active'")).toThrow("CHECK");
    expect(set("body = json_remove(body, '$.waitingFor')")).toThrow("CHECK");

    const active = world.update(waiting, { next: { kind: "wake" } });
    expect(active).toMatchObject({ state: "active", nextWakeAt: NOW });
    expect(active.waitingFor).toBeUndefined();
    const { id, revision: expectedRevision } = active;
    const past = { kind: "wake" as const, at: "2026-03-01T09:00:00Z" };
    expect(refused(world.store.update(id, { expectedRevision, next: past }, kate))).toBe("invalid");
  });

  test("it is looked at when its date has come, whatever it waits for", () => {
    const world = open();
    const until = at("2026-03-10T00:00:00Z");
    const first = world.create(world.asked("Follow the return until the 10th"), {
      until,
      next: { kind: "waiting", for: "event", text: "The refund arrives" },
    });
    expect(first.nextWakeAt).toBe(until);
    const later = world.update(first, { next: { kind: "wake", at: "2026-03-20T00:00:00Z" } });
    expect(later.nextWakeAt).toBe(until);

    world.now.value = until;
    const over = world.update(later, { next: { kind: "wake", at: "2026-03-20T00:00:00Z" } });
    expect(over.nextWakeAt).toBe(at("2026-03-20T00:00:00Z"));
  });

  test("a paused one is not woken, and goes on only when the owner says so", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"), { until: "2026-03-10T00:00:00Z" });
    const paused = done(world.store.pause(first.id, { expectedRevision: 1 }, owner));
    expect(paused).toMatchObject({
      state: "waiting",
      isPaused: true,
      waitingFor: { kind: "owner", text: "It was active when it was paused" },
    });
    expect(paused.nextWakeAt).toBeUndefined();

    const next = { kind: "wake" as const };
    expect(refused(world.store.update(first.id, { expectedRevision: 2, next }, kate))).toBe(
      "needs_owner",
    );
    const on = world.update(paused, { next }, world.asked("Go on with the lamp"));
    expect(on).toMatchObject({ state: "active", nextWakeAt: NOW });
    expect(on.isPaused).toBeUndefined();

    const reason = { kind: "waiting" as const, for: "person" as const, text: "The shop answers" };
    const waiting = world.update(on, { next: reason });
    const again = world.store.pause(first.id, { expectedRevision: waiting.revision }, owner);
    expect(done(again)).toMatchObject({ isPaused: true, waitingFor: { text: "The shop answers" } });
  });

  test("Kate can pause one too, and only the owner lets it go on", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const paused = done(world.store.pause(first.id, { expectedRevision: 1 }, kate));
    expect(paused).toMatchObject({ isPaused: true, updatedBy: "kate" });
    const next = { kind: "wake" as const };
    const changes = { expectedRevision: 2, next };
    expect(refused(world.store.update(first.id, changes, kate))).toBe("needs_owner");
    expect(world.update(paused, { next }, owner)).toMatchObject({ state: "active" });
  });

  test("a question goes on with the owner's words, not with a button", () => {
    const world = open();
    const question = {
      kind: "waiting" as const,
      for: "owner" as const,
      text: "Which of the two lamps do you want?",
    };
    const first = world.create(world.asked("Find a new lamp"), { next: question });
    const next = { kind: "wake" as const };
    const press = (objective: Objective) =>
      world.store.update(objective.id, { expectedRevision: objective.revision, next }, owner);
    expect(refused(press(first))).toBe("needs_owner");

    // A pause ends with the button, and the question is still there.
    const paused = done(world.store.pause(first.id, { expectedRevision: 1 }, owner));
    const asking = done(press(paused));
    expect(asking).toMatchObject({ state: "waiting", waitingFor: { text: question.text } });
    expect(asking.isPaused).toBeUndefined();
    expect(world.update(asking, { next }, world.asked("The green one"))).toMatchObject({
      state: "active",
    });
  });

  test("a paused one stays paused when its reason is forgotten", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const later = world.asked("Wait for the shop");
    const next = { kind: "waiting" as const, for: "person" as const, text: "The shop answers" };
    world.update(first, { next }, later);
    done(world.store.pause(first.id, { expectedRevision: 2 }, owner));
    excludeTask(world.ledger, "today", later.turn.id);
    const left = world.store.read(first.id)!;
    expect(left).toMatchObject({ isPaused: true, state: "waiting", origin: first.origin });
    expect(left.waitingFor!.text).toBe("What this was waiting for was removed. Should it go on?");
  });

  test("a finished one has a result, and does not change any more", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const ended = done(
      world.store.end(
        first.id,
        { expectedRevision: 1, state: "done", result: { text: "€40 came back" } },
        kate,
      ),
    );
    expect(ended).toMatchObject({ state: "done", result: { text: "€40 came back" }, endedAt: NOW });
    expect(ended.nextWakeAt).toBeUndefined();
    const again = world.store.update(first.id, { expectedRevision: 2, title: "Lamp" }, owner);
    expect(refused(again)).toBe("ended");
    expect(world.store.list({ isOpen: true })).toEqual([]);
    expect(world.store.list({ isOpen: false })).toMatchObject([{ latest: "€40 came back" }]);
  });

  test("merging moves everything into one, and the other says where it went", () => {
    const world = open();
    const into = world.create(world.asked("Follow the return of the lamp"), {
      evidence: [{ id: "f", text: "The parcel left", sources: [mail] }],
      steps: [{ op: "add", id: "s", text: "Check the parcel", evidence: ["f"] }],
    });
    const from = world.create(world.asked("Tell me once the €40 are back"), {
      until: "2026-04-01T00:00:00Z",
      next: { kind: "wake", at: "2026-03-04T09:00:00Z" },
      limits: [{ op: "add", id: "only", text: "Only write, no calls" }],
      evidence: [{ id: "f", text: "Refunds take five days", sources: [] }],
      steps: [
        { op: "add", id: "s", text: "Check the account", evidence: ["f"] },
        { op: "add", id: "t", text: "Tell her", dependsOn: ["s"] },
      ],
    });
    const transfers: string[][] = [];
    const off = world.store.onMerge((source, target) => void transfers.push([source, target]));
    const merged = done(
      world.store.merge(
        {
          from: { id: from.id, expectedRevision: 1 },
          into: { id: into.id, expectedRevision: 1 },
        },
        kate,
      ),
    );
    off();
    expect(transfers).toEqual([[from.id, into.id]]);
    expect(merged).toMatchObject({
      id: into.id,
      nextWakeAt: at("2026-03-04T09:00:00Z"),
      limits: [{ id: "only" }],
      until: at("2026-04-01T00:00:00Z"),
      plan: { from: [from.origin, into.origin] },
    });
    const [, account, tell] = merged.steps;
    const texts = new Map(merged.evidence.map(({ id, text }) => [id, text]));
    expect(texts.size).toBe(2);
    expect(texts.get(account!.evidence[0]!)).toBe("Refunds take five days");
    expect(tell!.dependsOn).toEqual([account!.id]);
    const moved = world.store.read(from.id)!;
    expect(moved).toMatchObject({ state: "stopped", mergedInto: into.id });
    expect(world.store.list({ isOpen: false })).toMatchObject([{ mergedInto: into.id }]);
    expect(world.store.list({ isOpen: true })).toHaveLength(1);
  });

  test("the one that was merged says nothing of the other, which may be kept out of memory", () => {
    const world = open();
    const into = world.create(
      { ...world.asked("Follow the return"), sources: "kept-out" },
      { title: "Return the brass lamp" },
    );
    const from = world.create(world.asked("Tell me about the money"));
    const both = {
      from: { id: from.id, expectedRevision: 1 },
      into: { id: into.id, expectedRevision: 1 },
    };
    done(world.store.merge(both, kate));
    expect(JSON.stringify(world.store.read(from.id))).not.toContain("brass");
    expect(world.pointer(from)).toMatchObject({ sources: [] });
    expect(world.pointer(from).summary).toStartWith("Another objective has its work now");
  });

  test("a question to the owner is still one after merging", () => {
    const world = open();
    const into = world.create(world.asked("Follow the return"), {
      next: { kind: "waiting", for: "person", text: "The shop answers" },
    });
    const from = world.create(world.asked("Find a new lamp"), {
      next: { kind: "waiting", for: "owner", text: "Which colour?" },
    });
    const both = {
      from: { id: from.id, expectedRevision: 1 },
      into: { id: into.id, expectedRevision: 1 },
    };
    expect(done(world.store.merge(both, kate))).toMatchObject({
      waitingFor: { kind: "owner", text: "The shop answers; Which colour?" },
    });
  });

  test("merging does not let a paused one go on", () => {
    const world = open();
    const into = world.create(world.asked("Follow the return of the lamp"));
    const from = world.create(world.asked("Tell me once the €40 are back"));
    const paused = done(world.store.pause(into.id, { expectedRevision: 1 }, owner));
    const both = {
      from: { id: from.id, expectedRevision: 1 },
      into: { id: into.id, expectedRevision: paused.revision },
    };
    expect(refused(world.store.merge(both, kate))).toBe("needs_owner");
    const merged = done(world.store.merge(both, owner));
    expect(merged).toMatchObject({
      isPaused: true,
      waitingFor: { text: "It was active when it was paused" },
    });
    expect(merged.nextWakeAt).toBeUndefined();
  });
});

test("a correction also finds what still cites the fact that was corrected before", () => {
  const world = open();
  const first = world.create(world.asked("Get me to the concert"), {
    evidence: [{ id: "hall", text: "It is in the Old Hall", sources: [mail] }],
    steps: [{ op: "add", id: "route", text: "Find the way", evidence: ["hall"] }],
  });
  const correct = (evidenceId: string, expectedRevision: number, id: string) =>
    world.store.correct(
      first.id,
      { expectedRevision, evidenceId, evidence: { id, text: `It is in ${id}`, sources: [mail] } },
      kate,
    );
  expect(correct("hall", 1, "the New Hall")).toMatchObject({
    affected: { steps: [{ id: "route" }] },
  });
  expect(correct("the New Hall", 2, "the Park")).toMatchObject({
    affected: { steps: [{ id: "route", through: "evidence" }] },
  });
});

test("a correction returns every step and output that rests on the wrong fact", () => {
  const world = open();
  const first = world.create(world.asked("Get me to the concert"), {
    evidence: [
      { id: "hall", text: "The concert is in the Old Hall", sources: [mail] },
      { id: "time", text: "It starts at eight", sources: [mail] },
    ],
    steps: [
      { op: "add", id: "route", text: "Find the way", evidence: ["hall"] },
      { op: "add", id: "leave", text: "Say when to leave", dependsOn: ["route"] },
      { op: "add", id: "dress", text: "Look up the weather", evidence: ["time"] },
    ],
    latest: { text: "Tram 4 goes there", evidence: ["hall"] },
  });
  const sent = world.update(first, {
    steps: [
      { op: "output", id: "leave", kind: "message", text: "Leave at seven", ref: "message-3" },
      { op: "output", id: "route", kind: "route", text: "Tram 4", evidence: ["hall"] },
    ],
  });
  const correct = (evidenceId: string, expectedRevision: number) =>
    world.store.correct(
      first.id,
      {
        expectedRevision,
        evidenceId,
        evidence: { text: "The concert is in the New Hall", sources: [mail] },
      },
      kate,
    );
  const result = correct("hall", sent.revision);
  if (!result.ok) throw new Error(result.reason);
  expect(result.affected).toEqual({
    steps: [
      { id: "route", text: "Find the way", through: "evidence" },
      { id: "leave", text: "Say when to leave", through: "dependency" },
    ],
    outputs: [
      { stepId: "route", id: expect.any(String), kind: "route", text: "Tram 4" },
      {
        stepId: "leave",
        id: expect.any(String),
        kind: "message",
        text: "Leave at seven",
        ref: "message-3",
      },
    ],
    latest: true,
    lastCheck: false,
    waitingFor: false,
    result: false,
  });
  expect(result.objective.evidence).toMatchObject([
    { id: "hall", correctedBy: result.evidenceId },
    { id: "time" },
    { id: result.evidenceId, text: "The concert is in the New Hall" },
  ]);
  expect(refused(correct("hall", 3))).toBe("invalid");

  // What was sent is still out there after the work is over.
  const ended = done(
    world.store.end(
      first.id,
      { expectedRevision: 3, state: "done", result: { text: "She was there", evidence: ["time"] } },
      kate,
    ),
  );
  const late = correct("time", ended.revision);
  expect(late).toMatchObject({ ok: true, affected: { result: true, steps: [{ id: "dress" }] } });
  // Nobody changes the result any more, so everyone who reads it has to know.
  expect(world.store.list()).toMatchObject([{ isResultCorrected: true }]);
  expect(world.pointer(first).summary).toContain("rests on a fact that was corrected later");
});

/** Asked for in one message. A later one brought evidence, a note and a result. */
function withTwoTurns(world = open()) {
  const start = world.asked("Follow the return of my lamp");
  const later = world.asked("The shop wrote: we lost the parcel");
  const first = world.create(start, {
    evidence: [{ id: "sent", text: "The parcel left on Monday", sources: [] }],
    steps: [
      { op: "add", id: "send", text: "Send the parcel", evidence: ["sent"] },
      { op: "add", id: "claim", text: "Claim the parcel" },
    ],
  });
  const second = world.update(
    first,
    {
      evidence: [{ id: "lost", text: "The parcel is lost", sources: [mail] }],
      steps: [
        { op: "update", id: "send", status: "done", notes: "Lost on the way" },
        { op: "update", id: "claim", evidence: ["lost"] },
        { op: "output", id: "claim", kind: "message", text: "It is lost", evidence: ["lost"] },
      ],
      latest: { text: "The parcel is lost", evidence: ["lost"] },
    },
    { ...later, sources: [mail] },
  );
  return { world, start, later, objective: second };
}

/** A request shows a file on the screen of its owner. */
const showFile = (ledger: Ledger, sessionId: string, taskId: string) =>
  append(ledger, sessionId, {
    type: "TaskDisplay",
    payload: { text: "", assets: [] },
    taskId,
    ingestionPolicy: "exclude",
  });

/** Kate, who works in the leg of this objective. */
const heard = ({ id: sessionId }: Objective): ObjectiveAuthor => ({
  ...kate,
  turn: { sessionId, id: "check-1" },
});

type Changed = Omit<ObjectiveUpdate, "expectedRevision">;
const brass = "Pack the bras lamp";
const corrected = "Pack the brass lamp";
const step = (fields: object) => ({ steps: [{ op: "update" as const, id: "send", ...fields }] });
const limit = (text: string) => ({ op: "add" as const, id: "lamp", text });

describe("forgetting", () => {
  test.each(["exclude", "reset", "delete"] as const)(
    "a shown offer follows its request through %s",
    async (how) => {
      const world = open();
      const sessionId = "yesterday";
      startSession(world.ledger, sessionId);
      const first = world.create(world.asked("Compare cabins"));
      const shown: SourceLabel[] = [{ kind: "shown" }];
      const request = world.asked("Check the cabin offer", shown, sessionId);
      const offer = "North Quay, €425, 8 to 11 June";
      showFile(world.ledger, sessionId, request.turn.id);
      recordSources(world.ledger.database, sessionId, request.turn.id, shown);
      const objective = world.update(
        first,
        {
          evidence: [{ id: "offer", text: offer, sources: shown }],
          latest: { text: offer, evidence: ["offer"] },
        },
        request,
      );
      world.restart();
      expect(objectiveText(world.store.read(objective.id)!)).toContain(offer);
      startSession(world.ledger, "tomorrow");
      const peek = () =>
        pointerTools(world.ledger, "tomorrow").peek(world.pointer(objective).pointerId);
      expect(JSON.stringify(await peek())).toContain(offer);
      expect(world.pointer(objective)).toMatchObject({
        sources: shown,
        trust: "untrusted_external",
      });
      if (how === "exclude") excludeTask(world.ledger, sessionId, request.turn.id);
      else if (how === "reset") reset(world.ledger, sessionId);
      else beginDeletion(world.ledger, "today", sessionId)();
      const left = world.store.read(objective.id)!;
      expect(left.evidence).toEqual([]);
      expect(JSON.stringify(left)).not.toContain(offer);
      expect(JSON.stringify(world.pointer(left))).not.toContain(offer);
      expect(JSON.stringify(await peek())).not.toContain(offer);
    },
  );

  test("a message kept out of memory takes the evidence and texts with it, not the plan", () => {
    const { world, start, later, objective } = withTwoTurns();
    excludeTask(world.ledger, "today", later.turn.id);

    const left = world.store.read(objective.id)!;
    expect(left).toMatchObject({
      revision: 3,
      updatedBy: "overseer",
      state: "active",
      origin: start.turn,
      evidence: [{ id: "sent" }],
      latest: { text: "", isRemoved: true },
      steps: [
        { id: "send", status: "done", evidence: ["sent"], isRemoved: true },
        {
          id: "claim",
          text: "Claim the parcel",
          evidence: [],
          outputs: [{ text: "", isRemoved: true, kind: "message" }],
        },
      ],
    });
    const { body } = world.ledger.database
      .query<{ body: string }, []>("SELECT body FROM objectives")
      .get()!;
    for (const gone of ["is lost", "Lost on the way", later.turn.id, "Lamp shop", "mail-7"])
      expect(body).not.toContain(gone);
    expect(world.pointer(objective).summary).not.toContain("lost");

    const { id, revision: expectedRevision } = left;
    const evidence = [{ text: "It is lost", sources: [] }];
    const again = world.store.update(id, { expectedRevision, evidence }, later);
    expect(refused(again)).toBe("source_unavailable");
  });

  test("without the message that started it, it stops and asks, and nobody else reads it", async () => {
    const { world, start, objective } = withTwoTurns();
    startSession(world.ledger, "tomorrow");
    const { pointerId } = world.pointer(objective);
    const tools = pointerTools(world.ledger, "tomorrow");
    excludeTask(world.ledger, "today", start.turn.id);

    const asking = world.store.read(objective.id)!;
    expect(asking).toMatchObject({
      state: "waiting",
      origin: null,
      isUnconfirmed: true,
      waitingFor: { kind: "owner", text: "What started this was removed. Should it go on?" },
    });
    expect(asking.nextWakeAt).toBeUndefined();
    expect(world.store.origin(asking)).toBeNull();

    expect(await tools.peek(pointerId)).toMatchObject({ kind: "denied" });
    const next = { kind: "wake" as const };
    const { id, revision: expectedRevision } = asking;
    expect(refused(world.store.update(id, { expectedRevision, next }, kate))).toBe("needs_owner");
    const dated = world.update(asking, { until: "2026-04-01T00:00:00Z" }, owner);
    expect(dated.nextWakeAt).toBeUndefined();
    const on = world.update(dated, { next }, owner);
    expect(on).toMatchObject({ state: "active", origin: null });
    expect(on.isUnconfirmed).toBeUndefined();
    expect(await tools.peek(pointerId)).toMatchObject({ kind: "untrusted" });
  });

  test.each<[string, Omit<ObjectiveUpdate, "expectedRevision">]>([
    ["title", { title: "The brass lamp" }],
    ["goal", { goal: "The brass lamp is back" }],
    ["end date", { until: "2026-04-01T00:00:00Z" }],
    ["limit", { limits: [{ op: "add", text: "Not the brass lamp" }] }],
    ["step", { steps: [{ op: "add", text: "Pack the brass lamp" }] }],
    ["new text of a step", { steps: [{ op: "update", id: "send", text: "Pack the brass lamp" }] }],
  ])(
    "a later message behind the %s is taken back, so only the owner sees the plan",
    async (_, changes) => {
      const world = open();
      startSession(world.ledger, "tomorrow");
      const first = world.create(world.asked("Follow the return of my lamp"), {
        steps: [{ op: "add", id: "send", text: "Send the parcel" }],
      });
      const later = world.asked("It is the brass one");
      const changed = world.update(first, changes, later);
      const { pointerId } = world.pointer(changed);
      const elsewhere = async () => {
        const seen = await pointerTools(world.ledger, "tomorrow").search("lamp");
        const index = renderLivePointerIndex(
          world.ledger.contextPointers.listPointers("tomorrow"),
          {
            nowMs: Date.parse(NOW),
            viewerSessionId: "tomorrow",
          },
        );
        return JSON.stringify([seen, index.text]);
      };
      expect(await elsewhere()).toContain("lamp");

      excludeTask(world.ledger, "today", later.turn.id);
      const asking = world.store.read(first.id)!;
      expect(asking).toMatchObject({
        isUnconfirmed: true,
        origin: first.origin,
        waitingFor: { kind: "owner", by: "overseer" },
      });
      // The plan is still there for its owner.
      expect(asking).toMatchObject({ title: changed.title, goal: changed.goal });
      expect(asking.steps.map(({ text }) => text)).toEqual(changed.steps.map(({ text }) => text));
      for (const text of ["brass", pointerId, "Return the lamp"])
        expect(await elsewhere()).not.toContain(text);
      expect(await pointerTools(world.ledger, "tomorrow").peek(pointerId)).toMatchObject({
        kind: "denied",
      });
      expect(JSON.stringify(world.pointer(asking))).not.toContain("lamp");

      const other = world.create(world.asked("Buy a new one"));
      const both = {
        from: { id: first.id, expectedRevision: asking.revision },
        into: { id: other.id, expectedRevision: 1 },
      };
      expect(refused(world.store.merge(both, owner))).toBe("invalid");

      world.update(asking, { next: { kind: "wake" } }, owner);
      expect(await elsewhere()).toContain(pointerId);
    },
  );

  const rewrites: [string, Changed, Changed][] = [
    ["text of a step", step({ text: brass }), step({ text: corrected })],
    ["note", step({ notes: brass }), step({ notes: corrected })],
    [
      "step that it replaces",
      step({ text: brass }),
      {
        steps: [
          { op: "remove", id: "send" },
          { op: "add", id: "send", text: corrected },
        ],
      },
    ],
    [
      "note of a step that it replaces",
      step({ notes: brass }),
      {
        steps: [
          { op: "remove", id: "send" },
          { op: "add", id: "send", text: "Send the parcel", notes: corrected },
        ],
      },
    ],
    ["latest state", { latest: { text: brass } }, { latest: { text: corrected } }],
    [
      "limit",
      { limits: [limit(brass)] },
      { limits: [{ op: "remove", id: "lamp" }, limit(corrected)] },
    ],
    [
      "reason to wait",
      { next: { kind: "waiting", for: "person", text: brass } },
      { next: { kind: "waiting", for: "person", text: corrected } },
    ],
  ];
  test.each(
    rewrites.flatMap(([what, wrong, right]) =>
      (["the owner", "Kate, who answers the owner,"] as const).map(
        (who) => [who, what, wrong, right] as const,
      ),
    ),
  )("%s corrects a %s, and it still goes with its source", async (who, _, wrong, right) => {
    const world = open();
    startSession(world.ledger, "tomorrow");
    const first = world.create(world.asked("Follow the return of my lamp"), {
      steps: [{ op: "add", id: "send", text: "Send the parcel" }],
    });
    const later = world.asked("It is the brass one");
    const by = who === "the owner" ? owner : world.asked("You left out a letter");
    const changed = world.update(world.update(first, wrong, later), right, by);
    const { pointerId } = world.pointer(changed);
    const elsewhere = async () =>
      JSON.stringify([
        world.pointer(changed),
        await pointerTools(world.ledger, "tomorrow").peek(pointerId),
      ]);
    expect(await elsewhere()).toContain(corrected);

    excludeTask(world.ledger, "today", later.turn.id);
    expect(await elsewhere()).not.toContain(corrected);
  });

  test("a fact that the owner corrects goes with the source of the wrong one", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return of my lamp"));
    const later = world.asked("The brass one went back on Mondy");
    const fact = { id: "sent", text: "The brass one left on Mondy", sources: [mail] };
    const second = world.update(first, { evidence: [fact] }, later);
    const evidence = { id: "right", text: "The brass one left on Monday", sources: [] };
    const input = { expectedRevision: second.revision, evidenceId: "sent", evidence };
    expect(done(world.store.correct(first.id, input, owner)).evidence[1]).toMatchObject({
      by: "user",
      from: [later.turn],
      sources: [mail],
    });
    excludeTask(world.ledger, "today", later.turn.id);
    expect(world.store.read(first.id)!.evidence).toEqual([]);
  });

  test("only the owner reads an unconfirmed plan in an answer to a change", () => {
    const { world, start, objective } = withTwoTurns();
    excludeTask(world.ledger, "today", start.turn.id);
    const { store } = world;
    const { id, revision: expectedRevision } = store.read(objective.id)!;
    const asked = world.asked("What about the parcel?");
    const latest = { text: "Still open" };
    const result = { text: "It is over" };
    const evidence = { id: "found", text: "It was found", sources: [] };
    const answers = (author: ObjectiveAuthor) => {
      const { revision } = store.read(id)!;
      return [
        store.create(
          { title: "Parcel", goal: "It is here", next: { kind: "wake" }, seenOpen: [] },
          { ...author, turn: asked.turn },
        ),
        store.update(id, { expectedRevision: 1, latest }, author),
        store.correct(id, { expectedRevision: revision, evidenceId: "sent", evidence }, author),
        store.update(id, { expectedRevision: revision, latest }, author),
      ];
    };
    // Kate still learns that there is one, and which revision a change has to name.
    const seen = answers(asked);
    expect(seen).toMatchObject([
      { reason: "unseen", open: [{ id, title: "Objective" }] },
      { reason: "conflict", current: { id, revision: expectedRevision, isUnconfirmed: true } },
      { reason: "invalid" },
      { ok: true, objective: { id, revision: expectedRevision + 1 } },
    ]);
    for (const text of ["lamp", "parcel"])
      expect(JSON.stringify(seen).toLowerCase()).not.toContain(text);
    expect(answers(owner)).toMatchObject([
      { open: [{ title: "Return the lamp" }] },
      { current: { title: "Return the lamp" } },
      { reason: "invalid" },
      { objective: { title: "Return the lamp" } },
    ]);

    // They can still say no in the chat.
    const { revision } = store.read(id)!;
    const over = store.end(id, { expectedRevision: revision, state: "stopped", result }, asked);
    expect(over).toMatchObject({ ok: true, objective: { state: "stopped", title: "Objective" } });
    expect(store.update(id, { expectedRevision: revision + 1, latest }, asked)).toMatchObject({
      reason: "ended",
      current: { title: "Objective" },
    });
  });

  test("a question stays open while the owner has to confirm the plan", () => {
    const world = open();
    const first = world.create(world.asked("Find a new lamp"));
    const later = world.asked("Look in the harbour too");
    const planned = world.update(first, { steps: [{ op: "add", text: "Ask there" }] }, later);
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Which size?" };
    world.update(planned, { next });

    excludeTask(world.ledger, "today", later.turn.id);
    const asking = world.store.read(first.id)!;
    expect(asking).toMatchObject({ isUnconfirmed: true, waitingFor: { text: "Which size?" } });
    expect(world.pointer(asking).summary).not.toContain("size");
    const on = world.update(asking, { next: { kind: "wake" } }, owner);
    expect(on).toMatchObject({ state: "waiting", waitingFor: { text: "Which size?" } });
    expect(on.isUnconfirmed).toBeUndefined();
    expect(
      world.update(on, { next: { kind: "wake" } }, world.asked("The small one")),
    ).toMatchObject({ state: "active" });
  });

  test("a question goes when it rests on what was taken back", () => {
    const world = open();
    const first = world.create(world.asked("Find a new lamp"));
    const later = world.asked("Look in the harbour too");
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Which harbour?" };
    world.update(first, { next }, later);
    excludeTask(world.ledger, "today", later.turn.id);
    expect(world.store.read(first.id)!.waitingFor!.text).toBe(
      "What this was waiting for was removed. Should it go on?",
    );
  });

  test("a finished one is hidden too once a message behind its plan is taken back", () => {
    const { world, start, objective } = withTwoTurns();
    const input = { expectedRevision: 2, state: "done" as const, result: { text: "It is over" } };
    done(world.store.end(objective.id, input, kate));
    excludeTask(world.ledger, "today", start.turn.id);
    const left = world.store.read(objective.id)!;
    expect(left).toMatchObject({ state: "done", isUnconfirmed: true });
    expect(left.waitingFor).toBeUndefined();
    expect(JSON.stringify(world.pointer(objective))).not.toContain("lamp");
  });

  test.each([
    ["a Reset", (ledger: Ledger) => reset(ledger, "today")],
    ["a session that left memory", (ledger: Ledger) => ledger.conversation.withhold("today")],
    [
      "a session that left the conversation",
      (ledger: Ledger) => ledger.conversation.leave("today"),
    ],
  ])("%s removes what came from that session", (_, forget) => {
    const { world, objective } = withTwoTurns();
    forget(world.ledger);
    expect(world.store.read(objective.id)).toMatchObject({
      origin: null,
      isUnconfirmed: true,
      evidence: [],
    });
  });

  test("a deleted session takes its evidence with it, before the deletion is complete", () => {
    const world = open();
    startSession(world.ledger, "yesterday");
    const first = world.create(world.asked("Follow the return"));
    const objective = world.update(
      first,
      { evidence: [{ id: "lost", text: "It is lost", sources: [] }] },
      world.asked("It is lost", [], "yesterday"),
    );
    const complete = beginDeletion(world.ledger, "today", "yesterday");
    const left = world.store.read(objective.id)!;
    expect(left).toMatchObject({ state: "active", evidence: [], origin: first.origin });
    complete();
    expect(world.store.read(objective.id)).toEqual(left);
  });

  test("deleting everything deletes the objectives", () => {
    const { world } = withTwoTurns();
    beginDeletion(world.ledger, "today")();
    const count = (table: string) =>
      world.ledger.database.query(`SELECT count(*) AS n FROM ${table}`).get();
    expect(count("objectives")).toEqual({ n: 0 });
    expect(count("objective_turns")).toEqual({ n: 0 });
    expect(count("context_pointers")).toEqual({ n: 0 });
  });

  test("what another objective learned from it goes too", () => {
    const { world, later, objective } = withTwoTurns();
    const other = world.create(world.asked("Buy a new lamp"));
    const cited = world.update(
      other,
      { evidence: [{ text: "The old lamp is lost", sources: [] }] },
      heard(objective),
    );
    expect(cited.evidence).toHaveLength(1);
    excludeTask(world.ledger, "today", later.turn.id);
    expect(world.store.read(other.id)!.evidence).toEqual([]);
  });

  test("what it worked out in its own leg from something else stays", () => {
    const { world, later, objective } = withTwoTurns();
    const other = world.create(world.asked("Buy a new lamp"));
    world.update(
      other,
      { evidence: [{ text: "The old lamp is lost", sources: [] }] },
      heard(objective),
    );
    world.update(
      objective,
      {
        evidence: [{ id: "torn", text: "The label is torn", sources: [] }],
        steps: [{ op: "add", id: "label", text: "Print the label again", evidence: ["torn"] }],
        // Written over what the message was behind.
        latest: { text: "The shop has not found the parcel" },
      },
      heard(objective),
    );

    excludeTask(world.ledger, "today", later.turn.id);
    const left = world.store.read(objective.id)!;
    expect(left.evidence).toMatchObject([
      { id: "sent" },
      { id: "torn", text: "The label is torn" },
    ]);
    expect(left.steps.at(-1)).toMatchObject({ id: "label", evidence: ["torn"] });
    expect(left.isUnconfirmed).toBeUndefined();
    expect(left.state).toBe("active");
    expect(left.latest).toMatchObject({ text: "", isRemoved: true });
    expect(world.store.read(other.id)!.evidence).toEqual([]);
  });

  test("one message goes from two objectives that also learned from each other", () => {
    const world = open();
    const later = world.asked("The parcel is lost");
    const lost = { evidence: [{ text: "The parcel is lost", sources: [] }] };
    const [first, second] = ["Follow the return", "Buy a new lamp"].map((text) =>
      world.update(world.create(world.asked(text)), lost, later),
    );
    world.update(first!, lost, heard(second!));
    world.update(second!, lost, heard(first!));

    excludeTask(world.ledger, "today", later.turn.id);
    for (const { id } of [first!, second!]) expect(world.store.read(id)!.evidence).toEqual([]);
  });

  test("a request that showed something stays, and goes once it is found to have used a camera", () => {
    const { world, start, later, objective } = withTwoTurns();
    const { ledger, store } = world;
    // A check in its own leg has no request there.
    const own = { sessionId: objective.id, id: "check-1" };
    world.update(
      objective,
      { evidence: [{ id: "own", text: "The label is torn", sources: [] }] },
      { ...kate, turn: own },
    );
    for (const { sessionId, id } of [start.turn, later.turn, own]) {
      recordSources(ledger.database, sessionId, id, [mail]);
      showFile(ledger, sessionId, id);
    }
    const kept = store.read(objective.id)!;
    expect(kept).toMatchObject({
      revision: 3,
      evidence: [{ id: "sent" }, { id: "lost" }, { id: "own" }],
    });
    expect(store.origin(kept)).toMatchObject({ text: "Follow the return of my lamp" });

    for (const { sessionId, id } of [later.turn, own])
      recordTaskSources(ledger.database, sessionId, id, "kept-out");
    expect(store.read(objective.id)).toMatchObject({
      origin: start.turn,
      evidence: [{ id: "sent" }],
      latest: { text: "", isRemoved: true },
    });
    recordTaskSources(ledger.database, "today", start.turn.id, "kept-out");
    expect(store.read(objective.id)).toMatchObject({ origin: null, isUnconfirmed: true });
  });

  test("a turn in its own leg can be taken back too", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const turn = { sessionId: first.id, id: exchange(world.ledger, first.id, "Look", "I did.") };
    const check = { sessionId: first.id, id: "check-1" };
    const learnedIn = (objective: Objective, id: string, from: ObjectiveAuthor["turn"]) =>
      world.update(
        objective,
        { evidence: [{ id, text: id, sources: [] }] },
        { ...kate, turn: from },
      );
    learnedIn(learnedIn(first, "from the turn", turn), "from a check", check);

    excludeTask(world.ledger, first.id, turn.id);
    expect(world.store.read(first.id)!.evidence).toMatchObject([{ id: "from a check" }]);
    append(world.ledger, first.id, {
      type: "UserTurnFinal",
      eventId: "spoken-1",
      ingestionPolicy: "exclude",
      payload: { turnId: "item-1", text: "Not for later" },
    } as Parameters<typeof append>[2]);
    for (const gone of [turn, { sessionId: first.id, id: "spoken-1" }]) {
      const late = world.store.update(first.id, { expectedRevision: 4 }, { ...kate, turn: gone });
      expect(refused(late)).toBe("source_unavailable");
    }
  });

  test("a text with many turns behind it names the list, and goes with any of them", () => {
    const { world, later, objective } = withTwoTurns();
    const turns = Array.from(
      { length: MAX_TURNS_NAMED + 1 },
      (_, n) => world.asked(`Message ${n}`).turn,
    );
    world.update(
      objective,
      {
        evidence: [{ id: "much", text: "Much was said", sources: [] }],
        latest: { text: "Much was said" },
      },
      { ...kate, read: turns },
    );
    const { evidence, latest } = world.store.read(objective.id)!;
    const list = [everythingBehind(objective.id)];
    expect(evidence.at(-1)!.from).toEqual(list);
    expect(latest!.from).toEqual(list);
    // Whoever reads it has the same behind what they write.
    const other = world.create(world.asked("Buy a new lamp"));
    world.update(other, { latest: { text: "Much was said" } }, { ...kate, read: list });

    excludeTask(world.ledger, "today", world.asked("Nothing of this").turn.id);
    expect(world.store.read(objective.id)!.evidence).toHaveLength(3);
    excludeTask(world.ledger, "today", turns[57]!.id);
    const left = world.store.read(objective.id)!;
    expect(left).toMatchObject({
      evidence: [{ id: "sent" }, { id: "lost" }],
      latest: { text: "", isRemoved: true },
    });
    expect(left.isUnconfirmed).toBeUndefined();
    expect(world.store.read(other.id)!.latest).toMatchObject({ text: "", isRemoved: true });
    excludeTask(world.ledger, "today", later.turn.id);
    expect(world.store.read(objective.id)!.evidence).toMatchObject([{ id: "sent" }]);
  });

  test("a plan that the owner let go on still goes with the other turns behind it", () => {
    const world = open();
    const first = world.create(world.asked("Follow the return"));
    const said = (text: string) => {
      const author = world.asked(text);
      const { revision: expectedRevision } = world.store.read(first.id)!;
      done(
        world.store.update(
          first.id,
          { expectedRevision, evidence: [{ text, sources: [] }] },
          author,
        ),
      );
      return author.turn;
    };
    const turns = [said("The shop is in Lund"), said("Kim has the key")];
    // One plan was written from the other objective, and one names more turns than a text can.
    const learned = { ...world.asked("Go there"), read: [everythingBehind(first.id)] };
    const errand = { op: "add" as const, id: "kim-45", text: "Get the key from Kim in Lund" };
    const other = world.create(learned, { steps: [errand] });
    const many = Array.from({ length: MAX_TURNS_NAMED }, (_, n) => world.asked(`Say ${n}`).turn);
    const long = world.create({ ...world.asked("Do it all"), read: [...turns, ...many] });

    for (const { id } of turns) {
      excludeTask(world.ledger, "today", id);
      for (const objective of [other, long]) {
        const held = world.store.read(objective.id)!;
        expect(held.isUnconfirmed).toBe(true);
        expect(world.pointer(objective)).toMatchObject({ title: "Objective", openLoops: [] });
        // Nor does a refusal say what is there.
        const steps = [{ ...errand, dependsOn: ["nothing"] }];
        const change = { expectedRevision: held.revision, steps };
        const refusal = world.store.update(objective.id, change, kate);
        expect(refusal).toMatchObject({ reason: "invalid" });
        expect(JSON.stringify(refusal)).not.toMatch(/kim|lund/i);
        const next = { kind: "wake" as const };
        done(world.store.update(objective.id, { expectedRevision: held.revision, next }, owner));
      }
    }
  });

  test("what was removed leaves no words in a reference", () => {
    const { world, later, objective } = withTwoTurns();
    const right = { id: "lund-45", text: "It is in Lund", sources: [] };
    const moved = done(
      world.store.correct(
        objective.id,
        { expectedRevision: objective.revision, evidenceId: "sent", evidence: right },
        later,
      ),
    );
    const output = { op: "output" as const, id: "send", kind: "note" as const, text: "In Lund" };
    world.update(moved, { steps: [{ ...output, ref: "notes/lund.md" }] }, later);

    excludeTask(world.ledger, "today", later.turn.id);
    const left = world.store.read(objective.id)!;
    expect(JSON.stringify(left)).not.toMatch(/lund/i);
    expect(left).toMatchObject({
      evidence: [{ id: "sent", correctedBy: "removed" }],
      steps: [{ outputs: [{ text: "", isRemoved: true }] }, {}],
    });
  });

  test("a thread loses a text that it read before the objective replaced it", async () => {
    const world = open();
    startSession(world.ledger, "tomorrow");
    const later = world.asked("The parcel is lost");
    const next = { kind: "waiting" as const, for: "person" as const, text: "The lost parcel" };
    const first = world.create(world.asked("Follow the return"));
    const waiting = world.update(first, { next }, later);
    await pointerTools(world.ledger, "tomorrow").peek(world.pointer(first).pointerId);
    const active = world.update(waiting, { next: { kind: "wake" } });
    expect(JSON.stringify(active)).not.toContain(later.turn.id);

    const reads = () => world.ledger.database.query("SELECT 1 FROM leg_reads").all();
    expect(reads()).toHaveLength(1);
    excludeTask(world.ledger, "today", later.turn.id);
    expect(reads()).toEqual([]);
    expect(world.store.read(first.id)).toEqual(active);
  });

  test("the threads that read it lose what they read", async () => {
    const { world, later, objective } = withTwoTurns();
    startSession(world.ledger, "tomorrow");
    const { pointerId } = world.pointer(objective);
    await pointerTools(world.ledger, "tomorrow").peek(pointerId);
    const reads = () =>
      world.ledger.database
        .query("SELECT count(*) AS n FROM leg_reads WHERE pointer_id = ?")
        .get(pointerId);
    expect(reads()).toEqual({ n: 1 });
    excludeTask(world.ledger, "today", later.turn.id);
    expect(reads()).toEqual({ n: 0 });
  });
});

const beforeObjectives = "DROP TABLE objective_turns; DROP TABLE objectives;";
test.each([
  [85, beforeObjectives],
  [84, beforeObjectives],
  [83, `${beforeObjectives} ALTER TABLE coding_worker_jobs DROP COLUMN send_task;`],
])("a ledger of schema %i can keep objectives about what it has", (version, before) => {
  const world = open();
  const showed = world.asked("Show me the receipt of the lamp");
  const sawCamera = world.asked("Look whether the parcel is at the door");
  for (const { turn } of [showed, sawCamera]) showFile(world.ledger, "today", turn.id);
  recordSources(world.ledger.database, "today", showed.turn.id, [mail]);
  recordSources(world.ledger.database, "today", sawCamera.turn.id, "kept-out");
  const tables = () =>
    world.ledger.database
      .query("SELECT name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name")
      .all();
  const current = tables();
  world.ledger.database.exec(`${before} PRAGMA user_version = ${version};`);

  world.restart();
  const { database } = world.ledger;
  expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(tables()).toEqual(current);
  expect(world.store.list()).toEqual([]);

  const objective = world.create(showed);
  expect(world.store.origin(objective)).toMatchObject({ text: "Show me the receipt of the lamp" });
  const input = {
    title: "Wait for the parcel",
    goal: "The parcel is in the house",
    next: { kind: "wake" as const },
    seenOpen: [objective.id],
  };
  expect(refused(world.store.create(input, sawCamera))).toBe("source_unavailable");
});

test.each([95, 88, 86])("the objectives of schema %i keep what is behind them", (version) => {
  const { world, later, objective } = withTwoTurns();
  world.update(
    objective,
    { evidence: [{ id: "seen", text: "The secret is qz4711", sources: [] }] },
    { ...kate, sources: "kept-out" },
  );
  const before = world.store.read(objective.id);
  const rows = () =>
    world.ledger.database.query("SELECT * FROM objective_turns ORDER BY 1, 2, 3").all();
  const turns = rows();
  expect(turns).toHaveLength(2);
  undoObjectiveTurns(world.ledger);
  // Its pointers have all of the words.
  world.ledger.database.exec(`
    UPDATE context_pointers SET summary = 'The secret is qz4711', sources = '"kept-out"'
      WHERE kind = 'objective';
    PRAGMA user_version = ${version};
  `);

  world.restart();
  const { database } = world.ledger;
  expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.query("SELECT 1 FROM sqlite_schema WHERE name = 'objective_sources'").get()).toBe(
    null,
  );
  expect(rows()).toEqual(turns);
  expect(world.store.read(objective.id)).toEqual(before);
  expect(world.pointer(objective)).toMatchObject({ title: "Return the lamp", sources: [mail] });
  expect(world.pointer(objective).summary).not.toContain("qz4711");
  excludeTask(world.ledger, "today", later.turn.id);
  expect(world.store.read(objective.id)).toMatchObject({ evidence: [{ id: "sent" }, {}] });
});

describe("a leg of the main conversation", () => {
  test("another session opens it whole, with what it draws on, and the history leaves it out", async () => {
    const world = open();
    startSession(world.ledger, "tomorrow");
    const first = world.create(world.asked("Follow the return of my lamp"), {
      steps: [{ op: "add", id: "claim", text: "Claim the parcel" }],
    });
    expect(world.pointer(first)).toMatchObject({ trust: "owner_memory", sources: [] });
    const objective = world.update(first, {
      evidence: [{ id: "lost", text: "The parcel is lost", sources: [mail] }],
      next: { kind: "waiting", for: "person", text: "The shop answers" },
    });
    const pointer = world.pointer(objective);
    expect(pointer).toMatchObject({
      state: "waiting",
      title: "Return the lamp",
      openLoops: ["Claim the parcel"],
      trust: "untrusted_external",
      sources: [mail],
    });

    const opened = await pointerTools(world.ledger, "tomorrow").peek(pointer.pointerId);
    expect(JSON.stringify(opened)).toContain("The parcel is lost");
    append(world.ledger, objective.id, {
      type: "AssistantTurnFinal",
      payload: { turnId: "note", text: "Looked at the mail" },
    } as Parameters<typeof append>[2]);
    const { messages } = readConversationHistory(
      world.ledger.database,
      world.ledger.conversation.id!,
      { limit: 50 },
    );
    expect(messages.map(({ sessionId }) => sessionId)).not.toContain(objective.id);
  });

  test("of what is kept out, others hear only that there is a part, however they read it", async () => {
    const world = open();
    startSession(world.ledger, "call");
    const first = world.create(world.asked("Follow the return of my lamp"), {
      evidence: [{ id: "lost", text: "The parcel is lost", sources: [mail] }],
      steps: [{ op: "add", id: "claim", text: "Claim the parcel" }],
    });
    const { pointerId } = world.pointer(first);
    const read = async () => {
      const { peek, search } = pointerTools(world.ledger, "call");
      const index = renderLivePointerIndex(world.ledger.contextPointers.listPointers("call"), {
        nowMs: Date.parse(NOW),
        viewerSessionId: "call",
      }).text;
      return { index, peeked: await peek(pointerId), searched: await search("lamp") };
    };
    // The model chose the IDs.
    world.update(
      first,
      {
        evidence: [{ id: "secret-7", text: "The secret is qz4711", sources: [] }],
        steps: [
          { op: "add", id: "secret-step", text: "Tell the secret", evidence: ["secret-7"] },
          { op: "update", id: "claim", notes: "Needs the secret" },
          { op: "output", id: "claim", kind: "note", ref: "notes/secret.md", text: "The secret" },
        ],
        limits: [
          {
            op: "add",
            id: "secret-limit",
            text: "Secretly 40 at most",
            spend: { max: 40, currency: "EUR" },
          },
        ],
        latest: { text: "The secret is found", evidence: ["secret-7"] },
        next: { kind: "waiting", for: "owner", text: "Is the secret right?" },
      },
      { ...world.asked("Look at it"), sources: "kept-out" },
    );
    const { index, peeked, searched } = await read();
    for (const told of [index, peeked, searched, world.pointer(first)]) {
      const text = JSON.stringify(told).toLowerCase();
      expect(text).not.toContain("secret");
      expect(text).not.toContain("qz4711");
      expect(text).not.toContain("40 eur");
      expect(text).toContain(PART_NOT_SHOWN.toLowerCase());
      expect(text).toContain("return the lamp");
    }
    expect(JSON.stringify(peeked)).toContain("The parcel is lost");
    // Memory of the reader goes on.
    expect(peeked).toMatchObject({ sourceLabels: [{ kind: "mail" }, { kind: "session" }] });
    expect(world.store.read(first.id)!.latest!.text).toBe("The secret is found");

    // Without the plan they hear nothing of what it is about.
    const changed = world.store.read(first.id)!;
    world.update(
      changed,
      { title: "Return the secret lamp", until: "2026-04-01T09:00:00Z" },
      { ...world.asked("Call it that"), sources: "kept-out" },
    );
    const { index: untitled, peeked: opened } = await read();
    expect(untitled).toContain("Objective");
    for (const told of [untitled, opened]) {
      expect(JSON.stringify(told)).not.toMatch(/secret|Until:|refund/);
    }
    // Once both were said again, nothing is left of it.
    const again = world.update(
      world.store.read(first.id)!,
      { title: "Return the lamp", goal: "The refund has arrived", until: null },
      world.asked("Call it a lamp again"),
    );
    expect(again).toMatchObject({ title: "Return the lamp", plan: { sources: [] } });
  });

  test("a long title, goal and list of steps still have a pointer", () => {
    const world = open();
    const objective = world.create(world.asked("Do it all"), {
      title: "word ".repeat(39).trim(),
      goal: "goal ".repeat(4_000).trim(),
      steps: Array.from({ length: 40 }, () => ({ op: "add" as const, text: "step ".repeat(99) })),
    });
    expect(world.pointer(objective).summary).toEndWith("…");
    expect(world.store.read(objective.id)!.goal).toHaveLength(19_999);
  });

  test("Kate's search does not mention objectives while she has no tool for them", () => {
    const search = { query: "lamp", kinds: ["episode"] };
    expect(searchPointersArgsSchema.safeParse(search).success).toBe(true);
    search.kinds = ["objective"];
    expect(searchPointersArgsSchema.safeParse(search).success).toBe(false);
  });
});
