import { expect, test } from "bun:test";
import type { ConversationLeg } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { createFakeConversation } from "./conversation-fixture.ts";
import { createConversation, type ConversationOptions } from "./conversation.ts";
import { createLegConnection } from "./leg-connection.ts";
import { createOutbox, type MessageCommand } from "./outbox.ts";

ownClock();
const none = () => {};

/** A question to the daemon, which it takes at one moment and whose answer comes at another. */
type Held = { name: string; take?: () => void; give: () => void };
type Way = "a message with a file" | "a call";

/**
 * A device whose owner sends something while the chat is read again, another device changes the
 * persona, and an earlier part is reset. Everything on the network waits until the test lets it go.
 */
async function setup(way: Way) {
  const daemon = createFakeConversation({ leg: { sessionId: "sample" } });
  daemon.ask("sample", "First", "One");
  let isHeld = false;
  const held: Held[] = [];
  /** The leg in the newest answer that is here, by when the daemon took the question. */
  let taken = 0;
  let newest = { at: 0, leg: "sample" };
  /** What went out, and where it belonged at that moment. */
  const out: { what: string; leg: string | undefined; belongs: string; visit: boolean }[] = [];
  let connection: { sessionId: string } | undefined;
  let isBusy = false;
  let isVisiting = false;
  const note = (what: string) =>
    out.push({ what, leg: connection?.sessionId, belongs: newest.leg, visit: isVisiting });

  function hold<T>(name: string, work: () => Promise<T>, onGiven: (answer: T) => void) {
    if (!isHeld) return work().then((answer) => (onGiven(answer), answer));
    return new Promise<T>((resolve) => {
      const question: Held = {
        name,
        take() {
          question.take = undefined;
          const answer = work();
          question.give = () => {
            held.splice(held.indexOf(question), 1);
            void answer.then((value) => {
              onGiven(value);
              resolve(value);
            });
          };
        },
        give() {},
      };
      held.push(question);
    });
  }
  const page: ConversationOptions["page"] = (request) => {
    let at = 0;
    return hold(
      `page ${request.limit}`,
      () => {
        at = ++taken;
        return daemon.page(request);
      },
      ({ leg }) => {
        if (at > newest.at) newest = { at, leg: leg.sessionId };
      },
    );
  };
  const chat = createConversation({
    timeline: {
      addHistory: none,
      append: none,
      clear: none,
      forget: none,
      hasCall: () => false,
      readingSince: () => undefined,
      rowAt: () => undefined,
      setCall: none,
      setElsewhere: none,
      setLegs: none,
      setNotice: none,
      setOlder: none,
      show: () => false,
    },
    page,
    updates: (after) => hold("updates", () => daemon.updates(after), none),
  });
  async function connect({ sessionId }: Pick<ConversationLeg, "sessionId">) {
    connection = undefined;
    chat.lost();
    await Bun.sleep(1);
    connection = { sessionId };
    if (!isVisiting) void chat.connected(sessionId);
  }
  let isCalling = false;
  const road = createLegConnection({
    next: () => chat.next(),
    connect,
    current: () => connection?.sessionId,
    connection: () => connection,
    named: chat.named,
    held: () => undefined,
    isAllowed: () => !isBusy && !isCalling,
  });
  const outbox = createOutbox({
    store: { load: async () => [], save: async () => {}, clear: async () => {} },
    keep: () => true,
    warn: none,
    leg: road,
    canSend: () => connection !== undefined && !isBusy,
    hasArrived: () => false,
    async prepare({ taskId, commandId, files }, route) {
      const { sessionId } = connection!;
      for (const { name } of files) {
        await Bun.sleep(1);
        route.check();
        note(`upload ${name}`);
        await hold("upload", async () => {}, none);
      }
      return { sessionId, taskId, commandId } as MessageCommand;
    },
    async deliver({ sessionId }) {
      expect(sessionId).toBe(connection!.sessionId);
      note("message");
    },
    askElsewhere: () => Promise.reject(new Error("It was never sent, so no leg can have it")),
    onSettled: (_, error) => expect(error).toBeUndefined(),
    onChange: none,
  });
  await outbox.restore("enrolment");
  await chat.open();
  await road.check();
  await Bun.sleep(5);
  isHeld = true;

  let endVisit: (() => void) | undefined;
  /** What can happen besides the answers, each once. */
  const steps = new Map<string, () => void>([
    ["another persona", () => void (daemon.leg = { sessionId: "fresh", mode: "start" })],
    ["read again", () => chat.message({ type: "conversation.reload" })],
    [
      "send",
      () => {
        if (way === "a call") {
          isCalling = true;
          void road.call(3_600_000, async (leg) => {
            await connect(leg);
            note("call");
          });
        } else outbox.add("Book the ferry", [new File(["x"], "map.txt")]);
      },
    ],
    [
      "visit",
      () => {
        const visited = new Promise<void>((resolve) => (endVisit = resolve));
        isBusy = true;
        const visit = road.visit(async () => {
          isVisiting = true;
          await connect({ sessionId: "earlier" });
          await visited;
          connection = undefined;
          isVisiting = false;
          chat.lost();
        });
        void visit
          .catch(none)
          .finally(() => (isBusy = false))
          .then(() => road.check())
          .then(() => outbox.flush());
      },
    ],
  ]);
  return {
    out,
    outbox,
    /** What can happen now. */
    choices(): [string, () => void][] {
      const network = held.flatMap((question): [string, () => void][] => [
        question.take
          ? [`the daemon takes ${question.name}`, question.take]
          : [`the answer to ${question.name}`, question.give],
      ]);
      const own = Array.from(steps, ([name, act]): [string, () => void] => [
        name,
        () => {
          steps.delete(name);
          act();
        },
      ]);
      if (endVisit)
        own.push([
          "the visit ends",
          () => {
            endVisit!();
            endVisit = undefined;
          },
        ]);
      return [...network, ...own];
    },
    /** Everything goes on by itself from here. */
    async finish() {
      isHeld = false;
      for (let round = 0; round < 6; round++) {
        endVisit?.();
        for (const question of held.slice()) {
          question.take?.();
          question.give();
        }
        await Bun.sleep(700);
      }
    },
  };
}

test.each<[Way, string[]]>([
  ["a message with a file", ["upload map.txt", "message"]],
  ["a call", ["call"]],
])(
  "%s goes only to the leg of the newest answer, in whatever order all comes",
  async (way, all) => {
    /** Each order of the first events. What comes after them runs in the order it began. */
    const DEPTH = 7;
    let orders = 0;
    let pending: number[][] = [[]];
    async function follow(order: number[]) {
      const device = await setup(way);
      const story: string[] = [];
      for (let at = 0; at < DEPTH; at++) {
        const choices = device.choices();
        if (!choices.length) break;
        if (at === order.length) {
          for (let other = 1; other < choices.length; other++) pending.push([...order, other]);
          order.push(0);
        }
        const [name, act] = choices[order[at]!]!;
        story.push(name);
        act();
        await Bun.sleep(3);
      }
      for (const [name, act] of device.choices()) if (name === "send") act();
      await device.finish();
      orders++;
      const wrong = device.out.filter(({ leg, belongs, visit }) => visit || leg !== belongs);
      expect({ story, wrong }).toEqual({ story, wrong: [] });
      // The last of each is what counts, and the message goes once.
      expect({ story, out: device.out.slice(-all.length).map(({ what }) => what) }).toEqual({
        story,
        out: all,
      });
      expect(device.out.filter(({ what }) => what === all.at(-1))).toHaveLength(1);
    }
    while (pending.length) {
      const batch = pending;
      pending = [];
      await Promise.all(batch.map(follow));
    }
    expect(orders).toBeGreaterThan(500);
  },
);

/** Lets everything on the network go except what is named here. */
async function serve(
  device: Awaited<ReturnType<typeof setup>>,
  isStuck: (name: string) => boolean,
) {
  for (let round = 0; round < 40; round++) {
    for (const [name, act] of device.choices())
      if (/^the (?:daemon takes|answer to)/u.test(name) && !isStuck(name)) act();
    await Bun.sleep(100);
  }
}
const choose = (device: Awaited<ReturnType<typeof setup>>, name: string) =>
  new Map(device.choices()).get(name)!();

test.each<Way>(["a message with a file", "a call"])(
  "%s does not wait for what the chat missed",
  async (way) => {
    const device = await setup(way);
    choose(device, "another persona");
    choose(device, "send");
    await serve(device, (name) => name.endsWith("updates"));
    expect(device.out.at(-1)).toMatchObject({ leg: "fresh" });
  },
);

test("a message waits where it can be seen and taken back until the daemon names its leg", async () => {
  const device = await setup("a message with a file");
  choose(device, "another persona");
  choose(device, "send");
  await serve(device, (name) => name.endsWith("page 1"));
  expect(device.out).toEqual([]);
  const [waiting] = device.outbox.waiting();
  expect(waiting?.title).toBe("Book the ferry");
  expect(await device.outbox.cancel(waiting!.taskId)).toBe(true);
  await device.finish();
  expect(device.out).toEqual([]);
});
