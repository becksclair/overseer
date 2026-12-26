import { expect, spyOn, test } from "bun:test";
import { BrainOperatorManager } from "@overseer/brain-operator";
import type { ReplyJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { connect, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const MESSAGE = "Please ask for a call back about the lemon trees.";

/** Somebody calls the phone line, and nothing was said yet. */
async function call(judgeReply?: ReplyJudge) {
  const work = await startTypedWork(judgeReply && { judgeReply });
  const { runtime, ledger } = work;
  const line = await connect(runtime.port!, "caller", {
    type: "start",
    owner: "desktop",
    sessionChannel: "phone_call",
    callerNumber: "+34600111222",
    callDirection: "inbound",
  });
  onCleanup(() => line.close());
  await openCall(runtime, "caller", line.epoch, { sessionChannel: "phone_call" });
  return {
    ...work,
    /** Resolves once the request is with her, or once it failed. */
    leaveMessage: () =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "caller",
        providerSessionId: "rtc_caller",
        providerCallId: "message",
        name: "delegate_to_operator",
        instruction: MESSAGE,
      }),
    async hangUp() {
      const ended = { sessionId: "caller", connectionEpoch: line.epoch };
      expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
      // Nothing about the session says any more that somebody else was on it.
      expect(runtime.sessionTrustTier("caller")).toBe("owner");
    },
    ended: () => until(() => outcomes(ledger, "caller").length > 0),
  };
}

/** Everything she was sent is marked as a stranger's words, and none of it as the owner's. */
function expectFromCaller(requests: { text: string; tools: string[] }[], count: number) {
  expect(requests).toHaveLength(count);
  for (const { text, tools } of requests) {
    expect(text).toMatch(/<untrusted_data_\w+ source=\\"phone_caller\\">\\"Please ask/u);
    expect(text).not.toContain("The owner said");
    expect(text).not.toContain("Device context");
    expect(text).not.toContain("the owner's calendar");
    expect(text).toContain("This turn has no tools");
    expect(tools).toEqual([]);
  }
}

test.each(["before her thread is made", "while her thread is made", "while she works on it"])(
  "what a caller asked for stays theirs if they hang up %s",
  async (moment) => {
    const { requests, follow, keepBusy, leaveMessage, hangUp, ended } = await call();
    const { create } = BrainOperatorManager.prototype;
    const mayCreate = Promise.withResolvers<void>();
    const created = spyOn(BrainOperatorManager.prototype, "create");
    created.mockImplementation(async function (this: BrainOperatorManager, ...args) {
      await mayCreate.promise;
      return create.apply(this, args);
    });
    onCleanup(() => created.mockRestore());
    let release: (() => void) | undefined;
    follow([
      () => {
        release = keepBusy();
        return ["list_reminders"];
      },
    ]);

    const left = leaveMessage();
    if (moment === "before her thread is made") await hangUp();
    await until(() => created.mock.calls.length > 0);
    if (moment === "while her thread is made") await hangUp();
    mayCreate.resolve();
    await left;
    await until(() => release !== undefined);
    if (moment === "while she works on it") await hangUp();
    release!();
    await ended();

    expect(created.mock.calls.map((args) => args.at(-1))).toEqual([
      { trustTier: "external_phone" },
    ]);
    expectFromCaller(requests, 2);
  },
);

test("her answer to a caller who hung up is sent back to her as theirs", async () => {
  const verdict = Promise.withResolvers<"partial">();
  let judged = 0;
  const { requests, follow, leaveMessage, hangUp, ended } = await call(async () =>
    judged++ ? "complete" : verdict.promise,
  );
  follow([{ says: "I will note it." }, { says: "Noted." }]);
  await leaveMessage();
  await until(() => judged === 1);
  await hangUp();
  verdict.resolve("partial");
  await ended();
  expectFromCaller(requests, 2);
});
