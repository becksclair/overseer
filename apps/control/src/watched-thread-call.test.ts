import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { conversation } from "./spoken-conversation-fixture.ts";

const LOOK_MS = 5_000;
/** Delegated threads have long IDs. */
const THREAD = `thread:delegated-task:${"x".repeat(230)}`;

type Look = {
  questions?: string[];
  approvals?: string[];
  /** Approvals that are only counted. */
  counted?: number;
  status?: string;
  moved?: boolean;
};

/** A call of an owner who has one coding thread watched. */
async function watchedCall() {
  const timers = stoppedClock();
  let look: Look = {};
  const talk = await timers.through(
    conversation({
      judgeScreen: async () => "ordinary",
      isBriefed: false,
      t3Inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => {
          const { questions = [], approvals = [], counted = 0, status = "running", moved } = look;
          return {
            thread: {
              threadId,
              title: "Harbour map",
              status,
              latestRunId: "run",
              pendingRequestCount: questions.length + approvals.length + counted,
              ...(moved && {
                movedTo: { environmentId: "asgard", label: "Asgard", threadId: "continued" },
              }),
            },
            items: approvals.map((itemId) => ({
              itemId,
              type: "approval_request",
              status: "waiting",
            })),
          };
        },
        listPendingQuestions: async () => ({ requestIds: look.questions ?? [] }),
        readPendingQuestion: async (_, id) => ({ questions: [{ question: `Which ${id}?` }] }),
      },
    }),
  );
  expect((await timers.through(talk.call("POST"))).ok).toBe(true);
  await timers.through(talk.watch(THREAD));
  await timers.pass(LOOK_MS);
  const before = talk.sent.length;
  let spoken = 0;
  return {
    ...talk,
    timers,
    /** What T3 Code shows next, while the owner goes on talking or is quiet. */
    async shows(next: Look, { talking = false } = {}) {
      look = next;
      for (let passed = 0; passed < LOOK_MS; passed += 1_000) {
        if (talking) talk.say("input", "la ", 1_000 * ++spoken);
        await timers.pass(1_000);
      }
    },
    /** What she was given to say of the thread, once there is a pause. */
    async heard() {
      await timers.pass(4 * LOOK_MS);
      return talk.sent
        .slice(before)
        .flatMap(
          (message) =>
            message.match(/Harbour map (?:is waiting on your|was|moved)[^\\]*/gu)?.slice(0, 1) ??
            [],
        )
        .map(
          (told) =>
            told.match(/Which \w+|permission approval|interrupted|moved|finished/u)?.[0] ?? told,
        );
    },
    async [Symbol.asyncDispose]() {
      timers[Symbol.dispose]();
      await talk.close();
    },
  };
}

test("requests of one thread that are open together are each told on a call", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch", "colour"], approvals: ["push"] });
  expect(await call.heard()).toEqual(["Which branch", "Which colour", "permission approval"]);
});

test("a request does not take the place of an earlier one that waits for a pause", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch"] }, { talking: true });
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  // Counted twice, it is taken for an approval, and stays one while the owner goes on talking.
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  expect(await call.heard()).toEqual(["Which branch", "permission approval"]);
});

const open = { questions: ["branch"], approvals: ["push"] };
test.each<[string, Look, string[]]>([
  ["answered", { approvals: ["push"] }, ["permission approval"]],
  ["answered out of sight", { questions: ["branch"] }, ["Which branch"]],
  ["left behind by a run that ended", { status: "interrupted" }, ["interrupted"]],
  ["of a thread that moved", { ...open, moved: true }, ["moved"]],
])("a request is not told once it is %s", async (_, later, expected) => {
  await using call = await watchedCall();
  await call.shows(open, { talking: true });
  await call.shows(later, { talking: true });
  expect(await call.heard()).toEqual(expected);
});

test("a request is not told once the owner stops watching its thread", async () => {
  await using call = await watchedCall();
  await call.shows(open, { talking: true });
  await call.timers.through(call.watch(THREAD, false));
  expect(await call.heard()).toEqual([]);
});

test("a question that outlives its run is told together with the end", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch"] }, { talking: true });
  await call.shows({ questions: ["branch"], status: "interrupted" }, { talking: true });
  expect(await call.heard()).toEqual(["Which branch", "interrupted"]);
});
