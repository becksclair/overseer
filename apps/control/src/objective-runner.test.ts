import { expect, test } from "bun:test";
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
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { objectiveLookups } from "./objective-lookups.ts";
import { brainObjectiveRunner } from "./objective-runner.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { ObjectiveWakes, type ObjectiveDelivery } from "./objective-wakes.ts";
import { brainFromEnvironment } from "./operator-drivers.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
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

async function shop(turns: Parameters<typeof reviewProvider>[0]) {
  const provider = reviewProvider(turns);
  onCleanup(provider.stop);
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  startSession(ledger, "owner");
  let time = opening;
  const store = new ObjectiveStore(ledger.database, { now: () => new Date(time) });
  const request = `Check ${page} for a public sale on Vale shoes every two hours. Tell me when it's on.`;
  const created = store.create(
    {
      title: "Vale shoes",
      goal: request,
      next: { kind: "wake" },
      every: { minutes: 120 },
      seenOpen: [],
      steps: [{ op: "add", id: "watch", text: "Check the public price" }],
    },
    {
      by: "kate",
      sources: [],
      turn: {
        sessionId: "owner",
        id: exchange(ledger, "owner", request, "I'll keep an eye on them."),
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
  const offers = objectiveLookups({
    web: (addresses) => {
      const web = createPublicWebVerifyBinding({
        addresses,
        ownerResearch: true,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input) => {
          opened.push(String(input));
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
  const runner = brainObjectiveRunner({
    brain: brain.manager,
    model: { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
    now: () => time,
    offers,
    rules: () => "Use metric units.",
    deliver: (delivery) => {
      expect(ledger.database.inTransaction).toBe(true);
      return () => deliveries.push(delivery);
    },
  });
  const errors: unknown[] = [];
  const wakes = new ObjectiveWakes(ledger.database, store, runner, {
    owner: currentOwner(),
    onArmed: () => {},
    now: () => time,
    onError: (error) => errors.push(error),
  });
  wakes.start();
  onCleanup(() => wakes.stop());
  const read = () => store.read(id)!;
  return {
    id,
    store,
    provider,
    attempts,
    deliveries,
    opened,
    read,
    errors,
    async check(hour: number, content?: string) {
      time = Date.parse(at(hour));
      html = content;
      const dueAt = read().nextWakeAt!;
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
      expect(errors).toEqual([]);
      return read();
    },
  };
}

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
    steps: [{ status: "done", evidence: ["open"] }],
    result: { text: "Public sale" },
  });
  expect(result.evidence[0]?.sources).toContainEqual({ kind: "web" });
  expect(result.nextWakeAt).toBeUndefined();
  expect(w.opened).toEqual([page, page, page, page]);
  expect(w.deliveries.map(({ message }) => message)).toEqual([posted]);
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
    "open_kept_out",
    "public_web_fetch",
    "public_web_search",
  ]);
});

test("a fetch failure cannot settle the watch, and repeated trouble is reported once", async () => {
  const outage = [look, ...finish({ outcome: "failed", observation: "The page did not load" })];
  const w = await shop([look, ...found, ...outage, ...outage]);
  expect(await w.check(0)).toMatchObject({ failedChecks: 1, nextWakeAt: at(2) });
  expect(w.deliveries).toHaveLength(0);
  expect(await w.check(2)).toMatchObject({ failedChecks: 2, nextWakeAt: at(4) });
  expect(await w.check(4)).toMatchObject({ failedChecks: 3, nextWakeAt: at(6) });
  expect(w.deliveries).toHaveLength(1);
  expect(w.deliveries[0]?.check.outcome).toBe("failed");
});

test("an over-budget quote reaches the conversation and main phone once and the owner answers after restart", async () => {
  const message =
    "Larch Quay has only €215 cars. I can check the station instead, or raise the limit to €220. Which works?";
  const provider = reviewProvider([
    ...finish({
      observation: "Cheapest at the quay is €215.",
      findings: [{ id: "rate", text: "€215 at Larch Quay" }],
      next: { kind: "waiting", for: "owner", text: "Station or higher limit?" },
      message,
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
      model: { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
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
      turn: { sessionId, id: exchange(ledger, sessionId, goal, "I'll keep looking.") },
      sources: [],
    },
  );
  if (!made.ok) throw new Error(made.reason);
  const { id } = made.objective;
  await until(
    () => pushes.length > 0 || errors.length > 0 || !!ledger.objectives.read(id)?.failedChecks,
  );
  expect(errors).toEqual([]);
  const waiting = ledger.objectives.read(id)!;
  expect(waiting.waitingFor?.text).toBe(message);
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
  expect(items[0]!.job).toBeUndefined();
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
