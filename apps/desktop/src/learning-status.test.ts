import { describe, expect, test } from "bun:test";
import {
  learningStatusLines,
  learningStatusRefresher,
  projectLearningStatus,
  readLearningStatus,
  type LearningStatusResult,
} from "./learning-status.ts";

// Synthetic daemon replies, shaped like `GET /v1/routines/learning`, with the fields that must not
// cross IPC filled in.
const routine = {
  id: "routine-secret-id",
  title: "Workflow learning review",
  cron: "0 3 * * *",
  timezone: "UTC",
  revision: 7,
  action: { executor: "learning", input: { limit: 12 } },
};
const active = { ...routine, state: "active", nextDueAt: "2026-12-13T03:00:00.000Z" };
const paused = {
  ...routine,
  state: "paused",
  pausedAt: "2026-12-12T03:05:00.000Z",
  pausedBy: {
    runId: "run-secret-id",
    dueAt: "2026-12-12T03:00:00.000Z",
    state: "indeterminate",
    error: "secret failure text",
    interruptedAt: "2026-12-12T03:04:00.000Z",
  },
};
const same = (iso: string) => iso;
const T3_NOTE = "A T3 scheduled task may also run reviews; it isn't shown here.";
const failure = (status?: number): LearningStatusResult =>
  status === undefined ? { available: false } : { available: false, status };
const read = async (reply: unknown) => {
  const paths: string[] = [];
  const result = await readLearningStatus(async (path) => {
    paths.push(path);
    return reply as Awaited<ReturnType<Parameters<typeof readLearningStatus>[0]>>;
  });
  return { paths, result };
};
const lines = (body: unknown) =>
  learningStatusLines({ available: true, status: projectLearningStatus(body) }, same);

describe("projectLearningStatus", () => {
  test("an unprovisioned daemon has no routine", () => {
    expect(projectLearningStatus({ routine: null })).toEqual({ provisioned: false });
  });

  test("keeps only the allowlisted fields", () => {
    const status = projectLearningStatus({
      routine: active,
      runs: {
        latest: { occurrence: "run", dueAt: "2026-12-12T03:00:00.000Z", slotCount: 2, runId: "x" },
        open: {
          dueAt: "2026-12-12T03:00:00.000Z",
          state: "running",
          slotCount: 1,
          error: "secret",
        },
        lastSettled: {
          dueAt: "2026-12-11T03:00:00.000Z",
          state: "failed",
          settledAt: "2026-12-11T03:20:00.000Z",
          slotCount: 1,
          slotCountIsLowerBound: true,
          error: "secret failure text",
        },
      },
    });
    expect(status).toEqual({
      provisioned: true,
      state: "active",
      nextDueAt: "2026-12-13T03:00:00.000Z",
      runs: {
        latest: { occurrence: "run", dueAt: "2026-12-12T03:00:00.000Z" },
        open: { state: "running", dueAt: "2026-12-12T03:00:00.000Z" },
        lastSettled: {
          state: "failed",
          dueAt: "2026-12-11T03:00:00.000Z",
          settledAt: "2026-12-11T03:20:00.000Z",
        },
      },
    });
  });

  test("a paused routine reports only whether a run paused it", () => {
    const status = projectLearningStatus({ routine: paused, runs: {} });
    expect(status).toEqual({ provisioned: true, state: "paused", pausedByRun: true, runs: {} });
    expect(projectLearningStatus({ routine: { ...paused, pausedBy: null } })).toEqual({
      provisioned: true,
      state: "paused",
      pausedByRun: false,
    });
  });

  test("refuses a shape it does not recognize", () => {
    for (const body of [
      null,
      {},
      { routine: { ...active, state: "deleted" } },
      { routine: { ...active, nextDueAt: "soon" } },
      { routine: active, runs: [] },
      { routine: active, runs: { open: { state: "queued", dueAt: active.nextDueAt } } },
      { routine: { ...active, nextDueAt: "2026-12-13 03:00 trailing text" } },
      { routine: { ...active, nextDueAt: "2026-12-13T03:00:00Z" } },
      { routine: active, runs: { latest: "run" } },
      { routine: active, runs: { open: null } },
      { routine: active, runs: { lastSettled: [] } },
    ])
      expect(() => projectLearningStatus(body)).toThrow("unexpected learning status");
  });
});

describe("learningStatusLines", () => {
  test("says the daemon cannot see a T3 schedule", () => {
    expect(lines({ routine: null })).toEqual(["Not set up in the daemon.", T3_NOTE]);
    expect(lines({ routine: { ...paused, pausedBy: null }, runs: {} })).toEqual([
      "Paused in the daemon.",
      "No reviews yet.",
      T3_NOTE,
    ]);
  });

  test("an older daemon shows the schedule without guessing at runs", () => {
    expect(lines({ routine: active })).toEqual([
      "Scheduled in the daemon. Next slot 2026-12-13T03:00:00.000Z.",
      "Run history needs a newer service.",
      T3_NOTE,
    ]);
  });

  test("an overlap and the open review are shown apart, by slot", () => {
    const shown = lines({
      routine: active,
      runs: {
        latest: { occurrence: "overlap", dueAt: "2026-12-12T03:00:00.000Z", slotCount: 1 },
        open: { state: "running", dueAt: "2026-12-11T03:00:00.000Z", slotCount: 1 },
        lastSettled: {
          state: "completed",
          dueAt: "2026-12-10T03:00:00.000Z",
          settledAt: "2026-12-10T03:30:00.000Z",
          slotCount: 1,
        },
      },
    });
    expect(shown).toEqual([
      "Scheduled in the daemon. Next slot 2026-12-13T03:00:00.000Z.",
      "A review is running for the slot at 2026-12-11T03:00:00.000Z.",
      "The slot at 2026-12-12T03:00:00.000Z was skipped: a review was still open then.",
      "Last review completed 2026-12-10T03:30:00.000Z (slot 2026-12-10T03:00:00.000Z).",
      T3_NOTE,
    ]);
    expect(shown.join(" ")).not.toContain("since");
  });

  test("an overlap after the open review settled claims nothing is running", () => {
    const shown = lines({
      routine: active,
      runs: {
        latest: { occurrence: "overlap", dueAt: "2026-12-12T03:00:00.000Z", slotCount: 1 },
        lastSettled: {
          state: "failed",
          dueAt: "2026-12-11T03:00:00.000Z",
          settledAt: "2026-12-12T03:10:00.000Z",
          slotCount: 1,
        },
      },
    });
    expect(shown.some((line) => line.includes("running"))).toBe(false);
    expect(shown).toContain(
      "Last review failed 2026-12-12T03:10:00.000Z (slot 2026-12-11T03:00:00.000Z).",
    );
  });

  test("interruption comes only from open.interrupted", () => {
    const open = { state: "indeterminate", dueAt: "2026-12-12T03:00:00.000Z", slotCount: 1 };
    expect(lines({ routine: paused, runs: { open } })).toContain(
      "A review's outcome is being checked for the slot at 2026-12-12T03:00:00.000Z.",
    );
    expect(lines({ routine: paused, runs: { open: { ...open, interrupted: true } } })).toEqual([
      "Paused in the daemon after a review's outcome became unknown.",
      "A review stopped unexpectedly (slot 2026-12-12T03:00:00.000Z).",
      T3_NOTE,
    ]);
  });

  test("a claimed review reads as queued", () => {
    const open = { state: "claimed", dueAt: "2026-12-12T03:00:00.000Z", slotCount: 1 };
    expect(lines({ routine: active, runs: { open } })).toContain(
      "A review is queued for the slot at 2026-12-12T03:00:00.000Z.",
    );
  });

  test("a run without an execution record is neither running nor settled", () => {
    expect(
      lines({
        routine: active,
        runs: {
          latest: {
            occurrence: "run",
            dueAt: "2026-12-12T03:00:00.000Z",
            slotCount: 1,
            execution: "unknown",
          },
        },
      }),
    ).toEqual([
      "Scheduled in the daemon. Next slot 2026-12-13T03:00:00.000Z.",
      "No outcome is recorded for the slot at 2026-12-12T03:00:00.000Z.",
      T3_NOTE,
    ]);
  });

  test("failures show fixed text", () => {
    expect(learningStatusLines(failure(403), same)).toEqual([
      "Needs this service's owner connection.",
    ]);
    expect(learningStatusLines(failure(404), same)).toEqual([
      "This service doesn't offer daemon learning.",
    ]);
    expect(learningStatusLines(failure(500), same)).toEqual(["Unavailable right now."]);
    expect(learningStatusLines(failure(), same)).toEqual(["Unavailable right now."]);
  });
});

describe("readLearningStatus", () => {
  test("makes one fixed GET and returns the projection", async () => {
    const { paths, result } = await read({ available: true, body: { routine: active } });
    expect(paths).toEqual(["/v1/routines/learning"]);
    expect(result).toEqual({
      available: true,
      status: { provisioned: true, state: "active", nextDueAt: active.nextDueAt },
    });
  });

  test("forwards only the HTTP status of a failure", async () => {
    for (const status of [403, 404, 503]) {
      const { result } = await read({
        available: false,
        status,
        code: "forbidden",
        reason: "secret daemon message",
      });
      expect(result).toEqual({ available: false, status });
    }
    const { result } = await read({ available: false, reason: "No control token: secret" });
    expect(result).toEqual({ available: false });
  });

  test("an unexpected reply is unavailable, without its body", async () => {
    const { result } = await read({ available: true, body: { routine: { error: "secret" } } });
    expect(result).toEqual({ available: false });
  });
});

const refresher = () => {
  const shown: string[][] = [];
  const pending: ((result: LearningStatusResult) => void)[] = [];
  const refresh = learningStatusRefresher({
    load: () => new Promise((resolve) => pending.push(resolve)),
    show: (shownLines) => shown.push(shownLines),
    format: same,
    checkedAt: () => "12:00",
  });
  return { shown, pending, refresh };
};
const unprovisioned: LearningStatusResult = { available: true, status: { provisioned: false } };

describe("learningStatusRefresher", () => {
  test("a reply to an earlier opening is dropped", async () => {
    const { shown, pending, refresh } = refresher();
    const first = refresh();
    const second = refresh();
    pending[1]!(failure(403));
    await second;
    pending[0]!(unprovisioned);
    await first;
    expect(shown).toEqual([
      ["Checking…"],
      ["Checking…"],
      ["Needs this service's owner connection."],
    ]);
  });

  test("an earlier result is cleared while reading and replaced by a failure", async () => {
    const { shown, pending, refresh } = refresher();
    const first = refresh();
    pending[0]!(unprovisioned);
    await first;
    expect(shown.at(-1)?.at(-1)).toBe("Checked 12:00.");
    const second = refresh();
    expect(shown.at(-1)).toEqual(["Checking…"]);
    pending[1]!(failure());
    await second;
    expect(shown.at(-1)).toEqual(["Unavailable right now."]);
  });

  test("a rejected IPC call reads as unavailable", async () => {
    const shown: string[][] = [];
    await learningStatusRefresher({
      load: () => Promise.reject(new Error("secret ipc failure")),
      show: (shownLines) => shown.push(shownLines),
      format: same,
      checkedAt: () => "12:00",
    })();
    expect(shown).toEqual([["Checking…"], ["Unavailable right now."]]);
  });
});
