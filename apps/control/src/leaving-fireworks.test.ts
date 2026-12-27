/** A daemon that ran on Fireworks and now runs on ChatGPT, while Fireworks refuses every request. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAIN_PROVIDER, BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  RecordingT3,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "./operator-drivers.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";

const CHAT = "chat";
const DEEPSEEK = { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL } as const;
const TERRA = { provider: BRAIN_PROVIDER, model: DEFAULT_BRAIN_MODEL };

useBrainDaemon();

/** Both providers, and a daemon on one ledger that can start again with another configured model. */
async function twoProviders() {
  const parts = await daemonParts(() => ({ kind: "admin" }));
  const { directory, fixture: chatGpt } = parts;
  const fireworksKeyFile = join(directory, "fireworks.key");
  writeFileSync(fireworksKeyFile, "fw_synthetic\n", { mode: 0o600 });
  const credentialsFile = await fixtureCredentials();
  const fireworks = startCompletionsFixture();
  onCleanup(() => fireworks.stop());
  const ledger = parts.openLedger("brain");
  onCleanup(() => ledger.close());

  const start = async (foreground?: typeof DEEPSEEK) => {
    const manager = new BrainOperatorManager({
      projectId: BRAIN_PROJECT_ID,
      systemPrompt: "Fixture prompt",
      transcripts: ledger.brainTranscripts.transcripts,
      credentialsFile,
      baseUrl: chatGpt.baseUrl,
      fireworksKeyFile,
      fireworksTestBaseUrl: fireworks.baseUrl,
      // Terra holds less than the thread it takes over.
      compaction: { modelOverrides: { [TERRA.model]: { compactAtTokens: 200 } } },
    });
    const operators = new OperatorDrivers(
      new RecordingT3(),
      {
        manager,
        model: TERRA.model,
        ...(foreground && { foreground }),
        alternatives: () => [DEEPSEEK, TERRA],
      },
      (id, generation) => ledger.operatorGenerationDriver(id, generation),
    );
    const { runtime } = await parts.start(ledger, undefined, true, undefined, undefined, {
      operators,
    });
    onCleanup(() => runtime.close());
    return {
      close: () => runtime.close(),
      async ask(text: string, sessionId = CHAT) {
        const isNew = !ledger.conversation.has(sessionId);
        const owner = await connect(runtime.port!, sessionId, {
          type: isNew ? "start" : "resume",
          owner: "desktop",
        });
        const asked = task(sessionId, owner.epoch, crypto.randomUUID(), text);
        owner.send(asked);
        const outcome = await until(() =>
          outcomes(ledger, sessionId).find(({ taskId }) => taskId === asked.taskId),
        );
        owner.close();
        return outcome;
      },
      moveToTerra: () =>
        fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/${CHAT}/operator-model`, {
          method: "PATCH",
          body: JSON.stringify({ instanceId: TERRA.provider, model: TERRA.model, effort: "low" }),
        }),
    };
  };
  return { chatGpt, fireworks, start };
}

/** What the chat gives as the reason for work that its provider refused. */
const REFUSED = {
  type: "TaskFailed",
  payload: { message: "The AI service that was doing it reported an error" },
};

test.each([
  ["Fireworks", DEEPSEEK],
  ["ChatGPT", undefined],
])(
  "with %s as the Brain, a refused DeepSeek thread goes on with Terra without asking Fireworks",
  async (_configured, foreground) => {
    const { chatGpt, fireworks, start } = await twoProviders();
    const plans = {
      toolCall: SESSION_PLAN_UPDATE_TOOL_NAME,
      toolArguments: JSON.stringify({
        expectedRevision: 0,
        ops: [{ op: "add", text: "Write to Ottilie" }],
      }),
    };
    fireworks.inspect((messages) => fireworks.end(messages.at(-1)?.role === "user" ? plans : {}));
    const before = await start(DEEPSEEK);
    const told = `Ottilie is my aunt. ${"She grows ferns. ".repeat(100)}`;
    expect(await before.ask(told)).toMatchObject({ type: "TaskCompleted" });
    await before.close();
    fireworks.inspect(() => new Response("Suspended", { status: 412 }));

    // The thread keeps its model until it is changed, and each request to it ends with a reason.
    const daemon = await start(foreground);
    for (const text of ["Write to her", "Are you there?"])
      expect(await daemon.ask(text)).toMatchObject(REFUSED);
    expect(chatGpt.requests).toEqual([]);
    const refused = fireworks.requests.length;

    expect((await daemon.moveToTerra()).status).toBe(200);
    chatGpt.callToolFor("What is still open?", SESSION_PLAN_READ_TOOL_NAME, {});
    expect(await daemon.ask("What is still open?")).toMatchObject({ type: "TaskCompleted" });
    // The history is too long for what Terra may hold here, so Terra has shortened it first.
    const [summary, asked, answered] = chatGpt.requests;
    expect(summary!.lastUserText).toContain("Ottilie is my aunt");
    expect(asked!.dialogue.join("\n")).toContain("Ottilie is my aunt");
    expect(answered!.toolOutputs.at(-1)).toContain("Write to Ottilie");
    expect(new Set(chatGpt.requests.map(({ model }) => model))).toEqual(new Set([TERRA.model]));
    expect(fireworks.requests).toHaveLength(refused);
  },
);

test("with ChatGPT as the Brain a new chat runs on it", async () => {
  const { chatGpt, fireworks, start } = await twoProviders();
  const daemon = await start();
  expect(await daemon.ask("Hello", "new")).toMatchObject({ type: "TaskCompleted" });
  expect(chatGpt.requests.at(-1)).toMatchObject({ model: TERRA.model });
  expect(fireworks.requests).toEqual([]);
});
