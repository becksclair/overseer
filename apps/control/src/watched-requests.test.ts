import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { Ledger } from "./ledger.ts";
import { on, onCleanup, SESSION, useRequests, world } from "./requests-fixture.ts";
import type { Work } from "./request-work.ts";
import { listMissing } from "./requests.ts";
import { T3ThreadWatcher } from "./t3-thread-watcher.ts";
import { T3WatchStore, watchOfThread } from "./t3-watch-store.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker } from "./watch-rules.ts";

useRequests();

const THREAD = "harbour";
type Look = { run?: string; status?: string; asks?: string; wrote?: string };

/** The daemon with a watcher that looks at one thread of T3 Code whenever a test says so. */
function watching(ledger: Ledger) {
  let look: Look = {};
  const inspector: T3ReadOnlyInspector = {
    listThreads: async () => ({ threads: [] }),
    async readThreadActivity(threadId) {
      const { run = "first", status = "running", asks, wrote } = look;
      return {
        thread: {
          threadId,
          title: "Harbour map",
          status,
          latestRunId: run,
          pendingRequestCount: asks ? 1 : 0,
        },
        items: wrote
          ? [{ itemId: "last", type: "assistant_message", runId: run, text: wrote }]
          : [],
      };
    },
    listPendingQuestions: async () => ({ requestIds: look.asks ? [look.asks] : [] }),
    readPendingQuestion: async (_, prompt) => ({ prompt }),
  };
  const rules = new WatchRulesBroker({
    store: new WatchRuleStore(ledger.database),
    readOnlyConnectorLaneAvailable: true,
    triageAmbiguous: async () => "nudge",
  });
  const watcher = new T3ThreadWatcher({
    inspector,
    store: new T3WatchStore(ledger.database),
    onEvent: ({ threadId, runId, ...event }) =>
      rules.ingest({ ...event, source: "t3", thread: { threadId, runId } }),
  });
  return {
    rules,
    watcher,
    watch: (startedBy?: Work, once?: boolean) =>
      watcher.begin(THREAD, {
        ...(startedBy && { startedBy }),
        ...(once !== undefined && { once }),
      }),
    async shows(next: Look) {
      look = next;
      await watcher.pollOnce();
    },
  };
}

/** A ledger on disk, and what the next daemon finds in it. */
function onDisk() {
  const home = mkdtempSync(join(tmpdir(), "watched-requests-"));
  onCleanup(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "ledger.sqlite");
  const first = world(path);
  return {
    ...first,
    restart() {
      first.ledger.close();
      const ledger = new Ledger(path);
      onCleanup(() => ledger.close());
      listMissing(ledger.database);
      return on(ledger);
    },
  };
}

const told = ({ requests }: Ledger, id: string) =>
  requests.results(id).map(({ by, text, news }) => [by.kind, news?.kind, text]);

test("a thread that asks twice and then ends is one request with three results", async () => {
  const { ledger, ask, finish, restart } = onDisk();
  const { requests } = ledger;
  const task = ask();
  const { watch, shows } = watching(ledger);
  await watch(task);
  finish(task, "I will tell you.");
  const { id } = requests.of(task)[0]!;
  expect(requests.open()).toMatchObject([{ id, state: "working", goingOn: [{ kind: "watch" }] }]);

  await shows({ asks: "Which quay?" });
  await shows({ asks: "Which pier?" });
  // Its first news was told, and the watch goes on.
  expect(requests.get(id)!.state).toBe("working");
  await shows({ status: "completed", wrote: "The map is drawn." });
  const results = [
    ["task", undefined, "I will tell you."],
    ["watch", "waiting_question", "Harbour map is waiting on your answer in T3 Code: Which quay?"],
    ["watch", "waiting_question", "Harbour map is waiting on your answer in T3 Code: Which pier?"],
    ["watch", "completed", "Harbour map finished its run in T3 Code.\n\nThe map is drawn."],
  ];
  expect(told(ledger, id)).toEqual(results);
  expect(requests.get(id)).toMatchObject({ state: "done", goingOn: [] });
  expect(ledger.database.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 1 });

  const { ledger: later } = restart();
  expect(later.requests.get(id)!.state).toBe("done");
  expect(told(later, id)).toEqual(results);
});

test("a watch that is called off keeps its results and is no longer open", async () => {
  const { ledger, ask, finish, restart } = onDisk();
  const task = ask();
  const { watch, watcher, shows } = watching(ledger);
  await watch(task, false);
  finish(task, "I will tell you.");
  await shows({ status: "completed", wrote: "The map is drawn." });
  const { id } = ledger.requests.of(task)[0]!;
  // It goes on after a run has ended, also over a restart.
  expect(ledger.requests.get(id)!.state).toBe("working");
  const before = told(ledger, id);
  expect(before).toHaveLength(2);
  watcher.unwatch(THREAD);
  expect(ledger.requests.get(id)!.state).toBe("stopped");
  expect(ledger.requests.open()).toEqual([]);

  const { ledger: later } = restart();
  expect(later.requests.open()).toEqual([]);
  expect(told(later, id)).toEqual(before);
});

test("a watch goes on for its request over a restart", async () => {
  const { ledger, ask, restart } = onDisk();
  const task = ask();
  const first = watching(ledger);
  await first.watch(task);
  await first.shows({ asks: "Which quay?" });
  const { id } = ledger.requests.of(task)[0]!;

  const { ledger: later } = restart();
  const { shows } = watching(later);
  await shows({ asks: "Which quay?" });
  await shows({ status: "completed" });
  expect(told(later, id).map(([, kind]) => kind)).toEqual(["waiting_question", "completed"]);
  expect(later.requests.get(id)!.goingOn).toEqual([task]);
});

test("a thread that is asked for again stays with its request, until that watch has ended", async () => {
  const { ledger, ask } = world();
  const [one, same, other] = [ask(), ask(), ask()];
  const { watch, shows } = watching(ledger);
  await watch(one);
  await watch(same, true);
  const watched = (task: Work) =>
    ledger.requests.of(task)[0]!.work.filter(({ kind }) => kind === "watch").length;
  expect([one, same].map(watched)).toEqual([1, 0]);
  await shows({ status: "completed" });
  await shows({ run: "second" });
  await watch(other);
  expect([one, same, other].map(watched)).toEqual([1, 0, 1]);
  await shows({ run: "second", status: "failed" });
  const news = (task: Work) =>
    told(ledger, ledger.requests.of(task)[0]!.id).map(([, kind]) => kind);
  expect([one, same, other].map(news)).toEqual([["completed"], [], ["failed"]]);
});

test("a watch that nobody asked for in a conversation has a request of its own, with its name", async () => {
  const { ledger, ask, restart } = onDisk();
  ask();
  // As an earlier version kept it.
  ledger.database.run(
    `INSERT INTO t3_watches VALUES ('harbour', NULL, 0, '2026-12-12T10:00:00.000Z', '{"title":"Harbour map"}')`,
  );
  const { requests } = restart().ledger;
  const entry = requests.open().find(({ line }) => line === "app");
  expect(entry).toMatchObject({
    state: "working",
    turns: [],
    work: [{ kind: "watch" }],
    createdAt: "2026-12-12T10:00:00.000Z",
  });
  expect(requests.wordsOf(entry!)).toBe("Harbour map");
});

test("a rule for messages is a request until it is removed, and what met it is what came of that", async () => {
  const { ledger } = world();
  const { rules } = watching(ledger);
  const rule = rules.addRule({
    name: "Post from Nora",
    source: "connector",
    containsText: "Nora",
    action: "nudge",
  });
  rules.addRule({ name: "No builds", source: "build", action: "silent" });
  const [entry, ...others] = ledger.requests.open();
  expect(others).toEqual([]);
  expect(entry).toMatchObject({
    line: "app",
    state: "working",
    work: [{ kind: "watch_rule", id: rule.id }],
  });
  expect(ledger.requests.wordsOf(entry!)).toBe("Post from Nora");

  await rules.ingest({
    eventId: "one",
    source: "connector",
    kind: "mail",
    title: "Mail",
    summary: "Nora wrote",
  });
  await rules.ingest({
    eventId: "two",
    source: "connector",
    kind: "mail",
    title: "Mail",
    summary: "Omar wrote",
  });
  const results = [["watch_rule", "mail", "Mail\n\nNora wrote"]];
  expect(told(ledger, entry!.id)).toEqual(results);
  expect(rules.removeRule(rule.id)).toBe(true);
  expect(ledger.requests.get(entry!.id)!.state).toBe("stopped");
  expect(told(ledger, entry!.id)).toEqual(results);
  expect(rules.removeRule(rule.id)).toBe(false);
});

test("a list that cannot be written keeps no watch from its start, its news or its end", async () => {
  const { ledger, ask } = world();
  const task = ask();
  ledger.database.run(`CREATE TRIGGER refuses BEFORE INSERT ON request_events
    BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  onCleanup(() => errors.mockRestore());
  const { watch, shows } = watching(ledger);
  await watch(task);
  expect(watchOfThread(ledger.database, THREAD)).toBeDefined();
  await shows({ status: "completed" });
  expect(watchOfThread(ledger.database, THREAD)).toBeUndefined();
  expect(ledger.database.query("SELECT count(*) AS n FROM watch_events").get()).toEqual({ n: 1 });
  expect(ledger.requests.of(task)[0]).toMatchObject({ sessionId: SESSION, work: [task] });
  expect(errors).toHaveBeenCalled();
});
