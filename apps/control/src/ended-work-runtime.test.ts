import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { endedSince } from "./ended-work.ts";
import { linkWork } from "./main-conversation.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

test("a job whose worker goes on is not told as done, on the real daemon", async () => {
  const work = await startTypedWork();
  const mac = await work.owner("mac");
  const release = work.holdWorkers();
  const note = { task_name: "Note it", message: "Note the soup", plugins: ["messenger"] };
  await mac.say("job", "Note the soup", [], [["spawn_agent", { ...note, wait: false }]]);

  // The recap of a call that ended before the job did.
  const recap = { sessionId: "mac", episodeId: "ep", endedAt: "2020-01-01T00:00:00.000Z" };
  linkWork(work.ledger.database, { sessionId: "mac", kind: "episode", refId: "ep" }, ["task-job"]);
  const ended = () => endedSince(work.ledger.database, recap);
  expect(ended()).toEqual([
    { title: "Note the soup", end: "completed, background work still running" },
  ]);
  release();
  await until(() => ended()[0]?.end === "completed");
});
