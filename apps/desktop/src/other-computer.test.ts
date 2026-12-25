import { expect, test } from "bun:test";
import type { ConversationLeg } from "@overseer/protocol";
import { createLegConnection } from "@overseer/ui/leg-connection";
import { ownClock } from "@overseer/test-support/clock";
import { createOtherComputer, HAS_CONVERSATION, IS_IN_CALL } from "./other-computer.ts";

ownClock();
const MINUTE = 60_000;
const LEG: ConversationLeg = {
  sessionId: "shared",
  provider: "openai",
  mode: "resume",
  afterSequence: 0,
};

/** This computer with its real connection loop, and a daemon that can have a call elsewhere. */
function start({ stored = new Map<string, string>(), isInUse = true } = {}) {
  const app = {
    stored,
    isHidden: false,
    isCallElsewhere: false,
    current: undefined as string | undefined,
    said: [] as string[],
    reads: 0,
    tries: [] as number[],
    takenOver() {
      app.current = undefined;
      otherComputer.tookOver();
    },
  };
  const connection = createLegConnection({
    next: async () => LEG,
    async connect({ sessionId }) {
      app.tries.push(Date.now());
      if (app.isCallElsewhere) {
        otherComputer.keptOut();
        throw new Error("refused");
      }
      app.current = sessionId;
      otherComputer.connected();
    },
    current: () => app.current,
    connection: () => (app.current ? LEG : undefined),
    named: () => LEG.sessionId,
    held: () => undefined,
    isAllowed: () => !otherComputer.isResting,
  });
  const otherComputer = createOtherComputer({
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => void stored.set(key, value),
      removeItem: (key) => void stored.delete(key),
    },
    isInUse,
    isHidden: () => app.isHidden,
    say: (notice) => void app.said.push(notice),
    read: async () => void (app.reads += 1),
    connect: () => connection.check(),
  });
  return { app, connection, otherComputer };
}

test("a displaced computer reads on and connects only when the owner uses it", async () => {
  const { app, connection, otherComputer } = start();
  await connection.check();
  await Bun.sleep(MINUTE);
  expect(app.reads).toBe(0);

  app.takenOver();
  expect(app.said).toEqual([HAS_CONVERSATION]);
  // What usually connects again, for example when the daemon is back.
  await connection.keep();
  await Bun.sleep(60 * MINUTE);
  expect(app.tries).toHaveLength(1);
  expect(app.reads).toBe(360);
  app.isHidden = true;
  await Bun.sleep(MINUTE);
  expect(app.reads).toBe(360);

  otherComputer.used();
  await connection.keep();
  expect(app.current).toBe("shared");
  otherComputer.used();
  await Bun.sleep(MINUTE);
  expect(app.tries).toHaveLength(2);
});

test("two computers do not displace each other by themselves", async () => {
  const one = start();
  const two = start();
  await one.connection.check();
  await two.connection.check();
  one.app.takenOver();
  await Bun.sleep(60 * MINUTE);
  expect([one.app.tries.length, two.app.tries.length]).toEqual([1, 1]);
});

test("an app that starts by itself leaves the conversation to the other computer", async () => {
  const { app } = start();
  app.takenOver();
  const updated = start({ stored: app.stored, isInUse: false });
  await updated.connection.check();
  expect(updated.otherComputer.isResting).toBe(true);
  expect(updated.app.tries).toEqual([]);

  const opened = start({ stored: app.stored });
  await opened.connection.check();
  expect(opened.app.current).toBe("shared");
  expect(start({ stored: app.stored, isInUse: false }).otherComputer.isResting).toBe(false);
});

test("a computer that is kept out by a call reads on, tries calmly and gets in after it", async () => {
  const { app, connection } = start();
  app.isCallElsewhere = true;
  const connecting = connection.check();
  await Bun.sleep(20 * MINUTE);
  expect(new Set(app.said)).toEqual(new Set([IS_IN_CALL]));
  expect(app.reads).toBe(120);
  const waits = app.tries.slice(1).map((at, index) => at - app.tries[index]!);
  expect(waits.slice(-5)).toEqual([30_000, 30_000, 30_000, 30_000, 30_000]);

  // Nobody says that the call is over.
  app.isCallElsewhere = false;
  const tries = app.tries.length;
  await Bun.sleep(30_000);
  await connecting;
  expect(app.current).toBe("shared");
  expect(app.tries).toHaveLength(tries + 1);
  const { reads } = app;
  await Bun.sleep(MINUTE);
  expect(app.reads).toBe(reads);
});
