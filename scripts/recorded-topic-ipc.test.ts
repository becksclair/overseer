import { expect, test } from "bun:test";
import { IdleOperatorManager, openSocket } from "../apps/control/src/live-context-test-support.ts";
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { controlAdmin } from "../apps/control/src/control-auth.ts";
import { recordedTopicIpc } from "../apps/desktop/src/recorded-topic-ipc.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";

test("only finalized recorded owner calls fork, with a child pointer back to the same conversation", async () => {
  const ledger = new Ledger(":memory:");
  const offers: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const finalized = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  const gw = new OpenAiLiveGateway({
    apiKey: "fixture",
    recordCalls: true,
    timing: { recordingPollMs: 1 },
    onFunctionCall() {},
    fetch: async (url, init) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/content")) {
        if (endpoint.includes("parent")) await finalized.promise;
        if (endpoint.includes("child_6")) await delayed.promise;
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          headers: { "content-type": "audio/wav" },
        });
      }
      offers.push(endpoint);
      requests.push(JSON.parse(String(init?.body)));
      return Response.json(
        {
          session: { id: offers.length === 1 ? "parent" : "child_" + offers.length, store: true },
          transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
        },
        { status: 201 },
      );
    },
    socketFactory: async () => ({
      on(event, cb) {
        if (event === "open") queueMicrotask(cb);
      },
      send(s) {
        sent.push(s);
      },
      close() {},
    }),
  });
  const reminders = [{ title: "PARENT_CITRUS", dueAt: "2026-12-19T17:00:00+01:00" }];
  const bearer = { Authorization: "Bearer fixture" };
  const wsHeaders = { ...bearer, "X-Overseer-Desktop-Instance": "my-instance" };

  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    openAiRealtime: gw,
    liveForksEnabled: true,
    operators: new IdleOperatorManager(),
    authenticate: (request) => controlAdmin(request, "fixture", "my-instance") ?? false,
    liveContextFixture: {
      nowIso: "2026-12-19T08:45:00.000Z",
      timeZone: "Europe/Madrid",
      learnedProcedures: [],
      hindsightStartupMemories: [],
      hindsightRecallEntries: [],
      calendarEvents: [],
      t3Threads: [],
      reminders,
      seededEpisodes: [],
    },
  });
  const sessionId = "sess-fork-wire";
  const route = { url: `ws://127.0.0.1:${runtime.port}/v1/control` };
  const local = { trustedPage: true, route, ownedRoute: route, instance: "my-instance" };
  let sender = local;
  const ipc = recordedTopicIpc(
    (event: typeof local) => event,
    (path, { headers }) =>
      fetch(`http://127.0.0.1:${runtime.port}${path}`, { headers: { ...bearer, ...headers } }),
  );
  const desktop = {
    sessionId,
    provider: "openai",
    owner: "desktop",
    clientId: "desktop-recorded-test",
  };
  let socket = await openSocket(runtime.port!, { type: "start", ...desktop }, wsHeaders);
  const call = async (method: string, extra: object = {}) => {
    const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: {
        ...bearer,
        ...ipc.offerHeaders(sender, (extra as { forkPointerId?: string }).forkPointerId),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId,
        connectionEpoch: socket.epoch,
        ...(method === "POST" ? { sdp: "v=0\r\n" } : {}),
        ...extra,
      }),
    });
    if (!res.ok) throw new Error(await res.text());
  };
  const say = (providerSessionId: string, text: string) => {
    runtime.recordVoiceTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      role: "user",
      text,
      startMs: 100,
    });
    runtime.recordVoiceTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      role: "assistant",
      text: "I have noted this release decision.",
      startMs: 240,
    });
  };
  try {
    await call("POST");
    say("parent", "Remember the violet prototype discussion for the next release.");
    await call("DELETE");
    expect(ledger.contextPointers.getByProviderSessionId("parent")?.forkable).toBe(false);
    finalized.resolve();
    for (
      let i = 0;
      i < 50 && !ledger.contextPointers.getByProviderSessionId("parent")?.forkable;
      i++
    )
      await Bun.sleep(5);
    const parent = ledger.contextPointers.getByProviderSessionId("parent")!;
    expect(parent.forkable).toBe(true);
    socket.close();
    socket = await openSocket(
      runtime.port!,
      { ...desktop, type: "resume", afterSequence: 0 },
      wsHeaders,
    );
    expect(socket.preferRecordedCallback).toBe(true);
    expect(JSON.stringify(requests[0])).toContain("PARENT_CITRUS");
    reminders[0]!.title = "CHILD_TANGERINE";
    sent.length = 0;
    await call("POST");
    const refresh = sent
      .map((s) => JSON.parse(s))
      .filter((s) => s.type === "session.thinking.append")
      .map((s) => s.content)
      .join("");
    expect(refresh).toContain("CHILD_TANGERINE");
    expect(refresh).not.toContain("PARENT_CITRUS");
    expect(offers[1]).toEndWith("/parent/fork");
    expect(requests[1]).toMatchObject({
      session: { store: true },
      transport: { type: "webrtc", sdp: "v=0\r\n" },
    });
    expect(requests[1]).not.toHaveProperty("session.delegation");
    expect(JSON.stringify(requests[1])).not.toContain("violet");
    say("child_2", "Our new decision is to ship the heliotrope edition on Tuesday.");
    await call("DELETE");
    const child = ledger.contextPointers.getByProviderSessionId("child_2");
    expect(child).toMatchObject({
      kind: "live_fork",
      parentSessionId: sessionId,
      parentPointerId: parent.pointerId,
    });
    expect(child?.summary).toContain("heliotrope");
    await call("POST", { recordCalls: false });
    expect(offers[2]).toEndWith("/sessions");
    expect(
      sent.some((s) => s.includes("heliotrope") && s.includes("session.thinking.append")),
    ).toBe(true);
    await call("DELETE");
    const topic = { forkPointerId: parent.pointerId };
    const topics = async () => {
      const response = await ipc.list(sender, sessionId);
      if (!(response instanceof Response)) throw new Error(response.reason);
      return response;
    };
    expect(await (await ipc.status(sender)).json()).toMatchObject({ recordedTopics: true });
    expect(ipc.offerHeaders(sender, undefined)).toEqual({});
    const statusUrl = `http://127.0.0.1:${runtime.port}/v1/sessions/status?topics=1`;
    expect(
      (await fetch(statusUrl, { headers: { "X-Overseer-Desktop-Instance": "my-instance" } }))
        .status,
    ).toBe(401);
    expect(
      controlAdmin(new Request(statusUrl, { headers: wsHeaders }), "fixture", undefined),
    ).toEqual({ kind: "admin" });
    const response = await topics();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const choices = (await response.json()) as { pointerId: string }[];
    const selected = choices.find((item) => item.pointerId === parent.pointerId);
    expect(selected).toBeDefined();
    expect(Object.keys(choices[0]!).toSorted()).toEqual(["closedMs", "pointerId", "title"]);
    for (const denied of [
      { ...local, instance: "" },
      { ...local, instance: "foreign" },
      { ...local, trustedPage: false },
      { ...local, route: { url: "wss://remote.example/v1/control" } },
    ]) {
      sender = denied;
      if (sender.instance !== "foreign")
        expect(ipc.offerHeaders(sender, topic.forkPointerId)).toEqual({});
      expect(await (await ipc.status(sender)).json()).not.toHaveProperty("recordedTopics");
      expect((await topics()).status).toBe(403);
      await expect(call("POST", topic)).rejects.toThrow();
    }
    sender = local;
    await expect(call("POST", { ...topic, recordCalls: false })).rejects.toThrow();
    expect(offers.length).toBe(3);
    sent.length = 0;
    reminders.length = 0;
    for (const taskId of ["visible", "hidden"]) {
      ledger.appendEvent(sessionId, socket.epoch, {
        taskId,
        eventId: taskId + "-accepted",
        source: "operator",
        type: "TaskAccepted",
        ingestionPolicy: taskId === "hidden" ? "exclude" : "eligible",
        payload: { title: "TASK_" + taskId },
      });
      ledger.appendEvent(sessionId, socket.epoch, {
        taskId,
        eventId: taskId + "-completed",
        source: "operator",
        type: "TaskCompleted",
        ingestionPolicy: "eligible",
        payload: { summary: "SUMMARY_" + taskId },
      });
    }
    await call("POST", { forkPointerId: selected!.pointerId });
    expect(offers[3]).toEndWith("/parent/fork");
    expect(sent.join("")).toContain("Current call snapshot");
    expect(sent.join("")).not.toContain("CHILD_TANGERINE");
    expect(sent.join("")).toContain("TASK_visible");
    expect(sent.join("")).not.toContain("TASK_hidden");
    expect(sent.join("")).not.toContain("SUMMARY_hidden");
    say("child_4", "Keep the papaya migration together with next Tuesday's release.");
    await call("DELETE", { reason: "media-recovery" });
    for (
      let i = 0;
      i < 50 &&
      !ledger.database
        .query("SELECT 1 FROM live_fork_checkpoints WHERE provider_id='child_4'")
        .get();
      i++
    )
      await Bun.sleep(5);
    await call("POST");
    expect(offers[4]).toEndWith("/child_4/fork");
    say("child_5", "The papaya migration is scheduled for next Tuesday.");
    await call("DELETE");
    const recovered = ledger.contextPointers.getByProviderSessionId("child_4");
    expect(recovered?.forkable).toBe(true);
    expect(ledger.contextPointers.getByProviderSessionId("child_5")).toMatchObject({
      kind: "live_fork",
      parentPointerId: recovered!.pointerId,
    });

    // A late recording callback must not date the old leg after its replacement.
    await call("POST", topic);
    say("child_6", "Keep the next audio test independent of the fruit migration.");
    await call("DELETE", { reason: "media-recovery" });
    const cutoff = Date.now();
    await call("POST");
    expect(offers[6]).toEndWith("/sessions");
    const task = (id: string, done = false) => {
      const base = {
        taskId: id,
        eventId: id + (done ? "-end" : "-begin"),
        source: "operator" as const,
        ingestionPolicy: "eligible" as const,
      };
      ledger.appendEvent(
        sessionId,
        socket.epoch,
        done
          ? { ...base, type: "TaskCompleted", payload: { summary: "Settled " + id } }
          : { ...base, type: "TaskAccepted", payload: { title: "Check " + id } },
      );
    };
    task("replacement-only");
    task("replacement-only", true);
    await call("DELETE");
    delayed.resolve();
    for (let i = 0; i < 50 && !ledger.contextPointers.getByProviderSessionId("child_6"); i++)
      await Bun.sleep(5);
    const prior = ledger.contextPointers.getByProviderSessionId("child_6")!;
    expect(prior.summary).not.toContain("replacement-only");
    expect(Date.parse(prior.completedAt!)).toBeLessThanOrEqual(cutoff);

    task("older-queued");
    for (let i = 0; i < 8; i++) {
      task("newer-" + i);
      task("newer-" + i, true);
    }
    await expect(call("POST", topic)).rejects.toThrow("unavailable or incompatible");
    task("older-queued", true);
    await call("POST", topic);
    expect(offers.at(-1)).toEndWith("/parent/fork");
  } finally {
    delayed.resolve();
    finalized.resolve();
    socket.close();
    await runtime.close();
    gw.closeAll();
    ledger.close();
  }
});
