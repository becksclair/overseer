/**
 * After a reply that may have left something out, Overseer has her check it. That check is nobody's
 * request, so what the owner writes meanwhile ends it and runs at once. Real sockets against the
 * real daemon, with scripted models and a made-up plugin that counts what reached it.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { FIREWORKS_GLM_MODEL, type OperatorContract } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { WorkerResultStore } from "./worker-results.ts";
import { ApprovedCardStore } from "./approved-cards.ts";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  reset,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { everyCommit } from "./test-support.ts";
import { type Call, send, type Step, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const FILE = Buffer.from("Menu").toString("base64");
const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  reminderCreateCards: 1,
  conversationCards: 1,
};
const ASKS = { says: "Here is the message for Ana. Say the word and it goes." };
const CHECK = "An automatic check of your reply";
/** How her thread hears of it, and how the thread of another device does. */
const STOPPED_HERE = "started the last check of your reply by itself";
const STOPPED_ELSEWHERE = "while Overseer, by itself, had you check your last reply";
const DONE = "The plugin answered it without an error.";
const LIST: Call = ["list_reminders"];
/**
 * She waits for the worker that she started last. Its call ends once its card is up, so without this
 * the check of a reply can be over before the owner has answered.
 */
const WAITS: Step = (request) => [
  "wait_agent",
  { targets: [[...request.matchAll(/agentId\W+(ag_\w+)/gu)].at(-1)![1]] },
];

const CUT_OFF = "spawn_agent (had ended), wait_agent (was cut off).";

/** The provider names each call. */
class Calls extends FakePhoneRealtime {
  next = "rtc_mac";
  readonly noted: { key: string; brief: string; toSay?: () => string | undefined }[] = [];
  noteWatch(input: Calls["noted"][number]) {
    this.noted.push(input);
    return true;
  }
  override async createCall(input: Parameters<FakePhoneRealtime["createCall"]>[0]) {
    const call = await super.createCall(input);
    return input.voiceSessionId === "mac" ? { ...call, providerSessionId: this.next } : call;
  }
  override isCallActive(input: { voiceSessionId: string; providerSessionId: string }) {
    return input.voiceSessionId === "mac"
      ? this.active.has("mac") && input.providerSessionId === this.next
      : super.isCallActive(input);
  }
}

async function conversation(
  judge: () => Promise<"partial" | "complete"> = async () => "partial",
  isAlways = false,
  options: Pick<OperatorRuntimeOptions, "judgeNarration"> = {},
) {
  let isJudged = false;
  const realtime = new Calls();
  const work = await startTypedWork({
    ...options,
    openAiRealtime: realtime,
    // Unless it is always so, only the first request is found to lack something.
    judgeReply: async ({ asked }) => {
      if ((isJudged && !isAlways) || asked[0] !== "Show me the message for Ana") return "complete";
      isJudged = true;
      return judge();
    },
  });
  enrollPhone(work.ledger, "phone");
  /**
   * A worker's card is up before the call that started the worker has ended. Until she waits for it,
   * what the owner does next could still take the step that is meant for that wait.
   */
  const sheWaits = () =>
    until(() => {
      const asked = work.requests.filter(({ tools }) => !tools.includes("report_result"));
      const begun = ["mac", "pocket"]
        .flatMap((session) => work.ledger.replay(session, 0).events)
        .filter((event) => event.type === "TaskProgress" && event.payload.message === "wait_agent");
      return (
        !asked.at(-1)?.got.includes("spawn_agent {") &&
        begun.length >= asked.filter(({ got }) => got.includes("wait_agent {")).length
      );
    }, "her wait for the worker");
  const screen = (...of: Parameters<typeof cardScreen>) => {
    const shown = cardScreen(...of);
    return {
      ...shown,
      async sees() {
        const card = await shown.sees();
        await sheWaits();
        return card;
      },
    };
  };
  const connectBoth = async () => {
    const desk = await work.owner("mac", undefined, CARDS);
    const pocket = await work.owner("pocket", "phone", CARDS);
    return {
      desk,
      pocket,
      /** The cards of the Mac as the phone shows them, and those of the phone on the Mac. */
      onPhone: screen(pocket.socket, "pocket", "android"),
      onMac: screen(desk.socket, "mac", "desktop"),
    };
  };
  const both = await connectBoth();
  const { desk, pocket } = both;
  /** A message with a file that the owner gave her there earlier. */
  const sendsFrom = async (owner: typeof desk) => {
    const id = await owner.upload("menu.txt", "Menu");
    await owner.say(`keep-${id}`, "Keep the menu", [id], []);
    return send("Ana", `overseer-file:${id}`);
  };
  const sends = { mac: await sendsFrom(desk), pocket: await sendsFrom(pocket) };
  const before = work.requests.length;
  // Only what nobody asked for needs a card then.
  const letSend = () =>
    work.ledger.plugins.upsertInstallation({
      plugin: "messenger",
      enabled: true,
      permissionTier: "full_access",
    });
  const at = {
    ...work,
    get ledger() {
      return work.ledger;
    },
    get runtime() {
      return work.runtime;
    },
    ...both,
    /** Ends the daemon, and connects both devices to the one that starts after it. */
    async startAgain(how: "restart" | "kill" | Uint8Array) {
      await (typeof how === "string" ? work[how]() : work.kill(how));
      Object.assign(at, await connectBoth());
    },
    sends: sends.mac,
    sendsFrom: sends,
    sheWaits,
    letSend,
    /** What the model was asked since the first message, oldest first. */
    asked: () => work.requests.slice(before).map(({ text }) => text),
    /** What came with the latest prompt alone. */
    latest: () => {
      const { text } = work.requests.at(-1)!;
      return text.slice(text.lastIndexOf('"role":"user"'));
    },
    write(id: string, words: string, from: "mac" | "pocket" = "mac") {
      const { socket } = at[from === "mac" ? "desk" : "pocket"];
      const input = task(from, socket.epoch, id, words);
      socket.send(from === "mac" ? input : { ...input, source: "android" });
    },
    /** She answers the first request, and then follows `check` in the check of that answer. */
    ask(check: Step[], first: Step[] = [], from: "mac" | "pocket" = "mac") {
      work.follow([...first, ASKS, ...check]);
      this.write("ask", "Show me the message for Ana", from);
    },
    async ends(id: string) {
      await until(() => ["completed", "cancelled", "failed"].includes(work.state(id) ?? ""));
      return work.state(id);
    },
    results: (sessionId = "mac") =>
      outcomes(work.ledger, sessionId).map(({ type, taskId, payload }) => [
        type,
        taskId,
        (payload as { summary?: string }).summary,
      ]),
    progress: (id: string) =>
      work.ledger
        .replay("mac", 0)
        .events.flatMap((event) =>
          event.type === "TaskProgress" && event.taskId === `task-${id}`
            ? [event.payload.message]
            : [],
        ),
    onCall: {
      /** What it was told silently. */
      noted: realtime.noted,
      async start(providerSessionId = "rtc_mac") {
        realtime.next = providerSessionId;
        await openCall(at.runtime, "mac", at.desk.socket.epoch, { sessionChannel: "standard" });
      },
      async hangUp() {
        const { epoch: connectionEpoch } = at.desk.socket;
        expect(
          (await openAiCall(at.runtime, "DELETE", { sessionId: "mac", connectionEpoch })).ok,
        ).toBe(true);
      },
      say: (
        name: "steer_operator" | "delegate_to_operator",
        instruction: string,
        sessionId = "mac",
        isLasting = false,
      ) =>
        at.runtime.handleOpenAiFunctionCall({
          voiceSessionId: sessionId,
          providerSessionId: `rtc_${sessionId}`,
          providerCallId: instruction,
          name,
          instruction,
          ...(isLasting && { isLasting }),
        }),
      outputs: () => realtime.outputs.map(({ output }) => output),
    },
  };
  return at;
}

/** Keeps her at work after she was told to stop, until the returned function runs. */
const holdStops = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  let isStopping = false;
  for (const name of ["create", "bind"] as const) {
    const open = BrainOperatorManager.prototype[name] as (...args: unknown[]) => Promise<unknown>;
    const spy = spyOn(BrainOperatorManager.prototype, name).mockImplementation(async function (
      this: BrainOperatorManager,
      ...args: unknown[]
    ) {
      const operator = (await open.apply(this, args)) as OperatorContract;
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = async (action, context) => {
        if (action.kind === "abort") {
          isStopping = true;
          await promise;
        }
        return dispatch(action, context);
      };
      return operator;
    });
    onCleanup(() => spy.mockRestore());
  }
  return { isStopping: () => isStopping, letGo: resolve };
};

describe("a message of the owner while the check waits at a card", () => {
  test.each([
    ["mac", "mac"],
    ["pocket", "pocket"],
    ["mac", "pocket"],
  ] as const)("runs at once, and one message goes out (%s, then %s)", async (from, answers) => {
    const at = await conversation();
    at.letSend();
    at.ask([at.sendsFrom[from], WAITS, at.sendsFrom[answers], WAITS, "answers"], [], from);
    const other = from === "mac" ? at.onPhone : at.onMac;
    const { cardId } = await other.sees();
    expect(at.received).toEqual([]);

    at.write("yes", "Yes, send it", answers);
    expect(await at.ends("yes")).toBe("completed");
    expect(at.received).toEqual([FILE]);
    // It was withdrawn, and nobody declined it.
    await other.noneOpen();
    const reason = expect.stringContaining("Nothing was done on it.");
    expect(other.shown().decided).toEqual([{ sessionId: from, cardId, outcome: "closed", reason }]);
    // The reply stands, and she was asked nothing else for that request.
    expect(at.results(from).filter(([, taskId]) => taskId === "task-ask")).toEqual([
      ["TaskCompleted", "task-ask", ASKS.says],
    ]);
    const check = at.asked()[1];
    const yes = at.asked().find((text) => text.includes("Yes, send it"));
    expect(check).toContain(CHECK);
    expect(yes).toContain("Yes, send it");
    expect(yes).toContain(ASKS.says);
    expect(yes!.split(answers === from ? STOPPED_HERE : STOPPED_ELSEWHERE)).toHaveLength(2);
    if (answers !== from) expect(yes).toContain(CUT_OFF);
  });

  test("does not say that it waits for an approval", async () => {
    const at = await conversation();
    at.letSend();
    at.ask([at.sends, WAITS]);
    await at.onPhone.sees();
    at.write("next", "What is the weather like?");
    await at.ends("next");
    expect(at.progress("next")[0]).toBe("Waiting for its turn");
  });

  test.each([
    ["not that a card is why it waits", false],
    ["why it waits, if the check cannot end before other work of it has", true],
  ])("is told to a call with %s", async (_, isKept) => {
    const at = await conversation();
    at.letSend();
    at.ask([at.sends, WAITS]);
    await at.onPhone.sees();
    await at.onCall.start();
    if (isKept) {
      const outstanding = spyOn(at.ledger, "hasOutstandingCoordinatorWork").mockReturnValue(true);
      onCleanup(() => outstanding.mockRestore());
    }
    at.write("next", "What is the weather like?");
    const note = () => at.onCall.noted.find(({ key }) => key === "typed:next");
    await until(() => note() !== undefined);
    expect(note()!.brief.includes("approval on a card")).toBe(isKept);
  });
});

test("a wish that waits for work the owner has stopped is not told that a card holds it", async () => {
  const stop = holdStops();
  const at = await conversation();
  at.follow([at.sends, WAITS, "answers"]);
  at.write("ask", "Send the menu to Ana");
  await at.onPhone.sees();
  await at.onCall.start();
  at.desk.cancel("ask");
  await until(stop.isStopping);
  // The card is still up, and goes away with the work.
  expect(at.onPhone.shown().open).toHaveLength(1);
  await at.onCall.say("delegate_to_operator", "Water the roses on Mondays", "mac", true);
  expect(at.onCall.outputs()).toEqual([{ status: "queued" }]);
  stop.letGo();
  expect(await at.ends("ask")).toBe("cancelled");
});

test("a message ends the check while she is still at work on it", async () => {
  const at = await conversation();
  let release: (() => void) | undefined;
  at.ask([
    () => {
      release = at.keepBusy();
      return LIST;
    },
  ]);
  await until(() => release !== undefined);
  at.write("next", "What is the weather like?");
  expect(await at.ends("ask")).toBe("completed");
  release!();
  expect(await at.ends("next")).toBe("completed");
  expect(at.results().slice(-2)).toEqual([
    ["TaskCompleted", "task-ask", ASKS.says],
    ["TaskCompleted", "task-next", "Done"],
  ]);
});

test("a message written while the reply was still judged leaves nothing to check", async () => {
  const verdict = Promise.withResolvers<"partial">();
  const at = await conversation(() => verdict.promise);
  at.ask([]);
  await until(() =>
    at.ledger
      .replay("mac", 0)
      .events.some((e) => e.type === "AssistantTurnFinal" && e.taskId === "task-ask"),
  );
  at.write("yes", "Yes, send it");
  await until(() => at.state("yes") === "queued");
  verdict.resolve("partial");
  expect(await at.ends("yes")).toBe("completed");
  expect(at.results().at(-2)).toEqual(["TaskCompleted", "task-ask", ASKS.says]);
  expect(at.asked().some((text) => text.includes(CHECK))).toBe(false);
});

test("a message written before the reply is no answer to it, so the check goes on", async () => {
  const at = await conversation();
  const release = at.keepBusy();
  at.ask([LIST, { says: "You also have the tulips." }]);
  await until(() => at.state("ask") === "active");
  at.write("next", "And book a table");
  await until(() => at.state("next") === "queued");
  release();
  expect(await at.ends("next")).toBe("completed");
  expect(at.results().at(-2)).toEqual([
    "TaskCompleted",
    "task-ask",
    `${ASKS.says}\n\nYou also have the tulips.`,
  ]);
});

test("a send that they approved for the check is not made again, and its outcome stays open", async () => {
  const at = await conversation();
  at.letSend();
  const answer = at.holdAnswers();
  at.ask([at.sends, WAITS]);
  at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
  await until(() => at.received.length === 1);
  at.write("next", "Did it go out?");
  expect(await at.ends("next")).toBe("completed");
  expect(at.latest()).toMatch(
    /the owner approved the .{0,40}attach.{0,5}\. The call is under way\./u,
  );
  expect(at.latest()).toContain("Stopped before it had an answer.");
  answer();
  expect(at.received).toEqual([FILE]);
});

/** She has done these steps of the check, and is at work on what comes next. */
const busyAfter = async (at: Awaited<ReturnType<typeof conversation>>, steps: Step[]) => {
  let release: (() => void) | undefined;
  at.ask([
    ...steps.flatMap((step) => (step === at.sends ? [step, WAITS] : [step])),
    () => {
      release = at.keepBusy();
      return LIST;
    },
  ]);
  for (const step of steps)
    if (step !== LIST) at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
  await until(() => release !== undefined);
  return () => release!();
};
/** One that can be deleted, which needs a card. */
function savedReminder({ reminders }: Ledger) {
  reminders.saveOnce(
    {
      title: "Tulips",
      runAt: Date.parse("2099-01-03T18:00:00Z"),
      timezone: "Europe/Madrid",
      requestId: "earlier",
    },
    Date.now(),
  );
  return reminders.scheduled()[0]!;
}
const approvals = (text: string) => text.match(/the owner approved the [^.]*\./gu) ?? [];

describe("what the owner had approved in the check", () => {
  test.each(["mac", "pocket"] as const)("is told once with its outcome (%s)", async (from) => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [at.sends]);
    expect(at.received).toEqual([FILE]);
    at.write("next", "Yes, send it", from);
    expect(await at.ends("ask")).toBe("completed");
    release();
    expect(await at.ends("next")).toBe("completed");

    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toMatch(/approved the [^.]*attach[^.]*\. The plugin answered it without/u);
    expect(at.latest()).not.toContain("the worker reports");
    // Nobody has answered from the worker's result, so it is still there and nothing says otherwise.
    const { text } = at.requests.at(-1)!;
    expect(text).not.toContain("you read it in full");
    expect(text).not.toContain("ptr_tool_");

    at.write("later", "What is the weather like?", from);
    expect(await at.ends("later")).toBe("completed");
    expect(approvals(at.latest())).toEqual([]);
  });

  test("stays apart from a card that was still open", async () => {
    const at = await conversation();
    at.letSend();
    const [name, args] = at.sends;
    at.ask([at.sends, WAITS, [name, { ...args, message: "Ben" }], WAITS]);
    const first = await at.onPhone.sees();
    at.onPhone.elsewhere(at.onPhone.approval(first));
    await until(() => at.received.length === 1);
    await until(() => at.onPhone.shown().open.some(({ cardId }) => cardId !== first.cardId));
    await at.sheWaits();
    at.write("next", "Yes, send it");
    expect(await at.ends("next")).toBe("completed");
    await at.onPhone.noneOpen();
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toContain(DONE);
    expect(at.latest()).toContain("A card that was still open was withdrawn");
  });

  test.each([
    ["mac", "ended", "It ended without an error."],
    ["pocket", "ended", "It ended without an error."],
    ["mac", "failed", "It ended with an error."],
    ["pocket", "failed", "It ended with an error."],
  ] as const)("also covers Overseer's own tools (%s, %s)", async (from, how, outcome) => {
    const at = await conversation();
    const { id, revision } = savedReminder(at.ledger);
    const reminder = { reminderId: id, revision: how === "ended" ? revision : revision + 1 };
    const release = await busyAfter(at, [["delete_reminder", reminder]]);
    at.write("next", "Yes, delete it", from);
    expect(await at.ends("ask")).toBe("completed");
    release();
    expect(await at.ends("next")).toBe("completed");
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toMatch(/approved the [^.]*delete_reminder/u);
    expect(at.latest()).toContain(outcome);
    expect(at.latest()).not.toContain("The plugin");
  });

  test.each(["mac", "pocket"] as const)("is told when they cancel it (%s)", async (from) => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [at.sends]);
    at.desk.cancel("ask");
    expect(await at.ends("ask")).toBe("cancelled");
    release();
    at.write("next", "Send it to Ana", from);
    expect(await at.ends("next")).toBe("completed");
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toContain(DONE);
    expect(at.latest()).not.toContain(STOPPED_ELSEWHERE);
    expect(at.requests.at(-1)!.text).not.toContain("you read it in full");

    at.write("later", "What is the weather like?", from);
    expect(await at.ends("later")).toBe("completed");
    expect(approvals(at.latest())).toEqual([]);
  });

  test("is told again to another device only where something has changed", async () => {
    const at = await conversation();
    at.letSend();
    const cutOff = spyOn(PluginApprovals.prototype, "cutOff");
    onCleanup(() => cutOff.mockRestore());
    const [name, args] = at.sends;
    at.ask([at.sends, WAITS, [name, { ...args, message: "Ben" }], WAITS]);
    const first = await at.onPhone.sees();
    at.onPhone.elsewhere(at.onPhone.approval(first));
    // The second card is up only once the first message has its answer.
    const second = () => at.onPhone.shown().open.find(({ cardId }) => cardId !== first.cardId);
    await until(() => second() !== undefined);
    await at.sheWaits();
    const answer = at.holdAnswers();
    at.onPhone.elsewhere(at.onPhone.approval(second()!));
    await until(() => at.received.length === 2);
    at.write("next", "Did they go out?", "pocket");
    expect(await at.ends("next")).toBe("completed");
    expect(approvals(at.latest())).toHaveLength(2);

    answer();
    const approvalCards = cutOff.mock.contexts[0] as PluginApprovals;
    await until(() => approvalCards.cards("mac", 1).every(({ state }) => state === "done"));
    at.write("later", "And now?", "pocket");
    expect(await at.ends("later")).toBe("completed");
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toContain(DONE);
  });

  test("is told after a restart", async () => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [at.sends]);
    at.outages.add("mac");
    at.write("next", "Yes, send it");
    expect(await at.ends("ask")).toBe("completed");
    release();
    await until(() => !at.ledger.operatorSettling());
    await at.restart(() => at.outages.delete("mac"));
    await at.owner("mac", undefined, CARDS);
    expect(await at.ends("next")).toBe("completed");
    expect(at.latest()).toContain(STOPPED_HERE);
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toContain(DONE);
    expect(at.requests.at(-1)!.text).not.toContain("you read it in full");
  });
});

describe("what the owner had approved, once the daemon has ended", () => {
  const UNKNOWN = "No answer came back, so nobody knows whether it went through.";
  const ENDS = ["restart", "kill"] as const;
  /** What is told of a card, by itself or with the request that it was for. */
  const EITHER = /the owner approved the |the owner was shown a card with /gu;

  test.each(ENDS.flatMap((how) => [[how, "mac"] as const, [how, "pocket"] as const]))(
    "is told once with its outcome after a Cancel (%s, %s)",
    async (how, from) => {
      const at = await conversation();
      at.letSend();
      const release = await busyAfter(at, [at.sends]);
      at.desk.cancel("ask");
      expect(await at.ends("ask")).toBe("cancelled");
      release();
      await until(() => !at.ledger.operatorSettling());
      await at.startAgain(how);
      at.write("next", "Send it to Ana", from);
      expect(await at.ends("next")).toBe("completed");
      expect(approvals(at.latest())).toHaveLength(1);
      expect(at.latest()).toContain(DONE);

      await at.startAgain(how);
      at.write("later", "What is the weather like?", from);
      expect(await at.ends("later")).toBe("completed");
      expect(approvals(at.latest())).toEqual([]);
    },
  );

  test.each(ENDS)("is told of Overseer's own tools (%s)", async (how) => {
    const at = await conversation();
    const { id, revision } = savedReminder(at.ledger);
    const release = await busyAfter(at, [["delete_reminder", { reminderId: id, revision }]]);
    at.desk.cancel("ask");
    expect(await at.ends("ask")).toBe("cancelled");
    release();
    await until(() => !at.ledger.operatorSettling());
    await at.startAgain(how);
    at.write("next", "Delete it");
    expect(await at.ends("next")).toBe("completed");
    expect(at.latest()).toMatch(
      /approved the [^.]*delete_reminder[^.]*\. It ended without an error/u,
    );
  });

  test.each(["mac", "pocket"] as const)(
    "is unknown if a message was under way at a kill (%s)",
    async (from) => {
      const at = await conversation();
      at.letSend();
      const answer = at.holdAnswers();
      at.ask([at.sends, WAITS]);
      at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
      await until(() => at.received.length === 1);
      at.desk.cancel("ask");
      expect(await at.ends("ask")).toBe("cancelled");
      await at.startAgain("kill");
      answer();
      at.write("next", "Did it go out?", from);
      expect(await at.ends("next")).toBe("completed");
      expect(approvals(at.latest())).toHaveLength(1);
      expect(at.latest()).toContain(UNKNOWN);
      expect(at.latest()).not.toContain("call is under way");
      expect(at.received).toEqual([FILE]);
    },
  );

  test("reaches the work that goes on by itself after a kill", async () => {
    const at = await conversation();
    const answer = at.holdAnswers();
    at.follow([at.sends, WAITS]);
    at.write("send", "Send Ana the menu");
    at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
    await until(() => at.received.length === 1);
    await at.startAgain("kill");
    answer();
    expect(await at.ends("send")).toBe("completed");
    const { text } = at.requests.at(-1)!;
    expect(text).toContain(UNKNOWN);
    expect(at.received).toEqual([FILE]);
  });

  test("is told if the daemon ends before her thread has the outcome", async () => {
    const at = await conversation();
    const { id, revision } = savedReminder(at.ledger);
    const { database } = at.ledger;
    const isDone = () =>
      database.query("SELECT 1 FROM approved_cards WHERE state = 'done'").get() !== null;
    at.ask([["delete_reminder", { reminderId: id, revision }], "answers"]);
    const card = await at.onPhone.sees();
    const commits = everyCommit(database);
    at.onPhone.elsewhere(at.onPhone.approval(card));
    await until(isDone);
    commits.stop();
    const copy = commits.copies.find((bytes) => {
      using killed = Database.deserialize(bytes);
      return killed.query("SELECT 1 FROM approved_cards WHERE state = 'done'").get() !== null;
    })!;
    await at.startAgain(copy);
    expect(await at.ends("ask")).toBe("completed");
    const { text } = at.requests.at(-1)!;
    expect(text).toMatch(/approved the [^.]*delete_reminder[^.]*\. It ended without an error/u);
  });

  test("goes on to be told on a call that comes back", async () => {
    const at = await conversation();
    const call = (extra?: object) =>
      openAiCall(at.runtime, "POST", {
        sessionId: "mac",
        connectionEpoch: at.desk.socket.epoch,
        sdp: "v=0\r\n",
        sessionChannel: "standard",
        ...extra,
      });
    const release = await busyAfter(at, [at.sends]);
    release();
    expect(await at.ends("ask")).toBe("completed");
    const desktopAttemptId = crypto.randomUUID();
    expect((await call({ desktopAttemptId })).ok).toBe(true);
    const answer = at.holdAnswers();
    at.follow([at.sends, WAITS]);
    at.write("send", "Send Ana the menu again");
    at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
    await until(() => at.received.length === 2);

    await at.startAgain("kill");
    answer();
    const told = at.onCall.noted;
    told.length = 0;
    expect((await call({ desktopAttemptId })).ok).toBe(true);
    const cards = told.filter(({ key }) => key.startsWith("approval-card:"));
    // The one that was sent before the call is no news on it.
    expect(cards).toHaveLength(1);
    expect(cards[0]!.brief).toContain("Nobody knows whether it was done");
    expect(cards[0]!.toSay?.()).toContain("it helps them now");

    // It has been told on that call, and another call hears of nothing from before it.
    await at.startAgain("restart");
    told.length = 0;
    expect((await call({ desktopAttemptId })).ok).toBe(true);
    expect(told.filter(({ key }) => key.startsWith("approval-card:"))).toEqual([]);
  });

  test.each(ENDS)(
    "another device hears once of a message that nobody stopped (%s)",
    async (how) => {
      const at = await conversation();
      const answer = at.holdAnswers();
      at.follow([at.sends, WAITS]);
      at.write("send", "Send Ana the menu");
      at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
      await until(() => at.received.length === 1);
      await at.startAgain(how);
      answer();
      await at.ends("send");

      at.write("next", "Send Ana the menu", "pocket");
      expect(await at.ends("next")).toBe("completed");
      expect(at.latest().match(EITHER)).toHaveLength(1);
      expect(at.latest()).toContain("so nobody knows whether it went through");

      await at.startAgain(how);
      at.write("later", "What is the weather like?", "pocket");
      expect(await at.ends("later")).toBe("completed");
      expect(at.latest()).not.toMatch(EITHER);
    },
  );

  test.each(["fails", "restart"] as const)(
    "another device hears once of each card in a request that ended without an answer (%s)",
    async (how) => {
      const at = await conversation();
      const { id, revision } = savedReminder(at.ledger);
      let release: (() => void) | undefined;
      const isBusy = () => {
        release = at.keepBusy();
        return LIST;
      };
      const ends: Step[] = how === "fails" ? ["fails", "fails"] : [isBusy];
      at.ask([["delete_reminder", { reminderId: id, revision }], at.sends, WAITS, ...ends]);
      const first = await at.onPhone.sees();
      at.onPhone.elsewhere(at.onPhone.approval(first));
      const second = () => at.onPhone.shown().open.find(({ cardId }) => cardId !== first.cardId);
      await until(() => second() !== undefined);
      at.onPhone.elsewhere(at.onPhone.approval(second()!));
      if (how === "restart") {
        await until(() => release !== undefined);
        await at.startAgain(how);
        release!();
      }
      expect(await at.ends("ask")).toBe(how === "fails" ? "failed" : "cancelled");

      at.write("next", "Did that work?", "pocket");
      expect(await at.ends("next")).toBe("completed");
      expect(at.latest().match(EITHER)).toHaveLength(2);
      expect(at.latest()).toMatch(/approved the [^.]*delete_reminder[^.]*\. It ended without/u);
      expect(at.latest()).toMatch(/attach[^.]* approved it there\. The plugin answered/u);

      at.write("later", "What is the weather like?", "pocket");
      expect(await at.ends("later")).toBe("completed");
      expect(at.latest()).not.toMatch(EITHER);
    },
  );

  test("another device hears once of a card if something it was using was removed", async () => {
    const at = await conversation();
    const attic = await at.owner("attic", undefined, CARDS);
    await attic.say("picnic", "The picnic is on Saturday", [], []);
    const { id, revision } = savedReminder(at.ledger);
    const release = await busyAfter(at, [["delete_reminder", { reminderId: id, revision }]]);
    at.ledger.conversation.withhold("attic");
    expect(await at.ends("ask")).toBe("cancelled");
    release();

    at.write("next", "Did that work?", "pocket");
    expect(await at.ends("next")).toBe("completed");
    expect(at.latest()).toContain("something it was using was removed");
    expect(at.latest().match(EITHER)).toHaveLength(1);
  });

  test("another device hears nothing of a check for an outside caller", async () => {
    const at = await conversation();
    const caller = await connect(at.runtime.port!, "caller", {
      type: "start",
      owner: "desktop",
      sessionChannel: "phone_call",
      callerNumber: "+34600111222",
      callDirection: "inbound",
    });
    onCleanup(() => caller.close());
    await openCall(at.runtime, "caller", caller.epoch, { sessionChannel: "phone_call" });
    const releases: (() => void)[] = [];
    const isBusy = () => {
      releases.push(at.keepBusy());
      return LIST;
    };
    at.follow([isBusy, ASKS, isBusy]);
    await at.onCall.say("delegate_to_operator", "Show me the message for Ana", "caller");
    await until(() => releases.length === 1);
    // Nothing says any more that somebody else was on the line.
    await at.startAgain("kill");
    releases[0]!();
    await until(() => releases.length === 2);
    at.write("next", "What is the weather like?", "pocket");
    await until(() => at.state("next") !== undefined);
    releases[1]!();
    expect(await at.ends("next")).toBe("completed");
    expect(at.latest()).toContain("What is the weather like?");
    expect(at.latest()).not.toContain(STOPPED_ELSEWHERE);
  });

  test("another device hears once of what was approved in the check that was stopped", async () => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [LIST, at.sends]);
    at.write("next", "Yes, send it");
    expect(await at.ends("ask")).toBe("completed");
    release();
    expect(await at.ends("next")).toBe("completed");
    await at.startAgain("restart");
    at.write("there", "What is the weather like?", "pocket");
    expect(await at.ends("there")).toBe("completed");
    expect(approvals(at.latest())).toHaveLength(1);
    expect(at.latest()).toContain(DONE);

    await at.startAgain("kill");
    at.write("later", "And tomorrow?", "pocket");
    expect(await at.ends("later")).toBe("completed");
    expect(approvals(at.latest())).toEqual([]);
  });

  test("is still told from a ledger of an earlier release", async () => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [at.sends]);
    at.outages.add("mac");
    at.write("next", "Yes, send it");
    expect(await at.ends("ask")).toBe("completed");
    release();
    await until(() => !at.ledger.operatorSettling());
    const kept = "At noon the owner approved it.";
    await at.restart(() => {
      // Those releases kept it only as a text, with the stop of the check.
      const { database } = at.ledger;
      database.run("DROP TABLE approved_cards");
      const { changes } = database.run(
        `UPDATE brain_transcript_entries SET payload = json_set(payload, '$.approved', ?)
         WHERE kind = 'abort'`,
        [kept],
      );
      expect(changes).toBe(1);
      at.outages.delete("mac");
    });
    await at.owner("mac", undefined, CARDS);
    expect(await at.ends("next")).toBe("completed");
    expect(at.latest()).toContain(STOPPED_HERE);
    expect(at.latest()).toContain(kept);
  });

  test("is gone with a Reset", async () => {
    const at = await conversation();
    at.letSend();
    const release = await busyAfter(at, [at.sends]);
    at.desk.cancel("ask");
    expect(await at.ends("ask")).toBe("cancelled");
    release();
    await until(() => !at.ledger.operatorSettling());
    const kept = () => at.ledger.database.query("SELECT * FROM approved_cards").all().length;
    expect(kept()).toBe(1);
    at.desk.socket.send(reset("mac", at.desk.socket.epoch, "reset", 1));
    await until(() => at.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    expect(kept()).toBe(0);
    await at.startAgain("restart");
    at.write("next", "Send it to Ana", "pocket");
    expect(await at.ends("next")).toBe("completed");
    expect(approvals(at.latest())).toEqual([]);
  });
});

const loading = {
  outcome: "unknown",
  decision: "The notes are still loading",
  uncertain: "Ana's message",
  lookAgain: { about: "Ana", question: "Find Ana's note", afterSeconds: 60, withinSeconds: 600 },
};

test.each(["expired", "answered", "closed"])(
  "a fresh read after the first %s in the same request",
  async (end) => {
    const at = await conversation();
    setSystemTime(Date.now());
    onCleanup(() => setSystemTime());
    const { coordinator } = at;
    const { results } = coordinator;
    const pending = () => results.pendingLookups();
    const { question } = loading.lookAgain;
    const answered = {
      outcome: "answered",
      decision: "Ana will come on Friday",
      reference: "note 1",
    };
    let reads = 0;
    at.helpWith(async (tools, message) => {
      // The first delayed check after downtime still finds the source loading in the expiry case.
      if (message !== question) reads++;
      const result =
        message === question || (end === "expired" && reads === 1) ? loading : answered;
      await tools.invoke("report_result", result, { toolCallId: "file", sources: [] });
      return "filed";
    });
    const held = Promise.withResolvers<() => void>();
    at.follow([
      ["spawn_agent", { task_name: "Ana", message: question }],
      () => {
        held.resolve(at.keepBusy());
        return LIST;
      },
      () => ["send_input", { target: first!.parent, message: question, wait: true }],
      "answers",
    ]);
    at.write("ask", question);
    const release = await held.promise;
    const [first] = pending();
    expect(first).toBeDefined();
    const wake = (time: number) => {
      setSystemTime(time);
      coordinator.resumeLookups();
    };
    if (end === "closed") {
      await coordinator
        .bind({
          sessionId: "mac",
          threadGeneration: 1,
          taskId: first!.taskId,
          isCurrent: () => true,
        })
        .invoke("close_agent", { target: first!.agentId }, { toolCallId: "close" });
    } else {
      wake(end === "expired" ? first!.deadline : first!.due);
      await until(() => pending().length === 0);
    }
    expect(pending()).toEqual([]);
    expect(results.list("mac", 1).find((r) => r.handle === first!.agentId)?.outcome).toBe(
      end === "expired" ? "failed" : end === "closed" ? "cancelled" : "answered",
    );
    release();
    expect(await at.ends("ask")).toBe("completed");
    const [second] = pending();
    expect(second).toMatchObject({ parent: first!.parent, taskId: first!.taskId, question });
    expect(second!.agentId).not.toBe(first!.agentId);
    wake(second!.due);
    await until(() => pending().length === 0);
    expect(results.list("mac", 1).find((r) => r.handle === second!.agentId)).toMatchObject(
      answered,
    );
  },
);

test("the next question ends the automatic check and leaves the owner's delayed read open", async () => {
  const at = await conversation();
  setSystemTime(Date.now());
  onCleanup(() => setSystemTime());
  at.helpWith(async (tools) => {
    await tools.invoke("report_result", loading, { toolCallId: "file", sources: [] });
    return "filed";
  });
  let release: (() => void) | undefined;
  at.ask(
    [
      () => {
        release = at.keepBusy();
        return LIST;
      },
    ],
    [["spawn_agent", { task_name: "Ana", message: "Find Ana's note" }]],
  );
  await until(() => release !== undefined);
  const results = new WorkerResultStore(at.ledger.database);
  const before = results.pendingLookups();
  expect(before).toHaveLength(1);
  at.write("next", "What is the weather like?");
  expect(await at.ends("ask")).toBe("completed");
  release!();
  expect(await at.ends("next")).toBe("completed");
  expect(results.pendingLookups()).toEqual(before);
});

test("a worker that the request itself started goes on", async () => {
  const at = await conversation();
  at.letSend();
  const release = at.holdWorkers();
  const [name, args] = at.sends;
  at.ask([WAITS], [[name, { ...args, wait: false }]]);
  await until(() => at.progress("ask").includes("wait_agent"));
  at.write("next", "What is the weather like?");
  expect(await at.ends("next")).toBe("completed");
  release();
  const [worker] = at.ledger.subagents.listForSession("mac");
  await until(() => at.ledger.subagents.get(worker!.agentId)?.status !== "running");
  expect(at.ledger.subagents.get(worker!.agentId)?.status).toBe("completed");
});

// The owner asked for that, and no reply stands for it yet.
test.each([
  ["a request", []],
  ["another try of a request that failed", ["fails"]],
  ["another try after a reply that asked something", [{ ...ASKS, call: LIST }, "fails"]],
] as [string, Step[]][])("%s keeps its card, and the next message waits", async (_, first) => {
  const at = await conversation();
  at.follow([...first, at.sends, WAITS, "answers", "answers"]);
  at.write("ask", "Send the menu to Ana");
  const card = await at.onPhone.sees();
  at.write("next", "What is the weather like?");
  await until(() => at.progress("next").length > 0);
  expect(at.progress("next")).toEqual(["Waiting for its turn. Earlier work needs your approval."]);
  expect(at.state("ask")).toBe("active");
  at.onPhone.elsewhere(at.onPhone.approval(card));
  expect(await at.ends("next")).toBe("completed");
  expect(at.received).toEqual([FILE]);
  expect(at.onPhone.shown().decided).toMatchObject([{ outcome: "approved" }]);
});

test("another device hears of the last check, and of every approval", async () => {
  const at = await conversation(async () => "partial", true);
  at.letSend();
  const checks = 4;
  for (let n = 0; n < checks; n++) {
    at.follow([ASKS, at.sends, WAITS]);
    at.write(`ask-${n}`, "Show me the message for Ana");
    const card = await at.onPhone.sees();
    if (n % 2) {
      const sent = at.received.length;
      const answer = at.holdAnswers();
      at.onPhone.elsewhere(at.onPhone.approval(card));
      await until(() => at.received.length > sent);
      at.write(`next-${n}`, "Never mind");
      // The check has let go by then, whatever comes first on a slow machine.
      expect(await at.ends(`next-${n}`)).toBe("completed");
      answer();
    } else {
      at.write(`next-${n}`, "Never mind");
      expect(await at.ends(`next-${n}`)).toBe("completed");
    }
  }
  at.write("late", "Hello", "pocket");
  expect(await at.ends("late")).toBe("completed");
  expect(at.latest().split(STOPPED_ELSEWHERE)).toHaveLength(2);
  expect(at.latest()).toContain(
    `Tool calls of that check, whose results are not shown here: ${CUT_OFF}`,
  );
  expect(at.latest().match(/the owner approved the /gu)).toHaveLength(2);
});

test("another device hears once what the check had done", async () => {
  const at = await conversation();
  at.letSend();
  const answer = at.holdAnswers();
  at.ask([LIST, at.sends, WAITS]);
  at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
  await until(() => at.received.length === 1);
  at.write("next", "Did it go out?", "pocket");
  expect(await at.ends("next")).toBe("completed");
  expect(at.latest()).toContain(`list_reminders (had ended), ${CUT_OFF}`);
  expect(at.latest()).toMatch(
    /the owner approved the .{0,40}attach.{0,5}\. The call is under way\./u,
  );
  answer();
  at.write("later", "What is the weather like?", "pocket");
  expect(await at.ends("later")).toBe("completed");
  expect(at.latest()).not.toContain(STOPPED_ELSEWHERE);
  expect(at.received).toEqual([FILE]);
});

test.each([
  ["goes on with another model", true],
  ["was Reset", false],
])("another device hears of the check if its session %s", async (_, isTold) => {
  const at = await conversation();
  at.letSend();
  at.ask([at.sends, WAITS]);
  await at.onPhone.sees();
  at.write("next", "Never mind");
  expect(await at.ends("next")).toBe("completed");
  const { epoch, send: write } = at.desk.socket;
  if (isTold) {
    const changed = await fetch(
      `http://127.0.0.1:${at.runtime.port}/v1/sessions/mac/operator-model`,
      {
        method: "PATCH",
        body: JSON.stringify({
          instanceId: FIREWORKS_PROVIDER,
          model: FIREWORKS_GLM_MODEL,
          effort: "high",
        }),
      },
    );
    expect([changed.status, await changed.text()]).toEqual([200, expect.any(String)]);
  } else write(reset("mac", epoch, "reset", 1));
  await until(() => at.ledger.operatorGeneration("mac")?.threadGeneration === 2);
  at.write("there", "What is the weather like?", "pocket");
  expect(await at.ends("there")).toBe("completed");
  expect(at.latest().includes(STOPPED_ELSEWHERE)).toBe(isTold);
  // The check was in its own thread, whatever model that goes on with.
  const before = at.requests.length;
  at.write("here", "And now?");
  await until(() => at.requests.length > before);
  const { text } = at.requests[before]!;
  expect(text).toContain("And now?");
  expect(text).not.toContain(STOPPED_ELSEWHERE);
});

test("another device hears of more approvals than fit once, with all that nobody knows", async () => {
  const at = await conversation();
  const store = new ApprovedCardStore(at.ledger.database);
  const cards = 400;
  for (let n = 0; n < cards; n++)
    store.add({
      approvalId: `old-${n}`,
      sessionId: "mac",
      threadGeneration: 1,
      taskId: "task-old",
      plugin: "messenger",
      tool: `send-${n}`,
      sendsMessage: false,
      at: n + 1,
      since: n + 1,
      // Nothing says how the first one ended either.
      ...(n === 0 && { isOwnTool: true, isUntracked: true }),
      state: n === 0 ? "approved" : n < 3 ? "unknown" : "done",
      matches: [`${n}`],
      cutOff: "cancel",
    });
  await at.startAgain("restart");
  at.write("next", "What is the weather like?", "pocket");
  expect(await at.ends("next")).toBe("completed");
  const told = [...at.latest().matchAll(/"send-(\d+)/gu)].map(([, n]) => Number(n));
  const left = Number(/not listed here: (\d+),/u.exec(at.latest())?.[1]);
  expect(left).toBeGreaterThan(0);
  expect(told).toEqual([0, 1, 2, ...Array.from({ length: cards }, (_, n) => n).slice(3 + left)]);

  at.write("later", "And tomorrow?", "pocket");
  expect(await at.ends("later")).toBe("completed");
  expect(approvals(at.latest())).toEqual([]);
  expect(at.latest()).not.toContain("not listed here");
});

test.each([
  ["what she only narrated is not part of the result", true],
  ["what she really added is", false],
])("a reply in the check is judged before it ends: %s", async (_, isNarration) => {
  const verdict = Promise.withResolvers<void>();
  let isJudging = false;
  const at = await conversation(undefined, false, {
    judgeNarration: async (text) => {
      if (text !== "One more thing.") return false;
      isJudging = true;
      await verdict.promise;
      return isNarration;
    },
  });
  at.letSend();
  at.ask([{ says: "One more thing.", call: at.sends }, WAITS]);
  await at.onPhone.sees();
  await until(() => isJudging);
  at.write("next", "What is the weather like?");
  await until(() => at.state("next") === "queued");
  verdict.resolve();
  expect(await at.ends("next")).toBe("completed");
  expect(at.results().at(-2)![2]).toBe(isNarration ? ASKS.says : `${ASKS.says}\n\nOne more thing.`);
});

test("a check waits for the work of a coordinator, and so does the message", async () => {
  const at = await conversation();
  const isOpen = spyOn(at.ledger, "hasOutstandingCoordinatorWork").mockReturnValue(false);
  onCleanup(() => isOpen.mockRestore());
  at.letSend();
  at.ask([at.sends, WAITS]);
  const card = await at.onPhone.sees();
  isOpen.mockReturnValue(true).mockClear();
  at.write("next", "What is the weather like?");
  await until(() => isOpen.mock.calls.length > 0);
  isOpen.mockReturnValue(false);
  expect(at.state("ask")).toBe("active");
  at.onPhone.elsewhere(at.onPhone.approval(card));
  expect(await at.ends("next")).toBe("completed");
  expect(at.received).toEqual([FILE]);
});

test.each([
  ["the owner's call is", "standard", true],
  ["a caller on the session is not", "phone_call", false],
] as const)("%s told what becomes of a card", async (_, sessionChannel, isTold) => {
  const at = await conversation();
  at.letSend();
  at.ask([at.sends, WAITS]);
  await at.onPhone.sees();
  await openCall(at.runtime, "mac", at.desk.socket.epoch, { sessionChannel });
  // A caller on the session ends the check for the card by itself.
  if (isTold) at.desk.cancel("ask");
  expect(await at.ends("ask")).toBe(isTold ? "cancelled" : "completed");
  await at.onPhone.noneOpen();
  expect(at.onCall.noted.some(({ key }) => key.startsWith("approval-card:"))).toBe(isTold);
});

test("a check of a reply to an outside caller goes on", async () => {
  const at = await conversation();
  const { port } = at.runtime;
  const caller = await connect(port!, "caller", {
    type: "start",
    owner: "desktop",
    sessionChannel: "phone_call",
    callerNumber: "+34600111222",
    callDirection: "inbound",
  });
  onCleanup(() => caller.close());
  await openCall(at.runtime, "caller", caller.epoch, { sessionChannel: "phone_call" });
  let release: (() => void) | undefined;
  at.follow([
    ASKS,
    () => {
      release = at.keepBusy();
      return LIST;
    },
    { says: "You also have the tulips." },
  ]);
  await at.onCall.say("delegate_to_operator", "Show me the message for Ana", "caller");
  await until(() => release !== undefined);
  at.write("next", "What is the weather like?");
  await until(() => at.progress("next").length > 0);
  release!();
  expect(await at.ends("next")).toBe("completed");
  expect(at.results("caller").map(([type, , summary]) => [type, summary])).toEqual([
    ["TaskCompleted", `${ASKS.says}\n\nYou also have the tulips.`],
  ]);
});

describe("the owner stops it themself", () => {
  test("Cancel", async () => {
    const at = await conversation();
    at.letSend();
    at.ask([at.sends, WAITS]);
    await at.onPhone.sees();
    at.desk.cancel("ask");
    expect(await at.ends("ask")).toBe("cancelled");
    await at.onPhone.noneOpen();
    at.write("next", "What is the weather like?");
    expect(await at.ends("next")).toBe("completed");
    expect(at.received).toEqual([]);
  });

  test("Cancel of the new message, and Reset, while the check still lets go", async () => {
    const at = await conversation();
    at.letSend();
    const answer = at.holdAnswers();
    at.ask([at.sends, WAITS]);
    at.onPhone.elsewhere(at.onPhone.approval(await at.onPhone.sees()));
    await until(() => at.received.length === 1);
    at.write("next", "Did it go out?");
    at.desk.cancel("next");
    expect(await at.ends("next")).toBe("cancelled");
    expect(at.state("ask")).toBe("completed");
    at.desk.socket.send(reset("mac", at.desk.socket.epoch, "reset", 1));
    await until(() => at.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    answer();
    at.write("fresh", "What is the weather like?");
    expect(await at.ends("fresh")).toBe("completed");
    expect(at.desk.socket.errors).toEqual([]);
    expect(at.received).toEqual([FILE]);
  });
});

describe("on a call", () => {
  test.each(["stays", "hangs up", "hangs up and calls again"] as const)(
    "a new request is taken up with its tools if the owner %s while the check lets go",
    async (then) => {
      const stop = holdStops();
      const at = await conversation();
      await at.onCall.start();
      at.follow([ASKS, () => (void at.keepBusy(), LIST)]);
      await at.onCall.say("delegate_to_operator", "Show me the message for Ana");
      await until(() => at.asked().some((text) => text.includes(CHECK)));

      const asked = at.onCall.say("delegate_to_operator", "Delete the reminder");
      await until(stop.isStopping);
      if (then !== "stays") await at.onCall.hangUp();
      if (then === "hangs up and calls again") await at.onCall.start("rtc_next");
      stop.letGo();
      await asked;
      const taken = () => at.requests.find(({ text }) => text.includes("Delete the reminder"));
      await until(() => taken() !== undefined);
      const request = taken()!;
      expect(request.tools).toContain("list_reminders");
      expect(request.tools).toContain("spawn_agent");
    },
  );

  test("an addition does not wait at the card", async () => {
    const at = await conversation();
    await at.onCall.start();
    at.ledger.reminders.saveOnce(
      {
        title: "Tulips",
        runAt: Date.parse("2099-01-03T18:00:00Z"),
        timezone: "Europe/Madrid",
        requestId: "earlier",
      },
      Date.now(),
    );
    const [{ id, revision } = { id: "", revision: 0 }] = at.ledger.reminders.scheduled();
    const deletes: Call = ["delete_reminder", { reminderId: id, revision }];
    at.follow([ASKS, deletes, deletes, "answers"]);
    await at.onCall.say("delegate_to_operator", "Show me the message for Ana");
    await at.onPhone.sees();
    await at.onCall.say("steer_operator", "Yes, delete it");
    await until(() => at.ledger.reminders.scheduled().length === 0);
    await until(() => at.results().length === 2);
    // It is an addition to that request, which goes on with it.
    expect(at.results()[1]![2]).toBe(`${ASKS.says}\n\nDone`);
  });

  test("a new request ends the check", async () => {
    const at = await conversation();
    at.letSend();
    await at.onCall.start();
    at.follow([ASKS, at.sends, WAITS, at.sends, WAITS, "answers"]);
    await at.onCall.say("delegate_to_operator", "Show me the message for Ana");
    await at.onPhone.sees();
    await at.onCall.say("delegate_to_operator", "Yes, send it");
    await until(() => at.received.length === 1);
    await at.onPhone.noneOpen();
  });
});
