/**
 * The owner has the assistant end the call. That she says so is no promise of work once it has
 * happened, while whatever else was asked for or promised still gets done.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type FunctionCall, OpenAiLiveGateway } from "./index.ts";
import { createPromiseJudge, type TurnIntent } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const HANG_UP = "Okay, hang up now.";
const WITH_JOB = "Hang up, and put oat milk on the list.";
const JOB = "The ferns need water on Friday.";
const { hangUpFailed } = openAiPrompts("en");

/** `intents` settles what the words mean on the call. She promises something with every reply. */
async function call(
  intents: Record<string, TurnIntent>,
  {
    fails = false,
    judgesAfterMs = 5_500,
    phone,
    takesOn = () => 0.9,
  }: {
    fails?: boolean;
    judgesAfterMs?: number;
    phone?: "owner" | "caller";
    /** How sure the judge is that she promised something. */
    takesOn?: (isCallOver: boolean) => number;
  } = {},
) {
  const requests: FunctionCall[] = [];
  /** The words that a promise was looked for in, with whether the judge knew that the call is over. */
  const judged: [said: string, isCallOver: boolean][] = [];
  /** The words that were read for what they ask, with the same. */
  const read: [said: string, isCallOver: boolean][] = [];
  const errors: unknown[] = [];
  const socket = new FakeSocket();
  let atMs = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    isExternalPhoneSession: () => phone === "caller",
    timing: {
      userTurnGapMs: 20,
      assistantTurnGapMs: 20,
      missedDelegationMs: judgesAfterMs,
      orphanDelegationMs: 0,
    },
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async ({ dialogue, isCallOver }) => {
      const { text } = dialogue.at(-1)!;
      read.push([text, isCallOver === true]);
      return intents[text] ?? "none";
    },
    judgePromise: createPromiseJudge({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        const { questions, input } = JSON.parse(String(init.body));
        const text = JSON.stringify(input);
        const said = [HANG_UP, WITH_JOB, JOB].find((words) => text.includes(words))!;
        const isCallOver = questions.length > 1;
        judged.push([said, isCallOver]);
        return Response.json({
          answers: questions.map(({ name }: { name: string }) =>
            name === "takes_on"
              ? { choice: "takes_on", confidence: takesOn(isCallOver) }
              : { choice: said === HANG_UP ? "nothing" : "more", confidence: 0.9 },
          ),
        });
      }) as unknown as typeof fetch,
    }),
    onFunctionCall: async (request) => {
      requests.push(request);
      if (request.name !== "end_voice_call") return;
      if (fails) throw new Error("There is no active voice call to end.");
      gateway.requestCallEnd(
        { voiceSessionId: "session" },
        { onEnd: () => void gateway.closeCall("session", { hungUp: true }) },
      );
    },
    onError: (error) => errors.push(error),
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    isMediaReconnect: false,
    ...(phone && { sessionChannel: "phone_call" as const }),
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  const speak = (role: "input" | "output", delta: string) =>
    socket.emit({
      type: `session.${role}_transcript.delta`,
      event_id: crypto.randomUUID(),
      delta,
      start_ms: (atMs += 1_000),
      end_ms: atMs + 500,
    });
  return {
    gateway,
    socket,
    requests,
    judged,
    read,
    errors,
    work: () => requests.filter(({ name }) => name !== "end_voice_call"),
    told: () =>
      socket.sent.flatMap(({ type, content }) =>
        type === "session.commentary.append" ? [JSON.stringify(content)] : [],
      ),
    says: (words: string) => speak("input", words),
    sheSays: (words: string) => speak("output", words),
    hangUp: () => gateway.closeCall("session", { hungUp: true }),
  };
}

test("a hang-up that worked leaves nothing to do", async () => {
  const c = await call({ [HANG_UP]: "hangup" });
  c.says(HANG_UP);
  c.sheSays("Sure, I'll hang up. Bye!");
  await until(() => c.judged.length > 0);
  await Bun.sleep(5_000);
  expect(c.requests.map(({ name }) => name)).toEqual(["end_voice_call"]);
  expect(c.judged).toEqual([[HANG_UP, true]]);
  expect(c.told()).toEqual([]);
  expect(c.errors).toEqual([]);
});

test.each([
  ["once the call is over", 5_500, true],
  ["while it is still ending", 500, undefined],
] as const)("a job in the same sentence goes on, judged %s", async (_, judgesAfterMs, isOver) => {
  const c = await call({ [WITH_JOB]: "hangup" }, { judgesAfterMs });
  c.says(WITH_JOB);
  c.sheSays("It goes on the list, and I'll hang up. Bye!");
  await until(() => c.work().length > 0);
  await Bun.sleep(5_000);
  expect(c.work()).toMatchObject([{ name: "delegate_to_operator", instruction: WITH_JOB }]);
  expect(c.work()[0]!.afterHangUp).toBe(isOver);
  expect(c.judged).toEqual([[WITH_JOB, true]]);
  expect(c.errors).toEqual([]);
});

test("a job promised a turn earlier goes on, and the hang-up after it adds no promise", async () => {
  const c = await call({ [HANG_UP]: "hangup" });
  c.says(JOB);
  c.sheSays("I'll remind you on Friday.");
  await Bun.sleep(400);
  c.says(HANG_UP);
  c.sheSays("Hanging up. Bye!");
  await until(() => c.work().length > 0);
  await Bun.sleep(5_000);
  expect(c.work()).toMatchObject([
    {
      name: "delegate_to_operator",
      instruction: `${JOB}\n${HANG_UP}`,
      afterHangUp: true,
      promised: [{ reply: "I'll remind you on Friday." }],
    },
  ]);
  expect(c.judged).toContainEqual([HANG_UP, true]);
});

test.each([
  ["as sure", () => 0.9],
  ["less sure", (isCallOver: boolean) => (isCallOver ? 0.59 : 0.9)],
  [
    "not to be reached",
    (isCallOver: boolean) => {
      if (isCallOver) throw new Error("offline");
      return 0.9;
    },
  ],
])("a promise read during the call stays one, the judge now %s", async (_, takesOn) => {
  const c = await call({ [HANG_UP]: "hangup" }, { judgesAfterMs: 500, takesOn });
  c.says(JOB);
  c.sheSays("I'll remind you on Friday.");
  await Bun.sleep(650);
  c.says("Thanks so much.");
  await Bun.sleep(600);
  // It was found, and waits because of the words that came after it.
  expect(c.judged).toEqual([[JOB, false]]);
  expect(c.work()).toEqual([]);
  c.says(HANG_UP);
  c.sheSays("Bye now.");
  await until(() => c.work().length > 0);
  await Bun.sleep(5_000);
  expect(c.judged).toContainEqual([JOB, true]);
  expect(c.work()).toMatchObject([
    { name: "delegate_to_operator", instruction: expect.stringContaining(JOB) },
  ]);
});

test("a hang-up that failed concludes the handoff that asked for it", async () => {
  const c = await call({ [HANG_UP]: "hangup" }, { fails: true });
  c.says(HANG_UP);
  c.socket.emit({
    type: "session.delegation.created",
    event_id: "handoff",
    delegation: { id: "item_hang_up", type: "delegation", target: "client" },
  });
  await until(() => c.told().length > 0);
  expect(c.requests).toMatchObject([{ name: "end_voice_call", providerCallId: "item_hang_up" }]);
  const told = c.socket.sent.filter(({ type }) => type === "session.commentary.append");
  expect(told).toMatchObject([{ delegation_id: "item_hang_up", content: hangUpFailed }]);
  c.gateway.closeCall("session");
});

test("a hang-up that failed is told at once, and her word on it is still open", async () => {
  const c = await call({ [HANG_UP]: "hangup" }, { fails: true });
  c.says(HANG_UP);
  c.sheSays("Sure, I'll hang up. Bye!");
  await until(() => c.work().length > 0);
  expect(c.told()).toEqual([expect.stringContaining(hangUpFailed)]);
  // The call goes on, so nobody tells the judge that it is over.
  expect(c.judged).toEqual([[HANG_UP, false]]);
  expect(c.work()).toMatchObject([{ name: "delegate_to_operator", instruction: HANG_UP }]);
  expect(c.work()[0]!.afterHangUp).toBeUndefined();
  expect(c.errors).toHaveLength(1);
  c.gateway.closeCall("session");
});

test("nobody is told that it failed if the call has ended meanwhile", async () => {
  const c = await call({ [HANG_UP]: "hangup" }, { fails: true });
  c.says(HANG_UP);
  c.sheSays("Sure, I'll hang up. Bye!");
  await until(() => c.requests.length > 0);
  c.hangUp();
  await until(() => c.judged.length > 0);
  await Bun.sleep(5_000);
  expect(c.judged).toEqual([[HANG_UP, true]]);
  expect(c.work()).toEqual([]);
});

test("the owner's own line is no different when they put the phone down first", async () => {
  const c = await call({}, { phone: "owner" });
  c.says(HANG_UP);
  c.sheSays("Sure, I'll hang up. Bye!");
  await Bun.sleep(400);
  c.hangUp();
  await until(() => c.judged.length > 0);
  await Bun.sleep(5_000);
  expect(c.judged).toEqual([[HANG_UP, true]]);
  expect(c.requests).toEqual([]);
});

test("words that the hang-up overtook are judged as on a call that is over", async () => {
  const c = await call({});
  c.says(HANG_UP);
  c.hangUp();
  await until(() => c.read.length > 0);
  await Bun.sleep(5_000);
  expect(c.read).toEqual([[HANG_UP, true]]);
  expect(c.requests).toEqual([]);
});

test("on a call with somebody else no promise is looked for", async () => {
  const c = await call({}, { phone: "caller" });
  c.says(HANG_UP);
  c.sheSays("Sure, I'll hang up. Bye!");
  await Bun.sleep(400);
  c.hangUp();
  await Bun.sleep(5_000);
  expect([c.judged, c.work()]).toEqual([[], []]);
});
