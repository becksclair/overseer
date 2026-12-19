import { afterEach, describe, expect, test } from "bun:test";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import { AnalysisModeCoordinator } from "./analysis-mode.ts";
import { addDiagnosticSink, note, type DiagnosticFields } from "./diagnostic-note.ts";
import { noteBrain } from "./diagnostic-sources.ts";
import { Ledger } from "./ledger.ts";

const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

describe("AnalysisModeCoordinator", () => {
  test("swaps in an ephemeral Analysis Brain with zero SQLite transcript writes or Hindsight capture while keeping main thread intact", async () => {
    const fixture = startCodexSseFixture();
    const credentialsFile = await fixtureCredentials(true);
    const ledger = new Ledger(":memory:");
    const capturedTurns: unknown[] = [];
    ledger.brainTranscripts.onCommitted((turn) => capturedTurns.push(turn));

    const sessionId = "analysis-test-session";
    ledger.startSessionConnection(sessionId, "openai", "desktop");

    const manager = new BrainOperatorManager({
      credentialsFile,
      systemPrompt: "You are Kate's foreground Brain.",
      baseUrl: fixture.baseUrl,
      transcripts: ledger.brainTranscripts.transcripts,
    });
    const recorder = new SessionFlightRecorder({ environment: {} });
    const spatial = new SpatialTraceRing();
    const coordinator = new AnalysisModeCoordinator(manager);

    cleanups.push(async () => {
      await coordinator.close();
      recorder.close();
      await manager.close();
      ledger.close();
      fixture.stop();
    });

    // 1. Run a normal turn on the main session Brain thread so SQLite has committed rows.
    const main = await manager.create(sessionId, 1, MODEL);
    const mainEvents = await main.events();
    await main.dispatch({
      kind: "prompt",
      text: "Hello main brain",
      commandId: "main-1",
      ingestionPolicy: "eligible",
    });
    const mainSeen: string[] = [];
    for await (const event of mainEvents) {
      if (event.kind === "assistant-text") mainSeen.push(event.text);
      if (TERMINAL.has(event.kind)) break;
    }
    expect(mainSeen).toEqual(["Echo: Hello main brain"]);

    const rowsBefore = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM brain_transcript_entries")
      .get()!.count;
    expect(rowsBefore).toBeGreaterThan(0);
    const capturedBefore = capturedTurns.length;
    expect(capturedBefore).toBeGreaterThan(0);

    // Populate telemetry in RAM-only rings.
    note("told", { session: sessionId, kind: "register", summary: "register: warm" });
    spatial.record(sessionId, {
      kind: "turn",
      turnDescription: "turned right toward north",
      pose: { facing: "environment", headingDeg: 10, motionStable: true },
    });

    // 2. Enter Analysis Mode and ask diagnostic questions exercising inspector + replay tools.
    coordinator.enter(sessionId, MODEL);
    expect(coordinator.isActive(sessionId)).toBe(true);

    const replayed: Array<{ name: string; args: unknown }> = [];
    const deps = {
      model: MODEL,
      flightRecorder: recorder,
      spatialTrace: spatial,
      getSessionState: () => ({
        sessionId,
        analysisMode: true,
        standby: false,
        register: "warm",
        liveContextUsageRatio: 0.14,
        desktopAccess: { mode: "read", expired: false, held: false },
        camera: {
          active: true,
        },
        tasks: { active: null, waiting: null },
        availableReplayTools: ["probe_health"],
      }),
      getSessionToolBinding: () => ({
        tools: [
          {
            name: "probe_health",
            description: "Read health status",
            inputSchema: z.strictObject({}),
            validateRawArguments: true as const,
          },
        ],
        async invoke(name: string, args: unknown) {
          replayed.push({ name, args });
          return { kind: "result", ok: true, status: "healthy" };
        },
      }),
    };

    const r1 = await coordinator.ask(sessionId, 'call:inspect_spatial_history {"limit":5}', deps);
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.text).toContain("turned right toward north");

    const r2 = await coordinator.ask(
      sessionId,
      'call:replay_tool {"toolName":"probe_health","arguments":{},"reason":"verify health"}',
      deps,
    );
    expect(r2.ok).toBe(true);
    expect(replayed).toEqual([{ name: "probe_health", args: {} }]);

    // Script a real tool round-trip through the ephemeral operator, not a fake takeaway.
    const askTool = async (name: string, args: unknown) => {
      const reply = await coordinator.ask(sessionId, `call:${name} ${JSON.stringify(args)}`, deps);
      if (!reply.ok) throw new Error(reply.reason);
      return reply.text;
    };
    const pad = coordinator.scratchpad;
    expect(coordinator.takeaway(sessionId)).toContain("probe_health");
    expect(
      await askTool("pin_analysis_finding", {
        label: "direction",
        summary: "turned north",
        certainty: "confirmed",
        turnId: `turn:${sessionId}:1`,
      }),
    ).toContain("pin:1:1");
    expect(pad.listPins(sessionId)).toHaveLength(1);
    expect(coordinator.takeaway(sessionId)).toStartWith("[confirmed");
    expect(coordinator.takeaway(sessionId)).toContain("probe_health");
    expect(await askTool("summarize_analysis_findings", {})).toContain("turned north");
    expect(await askTool("discard_analysis_finding", { findingId: "pin:1:1" })).toContain(
      "remaining",
    );
    expect(pad.listPins(sessionId)).toEqual([]);
    expect(coordinator.takeaway(sessionId)).not.toContain("turned north");
    expect(
      await askTool("pin_analysis_finding", {
        label: "health",
        summary: "probe passed",
        certainty: "confirmed",
        discardRest: true,
      }),
    ).toContain("pin:1:2");
    expect(coordinator.takeaway(sessionId)).toBe("[confirmed] health: probe passed");

    // Verify ZERO SQLite brain_transcript_entries writes and ZERO Hindsight capture notifications!
    const rowsAfterAnalysis = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM brain_transcript_entries")
      .get()!.count;
    expect(rowsAfterAnalysis).toBe(rowsBefore);
    expect(capturedTurns.length).toBe(capturedBefore);

    // 3. Exit Analysis Mode: ephemeral Brain is destroyed and main thread remains intact.
    await coordinator.exit(sessionId);
    expect(coordinator.isActive(sessionId)).toBe(false);
    expect(pad.listPins(sessionId)).toEqual([]);
    expect(coordinator.takeaway(sessionId)).toBeUndefined();

    const mainEvents2 = await main.events();
    await main.dispatch({ kind: "prompt", text: "Back to normal", commandId: "main-2" });
    const mainSeen2: string[] = [];
    for await (const event of mainEvents2) {
      if (event.kind === "assistant-text") mainSeen2.push(event.text);
      if (TERMINAL.has(event.kind)) break;
    }
    expect(mainSeen2).toEqual(["Echo: Back to normal"]);

    // 4. Re-entering creates a brand-new ephemeral thread with no leaked history from epoch 1.
    const epoch2 = coordinator.enter(sessionId, MODEL);
    expect(epoch2).toBe(2);
    const reqCountBefore = fixture.requests.length;
    const r3 = await coordinator.ask(sessionId, "fresh diagnostic question", deps);
    expect(r3.ok).toBe(true);
    expect(fixture.requests[reqCountBefore]!.userTexts).toEqual(["fresh diagnostic question"]);

    // 4b. Explicit reset on enter() discards an active epoch and starts a clean new thread.
    pad.pin(sessionId, { label: "old", summary: "forget", discardRest: true });
    const epoch3 = coordinator.enter(sessionId, MODEL, undefined, { reset: true });
    expect(epoch3).toBe(3);
    expect(pad.listPins(sessionId)).toEqual([]);
    expect(coordinator.takeaway(sessionId)).toBeUndefined();
    const reqCountBeforeReset = fixture.requests.length;
    const r4 = await coordinator.ask(sessionId, "unrelated second session question", deps);
    expect(r4.ok).toBe(true);
    expect(fixture.requests[reqCountBeforeReset]!.userTexts).toEqual([
      "unrelated second session question",
    ]);

    expect(coordinator.takeaway(sessionId)).toContain("unrelated second session question");
    await askTool("discard_analysis_finding", { discardAll: true });
    expect(coordinator.takeaway(sessionId)).toBeUndefined();

    // 5. Post-exit ask() returns cancelled without resurrecting the ephemeral session.
    await coordinator.exit(sessionId);
    expect(coordinator.isActive(sessionId)).toBe(false);
    const late = await coordinator.ask(sessionId, "late question after exit", deps);
    expect(late).toEqual({
      ok: false,
      reason: "Analysis mode is not active.",
      cancelled: true,
    });
    expect(coordinator.isActive(sessionId)).toBe(false);
  });

  test("noteBrain strips ephemeral Analysis Brain readout prose and FlightRecorder ignores analysis-brain events", () => {
    const recorded: Array<{ type: string; fields: DiagnosticFields }> = [];
    const detach = addDiagnosticSink({
      record(type, fields = {}) {
        recorded.push({ type, fields });
      },
      protect() {},
    });
    const recorder = new SessionFlightRecorder({
      resolveUnscopedSession: () => "sess-privacy",
    });
    cleanups.push(() => {
      detach();
      recorder.close();
    });

    noteBrain({
      type: "model.end",
      threadId: "ephemeral:analysis-sess-privacy-1",
      commandId: "analysis-1-1",
      request: { body: "private-provider-echo" },
      status: 500,
      errorMessage: "private-provider-echo",
      error: new Error("private-provider-echo"),
      toolCalls: [
        {
          id: "pin-call",
          name: "pin_analysis_finding",
          arguments: { label: "private-label", summary: "private-summary" },
        },
      ],
      text: "Sad 0.94 detected with cueText keep voice gentle.",
    } as Parameters<typeof noteBrain>[0]);

    noteBrain({
      type: "brain.action",
      threadId: "ephemeral:analysis-sess-privacy-1",
      commandId: "analysis-1-2",
      kind: "prompt",
      text: "Why did you soften your voice?",
      background:
        '<<<snapshot\n{"recentAffect":{"entries":[{"perceivedState":{"sad":0.94},"cueText":"keep voice gentle"}]}}\nsnapshot>>>',
    } as Parameters<typeof noteBrain>[0]);

    // Disk sink receives length metadata only, never raw readout text or pre-hydrated snapshot background.
    const rawEvent = recorded.find((e) => e.type === "model.end");
    expect(rawEvent).toBeDefined();
    expect(rawEvent!.fields.analysis).toBe(true);
    expect(rawEvent!.fields.text).toBeUndefined();
    expect(rawEvent!.fields.textLength).toBe(49);
    expect(rawEvent!.fields.status).toBe(500);
    expect(rawEvent!.fields.toolCalls).toEqual([{ id: "pin-call", name: "pin_analysis_finding" }]);
    expect(JSON.stringify(rawEvent!.fields)).not.toContain("Sad 0.94");
    expect(JSON.stringify(rawEvent!.fields)).not.toContain("private-provider-echo");

    const actionEvent = recorded.find((e) => e.type === "brain.action");
    expect(actionEvent).toBeDefined();
    expect(actionEvent!.fields.analysis).toBe(true);
    expect(actionEvent!.fields.text).toBeUndefined();
    expect(actionEvent!.fields.background).toBeUndefined();
    expect(actionEvent!.fields.backgroundLength).toBeGreaterThan(0);
    expect(JSON.stringify(actionEvent!.fields)).not.toContain("perceivedState");
    expect(JSON.stringify(actionEvent!.fields)).not.toContain("keep voice gentle");

    // FlightRecorder skips ephemeral Analysis Brain events so queries don't loop back into telemetry.
    expect(recorder.query("sess-privacy").events).toHaveLength(0);
  });

  test("superseding an in-flight ask() drains the prior run's async cancelled event before dispatching Q2", async () => {
    const subscribers = new Set<(event: { kind: string; text?: string }) => void>();
    const emit = (event: { kind: string; text?: string }) => {
      for (const listener of subscribers) listener(event);
    };
    let activePrompt: string | undefined;
    const trace: string[] = [];
    let resolveQ1Started!: () => void;
    const q1Started = new Promise<void>((r) => {
      resolveQ1Started = r;
    });

    const fakeOperator = {
      events(signal?: AbortSignal) {
        const queue: Array<{ kind: string; text?: string }> = [];
        let wake: (() => void) | undefined;
        const listener = (event: { kind: string; text?: string }) => {
          queue.push(event);
          wake?.();
          wake = undefined;
        };
        subscribers.add(listener);
        let closed = false;
        const close = () => {
          closed = true;
          subscribers.delete(listener);
          wake?.();
          wake = undefined;
        };
        signal?.addEventListener("abort", close, { once: true });
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            try {
              for (;;) {
                while (queue.length > 0) yield queue.shift()!;
                if (closed || signal?.aborted) break;
                await new Promise<void>((r) => {
                  wake = r;
                });
              }
            } finally {
              subscribers.delete(listener);
            }
          },
        });
      },
      async dispatch(action: { kind: string; text?: string; commandId: string }) {
        if (action.kind === "prompt") {
          activePrompt = action.text;
          trace.push(`prompt:${action.text}`);
          if (action.text === "Q1") {
            resolveQ1Started();
          } else {
            // Q2 resolves slower than Q1's async abort so Q2 would be aborted if drain were missing.
            setTimeout(() => {
              emit({ kind: "assistant-text", text: `Answer: ${action.text}` });
              emit({ kind: "completed" });
            }, 25);
          }
          return { kind: "accepted" as const, commandId: action.commandId };
        }
        if (action.kind === "abort") {
          // Mimic BrainOperator: accept immediately, emit prior run's async `cancelled` on next tick.
          const wasRunning = activePrompt !== undefined;
          activePrompt = undefined;
          trace.push("abort");
          setTimeout(
            () => {
              trace.push("cancelled");
              emit({ kind: "cancelled" });
            },
            wasRunning ? 5 : 0,
          );
          return { kind: "accepted" as const, commandId: action.commandId };
        }
        return { kind: "rejected" as const, commandId: action.commandId, reason: "unsupported" };
      },
    };

    const coordinator = new AnalysisModeCoordinator({
      createEphemeral: async () => fakeOperator as never,
      discard: async () => undefined,
    });
    cleanups.push(() => coordinator.close());

    const flightRecorder = new SessionFlightRecorder();
    cleanups.push(() => flightRecorder.close());
    const deps = {
      model: MODEL,
      flightRecorder,
      getSessionState: () => ({
        sessionId: "sess-overlap",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: { active: null, waiting: null },
        availableReplayTools: [],
      }),
    };

    coordinator.enter("sess-overlap", MODEL);
    const q1Promise = coordinator.ask("sess-overlap", "Q1", deps);
    await q1Started;
    const q2Promise = coordinator.ask("sess-overlap", "Q2", deps);

    const [r1, r2] = await Promise.all([q1Promise, q2Promise]);
    expect(r1).toMatchObject({ ok: false, cancelled: true });
    expect(r2).toEqual({ ok: true, text: "Answer: Q2" });
    expect(trace).toEqual(["prompt:Q1", "abort", "cancelled", "prompt:Q2"]);
  });

  test("requires an explicit completed event: a stream that ends after partial text fails without a takeaway", async () => {
    type Emitted = { kind: string; text?: string; message?: string };
    let script: Emitted[] = [];
    let dispatched = 0;
    const fakeOperator = {
      events() {
        const events = script;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            for (const event of events) yield event;
          },
        });
      },
      async dispatch(action: { kind: string; commandId: string }) {
        if (action.kind === "prompt") dispatched += 1;
        return { kind: "accepted" as const, commandId: action.commandId };
      },
    };

    const coordinator = new AnalysisModeCoordinator({
      createEphemeral: async () => fakeOperator as never,
      discard: async () => undefined,
    });
    cleanups.push(() => coordinator.close());
    const deps = {
      model: MODEL,
      getSessionState: () => ({
        sessionId: "sess-eof",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: { active: null, waiting: null },
        availableReplayTools: [],
      }),
    };

    coordinator.enter("sess-eof", MODEL);

    // Brain streams a partial sentence then the stream ends with no terminal event at all.
    script = [{ kind: "assistant-text", text: "Checking now." }];
    expect(await coordinator.ask("sess-eof", "Is the camera on?", deps)).toEqual({
      ok: false,
      reason: "Analysis stream ended before completion.",
      cancelled: false,
    });
    expect(coordinator.takeaway("sess-eof")).toBeUndefined();

    // A completed event without diagnostic text is still not an answer.
    script = [{ kind: "completed" }];
    expect(await coordinator.ask("sess-eof", "Is the camera on?", deps)).toEqual({
      ok: false,
      reason: "Analysis brain returned no diagnostic text.",
    });
    expect(coordinator.takeaway("sess-eof")).toBeUndefined();

    // Only an explicit completed event with text records the takeaway.
    script = [{ kind: "assistant-text", text: "The camera is on." }, { kind: "completed" }];
    expect(await coordinator.ask("sess-eof", "Is the camera on?", deps)).toEqual({
      ok: true,
      text: "The camera is on.",
    });
    expect(coordinator.takeaway("sess-eof")).toContain("The camera is on.");
    expect(dispatched).toBe(3);
  });

  test("a superseded turn whose stream ends without completion never records a takeaway", async () => {
    let eventsCalls = 0;
    let resolveQ1Processed!: () => void;
    const q1Processed = new Promise<void>((resolve) => {
      resolveQ1Processed = resolve;
    });
    const fakeOperator = {
      events(signal?: AbortSignal) {
        const index = ++eventsCalls;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            if (index === 1) {
              yield { kind: "assistant-text", text: "Partial answer from Q1." };
              // Resuming here means the coordinator already processed the event body, so the
              // partial text is in hand before the turn is superseded.
              resolveQ1Processed();
              if (signal?.aborted) return;
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              // The superseded turn's stream ends here: no completed, failed, or cancelled event.
              return;
            }
            if (index === 3) {
              yield { kind: "assistant-text", text: "Desktop is held." };
              yield { kind: "completed" };
            }
          },
        });
      },
      async dispatch(action: { kind: string; commandId: string }) {
        return { kind: "accepted" as const, commandId: action.commandId };
      },
    };

    const coordinator = new AnalysisModeCoordinator({
      createEphemeral: async () => fakeOperator as never,
      discard: async () => undefined,
    });
    cleanups.push(() => coordinator.close());
    const deps = {
      model: MODEL,
      getSessionState: () => ({
        sessionId: "sess-superseded",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: { active: null, waiting: null },
        availableReplayTools: [],
      }),
    };

    coordinator.enter("sess-superseded", MODEL);
    const q1Promise = coordinator.ask("sess-superseded", "Q1", deps);
    await q1Processed;
    const q2Promise = coordinator.ask("sess-superseded", "Q2", deps);

    const [q1, q2] = await Promise.all([q1Promise, q2Promise]);
    expect(q1).toMatchObject({ ok: false, cancelled: true });
    expect(q2).toEqual({ ok: true, text: "Desktop is held." });
    const takeaway = coordinator.takeaway("sess-superseded");
    expect(takeaway).toContain("Desktop is held.");
    expect(takeaway).not.toContain("Partial answer from Q1.");
  });

  test("an answer that only arrives after the epoch was reset cannot be recorded as a takeaway", async () => {
    let secretReads = 0;
    let staleTools: OperatorToolBinding | undefined;
    const fakeOperator = {
      events() {
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield { kind: "assistant-text", text: "Answer that raced a reset." };
            yield { kind: "completed" };
          },
        });
      },
      async dispatch(
        action: { kind: string; commandId: string },
        ctx: { tools: OperatorToolBinding },
      ) {
        staleTools = ctx.tools;
        return { kind: "accepted" as const, commandId: action.commandId };
      },
    };

    const coordinator = new AnalysisModeCoordinator({
      createEphemeral: async () => fakeOperator as never,
      discard: async () => undefined,
    });
    cleanups.push(() => coordinator.close());

    const deps = {
      model: MODEL,
      // First read happens while building the turn snapshot; the second happens inside
      // recordTakeaway's scrub, so resetting here reproduces a reset racing a completed answer.
      getSecrets: () => {
        secretReads += 1;
        if (secretReads === 2) coordinator.enter("sess-race", MODEL, undefined, { reset: true });
        return [] as string[];
      },
      getSessionState: () => ({
        sessionId: "sess-race",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: { active: null, waiting: null },
        availableReplayTools: [],
      }),
    };

    coordinator.enter("sess-race", MODEL);
    const answer = await coordinator.ask("sess-race", "Anything?", deps);
    expect(answer).toEqual({ ok: true, text: "Answer that raced a reset." });
    expect(secretReads).toBeGreaterThanOrEqual(2);
    expect(coordinator.takeaway("sess-race")).toBeUndefined();
    coordinator.scratchpad.pin("sess-race", { label: "current", summary: "new epoch" });
    expect(
      await staleTools!.invoke(
        "discard_analysis_finding",
        { discardAll: true },
        { toolCallId: "late" },
      ),
    ).toMatchObject({ ok: false, code: "ANALYSIS_INACTIVE" });
    expect(coordinator.takeaway("sess-race")).toContain("new epoch");
  });

  test("attaches pre-hydrated snapshot background on ask() and tracks bounded scrubbed RAM-only takeaway until exit or reset", async () => {
    const dispatched: Array<{ text: string; background?: string }> = [];
    let replySeq = 0;
    const replies = [
      "Camera was off, so I never saw cobalt blue; secret sk-secret-token-123.",
      "I currently have system health and reminder readouts available.",
      "Third answer kept alongside the second.",
      "Fourth answer that pushes out the oldest exchange cleanly.",
    ];
    const fakeOperator = {
      events() {
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield { kind: "assistant-text", text: replies[replySeq++]! };
            yield { kind: "completed" };
          },
        });
      },
      async dispatch(action: {
        kind: string;
        text?: string;
        background?: string;
        commandId: string;
      }) {
        if (action.kind === "prompt") {
          dispatched.push({ text: action.text ?? "", background: action.background });
        }
        return { kind: "accepted" as const, commandId: action.commandId };
      },
    };

    const coordinator = new AnalysisModeCoordinator({
      createEphemeral: async () => fakeOperator as never,
      discard: async () => undefined,
    });
    cleanups.push(() => coordinator.close());

    const deps = {
      model: MODEL,
      getSecrets: () => ["sk-secret-token-123"],
      getSessionState: () => ({
        sessionId: "sess-takeaway",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: { active: null, waiting: null },
        availableReplayTools: ["get_daemon_health"],
      }),
    };

    coordinator.enter("sess-takeaway", MODEL);
    expect(coordinator.takeaway("sess-takeaway")).toBeUndefined();

    const a1 = await coordinator.ask("sess-takeaway", "Why did you react to cobalt?", deps);
    expect(a1.ok).toBe(true);
    expect(dispatched[0]?.text).toBe("Why did you react to cobalt?");
    expect(dispatched[0]?.background).toContain("<<<snapshot");
    expect(dispatched[0]?.background).toContain("get_daemon_health");

    const t1 = coordinator.takeaway("sess-takeaway");
    expect(t1).toBeDefined();
    expect(t1).toContain("Camera was off");
    expect(t1).not.toContain("sk-secret-token-123");

    await coordinator.ask("sess-takeaway", "What tools can you use?", deps);
    await coordinator.ask("sess-takeaway", "Third check?", deps);
    await coordinator.ask("sess-takeaway", "Fourth check?", deps);
    const t4 = coordinator.takeaway("sess-takeaway")!;
    expect(t4.length).toBeLessThanOrEqual(1_100);
    expect(t4).toContain("Fourth answer");
    expect(t4).toContain("What tools can you use?");
    expect(t4).not.toContain("Camera was off");

    coordinator.enter("sess-takeaway", MODEL, undefined, { reset: true });
    expect(coordinator.takeaway("sess-takeaway")).toBeUndefined();

    await coordinator.exit("sess-takeaway");
    expect(coordinator.takeaway("sess-takeaway")).toBeUndefined();
  });
});
