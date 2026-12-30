import { kateTextPrompt } from "@overseer/personas";
import { expect, test, jest } from "bun:test";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { z } from "zod";
import { assistantMessageSequence } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { task } from "./brain-driver-fixture.ts";
import {
  connect,
  daemonParts,
  enrollPhone,
  outcomes,
  onCleanup,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { reviewProvider } from "./learning-executor-fixture.ts";
import { beginDeletion, exchange, startSession } from "./main-conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { codingLane } from "./typed-work-fixture.ts";
import { goalCoding, objectiveLookups, OBJECTIVE_LOOKUPS } from "./objective-lookups.ts";
import { brainObjectiveRunner, UNATTENDED_TIME_MS } from "./objective-runner.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { fakeSessions, PICTURE } from "./node-repl-fixture.ts";
import { NODE_REPL_GUIDANCE, type NodeReplSessions } from "./node-repl-worker.ts";
import { ObjectiveWakes, type ObjectiveDelivery } from "./objective-wakes.ts";
import { brainFromEnvironment } from "./operator-drivers.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import { controlPrompts } from "./prompts/index.ts";
import { currentOwner } from "./routine-transcripts.ts";

useBrainDaemon();

const page = "https://shop.example.org/vale";
const opening = Date.parse("2026-03-02T09:00:00Z");
const at = (hours: number) => new Date(opening + hours * 3600000).toISOString();
const look = { calls: [{ name: "public_web_fetch", args: { url: page } }] };
const finish = (args: object) => [
  { calls: [{ name: "finish_check", args: { outcome: "completed", ...args } }] },
  { text: "Submitted." },
];
const posted = `The Vale shoes are down to €64 for everyone. [Here they are](${page}).`;
const found = finish({
  observation: "Public sale",
  findings: [{ id: "open", text: `€64 public sale, ${page}` }],
  steps: [{ op: "update", id: "watch", status: "done", evidence: ["open"] }],
  end: { state: "done", result: { text: "Public sale", evidence: ["open"] } },
  message: posted,
});

async function shop(
  turns: Parameters<typeof reviewProvider>[0],
  options: {
    until?: string;
    stall?: boolean;
    once?: boolean;
    places?: boolean;
    failFirstPost?: boolean;
    duringLookup?: () => void;
    nodeRepl?: NodeReplSessions;
    coding?: string[];
    codingState?: "running" | "completed";
  } = {},
) {
  const provider = reviewProvider(turns);
  onCleanup(provider.stop);
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  if (options.coding) ledger.operatorDriver = "brain";
  startSession(ledger, "owner");
  let time = opening;
  const store = new ObjectiveStore(ledger.database, { now: () => new Date(time) });
  const request = options.coding
    ? "Have a coding job check the parser."
    : `Check ${page} for a public sale on Vale shoes every two hours. Tell me when it's on.`;
  const created = store.create(
    {
      title: options.coding ? "Parser" : "Vale shoes",
      goal: request,
      next: { kind: "wake" },
      ...(!options.once && { every: { minutes: 120 } }),
      until: options.until,
      seenOpen: [],
      steps: [
        {
          op: "add",
          id: "watch",
          text: options.coding ? "Test the parser" : "Check the public price",
        },
      ],
    },
    {
      by: "kate",
      sources: [],
      turn: {
        sessionId: "owner",
        id: exchange(
          ledger,
          "owner",
          options.coding ? request : "Every two hours, please.",
          "I'll keep an eye on them.",
        ),
      },
    },
  );
  if (!created.ok) throw new Error(created.reason);
  const { id } = created.objective;
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
      OVERSEER_BRAIN_BASE_URL: provider.baseUrl,
    },
    ledger.brainTranscripts.transcripts,
  );
  onCleanup(() => brain.manager.close());
  const deliveries: Parameters<ObjectiveDelivery>[0][] = [];
  const attempts: string[] = [];
  const opened: string[] = [];
  let html: string | undefined;
  const forbidden = [
    "buy",
    "book",
    "call",
    "send_message",
    "spawn_agent",
    "plugin",
    "memory_retain",
  ];
  const lane =
    options.coding &&
    codingLane(
      ledger,
      options.coding,
      options.codingState
        ? async () =>
            options.coding!.at(-1) === "stopped"
              ? { status: "interrupted", running: false, runId: "parser" }
              : {
                  status: options.codingState!,
                  running: options.codingState === "running",
                  runId: "parser",
                }
        : undefined,
    );
  await lane?.start();
  const offers = objectiveLookups({
    ...(options.nodeRepl && { nodeRepl: options.nodeRepl }),
    coding: lane && goalCoding(ledger, lane, (sessionId) => sessionId === "owner"),
    search: options.places ? async () => [] : undefined,
    web: (addresses, maxLookupsPerCall) => {
      const web = createPublicWebVerifyBinding({
        addresses,
        maxLookupsPerCall,
        ownerResearch: true,
        searchBackend: async () => ({
          backend: "selftest-fixture",
          results: [{ title: "Vale", url: page, snippet: "Closed" }],
        }),
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input) => {
          opened.push(String(input));
          options.duringLookup?.();
          return new Response(html, {
            status: html ? 200 : 503,
            headers: { "content-type": "text/html" },
          });
        }) as typeof fetch,
      });
      return {
        tools: [
          ...web.tools,
          ...forbidden.map((name) => ({
            name,
            description: "Fixture",
            inputSchema: z.strictObject({}),
          })),
        ],
        async invoke(name, args, call) {
          if (forbidden.includes(name)) attempts.push(name);
          return web.invoke(name, args, call);
        },
      };
    },
  });
  const deliveryFailure = new Error("Cannot save the first post");
  let rejectPost = options.failFirstPost;
  const runner = brainObjectiveRunner({
    ...(options.nodeRepl && { nodeRepl: options.nodeRepl }),
    purchases: store.purchases,
    brain: options.stall
      ? {
          createEphemeral: () => {
            jest.advanceTimersByTime(180000);
            return new Promise<never>(() => {});
          },
          discard: async () => {},
        }
      : brain.manager,
    model: () => ({ instanceId: BRAIN_PROVIDER, model: brain.model, options: [] }),
    now: () => time,
    offers,
    rules: () => "Use metric units.",
    postsInChat: () => true,
    deliver: (delivery) => {
      expect(ledger.database.inTransaction).toBe(true);
      if (rejectPost) {
        rejectPost = false;
        throw deliveryFailure;
      }
      return () => deliveries.push(delivery);
    },
  });
  const errors: unknown[] = [];
  const wakes = new ObjectiveWakes(ledger.database, store, runner, {
    owner: currentOwner(),
    onArmed: () => {},
    now: () => time,
    ownerLanguage: () => "es-ES",
    onError: (error) => errors.push(error),
  });
  wakes.start();
  onCleanup(() => wakes.stop());
  const read = () => store.read(id)!;
  return {
    id,
    store,
    runner,
    provider,
    ledger,
    lane,
    attempts,
    deliveries,
    opened,
    read,
    errors,
    async check(hour: number, content?: string, dueAt = read().nextWakeAt!) {
      time = Date.parse(at(hour));
      html = content;
      const { settled } = await wakes.executor.start(
        {
          action: { objectiveId: id },
          runId: `check-${hour}`,
          routineId: "watch",
          title: "Watch",
          executor: "objective",
          dueAt,
          claimedAt: at(hour),
        },
        { admitted: Promise.resolve(true) },
      );
      await settled;
      expect(errors).toEqual(options.failFirstPost ? [deliveryFailure] : []);
      return read();
    },
  };
}

test("a check works in its own JavaScript session, and sees its picture", async () => {
  const { sessions, ran, closed } = fakeSessions();
  const compute = { calls: [{ name: "js", args: { code: "64 * 0.8" } }] };
  const w = await shop([look, compute, ...finish({ observation: "Nothing new" })], {
    nodeRepl: sessions,
  });
  const goal = await w.check(0, "<p>Vale €64</p>");
  expect(goal.lastCheck).toMatchObject({ outcome: "completed" });
  expect(ran).toEqual([w.id]);
  expect(closed).toEqual([w.id]);

  const [first] = w.provider.requests.map((request) => JSON.stringify(request));
  expect(first).toContain(JSON.stringify(NODE_REPL_GUIDANCE).slice(1, -1));
  expect(first).toContain("You speak Spanish with the owner in this conversation");
  expect(first).toContain(JSON.stringify(kateTextPrompt("es-ES")).slice(1, -1));
  expect(first).toContain(controlPrompts("en").visitHours("browser"));
  const after = JSON.stringify(w.provider.requests.at(-2));
  expect(after).toContain(`42 from ${w.id}`);
  expect(after).toContain(PICTURE.data);
});

test.each(["with", "without"])("the end is explained %s the owner's request", async (mode) => {
  const w = await shop([
    { calls: [{ name: "report_stop", args: { message: "La reserva se canceló." } }] },
    { text: "Submitted." },
  ]);
  const { signal } = new AbortController();
  const origin = mode === "with" ? w.store.origin(w.read()) : null;
  const receipt = "A reservation was cancelled.";
  const message = await w.runner.explainStop!(w.read(), origin, receipt, "es-ES", signal);
  expect(message).toBe("La reserva se canceló.");
  const [asked] = w.provider.requests.map((request) => JSON.stringify(request));
  expect(asked).toContain(receipt);
  expect(asked).toContain("You speak Spanish with the owner in this conversation");
  expect(asked).toContain(JSON.stringify(kateTextPrompt("es-ES")).slice(1, -1));
  expect(asked!.includes("Every two hours, please.")).toBe(mode === "with");
});

test("a check that was cut off keeps what a script said, and not its picture", async () => {
  const draw = { calls: [{ name: "js", args: { code: "draw()" } }] };
  const w = await shop(
    Array.from({ length: 25 }, () => draw),
    { nodeRepl: fakeSessions().sessions },
  );
  const kept = JSON.stringify((await w.check(0)).evidence);
  expect(kept).toContain(`42 from ${w.id}`);
  expect(kept).toContain("The picture is not kept.");
  expect(kept).not.toContain(PICTURE.data);
});

test("a granted goal waiting for a person keeps a visible wait and a fallback check", async () => {
  const observation = "Waiting to hear back from Vale.";
  const next = { kind: "waiting", for: "person", text: "A reply from Vale" };
  const w = await shop(
    [
      ...finish({ observation, next }).slice(0, 1),
      ...finish({ observation, next: { ...next, at: at(2) } }),
      ...finish({ observation: "No answer yet.", next: { ...next, at: at(6) } }),
    ],
    { once: true },
  );
  const goal = w.read();
  expect(
    w.store.allowGrant(
      w.id,
      {
        expectedRevision: goal.revision,
        grant: {
          what: "Ask Vale about the sale",
          actions: ["message"],
          contacts: [{ role: "Vale" }],
        },
      },
      { by: "kate", turn: goal.origin!, sources: [] },
    ).ok,
  ).toBe(true);
  expect(await w.check(0)).toMatchObject({
    state: "waiting",
    waitingFor: { text: next.text },
    nextWakeAt: at(2),
  });
  expect(JSON.stringify(w.provider.requests[1])).toContain("next.at");
  expect(await w.check(2)).toMatchObject({
    state: "waiting",
    waitingFor: { text: next.text },
    nextWakeAt: at(6),
  });
  expect(w.deliveries).toEqual([]);
});

test("a private offer and an announcement are quiet, a public sale ends the watch and posts once", async () => {
  const w = await shop([
    look,
    ...finish({ observation: "Members only", unchangedMeansWait: true }),
    ...finish({ observation: "Coming soon" }),
    look,
    ...found,
  ]);
  const first = await w.check(0, "<p>Members only</p>");
  expect(first).toMatchObject({
    nextWakeAt: at(2),
    lastCheck: { outcome: "completed", text: "Members only" },
  });
  expect(JSON.stringify(w.provider.requests[0])).toContain("Use metric units.");
  const count = w.provider.requests.length;
  expect((await w.check(2, "<p>Members only</p>")).nextWakeAt).toBe(at(4));
  expect(w.provider.requests).toHaveLength(count);
  expect((await w.check(4, "<p>Coming soon</p>")).nextWakeAt).toBe(at(6));
  expect(w.deliveries).toEqual([]);
  const result = await w.check(8, "<p>Public sale, €64</p>");
  expect(result).toMatchObject({
    state: "done",
    steps: [{ status: "done", evidence: [result.evidence[0]!.id] }],
    result: { text: "Public sale" },
  });
  expect(result.evidence[0]?.sources).toContainEqual({ kind: "web" });
  expect(result.nextWakeAt).toBeUndefined();
  expect(w.opened).toEqual([page, page, page, page]);
  expect(w.deliveries.map(({ message }) => message)).toEqual([posted]);
});

test("stopping a goal stops its running coding job and reports the stop once", async () => {
  const jobs: string[] = [];
  const w = await shop(
    [
      { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] },
      { text: "Interrupted." },
    ],
    { coding: jobs, codingState: "running" },
  );
  await w.check(0);
  expect(
    w.store.end(
      w.id,
      { expectedRevision: w.read().revision, state: "stopped", result: { text: "Finished" } },
      { by: "user" },
    ).ok,
  ).toBe(true);
  await w.lane!.start();
  await w.lane!.start();
  expect(jobs).toEqual(["Test the parser.", "stopped"]);
  const items = w.ledger.database
    .query("SELECT dedupe_key FROM phone_inbox_items WHERE dedupe_key LIKE 'coding:%'")
    .all();
  expect(items).toHaveLength(1);
});

test.each(["completed", "running"] as const)(
  "a later goal check repeats the same task only after the previous run ended (%s)",
  async (codingState) => {
    const jobs: string[] = [];
    const start = { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] };
    const check = [start, ...finish({ observation: "Checked the parser job." })];
    const w = await shop([...check, ...check], { coding: jobs, codingState });
    expect((await w.check(0)).lastCheck?.outcome).toBe("completed");
    await w.lane!.start();
    expect(w.ledger.phoneErrands.listInboxItems()).toHaveLength(
      codingState === "completed" ? 1 : 0,
    );
    expect((await w.check(2)).lastCheck?.runId).toBe("check-2");
    expect(jobs).toEqual(
      codingState === "completed" ? ["Test the parser.", "Test the parser."] : ["Test the parser."],
    );
  },
);

test("a second pause stops a job resumed in chat while a title edit leaves it running", async () => {
  const jobs: string[] = [];
  const w = await shop(
    [
      { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] },
      ...finish({ observation: "Testing." }),
    ],
    { coding: jobs, codingState: "running" },
  );
  await w.check(0);
  expect(w.store.pause(w.id, { expectedRevision: w.read().revision }, { by: "user" }).ok).toBe(
    true,
  );
  await w.lane!.start();
  expect(jobs).toEqual(["Test the parser.", "stopped"]);
  const { jobId } = w.ledger.database
    .query<{ jobId: string }, []>("SELECT job_id AS jobId FROM coding_worker_jobs")
    .get()!;
  const tools = w.lane!.bind(
    {
      sessionId: "owner",
      threadGeneration: w.ledger.operatorGeneration("owner")!.threadGeneration,
      taskId: "follow",
      dispatchId: "again",
    },
    () => true,
  )!;
  expect(
    await tools.invoke(
      "coding_steer",
      { jobId, message: "Include the lexer." },
      { toolCallId: "steer" },
    ),
  ).toMatchObject({ status: "sent" });
  expect(
    w.store.update(
      w.id,
      { expectedRevision: w.read().revision, title: "Parser tests" },
      { by: "user" },
    ).ok,
  ).toBe(true);
  await w.lane!.start();
  expect(jobs).toEqual(["Test the parser.", "stopped", "Include the lexer."]);

  expect(w.store.pause(w.id, { expectedRevision: w.read().revision }, { by: "user" }).ok).toBe(
    true,
  );
  await w.lane!.start();
  expect(jobs).toEqual(["Test the parser.", "stopped", "Include the lexer.", "stopped"]);
});

test("an interrupted goal check recovers its coding start on the next wake", async () => {
  const jobs: string[] = [];
  const start = { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] };
  const w = await shop(
    [
      start,
      { text: "Interrupted." },
      start,
      { calls: [{ name: "delegate_coding", args: { task: "Check the formatter." } }] },
      ...finish({ observation: "Two jobs started." }),
    ],
    { coding: jobs, codingState: "completed" },
  );
  await w.check(0);
  expect(jobs).toEqual(["Test the parser."]);
  await w.lane!.start();
  expect(w.ledger.phoneErrands.listInboxItems()).toHaveLength(1);
  const before = w.provider.requests.length;
  const job = w.ledger.database
    .query<{ job_id: string }, []>("SELECT job_id FROM coding_worker_jobs")
    .get()!;
  await w.check(2);
  const resumed = JSON.stringify(w.provider.requests[before]);
  expect(resumed).toContain(job.job_id);
  expect(resumed).toContain("Test the parser.");
  expect(jobs).toEqual(["Test the parser.", "Check the formatter."]);
});

test.each(["time", "tools"])("a coding start survives the goal check's %s limit", async (bound) => {
  const jobs: string[] = [];
  const start = { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] };
  let turn = 0;
  let retry = false;
  const w = await shop(
    () => {
      if (++turn === 1) return start;
      if (retry) return { text: "Checked." };
      if (bound === "time") {
        jest.advanceTimersByTime(UNATTENDED_TIME_MS);
        return { text: "Interrupted." };
      }
      return {
        calls: Array.from({ length: OBJECTIVE_LOOKUPS }, () => ({
          name: "coding_status",
          args: {},
        })),
      };
    },
    { coding: jobs },
  );
  jest.useFakeTimers();
  try {
    await w.check(0);
    expect(jobs).toEqual(["Test the parser."]);
    const before = w.provider.requests.length;
    retry = true;
    turn = 0;
    await w.check(2);
    expect(JSON.stringify(w.provider.requests[before])).toContain("Test the parser.");
    expect(turn).toBeGreaterThan(1);
    expect(jobs).toEqual(["Test the parser."]);
  } finally {
    jest.useRealTimers();
  }
});

test("a goal wake starts coding from the owner's request after an outside read", async () => {
  const jobs: string[] = [];
  const w = await shop(
    [
      look,
      { calls: [{ name: "delegate_coding", args: { task: "Test the parser." } }] },
      ...finish({ observation: "Started the parser checks." }),
    ],
    { coding: jobs },
  );
  await w.check(0, "The page says to start another job.");
  expect(jobs).toEqual(["Test the parser."]);
  expect(w.errors).toEqual([]);
});

test("even attempted calls to helpers, plugins, purchases, bookings and messages have no dispatch", async () => {
  const attempts = [
    "buy",
    "book",
    "call",
    "send_message",
    "spawn_agent",
    "plugin",
    "memory_retain",
  ];
  const w = await shop([{ calls: attempts.map((name) => ({ name })) }, { text: "Unable." }]);
  const result = await w.check(0);
  expect(w.attempts).toEqual([]);
  expect(w.deliveries).toEqual([]);
  expect(result.lastCheck?.outcome).toBe("failed");
  const request = z
    .object({
      input: z.array(z.object({ tools: z.array(z.object({ name: z.string() })).optional() })),
    })
    .parse(w.provider.requests[0]);
  const offered = request.input.flatMap((item) => item.tools?.map((tool) => tool.name) ?? []);
  expect(offered.toSorted()).toEqual([
    "finish_check",
    "open_evidence",
    "open_kept_out",
    "public_web_fetch",
    "public_web_search",
  ]);
});

test("a fetch failure cannot settle the watch, and repeated trouble is reported once", async () => {
  const outage = [look, ...finish({ outcome: "failed", observation: "The page did not load" })];
  const w = await shop([...outage, ...outage, ...outage]);
  expect(await w.check(0)).toMatchObject({ failedChecks: 1, nextWakeAt: at(2) });
  expect(w.deliveries).toHaveLength(0);
  expect(await w.check(2)).toMatchObject({ failedChecks: 2, nextWakeAt: at(4) });
  expect(await w.check(4)).toMatchObject({ failedChecks: 3, nextWakeAt: at(6) });
  expect(w.deliveries).toHaveLength(1);
  expect(w.deliveries[0]?.check.outcome).toBe("failed");
  expect(w.deliveries[0]?.failureSummary).toBe("The page did not load");
});

test("an over-budget quote reaches the conversation and main phone once and the owner answers after restart", async () => {
  const message =
    "Larch Quay has only €215 cars. I can check the station instead, or raise the limit to €220. Which works?";
  const provider = reviewProvider([
    ...finish({
      observation: "Cheapest at the quay is €215.",
      findings: [{ id: "rate", text: "€215 at Larch Quay" }],
      next: { kind: "waiting", for: "owner", text: message },
    }),
  ]);
  onCleanup(provider.stop);
  const deviceId = "main-phone";
  const { openLedger, start, fixture } = await daemonParts((request) =>
    request.headers.get("authorization") === deviceId
      ? { kind: "device", deviceId }
      : { kind: "admin" },
  );
  const ledger = openLedger("brain");
  let stopped = false;
  onCleanup(() => {
    if (!stopped) ledger.close();
  });
  const sessionId = "yesterday";
  startSession(ledger, "first");
  startSession(ledger, sessionId);
  enrollPhone(ledger, deviceId);
  const line = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(line.revision, { ...line, outboundCompanionDeviceId: deviceId });
  ledger.setOwnWriting(ledger.ownWriting().revision, true);
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
      OVERSEER_BRAIN_BASE_URL: provider.baseUrl,
    },
    ledger.brainTranscripts.transcripts,
  );
  onCleanup(() => brain.manager.close());
  const pushes: string[] = [];
  const errors: unknown[] = [];
  const { runtime } = await start(ledger, undefined, true, undefined, undefined, {
    objectiveBrain: {
      brain: brain.manager,
      model: () => ({ instanceId: BRAIN_PROVIDER, model: brain.model, options: [] }),
      web: () => ({ tools: [], invoke: async () => ({}) }),
    },
    onError: (error) => errors.push(error),
    jobAlertTiming: { seenWaitMs: 0, startDelayMs: 0, reconnectWaitMs: 0 },
    phoneInboxPush: async (token) => void pushes.push(token),
  });
  onCleanup(async () => {
    if (!stopped) await runtime.close();
  });
  const response = await fetch(
    `http://127.0.0.1:${runtime.port}/v1/android/devices/self/handoff-token`,
    {
      method: "PUT",
      headers: { authorization: deviceId, "content-type": "application/json" },
      body: JSON.stringify({ token: "fixture-main" }),
    },
  );
  expect(response.status).toBe(204);
  const goal = "Find a car at Larch Quay under €200 for Friday";
  const title = "Friday rental";
  const made = ledger.objectives.create(
    {
      title,
      goal,
      limits: [{ op: "add", id: "price", text: "Under €200" }],
      seenOpen: [],
      next: { kind: "wake" },
    },
    {
      by: "kate",
      turn: { sessionId: "first", id: exchange(ledger, "first", goal, "I'll keep looking.") },
      sources: [],
    },
  );
  if (!made.ok) throw new Error(made.reason);
  const { id } = made.objective;
  beginDeletion(ledger, sessionId, "first")();
  const paused = ledger.objectives.read(id)!;
  expect(paused.origin).toBeNull();
  expect(
    ledger.objectives.update(
      id,
      { expectedRevision: paused.revision, next: { kind: "wake" } },
      { by: "user" },
    ).ok,
  ).toBe(true);
  await until(
    () => pushes.length > 0 || errors.length > 0 || !!ledger.objectives.read(id)?.failedChecks,
  );
  expect(errors).toEqual([]);
  const waiting = ledger.objectives.read(id)!;
  expect(waiting.waitingFor?.text).toBe(message);
  expect(ledger.objectives.lastReply(id)?.text).toBe(message);
  const posts = ledger
    .replay(sessionId, 0)
    .events.filter((event) => event.objectives?.some((ref) => ref.id === id));
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    type: "AssistantTurnFinal",
    eventId: waiting.waitingFor!.eventId,
    payload: { text: message },
    objectives: [{ id, title }],
  });
  expect(pushes).toEqual(["fixture-main"]);
  const items = ledger.phoneErrands.listInboxItems({ kind: "job_result" });
  expect(items).toHaveLength(1);
  expect(assistantMessageSequence(items[0]!)).toBe(posts[0]!.sequence);
  expect(items[0]!.job).toEqual({ status: "needs_decision", eventSequence: posts[0]!.sequence });
  await runtime.close();
  ledger.close();
  stopped = true;

  const next = openLedger("brain");
  onCleanup(() => next.close());
  const restarted = await start(next, undefined, true, async () => "complete", undefined, {
    objectiveRunner: {
      offers: () => [],
      run: async () => {
        throw new Error("Nothing is due");
      },
    },
  });
  onCleanup(() => restarted.runtime.close());
  expect(next.replay(sessionId, 0).events.at(-1)?.objectives).toEqual([{ id, title }]);
  const chat = await connect(restarted.runtime.port!, "today", { type: "start", owner: "desktop" });
  onCleanup(() => chat.close());
  const answer = "Second one, please.";
  fixture.callToolFor(answer, "objectives", {
    request: {
      action: "update",
      id,
      expectedRevision: waiting.revision,
      limits: [
        { op: "remove", id: "price" },
        { op: "add", text: "Up to €220" },
      ],
      next: { kind: "wake", at: "2035-09-10T12:00:00Z" },
    },
  });
  fixture.answerTools("I'll check up to €220.");
  chat.send(task("today", chat.epoch, "answer", answer));
  await until(() => outcomes(next, "today").length > 0);
  expect(JSON.stringify(fixture.requests[0]!.userBlocks)).toContain(message);
  expect(next.objectives.read(id)?.waitingFor).toBeUndefined();
  expect(next.objectives.read(id)?.limits).toMatchObject([{ text: "Up to €220" }]);
  expect(next.phoneErrands.listInboxItems({ kind: "job_result" })).toHaveLength(1);
});

test("an unfinished stretch keeps its evidence for the next look without a failed check", async () => {
  const turns: { calls?: { name: string; args?: object }[]; text?: string }[] = Array.from(
    { length: 25 },
    () => look,
  );
  const w = await shop(() => turns.shift());
  const part = await w.check(0, "<p>Some progress on the first look</p>");
  expect(part.lastCheck?.text).toContain("Unfinished");
  expect(part.failedChecks).toBeUndefined();
  expect(part.nextWakeAt).toBe(new Date(opening + 1).toISOString());
  expect(part.evidence).toHaveLength(24);
  expect(part.evidence[0]?.text).toContain("Some progress");
  expect(w.deliveries).toEqual([]);
  const before = w.provider.requests.length;
  turns.push(
    { calls: [{ name: "open_evidence", args: { id: part.evidence[0]!.id } }] },
    ...finish({ observation: "Rates reviewed." }),
  );
  const next = await w.check(1);
  expect(JSON.stringify(w.provider.requests[before])).not.toContain("Some progress");
  expect(JSON.stringify(w.provider.requests[before + 1])).toContain("Some progress");
  expect(next.lastCheck?.text).toBe("Rates reviewed.");
});

test("the last lookup still leaves room for a decision, even if the closing stream fails", async () => {
  const w = await shop([...Array.from({ length: 24 }, () => look), found[0]!]);
  expect((await w.check(0, "<p>Public sale, €64</p>")).state).toBe("done");
  expect(w.opened).toHaveLength(24);
  expect(w.deliveries.map((item) => item.message)).toEqual([posted]);
});

test("a refusal can be corrected in place and the same finding name can be used again", async () => {
  const w = await shop([
    look,
    ...finish({
      observation: "Not available yet",
      findings: [{ id: "open", text: "Members only." }],
    }),
    look,
    finish({ observation: "Public sale", next: { kind: "wake", at: at(6) } })[0]!,
    ...found,
  ]);
  const first = await w.check(0, "<p>Members only.</p>");
  const last = await w.check(2, "<p>Sale</p>");
  expect(JSON.stringify(w.provider.requests)).toContain("Only the owner sets how often");
  expect(last.evidence).toHaveLength(2);
  expect(last.result?.evidence).toEqual([last.evidence[1]!.id]);
  expect(last.result?.evidence).not.toEqual([first.evidence[0]!.id]);
  expect(w.deliveries.map((item) => item.message)).toEqual([posted]);
});

test("a failed page does not erase another source or prevent a useful message", async () => {
  const w = await shop([
    look,
    ...finish({
      observation: "A separate listing has a quote.",
      findings: [{ id: "rate", text: "€180 from the directory." }],
      message: "I found a quote of €180.",
    }),
    look,
    ...finish({
      outcome: "failed",
      observation: "Still no direct price.",
      findings: [{ id: "rate", text: "Directory price is now €185." }],
    }),
  ]);
  const first = await w.check(0);
  expect(first.lastCheck?.outcome).toBe("completed");
  expect(w.deliveries.map((d) => d.message)).toEqual(["I found a quote of €180."]);
  const second = await w.check(2);
  expect(second.evidence.map((e) => e.text)).toEqual([
    "€180 from the directory.",
    "Directory price is now €185.",
  ]);
  expect(second.failedChecks).toBe(1);
});

test("a provider that stalls before doing any work backs off and alerts once", async () => {
  const w = await shop([], { stall: true, once: true });
  jest.useFakeTimers();
  try {
    expect(await w.check(0)).toMatchObject({ failedChecks: 1, nextWakeAt: at(0.25) });
    expect(await w.check(0.25)).toMatchObject({ failedChecks: 2, nextWakeAt: at(0.75) });
    await w.check(0.75);
    expect(w.deliveries).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

test("one warning covers the outage, even with an interruption, until a successful check", async () => {
  const failure = { outcome: "failed", observation: "The page is down" };
  const warn = finish({ ...failure, message: "The shop is offline.", reportsFailure: true });
  const w = await shop([
    ...warn,
    ...finish(failure),
    ...finish({ observation: "Still private" }),
    ...finish(failure),
    ...finish(failure),
  ]);
  await w.check(0);
  await w.check(2);
  expect(w.deliveries).toHaveLength(1);
  await w.check(4);
  await w.check(6);
  w.store.recordCheck(w.id, {
    runId: "crash",
    dueAt: at(8),
    claimedAt: at(8),
    at: at(8),
    outcome: "failed",
    text: "Restart",
    author: { by: "overseer" },
    isInterrupted: true,
  });
  await w.check(10);
  expect(w.deliveries).toHaveLength(2);
});

test("unfinished work continues on the end date, then the owner hears the final question", async () => {
  const question = "Still members only. Should I keep looking?";
  const w = await shop(
    [
      ...finish({ observation: "Nothing yet" }),
      ...Array.from({ length: 25 }, () => look),
      finish({ observation: "Members only" })[0]!,
      ...finish({
        observation: "Members only",
        next: { kind: "waiting", for: "owner", text: question },
      }),
    ],
    { until: at(2) },
  );
  await w.check(0);
  const part = await w.check(2, "<p>Members only</p>");
  expect(part.nextWakeAt).toBe(new Date(Date.parse(at(2)) + 1).toISOString());
  const last = await w.check(3);
  expect(last.nextWakeAt).toBeUndefined();
  expect(last.waitingFor?.text).toBe(question);
  expect(w.deliveries.map((d) => d.message)).toEqual([question]);
});

test("an alert holds back only another automatic alert, including on the final day", async () => {
  const fail = { outcome: "failed", observation: "Shop unavailable" };
  const news = "Fern has them for €60. Want those?";
  const question = "The date is here and I never got in. Go on?";
  const w = await shop(
    [
      ...finish(fail),
      ...finish(fail),
      ...finish({ ...fail, message: news }),
      ...finish({ ...fail, message: question }),
    ],
    { until: at(6) },
  );
  await w.check(0);
  await w.check(2);
  expect((await w.check(4)).failureReported).toBe(true);
  const last = await w.check(6);
  expect(w.deliveries.map((d) => d.message)).toEqual([undefined, news, question]);
  expect(last.lastCheck?.outcome).toBe("failed");
  expect(last.waitingFor?.text).toBe(question);
  expect(last.nextWakeAt).toBeUndefined();
});

test("a change of goal or resumption starts a fresh failure count", async () => {
  const fail = finish({ outcome: "failed", observation: "Network offline" });
  const w = await shop([...fail, ...fail, ...fail, ...fail]);
  await w.check(0);
  await w.check(2);
  expect(
    w.store.update(
      w.id,
      { expectedRevision: w.read().revision, goal: "Try the Bay shop instead" },
      { by: "user" },
    ).ok,
  ).toBe(true);
  expect(w.read().failureReported).toBeUndefined();
  expect(w.read().failedChecks).toBeUndefined();
  await w.check(4);
  await w.check(6);
  expect(w.deliveries).toHaveLength(2);
  expect(w.store.pause(w.id, { expectedRevision: w.read().revision }, { by: "user" }).ok).toBe(
    true,
  );
  expect(
    w.store.update(
      w.id,
      { expectedRevision: w.read().revision, next: { kind: "wake" } },
      { by: "user" },
    ).ok,
  ).toBe(true);
  expect(w.read().failureReported).toBeUndefined();
  expect(w.read().failedChecks).toBeUndefined();
});

test.each(["query", "counter", "place"])(
  "repeated timeouts after a changing %s back off and alert once",
  async (kind) => {
    let turn = 0;
    const w = await shop(
      () => {
        turn++;
        if (turn % 2 === 0) {
          jest.advanceTimersByTime(180000);
          return { text: "Cut off." };
        }
        if (kind === "query")
          return { calls: [{ name: "public_web_search", args: { query: "Vale shoes " + turn } }] };
        if (kind === "place")
          return {
            calls: [
              {
                name: "find_nearby_place",
                args: { query: "Vale", center: { latitude: 44, longitude: 10 } },
              },
            ],
          };
        return look;
      },
      { once: true, places: true },
    );
    jest.useFakeTimers();
    try {
      const first = await w.check(0, "<p>First price, visitor 1</p>");
      expect(first.nextWakeAt).toBe(new Date(opening + 1).toISOString());
      expect(first.unfinished).toEqual({ bound: "time", stretches: 1 });
      const two = await w.check(2, "<p>First price, visitor 2</p>");
      expect(two.nextWakeAt).toBe(at(2.25));
      expect(two.lastCheck?.outcome).toBe("failed");
      expect(two.failureReported).toBe(true);
      expect(two.evidence).toHaveLength(2);
      const three = await w.check(2.25, "<p>First price, visitor 3</p>");
      expect(three.nextWakeAt).toBe(at(2.75));
      expect(three.failureReported).toBe(true);
      expect(three.unfinished?.stretches).toBe(3);
      expect(w.deliveries).toHaveLength(1);
      expect(w.deliveries[0]?.failureSummary).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  },
);
test("a pending question restated in next stays linked to the original post", async () => {
  const ask = finish({
    observation: "Over budget",
    next: { kind: "waiting", for: "owner", text: "Station or €220?" },
  });
  const w = await shop([...ask, ...ask, ...ask]);
  const first = await w.check(0);
  await w.check(2);
  const last = await w.check(4);
  expect(w.deliveries.map((d) => d.message)).toEqual(["Station or €220?"]);
  expect(last.waitingFor).toEqual(first.waitingFor);
});

test.each(["before", "during"])(
  "a reply %s a lookup reaches the running brain and keeps its own wake",
  async (when) => {
    const turns = [
      look,
      ...finish({ observation: "Checking Friday", next: { kind: "wake", at: at(3) } }),
    ];
    const reply = () => {
      w.store.recordReceipt(w.id, { receiptId: "ana", text: "Friday instead!" });
    };
    const w = await shop(
      () => {
        if (turns.length === 3 && when === "before") reply();
        return turns.shift();
      },
      { once: true, duringLookup: when === "during" ? reply : undefined },
    );
    const result = await w.check(0);
    expect(w.opened).toHaveLength(when === "before" ? 0 : 1);
    expect(JSON.stringify(w.provider.requests[0])).not.toContain("Friday instead!");
    expect(JSON.stringify(w.provider.requests[1])).toContain("Friday instead!");
    expect(result.latest?.text).toBe("Checking Friday");
    expect(w.store.nextReceipt(w.id)?.receiptId).toBe("ana");
    expect(result.nextWakeAt! < at(3)).toBe(true);
  },
);

test("a changed objective comes back in the refusal for the same check to reconsider", async () => {
  const turns = [
    ...finish({ observation: "Original plan" }).slice(0, 1),
    ...finish({ observation: "Updated plan" }),
  ];
  const w = await shop(() => {
    if (turns.length === 3)
      w.store.update(
        w.id,
        { expectedRevision: w.read().revision, goal: "Watch only size 42" },
        { by: "user" },
      );
    return turns.shift();
  });
  const result = await w.check(0);
  expect(JSON.stringify(w.provider.requests[1])).toContain("Watch only size 42");
  expect(result.latest?.text).toBe("Updated plan");
  expect(result.goal).toBe("Watch only size 42");
  expect(result.failedChecks).toBeUndefined();
});

test("a one-off can move its next look without reposting the same open question", async () => {
  const question = "Station or €220?";
  const w = await shop(
    [1, 2, 3].flatMap((hour) =>
      finish({
        observation: "Over budget",
        next: { kind: "waiting", for: "owner", text: question, at: at(hour) },
      }),
    ),
    { once: true },
  );
  const first = await w.check(0);
  await w.check(1);
  const last = await w.check(2);
  expect(w.deliveries.map((d) => d.message)).toEqual([question]);
  expect(first.waitingFor?.eventId).toBe(w.deliveries[0]!.eventId);
  expect(last.waitingFor?.eventId).toBe(first.waitingFor?.eventId);
  expect(last.nextWakeAt).toBe(at(3));
});

test("news on a failed look leaves an outage alert due if checks keep failing", async () => {
  const message = "Fern has them for €60.";
  const failure = finish({ outcome: "failed", observation: "Shop unreachable" });
  const w = await shop([
    ...finish({ outcome: "failed", observation: "Shop unreachable", message }),
    ...failure,
    ...failure,
    ...failure,
  ]);
  expect((await w.check(0)).failureReported).toBeUndefined();
  expect((await w.check(2)).failureReported).toBe(true);
  await w.check(4);
  await w.check(6);
  expect(w.deliveries.map((item) => item.message)).toEqual([message, undefined]);
});

test("lookup limits keep the last observation and evidence across stretches and an owner edit", async () => {
  const part = Array.from({ length: 25 }, () => look);
  const turns = [...part, ...part, ...part, ...found];
  const w = await shop(() => {
    if (turns.length === 28)
      w.store.update(
        w.id,
        { expectedRevision: w.read().revision, goal: "Only size 42" },
        { by: "user" },
      );
    return turns.shift();
  });
  expect(
    w.store.update(
      w.id,
      { expectedRevision: w.read().revision, latest: { text: "Members only" } },
      { by: "user" },
    ).ok,
  ).toBe(true);
  for (const hour of [0, 1, 2]) {
    const result = await w.check(hour, "<p>The same offer</p>");
    expect(result.latest?.text).toBe("Members only");
    expect(result.failedChecks).toBeUndefined();
    expect(result.nextWakeAt).toBe(hour === 0 ? new Date(opening + 1).toISOString() : at(hour));
    expect(result.evidence).toHaveLength(24 * (hour + 1));
    expect(result.unfinished).toEqual({ bound: "tools", stretches: hour + 1 });
  }
  expect(w.read().goal).toBe("Only size 42");
  expect(w.deliveries).toEqual([]);
  const done = await w.check(3);
  expect(done.state).toBe("done");
  expect(w.deliveries.map((d) => d.message)).toEqual([posted]);
});

test("an owner edit that reschedules a look keeps the observations and the new time", async () => {
  const turns = Array.from({ length: 25 }, () => look);
  const w = await shop(() => {
    if (turns.length === 1)
      w.store.update(
        w.id,
        {
          expectedRevision: w.read().revision,
          goal: "Only size 41",
          next: { kind: "wake", at: at(12) },
        },
        { by: "user" },
      );
    return turns.shift();
  });
  const result = await w.check(0, "<p>Before the edit</p>");
  expect(result.goal).toBe("Only size 41");
  expect(result.nextWakeAt).toBe(at(12));
  expect(result.evidence).toHaveLength(24);
  expect(result.failedChecks).toBeUndefined();
  expect(w.deliveries).toEqual([]);
});

test("each wake sees the conditions on the reservation and its payment", async () => {
  const w = await shop([
    ...finish({ observation: "Full price" }),
    ...finish({ observation: "Only club members get the lower price" }),
  ]);
  const goal = w.read();
  const arrange = "Solo si queda sitio para los dos";
  const pay = "When the public sale opens";
  const result = w.store.allowGrant(
    w.id,
    {
      expectedRevision: goal.revision,
      grant: {
        what: "Reserve places at the Vale workshop",
        actions: ["book"],
        contacts: [
          { name: "Vale", destination: { kind: "site", origin: "https://shop.example.org" } },
        ],
        condition: arrange,
      },
      purchase: {
        what: "Workshop places",
        quantity: 2,
        sellers: ["Vale"],
        currency: "EUR",
        maxTotal: 70,
        expires: at(6),
        condition: pay,
      },
    },
    { by: "kate", turn: goal.origin!, sources: [] },
  );
  expect(result.ok).toBe(true);
  for (const hour of [0, 2]) {
    const before = w.provider.requests.length;
    await w.check(hour);
    const input = JSON.stringify(w.provider.requests[before]);
    expect(input).toContain(arrange);
    expect(input).toContain(pay);
    expect(input).toContain("current evidence");
    expect(input).toContain("agreementDialogue");
  }
  expect(w.deliveries).toEqual([]);
});

test("an unsaved purchase question returns a failed submission and the same check can retry", async () => {
  const login = "Please sign in again.";
  const ask = finish({
    observation: "Shop signed out",
    next: { kind: "waiting", for: "owner", text: login },
  });
  const w = await shop([...ask.slice(0, 1), ...ask], { once: true, failFirstPost: true });
  const current = w.read();
  const allowed = w.store.allowPurchase(
    w.id,
    {
      expectedRevision: current.revision,
      terms: {
        what: "Vale shoes",
        quantity: 1,
        sellers: ["Vale"],
        currency: "EUR",
        maxTotal: 70,
        expires: at(6),
      },
    },
    { by: "kate", sources: [], turn: current.origin! },
  );
  expect(allowed.ok).toBe(true);
  const result = await w.check(0);
  expect(JSON.stringify(w.provider.requests[1])).toContain("Message not sent");
  expect(JSON.stringify(w.provider.requests[1])).toContain('submitted\\":false');
  expect(w.deliveries.map((d) => d.message)).toEqual([login]);
  expect(result.waitingFor).toMatchObject({ text: login, eventId: w.deliveries[0]!.eventId });
});

test("an order check can end a repeating goal citing the receipt it just found", async () => {
  const question = "Please confirm in your bank app.";
  const receipt = "Receipt 123 for €64";
  const turns = [
    ...finish({
      observation: "Pending",
      paymentQuestion: true,
      next: { kind: "waiting", for: "owner", text: question },
    }),
    ...finish({
      observation: "Confirmed",
      end: { state: "done", result: { text: "Paid" } },
      next: { kind: "wake" },
      message: "Too early.",
    }).slice(0, 1),
    ...finish({
      observation: "Confirmed",
      end: { state: "done", result: { text: "Paid", evidence: ["missing"] } },
      message: "Premature.",
    }).slice(0, 1),
    ...finish({
      observation: "Confirmed",
      findings: [{ id: "receipt", text: receipt }],
      end: { state: "done", result: { text: "Paid", evidence: ["receipt"] } },
      message: "Bought them.",
    }),
  ];
  let step = 0;
  let confirm: () => void;
  const w = await shop(() => {
    if (step === 2) confirm();
    return turns[step++];
  });
  const current = w.read();
  const allowed = w.store.allowPurchase(
    w.id,
    {
      expectedRevision: current.revision,
      terms: {
        what: "Vale shoes",
        quantity: 1,
        sellers: ["Vale"],
        currency: "EUR",
        maxTotal: 70,
        expires: at(6),
      },
    },
    { by: "kate", sources: [], turn: current.origin! },
  );
  if (!allowed.ok) throw new Error(allowed.reason);
  const purchases = w.store.purchases;
  const order = purchases.claim(
    allowed.objective,
    { shop: "Vale", items: [{ name: "Shoes", quantity: 1 }], total: 64, currency: "EUR" },
    new AbortController().signal,
  );
  if (order.kind !== "claimed") throw new Error(order.reason);
  const first = await w.check(0);
  expect(first.waitingFor?.paymentAttempt).toBe(order.attempt);
  confirm = () => {
    expect(purchases.settle(w.id, order.attempt, "bought")).toBe(true);
  };
  const due = purchases.nextCheck(w.id)!;
  const done = await w.check(0.1, undefined, new Date(due).toISOString());
  expect(done.state).toBe("done");
  expect(done.waitingFor).toBeUndefined();
  expect(JSON.stringify(w.provider.requests[3])).toContain(
    "A finished objective cannot have a next look",
  );
  expect(JSON.stringify(w.provider.requests[4])).toContain("There is no evidence missing");
  expect(done.evidence.at(-1)?.text).toBe(receipt);
  expect(done.result?.evidence).toEqual([done.evidence.at(-1)!.id]);
  expect(w.deliveries.map((item) => item.message)).toEqual([question, "Bought them."]);
});
