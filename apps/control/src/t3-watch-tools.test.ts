import { expect, test } from "bun:test";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";
import { stopRequestTool } from "./request-tools.ts";
import { recordedSources } from "./source-labels.ts";
import { T3ThreadWatcher } from "./t3-thread-watcher.ts";
import { T3WatchStore } from "./t3-watch-store.ts";
import { bindT3WatchTools, t3WatchTools } from "./t3-watch-tools.ts";
import { type Call, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const names = t3WatchTools.map(({ name }) => name);

type Thread = { title: string; status?: string; asks?: string; archived?: boolean };

/** T3 Code with these threads, the newest first. It notes every read, and has nothing but reads. */
function fakeT3(threads: Record<string, Thread>) {
  const reads: string[] = [];
  const state = { isAway: false };
  const reach = (what: string) => {
    if (state.isAway) throw new Error("T3 unavailable");
    reads.push(what);
  };
  const show = (threadId: string) => {
    const { title, status = "running", asks, archived } = threads[threadId]!;
    const requests = { pendingRequestCount: asks ? 1 : 0 };
    return { threadId, title, status, latestRunId: "run", archived, ...requests };
  };
  const inspector: T3ReadOnlyInspector = {
    async listThreads({ limit = 20, titleContains = "" } = {}) {
      reach(`list ${titleContains}`.trim());
      const found = Object.keys(threads).filter((id) =>
        threads[id]!.title.toLowerCase().includes(titleContains.toLowerCase()),
      );
      return {
        threads: found.slice(0, limit).map(show),
        nextCursor: found.length > limit ? limit : null,
      };
    },
    async readThreadActivity(threadId) {
      reach(`read ${threadId}`);
      return { thread: show(threadId), items: [] };
    },
    async listPendingQuestions(threadId) {
      const { asks } = threads[threadId]!;
      return { requestIds: asks ? [asks] : [] };
    },
    readPendingQuestion: async (_, prompt) => ({ prompt }),
  };
  return { inspector, reads, state, threads };
}

const planner = {
  harbour: { title: "Harbour map" },
  calendar: { title: "Calendar colours", asks: "Teal or amber?" },
  done: { title: "Calendar import", status: "completed" },
  old: { title: "Old calendar", archived: true },
} satisfies Record<string, Thread>;

function tools(threads: Record<string, Thread>) {
  const t3 = fakeT3(threads);
  const watcher = new T3ThreadWatcher({ inspector: t3.inspector, now: () => 0 });
  const { invoke } = bindT3WatchTools(watcher, () => true);
  const use = async (name: string, args: object = {}) => {
    const result = await invoke(name, args, { toolCallId: "call" });
    return result as { kind?: string; data?: Record<string, unknown> };
  };
  return { ...t3, watcher, use };
}

test("she sees the threads by their titles, and which of them are watched", async () => {
  const { use, reads, watcher } = tools(planner);
  watcher.watch("harbour");
  const { data, ...rest } = await use("list_t3_threads");
  expect(rest).toEqual({ kind: "untrusted", source: "t3-code" } as never);
  expect(data).toMatchObject({
    threads: [
      { threadId: "harbour", title: "Harbour map", status: "running", isWatched: true },
      { threadId: "calendar", openRequests: 1, isWatched: false },
      { threadId: "done", status: "completed", isWatched: false },
    ],
    hasMore: false,
    watches: [{ threadId: "harbour", watchedUntil: "the owner stops it" }],
  });
  // T3 looks for the title itself.
  const found = await use("list_t3_threads", { titleContains: "calendar" });
  expect(found.data!.threads).toHaveLength(2);
  expect(reads).toEqual(["list", "list calendar"]);
});

test("she hears that there are more threads than she was shown", async () => {
  const many = Array.from({ length: 51 }, (_, n) => [`t${n}`, { title: `Map ${n}` }] as const);
  const { data } = await tools(Object.fromEntries(many)).use("list_t3_threads");
  expect(data!.threads).toHaveLength(50);
  expect(data!.hasMore).toBe(true);
});

test("without T3 Code she still knows what is watched, and that the rest is unknown", async () => {
  const { use, state, watcher } = tools(planner);
  await use("watch_t3_thread", { threadId: "harbour" });
  state.isAway = true;
  await watcher.pollOnce();
  const { data } = await use("list_t3_threads");
  expect(data).toEqual({
    problem: expect.stringContaining("does not answer"),
    watches: [
      {
        threadId: "harbour",
        title: "Harbour map",
        status: "running",
        watchedUntil: "the next run ends",
        outOfReachSince: expect.any(String),
      },
    ],
  });
  expect((await use("watch_t3_thread", { threadId: "calendar" })).data).toEqual({
    isWatched: false,
    reason: expect.stringContaining("no watch was started"),
  });
  expect((await use("watch_t3_thread", { threadId: "harbour" })).data).toMatchObject({
    isWatched: true,
    problem: expect.stringContaining("cannot show it now"),
  });
});

test("a new watch says how the thread is doing, until when it goes on and how news arrives", async () => {
  const { use } = tools(planner);
  expect((await use("watch_t3_thread", { threadId: "calendar" })).data).toEqual({
    isWatched: true,
    title: "Calendar colours",
    status: "running",
    isRunning: true,
    waitsForTheOwnerNow: [expect.stringContaining("Teal or amber?")],
    watchedUntil: "the next run ends",
    howTold: expect.stringMatching(/call.*inbox.*alert/u),
  });
  expect(
    (await use("watch_t3_thread", { threadId: "calendar", keepWatching: true })).data,
  ).toMatchObject({ watchedUntil: "the owner stops it" });
});

test.each([
  ["done", "Nothing runs there now"],
  ["old", "archived"],
])("a watch of the thread %s would stay silent, so she says why there is none", async (id, why) => {
  const { use, watcher } = tools(planner);
  const { data } = await use("watch_t3_thread", { threadId: id });
  expect(data).toMatchObject({ isWatched: false, reason: expect.stringContaining(why) });
  expect(data).not.toHaveProperty("howTold");
  expect(watcher.listWatches()).toEqual([]);
});

test("a watch is stopped once", async () => {
  const { use, watcher } = tools(planner);
  await use("watch_t3_thread", { threadId: "harbour" });
  expect(await use("stop_watching_t3_thread", { threadId: "harbour" })).toEqual({
    stopped: true,
  } as never);
  expect(watcher.listWatches()).toEqual([]);
  expect(await use("stop_watching_t3_thread", { threadId: "harbour" })).toMatchObject({
    stopped: false,
  });
});

test.each(["desktop", "android"] as const)(
  "on %s the owner has them, typed or on their call, and with somebody else on the line she only reads",
  async (owner) => {
    const { inspector, reads } = fakeT3(planner);
    const watcher = new T3ThreadWatcher({ inspector });
    const phoneCalls = new Set<string>();
    await using fixture = toolService(
      { t3Watcher: watcher, isPhoneCallSession: (sessionId) => phoneCalls.has(sessionId) },
      "Tell me when the harbour map is done",
    );
    await fixture.connect("owner", owner);
    const bind = (
      trigger: "user" | "read-only",
      { voice = false, outside = false, replay = false } = {},
    ) =>
      fixture.service.bindOperatorTools(
        fixture.scope("owner"),
        trigger,
        Promise.resolve(true),
        () => true,
        undefined,
        undefined,
        replay,
        voice,
        outside ? { trustTier: "external_phone", authState: "external_public" } : undefined,
      )!;
    const persona = (id: string) =>
      fixture.ledger.database.run("UPDATE session_persona_snapshots SET persona_id = ?", [id]);
    const watch = (binding: ReturnType<typeof bind>) =>
      binding.invoke("watch_t3_thread", { threadId: "harbour" }, { toolCallId: "watch" });

    const refused = {
      "a read-only trigger": bind("read-only"),
      "a replay": bind("user", { replay: true }),
    } as Record<string, ReturnType<typeof bind>>;
    persona("kate-public");
    refused["a call with a public persona"] = bind("read-only", { voice: true });
    refused["a chat with a public persona"] = bind("user");
    persona("sky");
    for (const [who, binding] of Object.entries(refused)) {
      const offered = binding.tools.map(({ name }) => name as (typeof names)[number]);
      expect({ who, offered: offered.filter((name) => names.includes(name)) }).toEqual({
        who,
        offered: [],
      });
      expect(await watch(binding)).toMatchObject({ kind: "denied" });
    }
    expect(reads).toEqual([]);

    // On a call with somebody else she reads what she reads in chat. It stays outside text, and
    // what the person on the line wants watched is not the owner's wish.
    const withOthers = [bind("read-only", { voice: true, outside: true })];
    phoneCalls.add("owner");
    withOthers.push(bind("read-only", { voice: true }));
    for (const binding of withOthers) {
      const offered = binding.tools.map(({ name }) => name as (typeof names)[number]);
      expect(offered.filter((name) => names.includes(name))).toEqual(["list_t3_threads"]);
      expect(await watch(binding)).toMatchObject({ kind: "denied" });
      expect(await binding.invoke("list_t3_threads", {}, { toolCallId: "list" })).toMatchObject({
        kind: "untrusted",
        data: {
          threads: expect.arrayContaining([expect.objectContaining({ title: "Harbour map" })]),
        },
      });
    }
    phoneCalls.clear();

    for (const binding of [bind("user"), bind("read-only", { voice: true })]) {
      expect(binding.tools.map(({ name }) => name)).toEqual(expect.arrayContaining(names));
      expect(await watch(binding)).toMatchObject({ data: { isWatched: true } });
      expect(watcher.unwatch("harbour")).toBe(true);
    }
  },
);

test("a request that has ended meanwhile starts no watch", async () => {
  const { inspector } = fakeT3(planner);
  const reading = Promise.withResolvers<void>();
  const mayRead = Promise.withResolvers<void>();
  const watcher = new T3ThreadWatcher({
    inspector: {
      ...inspector,
      async readThreadActivity(...of) {
        reading.resolve();
        await mayRead.promise;
        return inspector.readThreadActivity(...of);
      },
    },
  });
  await using fixture = toolService({ t3Watcher: watcher }, "Watch the harbour map");
  await fixture.connect("owner", "desktop");
  let isCurrent = true;
  const { invoke } = fixture.offered("owner", "user", { isCurrent: () => isCurrent });
  const answer = invoke("watch_t3_thread", { threadId: "harbour" }, { toolCallId: "watch" });
  await reading.promise;
  isCurrent = false;
  mayRead.resolve();
  expect(await answer).toMatchObject({ kind: "denied" });
  expect(watcher.listWatches()).toEqual([]);
});

test("a plugin cannot take the place of these tools", async () => {
  const { inspector } = fakeT3(planner);
  const plugin = shadowingPlugin(() => ["watch_t3_thread"]);
  await using fixture = toolService(
    { t3Watcher: new T3ThreadWatcher({ inspector }), portableRead: plugin.portableRead },
    "Watch the harbour map",
  );
  await fixture.connect("owner", "desktop");
  const { tools: offered, invoke } = fixture.offered("owner");
  expect(offered.filter(({ name }) => name === "watch_t3_thread")).toHaveLength(1);
  await invoke("watch_t3_thread", { threadId: "harbour" }, { toolCallId: "watch" });
  expect(plugin.invocations()).toBe(0);
});

test("the owner asks for a watch in the chat, and she finds the tools and the thread", async () => {
  const { inspector } = fakeT3(planner);
  const { owner, ledger } = await startTypedWork({
    t3Inspector: inspector,
    deferredTools: new DeferredToolRegistry(),
  });
  const mac = await owner("chat");
  const steps: Call[] = [
    ["tool_search", { query: "watch a T3 coding thread" }],
    ["list_t3_threads", { titleContains: "harbour" }],
    ["watch_t3_thread", { threadId: "harbour" }],
  ];
  const requests = await mac.say("watch", "Tell me when the harbour map is done.", [], steps);
  expect(requests[1]!.tools).toEqual(expect.arrayContaining(names));
  expect(requests[2]!.text).toContain("Harbour map");
  expect(requests[3]!.text).toContain("the next run ends");
  expect(recordedSources(ledger.database, "chat", "task-watch")).toEqual([{ kind: "coding" }]);
  expect(new T3WatchStore(ledger.database).list()).toMatchObject([
    { threadId: "harbour", once: true, state: expect.any(String) },
  ]);

  // The request goes on after its answer, until the watch ends or the owner no longer wants it.
  const [entry] = ledger.requests.of({ kind: "task", id: "task-watch", sessionId: "chat" });
  expect(entry).toMatchObject({ state: "working", goingOn: [{ kind: "watch" }] });
  const drop: Call[] = [[stopRequestTool.name, { request_id: entry!.id }]];
  const [given, stopped] = await mac.say("drop", "Never mind the harbour map.", [], drop);
  expect(given!.text).toContain(entry!.id);
  expect(stopped!.text).toContain("stopped");
  expect(new T3WatchStore(ledger.database).list()).toEqual([]);
  expect(ledger.requests.get(entry!.id)!.state).toBe("stopped");
});

test("a goal reads the threads, watches and state of the daemon it runs on, and keeps them when it breaks off", async () => {
  const { inspector } = fakeT3(planner);
  const work = await startTypedWork(
    { t3Inspector: inspector },
    { isOn: true, goalsAcrossProviders: true },
  );
  const mac = await work.owner("chat");
  const start = {
    action: "start",
    title: "Harbour map",
    goal: "Know how the harbour map gets on",
    next: { kind: "waiting", for: "person", text: "news", at: "2099-05-01T10:00:00Z" },
  };
  await mac.say(
    "goal",
    "Keep an eye on the harbour map.",
    [],
    [["objectives", { request: start }]],
  );
  const store = work.ledger.objectives;
  const { id } = store.list()[0]!;
  work.follow([
    ["list_t3_threads", { titleContains: "harbour" }],
    ["list_watch_rules", {}],
    ["get_daemon_health", {}],
    "fails",
  ]);
  expect(store.recordReceipt(id, { receiptId: "news", text: "The map moved on." })).toBe(true);
  await until(() => store.read(id)!.lastCheck !== undefined);

  const kept = store.read(id)!.evidence.map(({ text }) => text);
  expect(kept).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^Lookup from list_t3_threads[^]*Harbour map/),
      expect.stringMatching(/^Lookup from list_watch_rules[^]*"rules":\[\]/),
      expect.stringMatching(/^Lookup from get_daemon_health[^]*"ok":true/),
    ]),
  );
});
