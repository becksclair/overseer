import type { PhoneAuthState } from "@overseer/protocol";
import { expect, test } from "bun:test";
import { inBothLanes } from "./test-support.ts";
import { Ledger } from "./ledger.ts";
import { canComeBack, conversationOf, ScriptSessions, type NodeRepls } from "./script-sessions.ts";

const PUBLIC = "external_public";
const OWNER = "owner_unlocked";

/** Sessions over kernels that only say which of them ran, ended a turn or was closed. */
function sessions() {
  const ended: string[] = [];
  const closed: string[] = [];
  const repl: NodeRepls["work"] = {
    available: true,
    bind: ({ sessionId, isCurrent }) => ({
      tools: [],
      invoke: async () => (isCurrent?.() ? sessionId : "denied"),
    }),
    getStatus: () => {
      throw new Error("Nobody asks here");
    },
    endTurn: async (key) => ended.push(key) > 0,
    closeSession: async (key) => void closed.push(key),
    close: async () => {},
  };
  const scripts = new ScriptSessions(inBothLanes(repl));
  return {
    scripts,
    ended,
    closed,
    /** Runs a script for a request, and returns the key of the kernel that ran it. */
    run: async (dispatchId: string, party?: PhoneAuthState, isCurrent = () => true) => {
      const request = { sessionId: "line", dispatchId, lane: "work", party, isCurrent } as const;
      const binding = scripts.bind(request)!;
      return (await binding.invoke("js", {}, { toolCallId: dispatchId })) as string;
    },
  };
}

test("nobody on the phone shares a session with the chat, another caller or a later call", async () => {
  const { scripts, closed, run } = sessions();
  expect(await run("typed")).toBe("line");
  const caller = await run("first", PUBLIC);
  expect(caller).not.toBe("line");
  expect(await run("second", PUBLIC)).toBe(caller);
  expect(conversationOf(caller)).toBe("line");
  await scripts.requestEnded("line", "first", "work");
  expect(closed).toEqual([]);

  // The owner says the passphrase, so another party is on the line now, whatever still runs.
  const owner = await run("unlocked", OWNER);
  expect(new Set(["line", caller, owner]).size).toBe(3);
  expect(closed).toEqual([caller]);
  await scripts.requestEnded("line", "unlocked", "work");

  await scripts.lineEnded("line");
  expect(closed).toEqual([caller, owner]);
  expect([caller, owner]).not.toContain(await run("next call", PUBLIC));
  // Hanging up leaves the chat its session.
  expect(await run("typed again")).toBe("line");
});

test("a job that goes on after the call keeps its session until it is done", async () => {
  const { scripts, closed, ended, run } = sessions();
  const line = await run("job", OWNER);
  await run("done", OWNER);
  await scripts.requestEnded("line", "done", "work");
  expect(ended).toEqual([line]);

  await scripts.lineEnded("line");
  expect(closed).toEqual([]);
  // It is bound again without the call, as for a check of its reply.
  expect(await run("job")).toBe(line);
  expect(await run("next call", OWNER)).not.toBe(line);

  await scripts.requestEnded("line", "job", "work");
  expect(closed).toEqual([line]);
});

test("a request that is over does not hold a session, and a reset closes them all", async () => {
  const { scripts, closed, run } = sessions();
  const line = await run("job", OWNER);
  expect(await run("late", OWNER, () => false)).toBe("denied");
  await scripts.close("line");
  expect(closed.toSorted()).toEqual(["line", "line", line].toSorted());
  expect(await run("after", OWNER)).not.toBe(line);

  await scripts.requestEnded("line", "after", "work");
  await scripts.lineEnded("line");
  expect(closed).toHaveLength(4);
});

test("a break ends no session of the owner's conversation, but one of a call or a removed phone", () => {
  const ledger = new Ledger(":memory:");
  const deviceId = crypto.randomUUID();
  const { payload } = ledger.createAndroidEnrollmentTicket({
    displayName: "Phone",
    origin: "https://example.test",
  });
  ledger.enrollAndroidDevice({
    deviceId,
    displayName: "Phone",
    credential: crypto.randomUUID(),
    ticket: JSON.parse(payload).ticket,
  });
  ledger.startSessionConnection("computer", "openai", "desktop");
  ledger.startSessionConnection("phone", "openai", "android", undefined, deviceId);
  ledger.startSessionConnection("phone-line-1", "openai", "desktop", undefined, undefined, {
    phoneCall: true,
  });
  const staying = () =>
    ["computer", "phone", "phone-line-1", "computer#line-1", "unknown"].filter((key) =>
      canComeBack(ledger, key),
    );
  expect(staying()).toEqual(["computer", "phone"]);
  ledger.revokeAndroidDevice(deviceId);
  expect(staying()).toEqual(["computer"]);
  ledger.close();
});
