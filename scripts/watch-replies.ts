/**
 * OVERSEER_VOICE_PURPOSE=watch-replies bun scripts/watch-replies.ts
 * Six fresh chats on the configured chat model. Only an in-memory reminder clock can take action.
 */
import { Ledger } from "../apps/control/src/ledger.ts";
import { brainChatPrompt, chatModelFromEnvironment } from "../apps/control/src/operator-drivers.ts";
import { controlPrompts } from "../apps/control/src/prompts/index.ts";
import { ReminderClock } from "../apps/control/src/reminders.ts";
import { saveReminder, saveReminderTool } from "../apps/control/src/voice-reminders.ts";
import { BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { ASKED_IN_APP } from "../packages/operator-contract/src/index.ts";
import { openPaidRun } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const cases = [
  { text: "Remind me to get the laundry in at six this evening." },
  {
    text: "Why does my sourdough rise nicely and then go flat when I turn it out? How can I tell what went wrong?",
  },
  { text: "Remind me to call the vet tomorrow at nine in the morning.", fails: true },
];

const model = chatModelFromEnvironment(process.env);
openPaidRun(0.3);
const meter = meterCalls();
const manager = new BrainOperatorManager({
  systemPrompt: brainChatPrompt("en"),
  anthropicKeyFile: process.env.OVERSEER_ANTHROPIC_CREDENTIALS,
  credentialsFile: process.env.OVERSEER_BRAIN_CREDENTIALS,
  onUsage: meter.observe,
});

async function ask({ text, fails }: (typeof cases)[number], watch: boolean) {
  const id = crypto.randomUUID();
  const ledger = new Ledger(":memory:");
  const clock = new ReminderClock(ledger.reminders, {
    now: () => Date.parse("2030-01-03T16:20:00Z"),
  });
  const operator = await manager.create(id, 1, model, "full-access", ASKED_IN_APP);
  const release = await meter.hold(0.05);
  if (!release) throw new Error(meter.refusal(0.05));
  const calls: unknown[] = [];
  try {
    const events = await operator.events(AbortSignal.timeout(180_000));
    const sent = await operator.dispatch(
      {
        kind: "prompt",
        text,
        commandId: id,
        deviceContext: "Android phone. Thursday, 3 January 2030, 17:20 Europe/Madrid (UTC+01:00).",
      },
      {
        isChat: true,
        replyGuidance: () => (watch ? controlPrompts().wristDictation : undefined),
        tools: {
          tools: [saveReminderTool],
          async invoke(_name, args, call) {
            const result = fails
              ? { kind: "denied", reason: "The reminder service is offline. Nothing was saved." }
              : saveReminder(clock, args, call.toolCallId);
            calls.push(result);
            return result;
          },
        },
      },
    );
    if (sent.kind !== "accepted") throw new Error(sent.reason);
    const reply: string[] = [];
    for await (const event of events) {
      if (event.kind === "assistant-text") reply.push(event.text);
      if (event.kind === "completed") return { reply: reply.join("\n"), calls };
      if (event.kind === "failed" || event.kind === "cancelled") throw new Error(event.kind);
    }
    throw new Error("Chat ended without a result");
  } catch (error) {
    meter.lost();
    throw error;
  } finally {
    release();
    clock.stop();
    ledger.close();
    await manager.discard(operator);
  }
}

try {
  console.log(model);
  for (const scene of cases)
    console.log(
      JSON.stringify(
        { request: scene.text, watch: await ask(scene, true), typed: await ask(scene, false) },
        null,
        2,
      ),
    );
} finally {
  await manager.close();
}
