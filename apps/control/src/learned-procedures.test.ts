import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { procedureDiscovery } from "./learning/discovery.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const court = {
  name: "book-the-court",
  description: "Book the tennis court on the club's page.",
  procedure: "Open the page of the week first. The day page shows no free hours.",
};
const search = (query: string): Step => ["tool_search", { query }];
const last = (requests: { text: string }[]) => requests.at(-1)!.text;

test("what she learns in one conversation she finds in another, after a restart, until she is told to forget it", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "learned-procedures-"));
  onCleanup(() => rmSync(workspace, { recursive: true }));
  const work = await startTypedWork({
    procedureDiscovery: procedureDiscovery(workspace),
    deferredTools: new DeferredToolRegistry(),
  });

  const first = await work.owner("first");
  const taught = await first.say(
    "learn",
    "Remember how you booked the court.",
    [],
    [search("save how a task was done as a procedure"), ["save_procedure", court]],
  );
  expect(taught[0]!.tools).not.toContain("save_procedure");
  expect(taught[1]!.tools).toContain("save_procedure");
  expect(last(taught)).toContain('\\"status\\":\\"saved\\"');

  await work.restart();
  enrollPhone(work.ledger, "pocket");
  const second = await work.owner("second", "pocket");
  const used = await second.say(
    "book",
    "Book the tennis court for Friday.",
    [],
    [
      search("find a saved procedure"),
      ["find_procedures", { task: "tennis court" }],
      ["read_procedure", { name: court.name }],
    ],
  );
  expect(last(used)).toContain(court.procedure);

  const forgotten = await second.say(
    "forget",
    "Forget how you do that.",
    [],
    [
      search("forget a saved procedure"),
      ["change_procedure", { name: court.name, action: "forget" }],
      ["find_procedures", { task: "tennis court" }],
    ],
  );
  expect(last(forgotten)).toContain("There are no saved procedures");

  // The owner keeps this conversation out of what stays.
  const third = await work.owner("third");
  await third.say("hello", "Hello.", [], []);
  work.ledger.conversation.withhold("third");
  const refused = await third.say(
    "again",
    "Remember how you did that.",
    [],
    [
      search("save how a task was done as a procedure"),
      ["save_procedure", { ...court, name: "book-the-pool" }],
    ],
  );
  expect(last(refused)).toContain("nothing was saved");
});
