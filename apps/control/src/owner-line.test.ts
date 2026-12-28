import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { openCall, putPhoneLineSettings, settledTurn } from "./phone-runtime-fixture.ts";
import { startTypedWork, type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const passphrase = "copper maple lantern";
const sessionId = "phone-line-fixture";
const line = {
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};
async function setup() {
  const work = await startTypedWork({}, { isOn: true });
  const { runtime, ledger } = work;
  enrollPhone(ledger, "pocket");
  const { socket } = await work.owner("chat", "pocket");

  await putPhoneLineSettings(runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    ownerPassphrase: passphrase,
  });
  const phone = await connect(runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    ...line,
  });
  onCleanup(() => phone.close());
  await openCall(runtime, sessionId, phone.epoch, line);
  const providerSessionId = "rtc_" + sessionId;
  let time = 0;
  async function say(text: string) {
    const turn = { providerSessionId, role: "user" as const, startMs: (time += 1000) };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources: [] });
    await settledTurn(ledger, sessionId, turn);
    return turn;
  }
  await say(passphrase);
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  const ask = async (instruction: string, steps: Step[]) => {
    work.follow(steps);
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
      said: [await say(instruction)],
    });
  };
  const finished = () => outcomes(ledger, sessionId).length;
  return { work, ledger, ask, finished, socket };
}

test("the verified owner reads shared pointers without adding the phone line to chat", async () => {
  const { work, ledger, ask, finished } = await setup();
  expect(ledger.conversation.has("chat")).toBe(true);
  expect(ledger.conversation.has(sessionId)).toBe(false);
  const { pointerId } = ledger.contextPointers.upsertPointer({
    kind: "episode",
    parentSessionId: "chat",
    refId: "trip",
    title: "Rail tickets",
    summary: "Trip to Violet Harbour",
    state: "completed",
  });
  await ask("What was the harbour called?", [
    ["search_pointers", { query: "Harbour" }],
    ["peek_context", { pointerId }],
  ]);
  await until(() => finished() === 1);
  expect(work.requests[1]!.text).toContain("Violet Harbour");
  expect(JSON.parse(work.requests[2]!.text).at(-1).content).toContain("Violet Harbour");
  ledger.conversation.withhold("chat");
  await ask("Look again.", [["peek_context", { pointerId }]]);
  await until(() => finished() === 2);
  expect(JSON.parse(work.requests.at(-1)!.text).at(-1).content).not.toContain("Violet Harbour");
  expect(ledger.contextPointers.getVisiblePointer(sessionId, pointerId)).toBeUndefined();
  expect(ledger.conversation.has(sessionId)).toBe(false);
});

test("the owner can stop work in chat from the verified line", async () => {
  const { work, ask, finished, socket } = await setup();
  const release = work.holdWorkers();
  try {
    work.followInChat([write("Check the tide")]);
    socket.send({
      ...task("chat", socket.epoch, "tide", "Check the tide table"),
      source: "android",
    });
    await until(() => work.workers.length === 1);
    await ask("Stop checking the tide.", [["stop_other_work", { work_id: "task-tide" }]]);
    await until(() => finished() === 1);
    expect(work.requests[1]!.text).toContain("Check the tide table");
    expect(work.requests[1]!.text).toContain("task-tide");
    expect(work.state("tide")).toBe("cancelled");
  } finally {
    release();
  }
});
