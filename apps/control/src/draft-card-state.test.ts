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
  expect(note()).toContain("Draft 1 is saved. No send card is open for it.");
  expect(JSON.stringify(toolResult)).toContain("Draft 1 is saved. No send card is open for it.");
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

const saveFirst = `await tools.messenger.save_draft({ text: ${JSON.stringify(saved)} });`;
const sendFirst = `await tools.messenger.send_message({text: ${JSON.stringify(saved)}, proof: "v1"});`;
const saveSecond = `await tools.messenger.save_draft({ text: ${JSON.stringify(offered)} });`;
const noCard = "No send card is open for it.";

for (const mode of ["approved", "direct", "full", "archive", "two"] as const) {
  test(`only unsent drafts get a no-card fact in the worker and voice results (${mode})`, async () => {
    const { work, owner, voice, say, ask } = await onCall();
    if (mode === "full" || mode === "two")
      work.ledger.plugins.upsertInstallation({
        plugin: "messenger",
        enabled: true,
        permissionTier: "full_access",
      });
    const request = mode === "direct" ? `Tell +12025550101: ${saved}` : "Handle my messages.";
    say(request);
    const code =
      mode === "archive"
        ? "await tools.messenger.archive({});"
        : saveFirst + (mode === "two" ? saveSecond : "") + sendFirst;
    let result: unknown;
    work.helpWith(async (tools) => {
      result = await tools.invoke("codemode", { code }, { toolCallId: "work" });
      await tools.invoke(
        "report_result",
        { outcome: "answered", decision: "I finished", reference: "the recorded calls" },
        { toolCallId: "file", sources: [] },
      );
      return "Done.";
    });
    const [name, args] = write(saved);
    const job: Step =
      mode === "direct"
        ? [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: saved }] } }]
        : [name, args];
    await ask(request, [job, "answers"]);
    if (mode === "approved") owner.approve(await owner.card());
    await until(() => voice.outputs.length > 0);
    const note = () =>
      voice.backgrounds.findLast(({ brief }) => brief.includes("the recorded calls"))?.brief;
    await until(note);
    expect(work.notes).toEqual(
      mode === "archive"
        ? ["archive"]
        : [
            `save_draft ${saved}`,
            ...(mode === "two" ? [`save_draft ${offered}`] : []),
            `send_message ${saved}`,
          ],
    );
    for (const text of [JSON.stringify(result), note()!, work.requests.at(-1)!.text]) {
      expect(text).not.toContain("No message approval was requested");
      expect(text).not.toContain("This worker has no card waiting");
      expect(text).not.toContain("Draft 1 is saved.");
      if (mode === "two") expect(text).toContain(`Draft 2 is saved. ${noCard}`);
      else expect(text).not.toContain(noCard);
    }
  });
}

test("a filed result changes as the card opens and closes, without a second filing", async () => {
  const { work, owner, voice, say, ask } = await onCall();
  const go = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = "Send Nora a thank-you.";
  say(request);
  work.helpWith(async (tools) => {
    await tools.invoke("codemode", { code: saveFirst }, { toolCallId: "save" });
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision: saved, reference: "saved a draft" },
      { toolCallId: "file", sources: [] },
    );
    // The call refreshes the filed result before the next tool is used.
    work.runtime.workerResultsChanged("desk");
    await go.promise;
    await tools.invoke("codemode", { code: sendFirst }, { toolCallId: "send" });
    await finish.promise;
    return "Finished.";
  });
  const latest = () =>
    voice.backgrounds.findLast(({ brief }) => brief.includes("saved a draft"))?.brief;
  try {
    await ask(request, [write(saved), "answers"]);
    await until(latest);
    expect(latest()).toContain(noCard);
    go.resolve();
    const card = await owner.card();
    await until(() => latest()?.includes("The send card for draft 1 is open."));
    expect(latest()).not.toContain(noCard);
    owner.approve(card, "deny");
    await until(() => latest()?.includes("declined"));
    expect(latest()).not.toContain("The send card for draft 1 is open.");
    expect(latest()).not.toContain(noCard);
    expect(work.notes).toEqual([`save_draft ${saved}`]);
  } finally {
    go.resolve();
    finish.resolve();
  }
});
