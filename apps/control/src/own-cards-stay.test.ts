/** A card that a request puts up itself stays open without its run, and the request goes on after it. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { phoneLine } from "./outbound-errand-fixture.ts";
import { FakePhoneLines, FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import {
  asks as asksOwner,
  type Call,
  CARDS,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const HOUR = 60 * 60 * 1000;
const CAN = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
const WORDS = "Tell me the tide, and clear up the reminders for the ferry";
const REPLY = "High water is at nine.";
const WAITS = "Two reminders are for a ferry that has left.";
const RESULT = "The reminder is gone.";

type Card = { state: string; approvalId: string; taskId: string; reason: string };
const card = (one: object) => one as Card;
const summaryOf = (one: object) => (one as { args: { summary: string } }).args.summary;

/** Her check of her own reply asks on a card whether to delete a reminder of the owner's. */
async function asking(
  voice?: FakePhoneRealtime,
  options: Partial<OperatorRuntimeOptions> = {},
  chatLane = false,
) {
  const verdicts = ["partial" as const];
  const work = await startTypedWork(
    {
      judgeReply: async () => verdicts.pop() ?? "complete",
      ...(voice && { openAiRealtime: voice }),
      ...options,
    },
    { isOn: chatLane },
  );
  const desk = await work.owner("mac", undefined, CAN);
  const remind = (title: string) =>
    work.ledger.reminders.create(
      { title, dueAt: new Date(Date.now() + 100 * 24 * HOUR).toISOString(), timezone: "UTC" },
      Date.now(),
    ).reminder;
  const ferry = remind("Ferry to the island");
  const ticket = remind("Ferry ticket");
  const deletes = ({ id, revision }: typeof ferry): Call => [
    "delete_reminder",
    { reminderId: id, revision },
  ];
  const says = (name: "delegate_to_operator" | "steer_operator", instruction: string) =>
    work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      providerCallId: instruction,
      name,
      instruction,
    });
  const asks = async (steps: Step[]) => {
    work.follow([{ says: REPLY }, ...steps]);
    if (voice) {
      await openCall(work.runtime, "mac", desk.socket.epoch, { sessionChannel: "standard" });
      await says("delegate_to_operator", WORDS);
    } else
      desk.socket.send({ ...task("mac", desk.socket.epoch, "tide", WORDS), source: "desktop" });
    return card(await desk.card());
  };
  const left = () => work.ledger.reminders.scheduled().map(({ title }) => title);
  const rows = () =>
    work.ledger.database
      .query<
        { id: string; state: string; closed: string | null; text: string | null; asked: string },
        []
      >("SELECT approval_id AS id, state, closed, text, asked FROM own_open_cards ORDER BY rowid")
      .all();
  const stands = (one: { approvalId: string }) => rows().find(({ id }) => id === one.approvalId);
  const waitRow = () =>
    work.ledger.database.query<{ state: string }, []>("SELECT state FROM own_card_waits").get()
      ?.state;
  const events = (type: string) =>
    work.ledger
      .replay("mac", 0)
      .events.filter((event) => event.type === type && event.taskId === "task-tide");
  const answers = () =>
    work.ledger
      .replay("mac", 0)
      .events.flatMap((event) => (event.type === "AssistantTurnFinal" ? event.payload.text : []));
  return {
    work,
    desk,
    ferry,
    ticket,
    deletes,
    says,
    asks,
    left,
    rows,
    stands,
    waitRow,
    events,
    answers,
  };
}
type Asking = Awaited<ReturnType<typeof asking>>;
type Desk = Asking["desk"];

const ENDS: Record<string, (its: Asking) => Promise<Desk>> = {
  "its hour is over": async ({ desk }) => {
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    return desk;
  },
  "a restart": async ({ work }) => {
    await work.restart();
    return work.owner("mac", undefined, CAN);
  },
  "a kill": async ({ work }) => {
    await work.kill();
    return work.owner("mac", undefined, CAN);
  },
};
const ways = Object.entries(ENDS);

const parked = async (its: Asking, end = ENDS["its hour is over"]!) => {
  const desk = await end(its);
  await until(() => its.waitRow() === "parked", "a request that waits with its card");
  expect(its.work.state("tide")).toBe("queued");
  return desk;
};
const ended = (its: Asking, state = "completed") =>
  until(() => its.work.state("tide") === state, `a request that is ${state}`);

/** A request that waits with the card for the ferry, its run over. */
async function waiting(end = ENDS["its hour is over"]!) {
  const its = await asking();
  const up = await its.asks([its.deletes(its.ferry), { says: WAITS }]);
  const desk = await parked(its, end);
  return { ...its, desk, up };
}
const textsSince = ({ work }: Asking, asked: number) =>
  work.requests
    .slice(asked)
    .map(({ text }) => text)
    .join();

describe("what a request asks on a card itself is done after a late yes", () => {
  test.each(ways)("once, and told, after %s", async (_, end) => {
    const its = await waiting(end);
    const { work, desk, up } = its;
    expect(its.stands(up)).toMatchObject({ state: "aside" });
    // Its lane is free for whatever else the owner wants.
    await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    expect(its.left()).toHaveLength(2);

    const asked = work.requests.length;
    work.follow([its.deletes(its.ferry), { says: RESULT }]);
    desk.approve(card(await desk.card()));
    await ended(its);
    expect(its.left()).toEqual(["Ferry ticket"]);
    const back = textsSince(its, asked);
    expect(back).toContain("The owner approved this call");
    expect(back).toContain(its.ferry.id);
    expect(back).toContain(WORDS);
    expect(its.answers().at(-1)).toBe(RESULT);
    expect(its.events("TaskCompleted")).toHaveLength(1);
    expect(its.stands(up)).toMatchObject({ state: "used", text: null });
    expect(its.stands(up)!.asked).not.toContain(its.ferry.id);
    expect(its.waitRow()).toBeUndefined();

    // The yes was for one call.
    work.follow([{ says: "Noon." }]);
    desk.approve(up);
    await desk.say("later", "What time is it now?", [], [{ says: "One." }]);
    expect(its.left()).toEqual(["Ferry ticket"]);
  });

  test("and not after a no, of which she learns", async () => {
    const its = await waiting();
    const asked = its.work.requests.length;
    its.work.follow([{ says: "It stays." }]);
    its.desk.approve(its.up, "deny");
    await ended(its);
    expect(textsSince(its, asked)).toContain("the owner declined it");
    expect(its.left()).toHaveLength(2);
    expect(its.stands(its.up)).toMatchObject({ state: "closed", closed: "declined", text: null });
    expect(its.answers().at(-1)).toBe("It stays.");
  });

  test("and what the owner had not approved then has a card that says what is different", async () => {
    const its = await waiting();
    const { work, desk } = its;
    work.ledger.reminders.update(
      its.ferry.id,
      { revision: its.ferry.revision, title: "Ferry back home" },
      Date.now(),
    );
    work.follow([its.deletes(its.ferry), { says: "It is on a new card." }]);
    const asked = work.requests.length;
    desk.approve(its.up);
    const next = card(await desk.card(its.up));
    expect(summaryOf(next)).toContain("Ferry back home");
    expect(next.reason).toContain("Ferry to the island");
    // Nobody waits an hour for this one, as she comes back for it in any case.
    await until(() => its.waitRow() === "parked");
    expect(its.left()).toHaveLength(2);
    expect(its.stands(its.up)).toMatchObject({ state: "closed", closed: "changed" });
    const told = textsSince(its, asked);
    expect(told).toContain("What would have been done by then was not what they had approved");
    expect(told).toContain("A new card that says so was put up for them at once");

    work.follow([{ says: "It stays." }]);
    desk.approve(next, "deny");
    await ended(its);
    expect(its.left()).toHaveLength(2);
  });

  test("and nothing is, if she leaves it, which the card says", async () => {
    const its = await waiting();
    its.work.follow([{ says: "I left it." }]);
    its.desk.approve(its.up);
    await ended(its);
    await until(() => its.stands(its.up)?.state === "closed");
    expect(its.stands(its.up)).toMatchObject({ closed: "unused" });
    expect(its.left()).toHaveLength(2);
    // The next request knows that nothing came of their yes.
    const [next] = await its.desk.say("so", "Is it gone?", [], [{ says: "No." }]);
    expect(next!.text).toContain("did not make the approved call");
  });

  test("while a second card is still open, which it waits with again", async () => {
    const its = await asking();
    const { work } = its;
    const first = await its.asks([
      its.deletes(its.ferry),
      its.deletes(its.ticket),
      { says: WAITS },
    ]);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    const second = card(await its.desk.card(first));
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => its.waitRow() === "parked");
    expect(its.rows().map(({ state }) => state)).toEqual(["aside", "aside"]);

    const asked = work.requests.length;
    const finishing = Promise.withResolvers<() => void>();
    work.follow([
      its.deletes(its.ticket),
      () => {
        finishing.resolve(work.keepBusy());
        return undefined;
      },
      { says: "Noon." },
    ]);
    its.desk.approve(second);
    const release = await finishing.promise;
    try {
      expect(its.left()).toHaveLength(1);
      await its.desk.leave("time", "What time is it?", []);
    } finally {
      release();
    }
    await until(() => work.state("time") === "completed");
    await until(() => its.waitRow() === "parked");
    expect(its.left()).toEqual(["Ferry to the island"]);
    expect(textsSince(its, asked)).toContain("Another card of this request is still open");
    work.follow([its.deletes(its.ferry), { says: RESULT }]);
    its.desk.approve(first);
    await ended(its);
    expect(its.left()).toEqual([]);
  });

  test.each(["approve", "deny"] as const)(
    "keeps %s across a kill before the resumed receipt",
    async (decision) => {
      const its = await waiting();
      const { work, desk, up } = its;
      const paused = work.holdNextDispatch();
      work.follow([{ says: "Discard this turn." }]);
      desk.approve(up, decision);
      const release = await paused;
      const copy = work.ledger.database.serialize();
      release();
      await ended(its);
      const asked = work.requests.length;
      await work.kill(copy, () => {
        work.follow(
          decision === "approve"
            ? [its.deletes(its.ferry), { says: RESULT }]
            : [{ says: "It stays." }],
        );
      });
      await ended(its);
      const back = textsSince(its, asked);
      if (decision === "approve") {
        expect(back).toContain("The owner approved this call");
        expect(back).toContain(its.ferry.id);
        expect(its.left()).toEqual(["Ferry ticket"]);
        expect(its.answers().at(-1)).toBe(RESULT);
      } else {
        expect(back).toContain("the owner declined it");
        expect(its.left()).toHaveLength(2);
      }
      expect(its.events("TaskCompleted")).toHaveLength(1);
    },
  );

  test("rollback sees neither a helper card to close nor a helper wait to resume", async () => {
    const { work } = await waiting();
    const { database, subagents } = work.ledger;
    // The previous release writes an event for every helper card it closes.
    const cards = database
      .query<{ agent_id: string; approval_id: string }, []>(
        "SELECT agent_id, approval_id FROM open_cards WHERE state IN ('up', 'aside', 'approved')",
      )
      .all();
    for (const { agent_id, approval_id } of cards)
      subagents.noteOwnerCard(agent_id, "mac", {
        id: approval_id,
        tool: "delete_reminder",
        plugin: "overseer",
        sendsMessage: false,
        state: "withdrawn",
        at: new Date().toISOString(),
      });
    expect(cards).toEqual([]);
    expect(database.query("SELECT agents FROM card_waits").all()).toEqual([]);
    expect(
      database.query("SELECT state FROM operator_actions WHERE command_id = 'tide'").get(),
    ).toEqual({ state: "completed" });
  });

  test("once, with a kill between the yes and her going on", async () => {
    const its = await waiting();
    const { work, desk } = its;
    // Another request has her for now, so this one cannot go on yet.
    const { promise: isAtOther, resolve } = Promise.withResolvers<() => void>();
    work.follow([() => (resolve(work.keepBusy()), ["list_reminders", {}])]);
    desk.socket.send({
      ...task("mac", desk.socket.epoch, "sky", "And the sky?"),
      source: "desktop",
    });
    const release = await isAtOther;
    desk.approve(its.up);
    await until(() => its.stands(its.up)?.state === "approved");
    expect(work.state("tide")).toBe("queued");
    await work.kill(undefined, () => {
      release();
      work.follow([{ says: "Sunny." }, its.deletes(its.ferry), { says: RESULT }]);
    });
    await ended(its);
    expect(its.left()).toEqual(["Ferry ticket"]);
    expect(its.events("TaskCompleted")).toHaveLength(1);
  });

  test("once, with a kill as she goes on after the yes", async () => {
    const its = await waiting();
    const { work } = its;
    const { promise: isBack, resolve } = Promise.withResolvers<() => void>();
    work.follow([() => (resolve(work.keepBusy()), its.deletes(its.ferry))]);
    its.desk.approve(its.up);
    const release = await isBack;
    await work.kill(undefined, () => {
      release();
      work.follow([its.deletes(its.ferry), { says: RESULT }]);
    });
    await ended(its);
    expect(its.left()).toEqual(["Ferry ticket"]);
    expect(its.events("TaskCompleted")).toHaveLength(1);
  });
});

const errand = (goal: string): Call => [
  "place_outbound_phone_errand",
  {
    goal,
    venueName: "Harbour yard",
    phoneNumber: "+34600111222",
    targetLanguage: "en",
    mandate: { action: "information" },
  },
];
describe("a phone call that a request plans itself", () => {
  const ASKS = errand("Ask when the ferry leaves.");
  const planned = async () => {
    const dialled: string[] = [];
    const placeCall: typeof phoneLine.placeCall = (number, options) => {
      dialled.push(number);
      return phoneLine.placeCall(number, options);
    };
    const its = await asking(undefined, {
      openAiRealtime: new FakePhoneLines({ namesSession: true }),
      phoneLineControl: Object.assign(Object.create(phoneLine), {
        placeCall,
        forSession: () => undefined,
      }),
      outboundResearchSources: {},
    });
    const up = await its.asks([ASKS, { says: WAITS }]);
    return { ...its, up, desk: await parked(its, ENDS["a kill"]!), dialled };
  };

  test("is placed once after a late yes", async () => {
    const its = await planned();
    expect(its.dialled).toEqual([]);
    const asked = its.work.requests.length;
    its.work.follow([ASKS, { says: "It rings there." }]);
    its.desk.approve(card(await its.desk.card()));
    await ended(its);
    expect(its.dialled).toHaveLength(1);
    expect(textsSince(its, asked)).toContain("Ask when the ferry leaves.");
    expect(its.stands(its.up)).toMatchObject({ state: "used", text: null });
  });

  test("is not placed for something else on that yes", async () => {
    const its = await planned();
    its.work.follow([errand("Cancel the booking."), { says: "It is on a new card." }]);
    its.desk.approve(card(await its.desk.card()));
    const next = card(await its.desk.card(its.up));
    expect(summaryOf(next)).toContain("Cancel the booking.");
    its.work.follow([{ says: "No call then." }]);
    its.desk.approve(next, "deny");
    await ended(its);
    await until(() => its.stands(its.up)?.state === "closed");
    expect(its.stands(its.up)).toMatchObject({ closed: "unused" });
    expect(its.dialled).toEqual([]);
  });
});

describe("the card of a request follows what the owner says", () => {
  test("a Cancel takes it along", async () => {
    const its = await waiting();
    its.desk.cancel("tide");
    await ended(its, "cancelled");
    await until(() => its.stands(its.up)?.state === "closed");
    const asked = its.work.requests.length;
    its.desk.approve(its.up);
    await its.desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
    expect(its.work.requests.slice(asked)).toHaveLength(1);
    expect([its.left().length, its.waitRow()]).toEqual([2, undefined]);
  });

  test("Cancel withdraws a yes before the approved call begins", async () => {
    const its = await waiting();
    const { work, desk } = its;
    const starting = Promise.withResolvers<() => void>();
    work.follow([() => (starting.resolve(work.keepBusy()), its.deletes(its.ferry))]);
    desk.approve(its.up);
    const release = await starting.promise;
    try {
      desk.cancel("tide");
      await ended(its, "cancelled");
    } finally {
      release();
    }
    await until(() => its.stands(its.up)?.state === "closed");
    expect(its.stands(its.up)?.closed).toBe("withdrawn");
    expect(its.left()).toHaveLength(2);
  });

  test("the chat does it while the approved call is on its way back to the other lane", async () => {
    const its = await asking(new FakePhoneRealtime(), {}, true);
    const { work, desk } = its;
    const remove = its.deletes(its.ferry);
    const up = await its.asks([remove, { says: WAITS }]);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => its.waitRow() === "parked");
    const paused = work.holdNextDispatch();
    desk.approve(up);
    const release = await paused;
    try {
      await desk.say("other", "Delete the ferry one", [], [remove, { says: RESULT }]);
      expect(its.stands(up)?.closed).toBe("sent");
    } finally {
      work.follow([remove, { says: "It was done already." }]);
      release();
    }
    await until(() => !its.waitRow());
    expect(its.left()).toEqual(["Ferry ticket"]);
    expect(its.rows()).toHaveLength(1);
    expect(work.requests.at(-1)?.text).toContain(
      "exactly this was already sent or done another way",
    );
  });

  test("a Reset takes it along, with all that it was about", async () => {
    const its = await waiting();
    const { socket } = its.desk;
    socket.send(reset("mac", socket.epoch, "reset", 1));
    await until(() => its.work.ledger.commandResult(reset("mac", socket.epoch, "reset", 1)));
    expect([its.rows(), its.waitRow()]).toEqual([[], undefined]);
  });

  test("their own words for the same do it, and leave no card", async () => {
    const its = await waiting();
    await its.desk.say(
      "so",
      "Delete the ferry one",
      [],
      [its.deletes(its.ferry), { says: "Done." }],
    );
    expect(its.left()).toEqual(["Ferry ticket"]);
    await until(() => its.stands(its.up)?.closed === "sent");
    await ended(its);
  });

  test("an addition closes it, and she goes by what they say", async () => {
    const voice = new FakePhoneRealtime();
    const its = await asking(voice);
    const up = await its.asks([its.deletes(its.ferry), { says: WAITS }]);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => its.waitRow() === "parked");
    const asked = its.work.requests.length;
    its.work.follow([its.deletes(its.ticket), { says: "The ticket is gone." }]);
    await its.says("steer_operator", "Only the one for the ticket");
    await until(() => its.left().length === 1);
    expect(its.left()).toEqual(["Ferry to the island"]);
    expect(its.stands(up)).toMatchObject({ state: "closed", closed: "withdrawn" });
    const told = textsSince(its, asked);
    expect(told).toContain("Only the one for the ticket");
    expect(told).toContain("the owner had said something more");
  });

  test("an order that they had declined is asked about again only once they have said more", async () => {
    const its = await asking(new FakePhoneRealtime());
    const { work, desk } = its;
    const TICKET: Call = [
      PURCHASE_CARD_TOOL,
      {
        shop: "Island Ferries",
        items: [{ name: "Day ticket", quantity: 1 }],
        total: 12,
        currency: "EUR",
      },
    ];
    const first = await its.asks([TICKET, { says: WAITS }]);
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => its.waitRow() === "parked");
    work.follow([TICKET, its.deletes(its.ferry), TICKET, { says: "It waits for you." }]);
    desk.approve(first, "deny");
    // Their no still stands, so the next card is that of the reminder.
    const reminder = await desk.card(first);
    expect(summaryOf(reminder)).not.toContain("Day ticket");
    await its.says("steer_operator", "Get me the ticket after all");
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    expect(summaryOf(await desk.card(reminder))).toContain("Day ticket");
    // After a restart nothing else says that they had spoken since.
    expect(JSON.parse(its.stands(first)!.asked)).toMatchObject({ isBeforeAddition: true });
  });
});

async function withQuestion(question: string) {
  const its = await asking(new FakePhoneRealtime());
  const { work, desk } = its;
  const up = await its.asks([its.deletes(its.ferry), asksOwner(question)]);
  setSystemTime(new Date(Date.now() + 1.1 * HOUR));
  const asked = () =>
    work.ledger.replay("mac", 0).events.findLast((e) => e.type === "TaskQuestion");
  await until(() => asked() !== undefined);
  const { taskId, payload } = asked()!;
  const answer = (words: string) =>
    desk.socket.send({
      ...command("mac", desk.socket.epoch, "answer-day"),
      type: "QuestionRespond",
      source: "desktop",
      taskId,
      payload: { questionId: payload.questionId, answers: [[words]] },
    });
  const ends = () =>
    work.ledger
      .replay("mac", 0)
      .events.some((e) => e.type === "TaskCompleted" && e.taskId === taskId);
  return { ...its, up, answer, ends };
}

test.each(["approve", "deny", "question first"] as const)(
  "a request also asked a question, with the owner answering %s",
  async (decision) => {
    const its = await withQuestion("Which day is the ferry back?");
    const { work, desk, up, ends: completed } = its;
    if (decision !== "question first") {
      desk.approve(up, decision);
      await until(() => its.stands(up)?.state === (decision === "approve" ? "approved" : "closed"));
    }
    const before = work.requests.length;
    const action = [its.deletes(its.ferry), { says: RESULT }];
    work.follow(decision === "approve" ? action : [{ says: "Friday it is." }]);
    its.answer("Friday");
    if (decision === "question first") {
      await until(() => its.waitRow() === "parked" || completed());
      expect(its.stands(up)?.state).toBe("aside");
      expect(textsSince(its, before)).toContain("still open");
      work.follow(action);
      desk.approve(up);
    }
    await until(completed);
    const told = textsSince(its, before);
    expect(told).toContain("Friday");
    expect(told).toContain(
      decision === "deny" ? "the owner declined it" : "The owner approved this call",
    );
    if (decision === "deny") expect(its.left()).toHaveLength(2);
    else {
      expect(its.left()).toEqual(["Ferry ticket"]);
      expect(its.answers().at(-1)).toBe(RESULT);
    }
  },
);

test("a yes survives an ordinary restart as she goes on, before the call", async () => {
  const its = await waiting();
  const { work } = its;
  const { promise: isBack, resolve } = Promise.withResolvers<() => void>();
  work.follow([() => (resolve(work.keepBusy()), its.deletes(its.ferry))]);
  its.desk.approve(its.up);
  const release = await isBack;
  await work.restart(() => {
    release();
    work.follow([its.deletes(its.ferry), { says: RESULT }]);
  });
  await until(() => ["completed", "cancelled"].includes(work.state("tide")!));
  expect([work.state("tide"), its.left()]).toEqual(["completed", ["Ferry ticket"]]);
});

async function twoWaiting() {
  const its = await asking();
  const first = await its.asks([its.deletes(its.ferry), its.deletes(its.ticket), { says: WAITS }]);
  setSystemTime(new Date(Date.now() + 1.1 * HOUR));
  const second = card(await its.desk.card(first));
  setSystemTime(new Date(Date.now() + 1.1 * HOUR));
  await until(() => its.waitRow() === "parked");
  return { its, first, second };
}

test("a later turn hears again of an approved call left out while another card waited", async () => {
  const { its, first, second } = await twoWaiting();
  const { work } = its;
  work.follow([{ says: "I still need the other answer." }]);
  its.desk.approve(first);
  await until(
    () => its.answers().at(-1) === "I still need the other answer." && its.waitRow() === "parked",
  );
  const before = work.requests.length;
  work.follow([its.deletes(its.ferry), { says: RESULT }]);
  its.desk.approve(second, "deny");
  await ended(its);
  expect(textsSince(its, before)).toContain("The owner approved this call");
  expect(its.left()).toEqual(["Ferry ticket"]);
});

test("a yes survives an ordinary restart while a second card is still open", async () => {
  const { its, first } = await twoWaiting();
  const { work } = its;
  const { promise: isBack, resolve } = Promise.withResolvers<() => void>();
  work.follow([() => (resolve(work.keepBusy()), its.deletes(its.ferry))]);
  its.desk.approve(first);
  const release = await isBack;
  await work.restart(() => {
    release();
    work.follow([its.deletes(its.ferry), { says: RESULT }]);
  });
  await until(() => its.left().length === 1 && its.waitRow() === "parked");
  expect(its.left()).toEqual(["Ferry ticket"]);
  expect(its.rows()[1]?.state).toBe("aside");
});

test("what the answer asks for needs no further card", async () => {
  const its = await withQuestion("Which other one is to go?");
  its.desk.approve(its.up, "deny");
  await until(() => its.stands(its.up)?.state === "closed");
  its.work.follow([its.deletes(its.ticket), { says: "The ticket is gone." }]);
  its.answer("The one for the ticket. Delete it.");
  await until(() => its.left().length === 1 || its.rows().length > 1 || its.ends());
  expect(its.rows()).toHaveLength(1);
  expect(its.left()).toEqual(["Ferry to the island"]);
});

test("a card used in the run that asked is no longer described as open", async () => {
  const its = await asking();
  const hold = Promise.withResolvers<() => void>();
  const up = await its.asks([
    its.deletes(its.ferry),
    () => (hold.resolve(its.work.keepBusy()), its.deletes(its.ferry)),
    { says: "It is gone." },
    { says: "Next." },
  ]);
  setSystemTime(new Date(Date.now() + 1.1 * HOUR));
  const release = await hold.promise;
  its.desk.approve(up);
  await until(() => its.stands(up)?.state === "approved");
  const before = its.work.requests.length;
  release();
  await ended(its);
  expect(its.left()).toEqual(["Ferry ticket"]);
  expect(
    its.work.requests
      .slice(before)
      .some((r) => r.text.includes("The card of this request is still open")),
  ).toBe(false);
});

test("the answer carries out the open card in the same request without another turn", async () => {
  const its = await withQuestion("Which one is to go?");
  const before = its.work.requests.length;
  its.work.follow([its.deletes(its.ferry), { says: RESULT }, { says: "Unexpected extra turn." }]);
  its.answer("Delete the reminder for the ferry to the island.");
  await until(its.ends);
  expect(its.left()).toEqual(["Ferry ticket"]);
  expect(its.stands(its.up)).toMatchObject({ state: "closed", closed: "sent" });
  expect(
    its.work.ledger
      .replay("mac", 0)
      .events.some(
        (e) =>
          e.type === "TaskProgress" &&
          e.payload.message === "The rest follows once you have answered the card.",
      ),
  ).toBe(false);
  expect(its.answers().at(-1)).toBe(RESULT);
  expect(textsSince(its, before)).not.toContain("Closed, with nothing done");
});
