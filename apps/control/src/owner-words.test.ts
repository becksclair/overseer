/** Whose words memory takes a prompt for, on the real daemon runtime with scripted models. */
import { expect, test } from "bun:test";
import { captured, useBrainDaemon } from "./brain-driver-daemon.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

test("a request for the rest of an answer is not the owner's, and both answers are kept", async () => {
  let judged = 0;
  const work = await startTypedWork({
    judgeReply: async () => (judged++ ? "complete" : "partial"),
  });
  const owner = await work.owner("typed");
  const requests = await owner.say("both", "Water the ferns and feed the cat", [], []);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.text).toContain("Your reply left out part of what was asked");
  expect(captured(work.ledger, "typed").map(({ role, text }) => [role, text])).toEqual([
    ["user", "Water the ferns and feed the cat"],
    ["assistant", "Done"],
    ["assistant", "Done"],
  ]);
});

test("a notice about plugins reaches the model, and is not part of what the owner said", async () => {
  const work = await startTypedWork();
  const owner = await work.owner("typed");
  await owner.say("first", "Water the ferns", [], []);
  const installed = work.ledger.plugins.getInstallation("messenger")!;
  work.ledger.plugins.upsertInstallation({ ...installed, enabled: !installed.enabled });
  const [request] = await owner.say("second", "Feed the cat", [], []);
  expect(request!.text).toContain("[System update: installed/enabled plugins");
  const said = captured(work.ledger, "typed").filter(({ role }) => role === "user");
  expect(said.map(({ text }) => text)).toEqual(["Water the ferns", "Feed the cat"]);
});
