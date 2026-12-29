import { afterEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { intentSnapshot, type CausalObserver } from "@overseer/provider-openai";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { openDesktop } from "./analysis-runtime-fixture.ts";
import type { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { noteLive } from "./diagnostic-sources.ts";
import { Ledger } from "./ledger.ts";
import {
  FakeOperator,
  FakeOperatorManager,
  OPERATOR_MODEL,
  resetCommand,
} from "./runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";

const SESSION = "boathouse";
const LEG = "provider";
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

/** A call whose questions in Analysis Mode go to a Brain that calls `look` and then answers. */
async function call(look: { name: string; args: object }) {
  const ledger = new Ledger(":memory:");
  const flightRecorder = new SessionFlightRecorder({ environment: {} });
  const brains: { asked: string[]; isDiscarded: boolean }[] = [];
  const found: string[] = [];
  /** The generation that subagents were asked of. */
  const generations: unknown[] = [];
  let answers = true;
  let observe: CausalObserver | undefined;
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: new FakeOperatorManager(new FakeOperator()),
    authenticate: () => ({ kind: "admin" }),
    brainSubagents: {
      resumeLookups: () => {},
      lookAtPlugins: async () => {},
      listPlugins: async () => [],
      workerResults: () => [],
      bind: () => undefined,
      listSubagents: (_: string, options: object) => {
        generations.push(options);
        return [];
      },
      inspectSubagent: (_: string, __: string, options: object) => void generations.push(options),
      closeForSession: async () => {},
      abortActive: async () => {},
      close: async () => {},
    } as never as BrainSubagentCoordinator,
    openAiRealtime: {
      setCausalObserver: (sink) => {
        observe = sink;
      },
      createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: LEG }),
      waitUntilConnected: async () => {},
      sendFunctionOutput: async () => {},
      closeCall() {},
      closeAll() {},
    },
    analysisMode: {
      flightRecorder,
      model: OPERATOR_MODEL,
      brain: {
        discard: async (operator) => {
          brains[Number(operator.target.threadId)]!.isDiscarded = true;
        },
        createEphemeral: async () => {
          const threadId = String(brains.length);
          const brain = new FakeOperator(threadId);
          const seen = { asked: [] as string[], isDiscarded: false };
          brains.push(seen);
          return {
            target: brain.target,
            events: (signal) => brain.events(signal),
            reconcile: (commandId) => brain.reconcile(commandId),
            async dispatch(action, context) {
              if (action.kind === "prompt") {
                seen.asked.push(action.text);
                found.push(
                  JSON.stringify([
                    action.background,
                    await context?.tools?.invoke(look.name, look.args, { toolCallId: "look" }),
                  ]),
                );
                if (answers) {
                  brain.emit({
                    kind: "assistant-text",
                    eventId: "text",
                    threadId,
                    messageID: "message",
                    text: "Done.",
                    finalized: true,
                  });
                  brain.emit({ kind: "completed", eventId: "done", threadId });
                }
              }
              return { kind: "accepted", commandId: action.commandId };
            },
          };
        },
      },
    },
  });
  closers.push(
    () => ledger.close(),
    () => runtime.close(),
    () => flightRecorder.close(),
  );
  const messages: Record<string, unknown>[] = [];
  const desktop = await openDesktop(runtime, { sessionId: SESSION, clientId: "desktop" }, (m) =>
    messages.push(m),
  );
  closers.push(() => desktop.socket.close());
  const offered = await desktop.offerCall();
  expect(offered.status, await offered.text()).toBe(200);

  const ids = { voiceSessionId: SESSION, providerSessionId: LEG };
  return {
    brains,
    found,
    generations,
    /** The questions from here on stay open. */
    holdAnswers: () => {
      answers = false;
    },
    answerAgain: () => {
      answers = true;
    },
    say(text: string) {
      noteLive({ type: "turn", ...ids, role: "user", text });
      const sink = observe!({
        sessionId: SESSION,
        heardTranscript: text,
        startedAtMs: Date.now(),
      })!;
      const configSnapshot = intentSnapshot({ dialogue: [{ role: "user", text }] });
      sink({
        type: "decision",
        decision: { kind: "intent", choice: "none", outcome: "none", configSnapshot },
      });
      sink({ type: "status", status: "completed" });
    },
    enter: () =>
      runtime.recordVoiceAnalysisMode({
        ...ids,
        eventId: "enter",
        active: true,
        forget: false,
        source: "ui",
      }),
    ask: (text: string) => runtime.handleAnalysisQuestion({ ...ids, text }),
    async reset() {
      desktop.socket.send(JSON.stringify(resetCommand(SESSION, desktop.connectionEpoch)));
      await until(() => ledger.operatorGeneration(SESSION)?.threadGeneration === 2);
      await until(() => messages.some(({ type }) => type === "command"));
    },
  };
}

const TURN = { name: "inspect_turn", args: {} };

test("Analysis Mode finds what was said, but nothing from before a Reset", async () => {
  const c = await call(TURN);
  c.say("Where is the kayak?");
  c.enter();
  expect(await c.ask("What did you hear?")).toBe("Done.");
  expect(c.found[0]).toContain("kayak");

  await c.reset();
  expect(await c.ask("What did you hear?")).toBe("Done.");
  expect(c.found[1]).not.toContain("kayak");
  c.say("What is a good soup?");
  expect(await c.ask("What did you hear?")).toBe("Done.");
  expect(c.found[2]).toContain("soup");
  expect(c.found[2]).not.toContain("kayak");
});

test("a Reset in Analysis Mode ends the open question and the Brain that heard it", async () => {
  const c = await call(TURN);
  c.enter();
  c.holdAnswers();
  const open = c.ask("Why did you buy the kayak?");
  await until(() => c.brains[0]?.asked.length === 1);
  await c.reset();
  expect(await open).not.toBe("Done.");
  c.answerAgain();
  expect(await c.ask("Which model hears me?")).toBe("Done.");
  await until(() => c.brains[0]!.isDiscarded);
  expect(c.brains.map(({ asked }) => asked)).toEqual([
    ["Why did you buy the kayak?"],
    ["Which model hears me?"],
  ]);
});

test.each([
  ["one", { agentId: "scout" }],
  ["all", {}],
])("Analysis Mode looks at %s of the subagents since the last Reset only", async (_, args) => {
  const c = await call({ name: "inspect_subagents", args });
  await c.reset();
  c.enter();
  expect(await c.ask("What did the scout do?")).toBe("Done.");
  expect(c.generations.length).toBeGreaterThan(1);
  for (const asked of c.generations) expect(asked).toMatchObject({ threadGeneration: 2 });
});
