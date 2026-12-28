import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { cardScreen } from "./card-screen-fixture.ts";
import { task } from "./brain-driver-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import {
  FakePhoneRealtime,
  openCall,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import { startTypedWork, type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const passphrase = "copper maple lantern";
const sessionId = "phone-line-fixture";
const line = {
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};
async function setup({ unlock = true } = {}) {
  const calls = new FakePhoneRealtime();
  const work = await startTypedWork({ openAiRealtime: calls }, { isOn: true });
  const { runtime, ledger } = work;
  enrollPhone(ledger, "pocket");
  const { socket } = await work.owner("chat", "pocket", {
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  const screen = cardScreen(socket, "chat", "android");

  await putPhoneLineSettings(runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    ownerPassphrase: passphrase,
  });
  const phone = await connect(runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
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
  if (unlock) {
    await say(passphrase);
    expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  }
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
  return { work, ledger, ask, finished, socket, screen, phone, calls, providerSessionId };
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

const order = {
  shop: "Gallery, gallery.example",
  items: [{ name: "Poster", quantity: 1 }],
  total: 12,
  currency: "EUR",
};
for (const decision of ["approve", "deny"] as const)
  test.each(["purchase", "message"] as const)(
    `the owner's app can ${decision} the %s card from the unlocked line`,
    async (kind) => {
      const { work, screen, ask, finished, phone } = await setup();
      await ask(kind === "purchase" ? "Buy the gallery poster." : "Send the directions.", [
        kind === "purchase" ? [PURCHASE_CARD_TOOL, order] : write("Take the ferry"),
      ]);
      await until(() => screen.shown().open.length > 0 || finished() > 0);
      const card = screen.shown().open.at(0);

      expect(card?.sessionId).toBe(sessionId);
      expect(work.notes).toEqual([]);
      expect(phone.messages.filter((m) => m.type === "action.approval" && m.approval)).toEqual([]);
      const reply = screen.approval(card!, decision);
      screen.elsewhere(reply);
      expect(await screen.reply(reply)).toMatchObject({ type: "command" });
      await until(() => finished() === 1);
      expect(work.notes).toEqual(
        kind === "message" && decision === "approve" ? ["send_message Take the ferry"] : [],
      );
      await screen.noneOpen();
      expect(screen.shown().decided).toMatchObject([
        { cardId: card!.cardId, outcome: decision === "approve" ? "approved" : "declined" },
      ]);
    },
  );

test("the app can answer after the line has hung up", async () => {
  const { work, screen, ask, finished, phone } = await setup();
  await ask("Send the directions.", [write("Take the ferry")]);
  const card = await screen.sees();
  expect(
    (await openAiCall(work.runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
  ).toBe(true);
  phone.close();
  await until(() => !work.runtime.appConnected(sessionId));
  const reply = screen.approval(card);
  screen.elsewhere(reply);
  expect(await screen.reply(reply)).toMatchObject({ type: "command" });
  await until(() => finished() === 1);
  expect(work.notes).toEqual(["send_message Take the ferry"]);
});

test("an owner who opens their app later gets the pending card", async () => {
  const { work, ask, finished, socket } = await setup();
  socket.close();
  await until(() => !work.runtime.appConnected("chat"));
  await ask("Buy a poster.", [[PURCHASE_CARD_TOOL, order]]);
  await until(() => work.runtime.waitingCards(sessionId).length > 0 || finished() > 0);
  expect(finished()).toBe(0);
  const owner = await work.owner("chat", "pocket", {
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  const back = cardScreen(owner.socket, "chat", "android");
  const card = await back.sees();
  const reply = back.approval(card, "deny");
  back.elsewhere(reply);
  expect(await back.reply(reply)).toMatchObject({ type: "command" });
  await until(() => finished() === 1);
});

for (const ending of [true, false])
  test(`words with the passphrase are kept private and the owner is told (hanging up: ${ending})`, async () => {
    const { work, ledger, phone, calls, providerSessionId } = await setup({ unlock: false });
    const turn = {
      voiceSessionId: sessionId,
      providerSessionId,
      startMs: 1000,
      role: "user" as const,
      text: passphrase + ". Cancel the ferry.",
      sources: [],
    };
    const record = () => work.runtime.recordPhoneTurn(turn);
    if (ending) {
      let saving: Promise<void> | undefined;
      const close = calls.closeCall.bind(calls);
      calls.closeCall = (id) => {
        saving = record();
        close(id);
      };
      expect(
        (await openAiCall(work.runtime, "DELETE", { sessionId, connectionEpoch: phone.epoch })).ok,
      ).toBe(true);
      expect(saving).toBeDefined();
      await saving;
    } else {
      await record();
      expect(work.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
    }
    const notice = ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    expect(notice).toMatchObject([{ summary: expect.stringContaining("again") }]);
    const saved = JSON.stringify([notice, await settledTurn(ledger, sessionId, turn)]);
    expect(saved).not.toContain("maple");
    expect(saved).not.toContain("ferry");
    expect(work.requests).toEqual([]);
  });

test("no request notice for a failed attempt or just the passphrase", async () => {
  const { work, ledger, providerSessionId } = await setup({ unlock: false });
  for (const [idx, text] of ["Please cancel the ferry.", passphrase + "!"].entries())
    await work.runtime.recordPhoneTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      startMs: idx * 1000,
      role: "user",
      text,
      sources: [],
    });
  expect(work.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  expect(ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toEqual([]);
});
