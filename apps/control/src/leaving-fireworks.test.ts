/** A daemon that ran on Fireworks and now runs on ChatGPT, while Fireworks refuses every request. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAIN_PROVIDER, BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { withBrainChoice } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import {
  connect,
  daemonParts,
  enrollPhone,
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
/** What the owner has on their enrolled phone. */
const POCKET = "pocket";
const PHONE = "phone";
const DEEPSEEK = { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL } as const;
const TERRA = { provider: BRAIN_PROVIDER, model: DEFAULT_BRAIN_MODEL };

useBrainDaemon();

/** Both providers, and a daemon on one ledger that can start again with another configured model. */
async function twoProviders() {
  const parts = await daemonParts((request) =>
    request.headers.get("x-client-id") ? { kind: "device", deviceId: PHONE } : { kind: "admin" },
  );
  const { directory, fixture: chatGpt } = parts;
  const fireworksKeyFile = join(directory, "fireworks.key");
  writeFileSync(fireworksKeyFile, "fw_synthetic\n", { mode: 0o600 });
  const credentialsFile = await fixtureCredentials();
  const fireworks = startCompletionsFixture();
  onCleanup(() => fireworks.stop());
  const ledger = parts.openLedger("brain");
  onCleanup(() => ledger.close());
  enrollPhone(ledger, PHONE);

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
        const source = sessionId === POCKET ? "android" : "desktop";
        const owner = await connect(
          runtime.port!,
          sessionId,
          { type: isNew ? "start" : "resume", owner: source },
          sessionId === POCKET ? `android:${PHONE}` : undefined,
        );
        const asked = task(sessionId, owner.epoch, crypto.randomUUID(), text);
        owner.send({ ...asked, source });
        const outcome = await until(() =>
          outcomes(ledger, sessionId).find(({ taskId }) => taskId === asked.taskId),
        );
        owner.close();
        return outcome;
      },
      /** The session that the owner's phone goes on with. */
      async goesOnWith() {
        const page = await fetch(`http://127.0.0.1:${runtime.port}/v1/conversation`, {
          headers: { "x-client-id": `android:${PHONE}` },
        });
        return ((await page.json()) as { leg: { sessionId: string } }).leg.sessionId;
      },
      /** The owner picks Terra in Settings, with the effort that they want of it. */
      pickTerra() {
        const { revision, settings } = ledger.defaultSettings();
        const operator = {
          ...settings.operator,
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        ledger.updateDefaultSettings(revision, {
          ...settings,
          operator: withBrainChoice(operator, TERRA.model, undefined),
        });
      },
      moveToTerra: () =>
        fetch(`http://127.0.0.1:${runtime.port}/v1/sessions/${CHAT}/operator-model`, {
          method: "PATCH",
          body: JSON.stringify({ instanceId: TERRA.provider, model: TERRA.model, effort: "low" }),
        }),
    };
  };
  return { ledger, chatGpt, fireworks, start };
}

/** She writes down what is open. */
const PLANS = {
  toolCall: SESSION_PLAN_UPDATE_TOOL_NAME,
  toolArguments: JSON.stringify({
    expectedRevision: 0,
    ops: [{ op: "add", text: "Write to Ottilie" }],
  }),
};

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
    fireworks.inspect((messages) => fireworks.end(messages.at(-1)?.role === "user" ? PLANS : {}));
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

test("the refused thread on the phone goes on with Terra once the owner has picked it", async () => {
  const { ledger, chatGpt, fireworks, start } = await twoProviders();
  fireworks.inspect((messages) => fireworks.end(messages.at(-1)?.role === "user" ? PLANS : {}));
  const daemon = await start(DEEPSEEK);
  const ask = (text: string) => daemon.ask(text, POCKET);
  expect(await ask("Ottilie is my aunt.")).toMatchObject({ type: "TaskCompleted" });
  fireworks.inspect(() => new Response("Suspended", { status: 412 }));
  expect(await ask("Write to her")).toMatchObject(REFUSED);
  const refused = fireworks.requests.length;

  daemon.pickTerra();
  chatGpt.callToolFor("What is still open?", SESSION_PLAN_READ_TOOL_NAME, {});
  expect(await ask("What is still open?")).toMatchObject({ type: "TaskCompleted" });
  const [asked, answered] = chatGpt.requests.slice(-2);
  expect(asked).toMatchObject({ model: TERRA.model, reasoningEffort: "high" });
  expect(ledger.operatorBinding(POCKET)?.variant).toContain("high");
  expect(asked!.dialogue.join("\n")).toContain("Ottilie is my aunt");
  expect(answered!.toolOutputs.at(-1)).toContain("Write to Ottilie");
  expect(fireworks.requests).toHaveLength(refused);
});

test("another default alone leaves the thread on the phone, and begins a new session there", async () => {
  const { ledger, fireworks, start } = await twoProviders();
  const before = await start(DEEPSEEK);
  expect(await before.ask("Ottilie is my aunt.", POCKET)).toMatchObject({ type: "TaskCompleted" });
  expect(await before.goesOnWith()).toBe(POCKET);
  await before.close();

  const daemon = await start();
  expect(await daemon.goesOnWith()).not.toBe(POCKET);
  const asked = fireworks.requests.length;
  expect(await daemon.ask("Hello", POCKET)).toMatchObject({ type: "TaskCompleted" });
  expect(ledger.operatorBinding(POCKET)?.modelId).toBe(DEEPSEEK.model);
  expect(fireworks.requests.length).toBeGreaterThan(asked);
});

test("with ChatGPT as the Brain a new chat runs on it", async () => {
  const { chatGpt, fireworks, start } = await twoProviders();
  const daemon = await start();
  expect(await daemon.ask("Hello", "new")).toMatchObject({ type: "TaskCompleted" });
  expect(chatGpt.requests.at(-1)).toMatchObject({ model: TERRA.model });
  expect(fireworks.requests).toEqual([]);
});
