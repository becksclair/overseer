/**
 * The Brain is told to look in long-term memory only in a session where it can. On the real daemon
 * runtime and ledger, with a scripted Brain.
 */
import { expect, test } from "bun:test";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { until } from "@overseer/test-support";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  RecordingT3,
  SETTINGS,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { developmentCollective, task } from "./brain-driver-fixture.ts";
import { configureHindsight, offersMemory } from "./hindsight-daemon.ts";
import {
  brainFromEnvironment,
  OperatorDrivers,
  pluginDiscoveryPrompt,
} from "./operator-drivers.ts";
import { createOperatorRuntime } from "./runtime.ts";

useBrainDaemon();

const IN_MEMORY =
  "How the owner deals with each of them is in long-term memory, where only you can look: a worker sees no more than their chats. ";
const NOT_KNOWN =
  "people and businesses can still be reached by message or phone. What you have not found is not known, which is a question for the owner and no reason to say that it cannot be done.";

test("without memory, the prompt lacks one sentence and nothing else", () => {
  const [withMemory, without] = [pluginDiscoveryPrompt(true), pluginDiscoveryPrompt(false)];
  expect(withMemory.split(IN_MEMORY)).toHaveLength(2);
  expect(without).toBe(withMemory.replace(IN_MEMORY, ""));
  expect(without).toContain(NOT_KNOWN);
});

test.each([
  ["sky", true, true],
  ["marta", true, true],
  ["kate-public", true, false],
  ["marta-public", true, false],
  ["sky", false, false],
] as const)(
  "the prompt speaks of memory where memory_recall is offered (%s, memory configured: %p)",
  async (persona_id, isConfigured, isOffered) => {
    const { fixture, openLedger } = await daemonParts();
    const ledger = openLedger("brain");
    onCleanup(() => ledger.close());
    ledger.startSessionConnection("typed", "openai", "desktop", { ...SETTINGS, persona_id });
    const bank = developmentCollective();
    const hindsight = isConfigured
      ? configureHindsight(
          ledger.database,
          bank.environment,
          () => {},
          "development",
          (url, init) => bank.transport(url, init),
        )
      : undefined;
    onCleanup(() => hindsight?.close());
    const brain = brainFromEnvironment(
      {
        OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
        OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
      },
      ledger.brainTranscripts.transcripts,
      undefined,
      (sessionId) => ledger.personaSnapshot(sessionId),
      undefined,
      false,
      undefined,
      true,
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      offersMemory(ledger, hindsight),
    );
    const runtime = await createOperatorRuntime({
      operators: new OperatorDrivers(new RecordingT3(), brain, (sessionId, generation) =>
        ledger.operatorGenerationDriver(sessionId, generation),
      ),
      ledger,
      authenticate: () => ({ kind: "admin" }),
      ...(hindsight && { hindsight }),
    });
    onCleanup(() => runtime.close());
    const owner = await connect(runtime.port!, "typed");
    onCleanup(() => owner.close());

    owner.send(task("typed", owner.epoch, "hello", "Hello."));
    await until(() => outcomes(ledger, "typed").length === 1);

    const [request] = fixture.requests;
    expect(request!.tools.includes("memory_recall")).toBe(isOffered);
    // The thread keeps the prompt for work. What is typed to a private persona goes with the chat's.
    const { payload } = ledger.database
      .query<{ payload: string }, []>(
        "SELECT payload FROM brain_transcript_entries ORDER BY rowid LIMIT 1",
      )
      .get()!;
    for (const prompt of [request!.instructions.join("\n"), payload]) {
      expect(prompt.includes(IN_MEMORY)).toBe(isOffered);
      expect(prompt.includes(NOT_KNOWN)).toBe(!isOffered);
    }
  },
);
