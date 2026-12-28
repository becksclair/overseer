import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  daemonParts,
  connect,
  useBrainDaemon,
  onCleanup,
  outcomes,
} from "./brain-driver-daemon.ts";
import { beginDeletion } from "./main-conversation-fixture.ts";
import { task } from "./brain-driver-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { ObjectiveRunner } from "./objective-wakes.ts";

useBrainDaemon();
const title = "Larch Quay rental";
const startRequest = {
  action: "start",
  title,
  goal: "Find a car at Larch Quay under €200 for the 14th.",
  limits: [{ op: "add", text: "Under €200" }],
  next: { kind: "wake", at: "2035-09-10T12:00:00Z" },
};
const idle: ObjectiveRunner = {
  offers: () => [],
  run: async () => {
    throw new Error("Nothing is due");
  },
};
async function owner(enabled = true) {
  const { fixture, openLedger, start } = await daemonParts(() => ({ kind: "admin" }));
  const ledger = openLedger("brain");
  onCleanup(() => ledger.close());
  const calls = new FakePhoneRealtime();
  const { runtime } = await start(ledger, undefined, true, async () => "complete", undefined, {
    objectiveRunner: enabled ? idle : undefined,
    openAiRealtime: calls,
  });
  onCleanup(() => runtime.close());
  const sessionId = "owner";
  const chat = await connect(runtime.port!, sessionId, { type: "start", owner: "desktop" });
  onCleanup(() => chat.close());
  fixture.answerTools("It's in hand.");
  const ask = async (text: string, request?: object, spoken = false) => {
    const n = outcomes(ledger, sessionId).length;
    const before = fixture.requests.length;
    if (request) fixture.callToolFor(text, "objectives", { request });
    if (spoken) {
      const providerSessionId = "rtc_" + sessionId;
      const turn = { providerSessionId, role: "user" as const, startMs: (n + 1) * 1000 };
      runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources: [] });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId,
        providerCallId: "turn-" + n,
        name: "delegate_to_operator",
        instruction: text,
        said: [turn],
      });
    } else chat.send(task(sessionId, chat.epoch, "turn-" + n, text));
    await until(() => outcomes(ledger, sessionId).length > n);
    expect(outcomes(ledger, sessionId).at(-1)?.type).toBe("TaskCompleted");
    return fixture.requests.slice(before);
  };
  return { ledger, ask, sessionId, calls, chat, runtime, fixture };
}

test("the owner sees one continuing errand through chat, a call and a change of plans", async () => {
  const { ledger, ask, sessionId, calls, chat, runtime } = await owner();
  const started = await ask("Find me a car for the 14th under €200", startRequest);
  expect(started[0]!.tools).toContain("objectives");
  expect(started.at(-1)!.toolOutputs.at(-1)).toContain(title);
  const { id } = ledger.objectives.list()[0]!;
  const car = () => ledger.objectives.read(id)!;
  expect(outcomes(ledger, sessionId).at(-1)?.objectives).toEqual([{ id, title }]);
  const again = await ask("Any luck with a rental?");
  expect(JSON.stringify(again[0]!.userBlocks)).toContain(title);
  const detail = await ask("What was my limit on that car?", { action: "open", id });
  expect(detail.at(-1)!.toolOutputs.at(-1)).toContain("Under €200");
  expect(ledger.objectives.list()).toHaveLength(1);
  await openCall(runtime, sessionId, chat.epoch);
  expect(calls.created[0]!.persona.effectiveLiveInstructions).toContain(title);
  const update = await ask(
    "Automatic only, please.",
    {
      action: "update",
      id,
      expectedRevision: car().revision,
      limits: [{ op: "add", text: "Automatic only" }],
    },
    true,
  );
  expect(update.at(-1)!.toolOutputs.at(-1)).toContain("Automatic only");
  expect(car().limits.at(-1)?.text).toBe("Automatic only");
  await ask(
    "Stop looking, I've sorted it.",
    {
      action: "end",
      id,
      expectedRevision: car().revision,
      state: "stopped",
      result: { text: "Owner sorted it." },
    },
    true,
  );
  expect(car().state).toBe("stopped");
  const finished = await ask("What did we settle?", { action: "list", which: "finished" });
  expect(finished.at(-1)!.toolOutputs.at(-1)).toContain(title);
  beginDeletion(ledger, sessionId, id)();
  expect(outcomes(ledger, sessionId)[0]?.objectives).toBeUndefined();
});
test("no objectives by default", async () => {
  const { ask, chat, runtime, calls, sessionId } = await owner(false);
  expect((await ask("Any news?"))[0]!.tools).not.toContain("objectives");
  await openCall(runtime, sessionId, chat.epoch);
  expect(calls.created[0]!.persona.effectiveLiveInstructions).not.toContain("lasting work");
});
