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
type Held = { name: string; take?: () => void; give: () => void; fail?: () => void };
type Way = "a message with a file" | "a message behind a Stop" | "a call";

/**
 * A device whose owner sends something while the chat is read again, another device changes the
 * persona, and an earlier part is reset. A Stop can be on its way before it. Everything on the
 * network waits until the test lets it go, and a reading can fail.
 */
async function setup(way: Way) {
  const daemon = createFakeConversation({ leg: { sessionId: "sample" } });
  daemon.ask("sample", "First", "One");
  let isHeld = false;
  /** One of the readings fails. */
  let canFail = way === "a message with a file";
  const held: Held[] = [];
  /** The leg in the newest answer that is here, by when the daemon took the question. */
  let taken = 0;
  let newest = { at: 0, leg: "sample", came: 0, before: "sample" };
  /**
   * The questions up to here are from before the owner sent it or from before its file was there,
   * so only a later answer says where it belongs now.
   */
  let outdated = 0;
  /** What goes out in the same instant as an answer arrives cannot know it yet. */
  const belongs = (leg: string | undefined) =>
    leg === newest.leg || (Date.now() === newest.came && leg === newest.before);
  const out: { what: string; leg: string | undefined }[] = [];
  /** What went out over the wrong connection or without asking, and what ran beside it. */
  const wrong: string[] = [];
  let connection: { sessionId: string } | undefined;
  /** Commands go one after the other, each after the receipt of the one before. */
  let commands: Promise<unknown> = Promise.resolve();
  let isBusy = false;
  let isVisiting = false;
  /** Messages that have their connection and are not there yet. */
  let onTheWay = 0;
  function note(what: string) {
    const leg = connection?.sessionId;
    out.push({ what, leg });
    if (isVisiting) wrong.push(`${what} during a visit`);
    else if (!belongs(leg)) wrong.push(`${what} to ${leg}`);
    if (newest.at <= outdated) wrong.push(`${what} without asking`);
  }

  function hold<T>(name: string, work: () => Promise<T>, onGiven: (answer: T) => void) {
    if (!isHeld) return work().then((answer) => (onGiven(answer), answer));
    return new Promise<T>((resolve, reject) => {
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
        fail() {
          canFail = false;
          held.splice(held.indexOf(question), 1);
          reject(new Error("The network failed"));
        },
      };
      held.push(question);
    });
  }
  /** Something that only takes its time. */
  const wait = (name: string) =>
    isHeld
      ? new Promise<void>((resolve) => {
          const question: Held = {
            name,
            give() {
              held.splice(held.indexOf(question), 1);
              resolve();
            },
          };
          held.push(question);
        })
      : Promise.resolve();
  const page: ConversationOptions["page"] = (request) => {
    let at = 0;
    return hold(
      `page ${request.limit}`,
      () => {
        at = ++taken;
        return daemon.page(request);
      },
      ({ leg }) => {
        if (at > newest.at)
          newest = { at, leg: leg.sessionId, came: Date.now(), before: newest.leg };
      },
    );
  };
  const chat = createConversation({
    timeline: {
      snapshot: () => [],
      restoreRows: () => [],
      addHistory: none,
      append: none,
      clear: none,
      forget: none,
      hasCall: () => false,
      readingSince: () => undefined,
      objectiveMessage: () => undefined,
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
    next: chat.next,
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
    leg: {
      ...road,
      send: (work) =>
        road.send(async (route, confirm) => {
          onTheWay++;
          return work(route, confirm).finally(() => onTheWay--);
        }),
    },
    canSend: () => connection !== undefined && !isBusy,
    hasArrived: () => false,
    async prepare({ taskId, commandId, files }, route) {
      const { sessionId } = connection!;
      for (const { name } of files) {
        await wait("the file on the device");
        route.check();
        note(`upload ${name}`);
        await wait("the upload");
        outdated = taken;
      }
      return { sessionId, taskId, commandId } as MessageCommand;
    },
    async deliver({ sessionId }, begin) {
      await commands;
      begin();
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
  if (way === "a message behind a Stop") commands = wait("Stop");

  let endVisit: (() => void) | undefined;
  /** What can happen besides the answers, each once. */
  const steps = new Map<string, () => void>([
    ["another persona", () => void (daemon.leg = { sessionId: "fresh", mode: "start" })],
    ["read again", () => chat.message({ type: "conversation.reload" })],
    [
      "send",
      () => {
        outdated = taken;
        if (way === "a call") {
          isCalling = true;
          const handshake = async (leg: ConversationLeg) => {
            await connect(leg);
            await wait("the handshake");
          };
          void road.call(3_600_000, handshake).then(() => note("call"));
        } else
          outbox.add(
            "Book the ferry",
            way === "a message with a file" ? [new File(["x"], "map.txt")] : [],
          );
      },
    ],
    [
      "visit",
      () => {
        const visited = new Promise<void>((resolve) => (endVisit = resolve));
        isBusy = true;
        const visit = road.visit(async () => {
          isVisiting = true;
          if (onTheWay) wrong.push("a visit beside a message");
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
  // Without a leg to visit there is one thing less to try in every order.
  if (way === "a message behind a Stop") steps.delete("visit");
  return {
    out,
    wrong,
    outbox,
    /** What can happen now. */
    choices(): [string, () => void][] {
      const network = held.flatMap((question): [string, () => void][] => {
        const { name, take, give, fail } = question;
        if (!take) return [[`the answer to ${name}`, give]];
        const next: [string, () => void] = [`the daemon takes ${name}`, take];
        return canFail && name.startsWith("page") ? [next, [`${name} fails`, fail!]] : [next];
      });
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
        // The Stop comes last, which leaves the most time for changes before the message.
        const isStop = ({ name }: Held) => Number(name === "Stop");
        for (const question of held.toSorted((a, b) => isStop(a) - isStop(b))) {
          question.take?.();
          question.give();
          await Bun.sleep(1);
        }
        await Bun.sleep(700);
      }
    },
  };
}

test.each<[Way, string, string[]]>([
  ["a message with a file", "another persona", ["upload map.txt", "message"]],
  ["a message with a file", "read again", ["upload map.txt", "message"]],
  ["a message with a file", "send", ["upload map.txt", "message"]],
  ["a message with a file", "visit", ["upload map.txt", "message"]],
  ["a message behind a Stop", "anything", ["message"]],
  ["a call", "anything", ["call"]],
])(
  "%s goes only to the leg of the newest answer, in whatever order all comes: %s first",
  // Each order of the first seven steps. What comes after them runs in the order it began.
  async (way, first, all) => {
    let orders = 0;
    const beginnings = (await setup(way)).choices().map(([name], at) => ({ name, at }));
    let pending = beginnings
      .filter(({ name }) => first === "anything" || name === first)
      .map(({ at }) => [at]);
    async function follow(order: number[]) {
      const device = await setup(way);
      const story: string[] = [];
      for (let at = 0; at < 7; at++) {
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
      expect({ story, wrong: device.wrong }).toEqual({ story, wrong: [] });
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
