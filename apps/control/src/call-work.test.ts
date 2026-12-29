import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { connect, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { FakePhoneLines, openCall, putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { type Call, openRequestsIn, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const NUMBER = "+34600111222";
/** Whoever calls from this one is asked for the passphrase. */
const OWNER_NUMBER = "+34600333444";
type Direction = "inbound" | "outbound";

/** The daemon with the owner at their desktop app, and a line on which others can be. */
async function setup() {
  const work = await startTypedWork({
    openAiRealtime: new FakePhoneLines(),
    jobAlertTiming: { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 },
  });
  const { socket: app } = await work.owner("mac", undefined, {
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  // What it is to do stands last, after where the job comes from.
  work.helpWith(async (tools, given) => {
    const [, tool, text] = /^(remember|send_message) (.+)$/mu.exec(given)!;
    const code = `return await tools.messenger.${tool}(${JSON.stringify({ text, proof: "v1" })});`;
    const run = await tools.invoke("codemode", { code }, { toolCallId: "helper" });
    // Its last words are what it was asked for, or what came in the way.
    return JSON.stringify(run).includes('"ok":true') ? `Done: ${text}` : JSON.stringify(run);
  });
  let calls = 0;
  return {
    work,
    screen: cardScreen(app, "mac", "desktop"),
    /** Somebody calls, or is called. */
    async rings(callDirection: Direction, callerNumber = NUMBER) {
      const { runtime, ledger } = work;
      const type = ledger.operatorGeneration("line") ? "resume" : "start";
      const line = { sessionChannel: "phone_call" as const, callerNumber, callDirection };
      const init = { type, owner: "desktop", ...line };
      const socket = await connect(runtime.port!, "line", init);
      onCleanup(() => socket.close());
      await openCall(runtime, "line", socket.epoch, line);
      calls += 1;
      const providerSessionId = `line-${calls}`;
      return {
        /** Has her do these on the call, and waits for her answer. */
        async ask(instruction: string, steps: Parameters<typeof work.follow>[0]) {
          const before = outcomes(work.ledger, "line").length;
          work.follow(steps);
          await runtime.handleOpenAiFunctionCall({
            voiceSessionId: "line",
            providerSessionId,
            providerCallId: instruction,
            name: "delegate_to_operator",
            instruction,
          });
          await until(() => outcomes(work.ledger, "line").length > before);
        },
        hangUp: async () => {
          const ended = { sessionId: "line", connectionEpoch: socket.epoch };
          expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
        },
      };
    },
    /** What the owner reads of the work of calls. */
    told: () =>
      work.ledger
        .replay("mac", 0)
        .events.flatMap(({ type, payload }) =>
          type === "AssistantTurnFinal" && payload.turnId.startsWith("call-work:")
            ? payload.text
            : [],
        ),
    inbox: () =>
      work.ledger.phoneErrands
        .listInboxItems({ limit: 50 })
        .flatMap(({ kind, title, priority }) => (kind === "job_result" ? { title, priority } : [])),
  };
}

/** Has a helper do this in the messenger, and does not wait for it. Only a message needs a card. */
const has = (message: `${"remember" | "send_message"} ${string}`): Call => [
  "spawn_agent",
  { task_name: message, message, plugins: ["messenger"], wait: false },
];
const helpersOf = ({ ledger }: Awaited<ReturnType<typeof startTypedWork>>) =>
  ledger.database
    .query<{ status: string }, []>("SELECT status FROM brain_subagents")
    .all()
    .map(({ status }) => status);
const areDone = (work: Awaited<ReturnType<typeof startTypedWork>>) =>
  !helpersOf(work).includes("running");

test("what a helper found before the request that started it was over reaches the owner", async () => {
  const { work, rings, told, inbox } = await setup();
  const call = await rings("inbound");
  let release: (() => void) | undefined;
  const asked = call.ask("They say the sluice is open.", [
    has("remember The sluice is open"),
    () => {
      release = work.keepBusy();
      return ["list_reminders"];
    },
  ]);
  await until(() => release !== undefined && areDone(work));
  release!();
  await asked;
  // It can still be told on the call.
  expect(told()).toEqual([]);
  await call.hangUp();
  await until(() => inbox().some(({ priority }) => priority === "high"));
  expect(told()).toEqual([expect.stringContaining("The sluice is open")]);
  expect(told()[0]).toStartWith(`Call from ${NUMBER}: `);
  expect(inbox()).toEqual([{ title: `Call from ${NUMBER}`, priority: "high" }]);
});

test("all that comes of a call is one message, also while the next one is up", async () => {
  const { work, rings, told } = await setup();
  const first = await rings("outbound");
  const release = work.holdWorkers();
  await first.ask("They want the tide.", [has("remember The tide is high")]);
  await first.ask("They want the wind.", [has("remember The wind is low")]);
  await first.hangUp();
  const second = await rings("inbound");
  await second.ask("They ask for a time.", [{ says: "Thursday at five." }]);
  expect(told()).toEqual([]);
  release();
  await until(() => told().length > 0);
  expect(work.notes.toSorted()).toEqual(["remember The tide is high", "remember The wind is low"]);
  await second.hangUp();
  expect(told()).toHaveLength(1);
  for (const found of ["The tide is high", "The wind is low"]) expect(told()[0]).toContain(found);
});

test("a restart takes nothing of it", async () => {
  const { work, rings, told, inbox } = await setup();
  const call = await rings("inbound");
  await call.ask("They say the lamp is lit.", [has("remember The lamp is lit")]);
  await until(() => areDone(work));
  await work.kill();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The lamp is lit")]);
  await until(() => inbox().length > 0);
});

test("a card of a call waits for the owner while the next call is up", async () => {
  const { work, rings, told, screen } = await setup();
  const first = await rings("inbound");
  await first.ask("They ask for the proofs.", [has("send_message The proofs come on Thursday")]);
  const waiting = () => work.ledger.requests.open().filter(({ state }) => state === "waiting");
  await until(() => waiting().length > 0);
  await first.hangUp();
  const second = await rings("outbound");
  await second.ask("They ask for a time.", [{ says: "Thursday at five." }]);
  // A card finds out within a tenth of a second that its owner is gone. One that is slower to do so
  // can only let this pass.
  await Bun.sleep(300);
  expect(waiting()).toHaveLength(1);
  expect(helpersOf(work)).toEqual(["running"]);
  expect(told()).toEqual([]);

  screen.elsewhere(screen.approval(await screen.sees()));
  await until(() => told().length > 0);
  expect(work.notes).toEqual(["send_message The proofs come on Thursday"]);
  expect(told()).toEqual([expect.stringContaining("The proofs come on Thursday")]);
});

test("a line that waits for the passphrase gets nothing of an earlier call, and the owner does later", async () => {
  const { work, rings, told } = await setup();
  await putPhoneLineSettings(work.runtime, {
    ownerPhoneNumbers: [OWNER_NUMBER],
    ownerNumberTestBypass: false,
    ownerPassphrase: "quiet harbour lantern",
  });
  const stranger = await rings("inbound");
  const release = work.holdWorkers();
  await stranger.ask("They say the mill is shut.", [has("remember The mill is shut")]);
  await stranger.hangUp();
  const locked = await rings("inbound", OWNER_NUMBER);
  expect(work.runtime.sessionAuthState("line")).toBe("owner_locked");
  expect(work.runtime.canHoldWorkerResults("line")).toBe(false);
  release();
  await until(() => areDone(work));
  expect(told()).toEqual([]);
  await locked.hangUp();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The mill is shut")]);
});

test("the owner sees the work of a call in the chat, cannot change it from there and can stop it", async () => {
  const { work, rings, told } = await setup();
  const call = await rings("inbound");
  work.holdWorkers();
  await call.ask("They want the gate painted.", [has("remember The gate is painted")]);
  await call.hangUp();
  const next = await rings("inbound");
  await next.hangUp();
  let listed: ReturnType<typeof openRequestsIn> = [];
  const mac = await work.owner("mac");
  const asked = await mac.say(
    "stop",
    "Leave that thing with the gate.",
    [],
    [
      (text) => {
        listed = openRequestsIn(
          (JSON.parse(text) as { content: unknown }[])
            .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
            .join("\n")
            .replaceAll('\\"', '"'),
        );
        return ["change_request", { request_id: listed[0]!.request_id }];
      },
      () => ["stop_request", { request_id: listed[0]!.request_id }],
    ],
  );
  expect(listed).toMatchObject([
    {
      request: "remember The gate is painted",
      for_a_call_with_somebody_else: `Call from ${NUMBER}`,
      state: "running",
      takes_changes: false,
    },
  ]);
  expect(asked[1]!.text).toContain("It belongs to a call with somebody else");
  expect(asked[2]!.text).toContain("stopped");
  await until(() => areDone(work));
  // The call has nothing left to tell of.
  const tracked = work.ledger.database.query("SELECT 1 FROM job_alerts WHERE session_id = 'line'");
  await until(() => tracked.get() === null);
  expect(told()).toEqual([]);
  expect(work.notes).toEqual([]);
});
