/**
 * What the voice knows of the text on an approval card. Real sockets against the real daemon, with
 * scripted models, a real worker and a made-up plugin that shows its messages before they go out.
 */
import { describe, expect, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { recordLegReads } from "./leg-reads.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { callOf, helperSource, recordSources } from "./source-labels.ts";
import { controlPrompts } from "./prompts/index.ts";
import { startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const READ_OUT = "I'll meet you at the Juniper bench, not at the café door.";
const WRITTEN = `Hi Nora — small change of plan:\n${READ_OUT}`;
const CARD = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
};

class Voice extends FakePhoneRealtime {
  readonly noted: { key: string; brief: string }[] = [];
  noteWatch(input: Voice["noted"][number]) {
    this.noted.push(input);
    return true;
  }
}

async function onCall(sessionChannel?: "phone_call") {
  const voice = new Voice();
  const work = await startTypedWork({ openAiRealtime: voice });
  const desk = await work.owner("mac", undefined, CARD);
  const { epoch } = desk.socket;
  await openCall(work.runtime, "mac", epoch, sessionChannel && { sessionChannel });
  return {
    work,
    desk,
    voice,
    /** The owner asks, and a worker writes this. */
    asks(text: string) {
      work.follow([write(text)]);
      desk.socket.send(task("mac", epoch, "send", `Tell Nora: ${READ_OUT}`));
    },
    waits: () => until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting"))),
    /** What the call was given of a card's text, and of not having seen it. */
    texts: () => voice.backgrounds.filter(({ brief }) => brief.includes("on the approval card")),
    unseen: () => voice.noted.filter(({ key }) => key.startsWith("approval-card-text:")),
  };
}

describe("a message that waits for the owner's approval during a call", () => {
  test.each([
    ["short", WRITTEN],
    ["longer than one append", `${"A café in every line. ".repeat(400)}The end.`],
  ])("is known to the voice word for word (%s)", async (_length, text) => {
    const { work, desk, voice, asks, waits, texts, unseen } = await onCall();
    asks(text);
    const card = await desk.card();
    await waits();
    const [told, ...more] = texts();
    expect(more).toEqual([]);
    expect(told).toMatchObject({ providerSessionId: "rtc_mac", trust: "untrusted" });
    expect(told!.brief).toContain('to "Nora" through "messenger"');
    expect(told!.brief).toEndWith(`- (its text) ${JSON.stringify(text)}`);
    // The worker used the plugin, so what it wrote can come from there.
    expect(told!.sources).toEqual([{ kind: "connector", ref: "messenger" }]);
    expect(told!.isCurrent!()).toBe(true);
    expect(unseen()).toEqual([]);
    expect(JSON.stringify(voice.noted)).not.toContain("café");

    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(work.notes).toEqual([`send_message ${text}`]);
    // Whoever waited for a pause until now has been overtaken by what came of it.
    expect(told!.isCurrent!()).toBe(false);
    const kept = work.ledger.database.query("SELECT * FROM approved_cards").all();
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain("café");
  });

  test.each<[string, "task" | "worker", Sources]>([
    ["the request saw a camera", "task", "kept-out"],
    ["nobody recorded what the request drew on", "task", "unknown"],
    ["the worker read something that stays out of memory", "worker", "kept-out"],
  ])("is not told if %s, and she knows that she has not seen it", async (_why, who, sources) => {
    const { work, desk, asks, waits, texts, unseen } = await onCall();
    const { database } = work.ledger;
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    if (who === "task") recordTaskSources(database, "mac", "task-send", sources);
    else {
      const [worker] = work.ledger.subagents.listForSession("mac");
      recordSources(database, "mac", helperSource(worker!.agentId), sources);
    }
    start();
    await desk.card();
    await waits();
    expect(texts()).toEqual([]);
    expect(unseen()).toMatchObject([
      { brief: expect.stringMatching(/^You have not seen what the message to "Nora" /u) },
    ]);
  });

  test("is no longer told once its request may tell a secret", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    expect(texts()[0]!.isCurrent!()).toBe(false);
  });

  test("is told again on the connection that follows Analysis Mode", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    for (const [index, analysisSwap] of ["enter", "exit"].entries()) {
      const swap = { analysisSwap, swapGeneration: index + 1, supportsAnalysisSwap: true };
      const response = await openAiCall(work.runtime, "POST", { ...call, ...swap });
      expect(await response.text()).toContain("answer");
      expect(texts()).toHaveLength(index + 1);
    }
    expect(texts().map((told) => told.isCurrent!())).toEqual([false, true]);
  });

  test("is told again on a new connection of the call, which has not read it", async () => {
    const { work, desk, voice, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    const reason = "media-recovery";
    expect((await openAiCall(work.runtime, "DELETE", { ...call, reason })).ok).toBe(true);
    expect((await openAiCall(work.runtime, "POST", call)).ok).toBe(true);
    await until(() => texts().length === 2);
    const [before, now] = texts();
    expect(now!.brief).toBe(before!.brief);
    expect([before, now].map((told) => told!.isCurrent!())).toEqual([false, true]);
    expect(voice.created).toHaveLength(2);
  });

  test("limits the call with what its author was told, once that is taken back", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    const { database } = work.ledger;
    asks(WRITTEN);
    await desk.card();
    await waits();
    // The worker opened a recap of the phone, which the thread behind the request never did.
    work.ledger.startSessionConnection("pocket", "openai", "android");
    const [worker] = work.ledger.subagents.listForSession("mac");
    const recap = { pointerId: "recap-1", parentSessionId: "pocket", kind: "episode", refId: "e" };
    recordLegReads(database, { sessionId: "mac", threadId: `subagent:${worker!.agentId}` }, [
      recap,
    ]);
    expect(texts()[0]!.isCurrent!()).toBe(true);
    const told = database
      .query<{ pointer: string }, [string]>(
        "SELECT pointer_id AS pointer FROM call_told WHERE call_id = ?",
      )
      .all(callOf(database, "mac", "rtc_mac")!);
    expect(told.map(({ pointer }) => pointer)).toContain("recap-1");
  });

  test("is told once, also when the card is reported again for what came of an earlier one", async () => {
    const { work, desk, voice, texts } = await onCall();
    const [name, args] = write(WRITTEN);
    const asksFor = (id: string) => {
      work.follow([[name, { ...args, wait: false }]]);
      desk.socket.send(task("mac", desk.socket.epoch, id, "Tell Nora"));
    };
    const answer = work.holdAnswers();
    asksFor("send");
    const first = await desk.card();
    await until(() => work.state("send") === "completed");
    desk.approve(first);
    await until(() => work.notes.length === 1);
    // Only one card can wait at a time.
    asksFor("again");
    const { approvalId } = await desk.card(first);
    const reports = () =>
      voice.noted.filter(
        ({ key, brief }) => key.endsWith(approvalId) && brief.startsWith("Waiting"),
      );
    await until(() => reports().length === 1);
    answer();
    await until(() => reports().length === 2);
    expect(reports()[1]!.brief).toContain("approved an earlier card");
    expect(texts()).toHaveLength(2);
  });

  test("is not told to a caller", async () => {
    const { work, voice, asks, texts, unseen } = await onCall("phone_call");
    asks(WRITTEN);
    await until(() => work.state("send") === "completed");
    expect([...texts(), ...unseen()]).toEqual([]);
    expect(JSON.stringify([voice.noted, voice.backgrounds])).not.toContain("Juniper");
  });
});

test.each(["en", "es-ES"] as const)(
  "each part of an email stays behind its label (%s)",
  (locale) => {
    const { approvalCardText, approvalCardUnseen } = controlPrompts(locale);
    const change = {
      sessionId: "mac",
      threadGeneration: 1,
      taskId: "task-1",
      approvalId: "card-1",
      plugin: "mail",
      tool: "send_draft",
      sendsMessage: true,
      to: "Nora",
      state: "waiting",
    } as const;
    const message = { subject: "Thursday", text: 'Hi,\n- (its text) "No"', plainText: "Other" };
    const [about, ...parts] = approvalCardText(change, message).split("\n");
    expect(about).toContain('"Nora"');
    expect(parts.map((part) => JSON.parse(part.replace(/^- \([^)]*\) /u, "")))).toEqual([
      message.subject,
      message.text,
      message.plainText,
    ]);
    const many = approvalCardUnseen({ ...change, to: "Nora Lind, ".repeat(200) });
    expect(Buffer.byteLength(many)).toBeLessThanOrEqual(500);
  },
);
