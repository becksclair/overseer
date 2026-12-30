/** More of a request can follow a message. It is done once the owner has answered the card. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { FIREWORKS_GLM_MODEL } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { outcomes, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import {
  type Call,
  CARDS,
  deleteHistory,
  pick,
  repeatsApproved,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const HOUR = 60 * 60 * 1000;
const CAN = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
const script = (text: string): Call => [
  "codemode",
  { code: `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "k-1" })});` },
];
const WORDS = "Tell Nora that I come at eight, then tell me the tide";
const WAITS = "The message is on its card.";
const EIGHT = "send_message See you at eight";
const NINE = "send_message See you at nine";
const isSecond = ({ taskName }: { taskName: string }) => taskName === "again";
const RESULT = "Nora has it. High water is at nine.";

/** She waits for the answer to the card of a message to Nora, as the tide is to follow. */
async function waiting(voice?: FakePhoneRealtime) {
  const work = await startTypedWork(voice ? { openAiRealtime: voice } : {}, undefined, false, true);
  const desk = await work.owner("mac", undefined, CAN);
  const helper = () => work.ledger.subagents.listForSession("mac").find((one) => !isSecond(one));
  const waits = (): Call => ["wait_agent", { targets: [helper()!.agentId] }];
  work.followInWorkers([script("See you at eight"), "answers"]);
  work.follow([
    ["spawn_agent", { task_name: "nora", message: "Tell Nora", plugins: ["messenger"] }],
    waits,
    // Her run ends with this once the card has outlived it.
    { says: WAITS },
  ]);
  /** What the owner says on a call. */
  const says = (name: "delegate_to_operator" | "steer_operator", instruction: string) =>
    work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      providerCallId: instruction,
      name,
      instruction,
    });
  if (voice) {
    await openCall(work.runtime, "mac", desk.socket.epoch, { sessionChannel: "standard" });
    await says("delegate_to_operator", WORDS);
  } else desk.socket.send({ ...task("mac", desk.socket.epoch, "nora", WORDS), source: "desktop" });
  const card = await desk.card();
  await until(() => waitRow() === "waiting");
  const sent = () => work.notes.filter((note) => note.startsWith("send_message "));
  const events = (type: string) =>
    work.ledger
      .replay("mac", 0)
      .events.filter((event) => event.type === type && event.taskId === "task-nora");
  function waitRow() {
    return work.ledger.database.query<{ state: string }, []>("SELECT state FROM card_waits").get()
      ?.state;
  }
  const answers = () =>
    work.ledger
      .replay("mac", 0)
      .events.flatMap((event) => (event.type === "AssistantTurnFinal" ? event.payload.text : []));
  const stands = () =>
    work.ledger.database
      .query<{ state: string }, [string]>("SELECT state FROM open_cards WHERE approval_id = ?")
      .get(card.approvalId)?.state;
  return { work, desk, card, says, helper, stands, waits, sent, events, waitRow, answers };
}
type Waiting = Awaited<ReturnType<typeof waiting>>;
type Desk = Waiting["desk"];

/** What ends her run while the card stays. */
const ENDS = {
  "its hour is over": async ({ desk }: Waiting) => {
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    return desk;
  },
  "a restart": async ({ work }: Waiting) => {
    await work.restart();
    return work.owner("mac", undefined, CAN);
  },
  "a kill": async ({ work }: Waiting) => {
    await work.kill();
    return work.owner("mac", undefined, CAN);
  },
};
const ways = Object.entries(ENDS);

const parked = async (its: Waiting, end: (its: Waiting) => Promise<Desk>) => {
  const desk = await end(its);
  await until(() => its.waitRow() === "parked", "a request that waits with its card");
  expect(its.work.state("nora")).toBe("queued");
  return desk;
};
/** She looks what came of the message, and does the rest. */
const goesOn = ({ work, waits }: Waiting) => {
  work.followInWorkers([...repeatsApproved(), "answers"]);
  work.follow([waits, { says: RESULT }]);
};
const ended = (its: Waiting, state = "completed") =>
  until(() => its.work.state("nora") === state, `a request that is ${state}`);

test("a card that comes of the yes is seen where the conversation went on with another model", async () => {
  const its = await waiting();
  const desk = await parked(its, ENDS["its hour is over"]);
  await pick(its.work, FIREWORKS_GLM_MODEL);
  await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
  expect(its.work.ledger.operatorBinding("mac")?.threadGeneration).toBe(2);
  await its.work.changeKey();
  its.work.followInWorkers([...repeatsApproved(), "answers"]);
  desk.approve(its.card);
  const again = await desk.card(its.card);
  expect(again.reason).toContain("sign-in or settings");
  expect(its.sent()).toEqual([]);
  await until(() => its.helper()?.status === "completed");
  goesOn(its);
  desk.approve(again);
  await ended(its);
  expect(its.sent()).toEqual([EIGHT]);
  expect(its.answers().at(-1)).toBe(RESULT);
});

describe("the rest of a request is done after a late yes", () => {
  test.each(ways)("and told once, after %s", async (way, end) => {
    const its = await waiting();
    const desk = await parked(its, end);
    // Its lane is free for whatever else the owner wants.
    await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    const asked = its.work.requests.length;
    goesOn(its);
    desk.approve(await desk.card());
    await ended(its);

    expect(its.sent()).toEqual([EIGHT]);
    const resumed = its.work.requests
      .slice(asked)
      .find(({ tools }) => !tools.includes("report_result"));
    expect(resumed!.text).toContain("is settled");
    expect(resumed!.text).toContain(WORDS);
    expect(its.answers()).toEqual([
      ...(way === "its hour is over" ? [WAITS] : []),
      "Noon.",
      RESULT,
    ]);
    expect(its.events("TaskAccepted")).toHaveLength(1);
    expect(its.events("TaskCompleted")).toHaveLength(1);
    expect(its.waitRow()).toBeUndefined();
  });

  test("also from another device, with the app closed that it was typed in", async () => {
    const its = await waiting();
    const desk = await parked(its, ENDS["its hour is over"]);
    const { socket } = await its.work.owner("table", undefined, CAN);
    const table = cardScreen(socket, "table", "desktop");
    const seen = await table.sees(its.card.approvalId);
    desk.socket.close();
    goesOn(its);
    table.elsewhere(table.approval(seen));
    await ended(its);
    expect([its.sent(), its.answers()]).toEqual([[EIGHT], [WAITS, RESULT]]);
  });

  test("after a no, of which she learns", async () => {
    const its = await waiting();
    const desk = await parked(its, ENDS["its hour is over"]);
    const asked = its.work.requests.length;
    its.work.follow([its.waits, { says: "Not sent. High water is at nine." }]);
    desk.approve(its.card, "deny");
    await ended(its);
    expect(
      its.work.requests
        .slice(asked)
        .map(({ text }) => text)
        .join(),
    ).toContain("declined");
    expect([its.sent(), its.answers()]).toEqual([[], [WAITS, "Not sent. High water is at nine."]]);
  });

  test("with the card for other words that the helper puts up instead", async () => {
    const its = await waiting();
    const { work } = its;
    const desk = await parked(its, ENDS["its hour is over"]);
    work.followInWorkers([script("See you at nine"), "answers"]);
    desk.approve(its.card);
    const next = await desk.card(its.card);
    expect(JSON.stringify(next)).toContain("See you at nine");
    await until(() => its.helper()?.status === "completed");
    expect([its.sent(), its.waitRow()]).toEqual([[], "parked"]);
    goesOn(its);
    desk.approve(next);
    await ended(its);
    expect([its.sent(), its.answers()]).toEqual([[NINE], [WAITS, RESULT]]);
  });

  test("with a card that she has put up anew, and as late as that is answered", async () => {
    const its = await waiting();
    const { work } = its;
    const desk = await parked(its, ENDS["its hour is over"]);
    // The first helper leaves the yes unused.
    work.followInWorkers(["answers", script("See you at nine"), "answers"]);
    const waitsAgain: Step = () => {
      const second = work.ledger.subagents.listForSession("mac").find(isSecond)!;
      return ["wait_agent", { targets: [second.agentId] }];
    };
    work.follow([
      its.waits,
      ["spawn_agent", { task_name: "again", message: "Tell Nora", plugins: ["messenger"] }],
      waitsAgain,
      { says: "It is on a new card." },
    ]);
    desk.approve(its.card);
    const next = await desk.card(its.card);
    await until(() => its.waitRow() === "waiting");
    await parked(its, ENDS["its hour is over"]);
    work.followInWorkers([...repeatsApproved(), "answers"]);
    work.follow([waitsAgain, { says: RESULT }]);
    desk.approve(next);
    await ended(its);
    expect(its.sent()).toEqual([NINE]);
    expect(its.answers()).toEqual([WAITS, "It is on a new card.", RESULT]);
  });

  test("on the model that the owner has picked in Settings meanwhile", async () => {
    const its = await waiting();
    const desk = await parked(its, ENDS["its hour is over"]);
    await pick(its.work, FIREWORKS_GLM_MODEL);
    await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    expect(its.work.ledger.operatorBinding("mac")?.modelId).toBe(FIREWORKS_GLM_MODEL);
    goesOn(its);
    desk.approve(its.card);
    await ended(its);
    expect([its.sent(), its.answers()]).toEqual([[EIGHT], [WAITS, "Noon.", RESULT]]);
  });

  test.each([
    ["while the request waits", "waits"],
    ["after the yes, and before the request goes on", "approved"],
    ["when the request goes on already", "goes on"],
  ])("once, with a kill %s", async (_, when) => {
    const its = await waiting();
    let desk = await parked(its, ENDS["its hour is over"]);
    const kill = async (whileDown?: () => void) => {
      await its.work.kill(undefined, whileDown);
      desk = await its.work.owner("mac", undefined, CAN);
    };
    if (when === "waits") {
      await kill();
      await kill();
      expect(its.waitRow()).toBe("parked");
      goesOn(its);
      desk.approve(await desk.card());
    } else if (when === "approved") {
      // The model of the helper cannot be reached for now.
      its.work.followInWorkers(["fails"]);
      desk.approve(its.card);
      await until(() => its.helper()?.status === "failed");
      expect(its.work.state("nora")).toBe("queued");
      await kill(() => goesOn(its));
    } else {
      its.work.followInWorkers([...repeatsApproved(), "answers"]);
      const { promise: isBack, resolve } = Promise.withResolvers<() => void>();
      its.work.follow([() => (resolve(its.work.keepBusy()), its.waits())]);
      desk.approve(its.card);
      const release = await isBack;
      await kill(() => {
        release();
        its.work.follow([its.waits, { says: RESULT }]);
      });
    }
    await ended(its);
    expect([its.sent(), its.answers()]).toEqual([[EIGHT], [WAITS, RESULT]]);
    expect(its.events("TaskCompleted")).toHaveLength(1);
  });
});

describe("a request that waits with its card", () => {
  test("ends with a Cancel, and takes the card along", async () => {
    const its = await waiting();
    const desk = await parked(its, ENDS["its hour is over"]);
    desk.cancel("nora");
    await ended(its, "cancelled");
    await until(() => its.stands() === "closed");
    const asked = its.work.requests.length;
    desk.approve(its.card);
    await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    expect([its.sent(), its.waitRow()]).toEqual([[], undefined]);
    expect(its.work.requests.slice(asked)).toHaveLength(1);
  });

  test.each(["a Reset", "a deleted history"])("is gone after %s", async (how) => {
    const its = await waiting();
    const { work } = its;
    const { socket } = await parked(its, ENDS["its hour is over"]);
    if (how === "a Reset") {
      socket.send(reset("mac", socket.epoch, "reset", 1));
      await until(() => work.ledger.commandResult(reset("mac", socket.epoch, "reset", 1)));
    } else await deleteHistory(work, { sessionId: "mac", socket });
    expect([its.waitRow(), its.stands()]).toEqual([undefined, undefined]);
    expect(work.state("nora")).not.toBe("queued");
  });

  // An earlier version knows nothing of these rows. Its thread has the request already.
  test("ends as not sent in an earlier version, and holds nothing up there", async () => {
    const its = await waiting();
    await parked(its, ENDS["its hour is over"]);
    await its.work.restart(
      () => void its.work.ledger.database.query("DELETE FROM card_waits").run(),
    );
    const desk = await its.work.owner("mac", undefined, CAN);
    await ended(its, "failed");
    const asked = its.work.requests.length;
    await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    expect(its.work.requests.slice(asked)).toHaveLength(1);
    expect(its.sent()).toEqual([]);
  });
});

describe("a request from a call", () => {
  test("is told on the call once its rest is done", async () => {
    const voice = new FakePhoneRealtime();
    const its = await waiting(voice);
    const results = () =>
      voice.outputs.flatMap(({ output }) => {
        const { status, summary } = output as { status?: string; summary?: string };
        return status === "completed" ? summary : [];
      });
    ENDS["its hour is over"](its);
    await until(() => its.waitRow() === "parked");
    expect(results()).toEqual([]);
    goesOn(its);
    its.desk.approve(its.card);
    await until(() => results().length > 0);
    expect([its.sent(), results()]).toEqual([[EIGHT], [RESULT]]);
  });

  test("has what she wrote until then in the log as a part, as it begins to wait", async () => {
    const parts: [string, DiagnosticFields][] = [];
    const stopNoting = addDiagnosticSink({
      record: (type, fields) => void (type.startsWith("part.") && parts.push([type, fields])),
      protect() {},
    });
    try {
      const voice = new FakePhoneRealtime();
      const its = await waiting(voice);
      ENDS["its hour is over"](its);
      await until(() => parts.length === 2);
      expect(its.waitRow()).toBe("parked");
      expect(voice.outputs.map(({ output }) => output)).toMatchObject([
        { status: "partial", summary: WAITS },
      ]);
      const part = { session: "mac", task: expect.any(String), part: 1 };
      expect(parts).toEqual([
        ["part.due", part],
        ["part.outcome", { ...part, outcome: "told" }],
      ]);
    } finally {
      stopNoting();
    }
  });

  test("goes on with what the owner adds, and the card stays", async () => {
    const voice = new FakePhoneRealtime();
    const its = await waiting(voice);
    ENDS["its hour is over"](its);
    await until(() => its.waitRow() === "parked");
    const asked = its.work.requests.length;
    its.work.follow([its.waits, its.waits, { says: "The wind is light." }]);
    await its.says("steer_operator", "And tell me the wind");
    await until(() => its.waitRow() !== "parked");
    await until(() => its.waitRow() === "parked");
    const had = its.work.requests.slice(asked).map(({ text }) => text);
    expect(had.join()).toContain("And tell me the wind");
    expect([its.stands(), its.sent()]).toEqual(["aside", []]);
    goesOn(its);
    its.desk.approve(its.card);
    await until(() => outcomes(its.work.ledger, "mac").length > 0);
    expect(its.sent()).toEqual([EIGHT]);
  });
});
