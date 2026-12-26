/** A saved draft, a live card and a card answered elsewhere on a real daemon call. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { CARDS, startTypedWork, write, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const cards = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
const offered = "Thanks so much for the samples!";
const saved = "Hi Nora, thank you for the samples. I'll look through them tonight.";
const question = "Shall I send it as it stands?";

async function onCall() {
  const updates: string[] = [];
  const voice = Object.assign(new FakePhoneRealtime(), {
    noteWatch: ({ key, brief }: { key: string; brief: string }) => {
      if (key.startsWith("approval-card:")) updates.push(brief);
      return true;
    },
  });
  const work = await startTypedWork({
    openAiRealtime: voice,
    judgeAskedMessage: async () => "aligned",
  });
  const owner = await work.owner("desk", undefined, cards);
  const epoch = owner.socket.epoch;
  await openCall(work.runtime, "desk", epoch);
  let line = 0;
  function say(text: string, role: "user" | "assistant" = "user") {
    const eventId = `voice:rtc_desk:${role}:${++line}`;
    work.ledger.appendEvent("desk", epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
      payload: { turnId: eventId, text },
    });
  }
  async function ask(instruction: string, steps: Step[]) {
    work.follow(steps);
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "desk",
      providerSessionId: "rtc_desk",
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
    });
  }
  return { work, owner, voice, updates, say, ask };
}

test("a worker calls a saved draft pending, but the voice gets the real state and the exact question", async () => {
  const { work, voice, updates, say, ask } = await onCall();
  const request = "Thank Nora for the samples. Put it however you like.";
  say(request);
  say(offered, "assistant");
  say("Yes, that sounds lovely.");
  let toolResult: unknown;
  work.helpWith(async (tools) => {
    toolResult = await tools.invoke(
      "codemode",
      { code: `return await tools.messenger.save_draft(${JSON.stringify({ text: saved })});` },
      { toolCallId: "save" },
    );
    await tools.invoke(
      "report_result",
      {
        outcome: "answered",
        decision: `Pending approval. Exact text: ${saved}`,
        reference: "awaiting_confirmation",
        uncertain: question,
      },
      { toolCallId: "file", sources: [] },
    );
    return "Pending approval.";
  });
  await ask(request, [write(saved), { says: question }]);
  await until(() => voice.outputs.length > 0);
  const note = () =>
    voice.backgrounds.find(({ brief }) => brief.includes("awaiting_confirmation"))?.brief;
  await until(note);
  expect(work.notes).toEqual(["save_draft " + saved]);
  expect(updates).toEqual([]);
  expect(note()).toContain(saved);
  expect(note()).toContain(question);
  expect(note()).toContain("This worker has no card waiting");
  expect(JSON.stringify(toolResult)).toContain("No message approval was requested");
  expect(work.requests[0]!.sentTools).toContain("Only the send call");
});

test("a yes to the first wording cannot send changed words and a phone tap settles the open card once", async () => {
  const { work, voice, owner, updates, say, ask } = await onCall();
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner("pocket", "phone", cards);
  const screen = cardScreen(phone.socket, "pocket", "android");
  const request = "Thank Nora for the samples. Put it however you like.";
  say(request);
  say(offered, "assistant");
  say("Yes, send that.");
  const [name, args] = write(saved);
  await ask(request, [
    [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: offered }] } }],
  ]);
  const waiting = await owner.card();
  const shown = await screen.sees(waiting.approvalId);
  expect(shown.card).toMatchObject({ args: { message: { text: saved } } });
  await until(() => updates.length > 0);
  expect(updates[0]).toContain("Waiting for an answer");
  expect(work.notes).toEqual([]);
  const tap = screen.approval(shown);
  screen.elsewhere(tap);
  expect(await screen.reply(tap)).toMatchObject({ outcome: { status: "succeeded" } });
  await until(() => updates.some((text) => text.includes("plugin has answered")));
  await screen.noneOpen();
  await until(() => voice.outputs.length > 0);
  expect(updates.at(-1)).toContain("The owner approved it");
  expect(work.notes).toEqual(["send_message " + saved]);
});

test("the owner's own exact words on the call still go without a card", async () => {
  const { work, voice, updates, say, ask } = await onCall();
  const request = `Tell +12025550101: ${offered}`;
  say(request);
  const [name, args] = write(offered);
  await ask(request, [
    [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: offered }] } }],
  ]);
  await until(
    () => voice.outputs.length || updates.some((text) => text.includes("Waiting for an answer")),
  );
  expect(work.notes).toEqual(["send_message " + offered]);
  expect(updates.every((text) => !text.includes("Waiting for an answer"))).toBe(true);
});
