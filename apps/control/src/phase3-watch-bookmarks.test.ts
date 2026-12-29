import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { createControlService } from "./service.ts";
import { conversation } from "./spoken-conversation-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function mkOperator(threadId: string): OperatorContract {
  return {
    target: {
      projectId: "proj-1",
      threadId,
      model: { instanceId: "inst-1", model: "gpt-5", options: [] },
    },
    dispatch: async (action) => ({ kind: "accepted", commandId: action.commandId }),
    reconcile: async (commandId) => ({ kind: "accepted", commandId }),
    events: async () => ({
      [Symbol.asyncIterator]: () => ({ next: async () => new Promise(() => {}) }),
    }),
  };
}

function createFakeOperators(): OperatorManagerContract {
  let seq = 0;
  return {
    create: async () => mkOperator(`thread-${++seq}`),
    bind: async (target) => mkOperator(target.threadId),
    discard: async () => {},
    settleWhenIdle: () => {},
    deleteTarget: async (target) => ({ kind: "verified-absent", target }),
    catalog: async () => ({ providers: [] }),
  };
}

async function openDesktopWs(port: number, sessionId: string, clientId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: { "x-client-id": clientId },
  } as any);
  const ready = Promise.withResolvers<{ connectionEpoch: number }>();
  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId,
        provider: "openai",
        owner: "desktop",
      }),
    );
  });
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (msg.type === "session" && typeof msg.connectionEpoch === "number") {
      ready.resolve({ connectionEpoch: msg.connectionEpoch });
    }
  });
  const { connectionEpoch } = await ready.promise;
  cleanups.push(() => ws.close());
  return { ws, connectionEpoch };
}

describe("Phase 3 watch rules, idle nudges, connector fail-closed, and place bookmarks", () => {
  test("watch rules route T3 & build events to idle nudges on-call and badges off-call, while connectors fail closed without backgroundInstance", async () => {
    const nudges: Array<{ voiceSessionId: string; content?: string }> = [];
    const watches: Array<{ voiceSessionId: string; key: string; brief: string }> = [];
    const inspector: T3ReadOnlyInspector = {
      listThreads: async () => ({
        threads: [
          {
            threadId: "thr-build",
            title: "Release build",
            status: "running",
            updatedAt: "2026-11-27T10:00:00Z",
          },
        ],
      }),
      readThreadActivity: async (threadId) => ({
        thread: { threadId, title: "Release build", status: "running" },
        items: [],
      }),
      listPendingQuestions: async () => ({ requestIds: [] }),
      readPendingQuestion: async () => ({}),
    };

    const runtime = await createOperatorRuntime({
      port: 0,
      operators: createFakeOperators(),
      t3Inspector: inspector,
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "live-p3-1" }),
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
        closeCall: () => {},
        closeAll: () => {},
        noteWatch: ({ voiceSessionId, key, brief }) => {
          watches.push({ voiceSessionId, key, brief });
          return true;
        },
        enqueueIdleNudge: ({ voiceSessionId, content, onSent }) => {
          nudges.push({
            voiceSessionId,
            content: typeof content === "string" ? content : content(),
          });
          onSent?.();
          return true;
        },
      },
    });
    cleanups.push(() => runtime.close());
    const base = `http://127.0.0.1:${runtime.port}`;

    // 1. Connector event fails closed (403) because backgroundInstance is unset.
    const connectorRes = await fetch(`${base}/v1/watch-events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "connector",
        kind: "github_ci",
        title: "PR #99",
        summary: "CI passed",
      }),
    });
    expect(connectorRes.status).toBe(403);

    // 2. Add a deterministic build nudge rule.
    const ruleRes = await fetch(`${base}/v1/watch-rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Release failures",
        source: "build",
        kinds: ["failed"],
        action: "nudge",
      }),
    });
    expect(ruleRes.status).toBe(201);

    // Off-call: nudge falls back to unread badge inbox instead of being dropped silently.
    const offCallEvent = await fetch(`${base}/v1/watch-events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "build-offcall-1",
        source: "build",
        kind: "failed",
        title: "Desktop build",
        summary: "Typecheck failed in mac-snapshot.ts",
      }),
    });
    expect(offCallEvent.status).toBe(201);
    expect(nudges).toHaveLength(0);
    const rulesState = (await (await fetch(`${base}/v1/watch-rules`)).json()) as {
      rules: unknown[];
      unread: Array<{ eventId: string }>;
    };
    expect(rulesState.unread.map((u) => u.eventId)).toEqual(["build-offcall-1"]);

    // Clear unread badges.
    expect((await fetch(`${base}/v1/watch-rules/unread`, { method: "DELETE" })).status).toBe(200);

    // 3. Connect desktop session + OpenAI call -> build nudge delivers via enqueueIdleNudge!
    const { connectionEpoch } = await openDesktopWs(runtime.port!, "sess-p3", "desk-p3");
    const callRes = await fetch(`${base}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-p3",
        connectionEpoch,
        sdp: "v=0\r\n",
      }),
    });
    expect(callRes.status).toBe(200);

    const onCallEvent = await fetch(`${base}/v1/watch-events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "build-oncall-2",
        source: "build",
        kind: "failed",
        title: "Desktop build",
        summary: "Swift compile error",
      }),
    });
    expect(onCallEvent.status).toBe(201);
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.content).toContain("Swift compile error");
    const afterNudge = await fetch(`${base}/v1/watch-rules`);
    // That she was given it does not say that they heard it.
    expect(await afterNudge.json()).toMatchObject({ unread: [{ eventId: "build-oncall-2" }] });

    // 4. Default unmatched event flows silently to the call, keyed by what it is about.
    const postQuietWatch = (eventId: string, kind: string, summary: string) =>
      fetch(`${base}/v1/watch-events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          eventId,
          source: "t3",
          subjectId: "thread-9",
          kind,
          title: "Release build",
          summary,
        }),
      });
    expect((await postQuietWatch("t3-running-1", "running", "Build started")).status).toBe(201);
    expect((await postQuietWatch("t3-done-1", "completed", "Completed cleanly")).status).toBe(201);
    const replay = await postQuietWatch("t3-running-1", "running", "Build started");
    expect(await replay.json()).toEqual({ duplicate: true });
    expect(watches.map(({ key }) => key)).toEqual(["t3:thread-9", "t3:thread-9"]);
    expect(watches.at(-1)?.brief).toContain("Completed cleanly");

    // An untitled event about nothing named is keyed by its kind, not by an empty title.
    const untitled = await fetch(`${base}/v1/watch-events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "build-untitled-1",
        source: "build",
        kind: "cache_warmed",
        title: "",
        summary: "Cache warmed",
      }),
    });
    expect(untitled.status).toBe(201);
    expect(watches.at(-1)?.key).toBe("build:cache_warmed");
  });

  test("upgrades the prior ledger and shares watch state across runtime and standalone restarts", async () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-watch-api-"));
    cleanups.push(() => rmSync(root, { force: true, recursive: true }));
    const ledgerPath = join(root, "overseer.sqlite");
    const prior = new Ledger(ledgerPath);
    const defaults = prior.defaultSettings();
    const saved = prior.updateDefaultSettings(defaults.revision, defaults.settings);
    prior.database.exec(
      "DROP TABLE watch_events; DROP TABLE watch_rules; PRAGMA user_version = 34",
    );
    prior.close();

    const authorization = "Bearer watch-test-token";
    const options = {
      ledgerPath,
      port: 0,
      authenticate: (req: Request) => req.headers.get("authorization") === authorization,
    };
    const event = {
      eventId: "desktop-build-17",
      source: "build",
      subjectId: "desktop",
      kind: "failed",
      title: "Test build",
      summary: "Typecheck failed",
    };
    function request(port: number | undefined, route: string, method = "GET", body?: object) {
      if (port === undefined) throw new Error("Watch test server has no listening port");
      return fetch(`http://127.0.0.1:${port}/v1/${route}`, {
        method,
        headers: { authorization, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
    }

    const standalone = createControlService(options);
    cleanups.push(() => standalone.close());
    const ruleResponse = await request(standalone.port, "watch-rules", "POST", {
      name: "Build failures",
      source: "build",
      kinds: ["failed"],
      action: "nudge",
    });
    expect(ruleResponse.status).toBe(201);
    const { rule } = await ruleResponse.json();
    const eventResponse = await request(standalone.port, "watch-events", "POST", event);
    expect(eventResponse.status).toBe(201);
    const { event: delivered } = await eventResponse.json();
    expect(delivered).toMatchObject({ eventId: event.eventId, matchedRuleId: rule.id });
    await standalone.close();

    const runtime = await createOperatorRuntime({ ...options, operators: createFakeOperators() });
    cleanups.push(() => runtime.close());
    expect(await (await request(runtime.port, "watch-rules")).json()).toEqual({
      rules: [rule],
      unread: [delivered],
    });
    const duplicate = await request(runtime.port, "watch-events", "POST", event);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ duplicate: true });
    expect((await request(runtime.port, "watch-rules/unread", "DELETE")).status).toBe(200);
    await cleanups.pop()?.();

    const restarted = createControlService(options);
    cleanups.push(() => restarted.close());
    expect(await (await request(restarted.port, "watch-rules")).json()).toEqual({
      rules: [rule],
      unread: [],
    });
    expect(await (await request(restarted.port, "watch-events", "POST", event)).json()).toEqual({
      duplicate: true,
    });
    expect(restarted.ledger.defaultSettings()).toEqual(saved);
  });

  test("place bookmarks auto-inherit active snapshot window text metadata (never pixels) and clear on Reset", async () => {
    const runtime = await createOperatorRuntime({
      port: 0,
      operators: createFakeOperators(),
    });
    cleanups.push(() => runtime.close());
    const base = `http://127.0.0.1:${runtime.port}`;
    const { ws, connectionEpoch } = await openDesktopWs(runtime.port!, "sess-bm", "desk-bm");

    // Upload a snapshot so latest window metadata exists in SnapshotStore.
    const snapRes = await fetch(`${base}/v1/sessions/sess-bm/snapshots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-id": "desk-bm",
        "x-connection-epoch": String(connectionEpoch),
      },
      body: JSON.stringify({
        pngBase64: Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        ]).toString("base64"),
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 10, title: "runtime.ts — Zed", ownerName: "Zed", pid: 500 },
      }),
    });
    expect(snapRes.status).toBe(201);

    // Save a text-only bookmark without specifying appName/windowTitle -> inherits text metadata only.
    const saveRes = await fetch(`${base}/v1/sessions/sess-bm/bookmarks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-id": "desk-bm",
        "x-connection-epoch": String(connectionEpoch),
      },
      body: JSON.stringify({
        t3ThreadId: "thr-42",
        t3ThreadTitle: "Refactor voice routing",
        decisionSummary: "Decided to gate connector watches behind OVERSEER_BACKGROUND_INSTANCE.",
      }),
    });
    expect(saveRes.status).toBe(201);
    const saved = (await saveRes.json()) as {
      bookmark: Record<string, unknown>;
      recall: string;
    };
    expect(saved.bookmark.appName).toBe("Zed");
    expect(saved.bookmark.windowTitle).toBe("runtime.ts — Zed");
    expect("png" in saved.bookmark).toBe(false);
    expect("pngBase64" in saved.bookmark).toBe(false);
    expect(saved.recall).toContain("Zed (runtime.ts — Zed)");
    expect(saved.recall).toContain('T3 thread "Refactor voice routing"');

    // Reset session via WebSocket -> clears bookmarks for that session.
    const resetAck = Promise.withResolvers<void>();
    const onMessage = (event: MessageEvent) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (msg.type === "command" && msg.commandId === "cmd-reset-bm") resetAck.resolve();
    };
    ws.addEventListener("message", onMessage);
    ws.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId: "sess-bm",
        provider: "openai",
        connectionEpoch,
        eventId: "ev-reset-bm",
        commandId: "cmd-reset-bm",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      }),
    );
    await resetAck.promise;
    ws.removeEventListener("message", onMessage);

    const afterReset = (await (await fetch(`${base}/v1/sessions/sess-bm/bookmarks`)).json()) as {
      bookmarks: unknown[];
      latest: unknown;
      recall: unknown;
    };
    expect(afterReset.bookmarks).toEqual([]);
    expect(afterReset.latest).toBeNull();
    expect(afterReset.recall).toBeNull();
  });

  test("a malformed bookmark id on DELETE is rejected with 400", async () => {
    const runtime = await createOperatorRuntime({ port: 0, operators: createFakeOperators() });
    cleanups.push(() => runtime.close());
    const { connectionEpoch } = await openDesktopWs(runtime.port!, "sess-bad-id", "desk-bad-id");
    const res = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/sess-bad-id/bookmarks/%E0%A4%A`,
      {
        method: "DELETE",
        headers: { "x-client-id": "desk-bad-id", "x-connection-epoch": String(connectionEpoch) },
      },
    );
    expect(res.status).toBe(400);
  });
});

test("only a watched update that she told on the call is read after it", async () => {
  const talk = await conversation({
    judgeScreen: async () => "ordinary",
    judgeJob: async ({ result, said }) => ({
      told: said.some((words) => result.includes(words)),
      stands: "done",
    }),
  });
  using timers = stoppedClock();
  const { call, runtime, sent } = talk;
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    runtime.watchRules.addRule({ name: "Builds", source: "build", action: "nudge" });
    const names = ["Ada", "Ben", "Cleo", "Dina", "Emil", "Fay", "Gus", "Hana", "Ivo"];
    // No time goes by, so there is no pause in which any of them could be said.
    for (const name of names)
      await runtime.watchRules.ingest({
        eventId: name,
        source: "build",
        subjectId: name,
        kind: "failed",
        title: "Build",
        summary: `The build of ${name} failed.`,
      });
    const unread = () => runtime.watchRules.unreadBadges().map(({ eventId }) => eventId);
    expect(unread().toSorted()).toEqual(names);

    const told = (name: string) => sent.some((text) => text.includes(`The build of ${name}`));
    // She says one in each pause.
    await timers.pass(30_000);
    expect(names.filter((name) => !told(name))).toEqual(["Ada"]);
    expect(unread().toSorted()).toEqual(names);
    talk.say("output", "The build of Ben failed.", 1_000);
    await timers.pass(5_000);
    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    await timers.until(() => unread().length < names.length);
    // Ada's was pushed out by newer ones, and the others she was given and did not say.
    expect(unread().toSorted()).toEqual(names.filter((name) => name !== "Ben"));
  } finally {
    await timers.through(talk.close());
  }
});

test("a watched update that a call did not get to before the hang-up stays unread", async () => {
  const talk = await conversation({ judgeScreen: async () => "ordinary" });
  using timers = stoppedClock();
  const { call, runtime, sent } = talk;
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    runtime.watchRules.addRule({ name: "Builds", source: "build", action: "nudge" });
    await runtime.watchRules.ingest({
      eventId: "Ada",
      source: "build",
      subjectId: "Ada",
      kind: "failed",
      title: "Build",
      summary: "The build of Ada failed.",
    });
    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    await timers.pass(120_000);
    expect(sent.filter((text) => text.includes("The build of Ada"))).toEqual([]);
    expect(runtime.watchRules.unreadBadges().map(({ eventId }) => eventId)).toEqual(["Ada"]);
  } finally {
    await timers.through(talk.close());
  }
});
