import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { SAVED_BY_ITSELF } from "./hindsight-capture.ts";
import { configureHindsight } from "./hindsight-daemon.ts";
import { excludeTask } from "./main-conversation-fixture.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

/** A daemon with a memory that saves what is said, and whether each request to the model said so. */
async function withMemory() {
  const work = await startTypedWork((ledger) => {
    const hindsight = configureHindsight(
      ledger.database,
      {
        OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid/overseer/",
        OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
        OVERSEER_HINDSIGHT_DEV_BANK_ID: "synthetic-alias",
        OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
        OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
        OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
      },
      (message) => {
        throw new Error(message);
      },
      "development",
      async () => new Response(null, { status: 503 }),
    )!;
    onCleanup(() => hindsight.close());
    return { hindsight };
  });
  const owner = await work.owner("desk");
  const hears = (asked: typeof work.requests) =>
    asked.map(({ sentTools }) => sentTools.includes(SAVED_BY_ITSELF));
  return { work, owner, hears };
}

test("she hears that memory saves by itself until the conversation leaves memory, also while she works", async () => {
  const { work, owner, hears } = await withMemory();
  const leave: Step = () => {
    work.ledger.conversation.withhold("desk");
    return ["list_plugins"];
  };
  const steps: Step[] = [["list_plugins"], leave, "answers"];
  const wish = await owner.say("wish", "I'd love a yarn bowl for my birthday.", [], steps);
  expect(hears(wish)).toEqual([true, true, false]);
  expect(hears(await owner.say("nuts", "Ines can't have nuts.", [], []))).toEqual([false]);
});

test("she does not hear it for a request that is kept out of memory, from its start or later", async () => {
  const { work, owner, hears } = await withMemory();
  const exclude: Step = () => {
    excludeTask(work.ledger, "desk", "task-wish");
    return ["list_plugins"];
  };
  const wish = await owner.say("wish", "I'd love a yarn bowl.", [], [exclude, "answers"]);
  expect(hears(wish)).toEqual([true, false]);

  const asked = work.requests.length;
  owner.socket.send({
    ...task("desk", owner.socket.epoch, "nuts", "Ines can't have nuts."),
    source: "desktop",
    ingestionPolicy: "exclude",
  });
  await until(() => work.state("nuts") === "completed");
  expect(hears(work.requests.slice(asked))).toEqual([false]);

  // The next one is for memory again.
  expect(hears(await owner.say("key", "The framer has my key.", [], []))).toEqual([true]);
});
