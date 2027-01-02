/** What is stored of her live status, with the real runtime and ledger and a made-up web. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { createPublicWebVerifyBinding, PUBLIC_WEB_SEARCH_TOOL_NAME } from "./public-web-verify.ts";
import { type Call, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const search = (subject: string): Call => [
  PUBLIC_WEB_SEARCH_TOOL_NAME,
  {
    query: subject,
    overseer_activity: `Looking up ${subject}`,
    overseer_review: `Reading about ${subject}`,
  },
];

test("her live status is stored with the number that she looks up, and without a key or a login", async () => {
  const KEY = "sk-proj-synthetic0123456789abcdefghij";
  const ROUTER = "http://admin:s3cret%21@router:8080/status";
  const NUMBER = "+49 30 5550 1234";
  const work = await startTypedWork({
    ownerWeb: () =>
      createPublicWebVerifyBinding({
        ownerResearch: true,
        searchBackend: async () => ({
          backend: "made up",
          results: [{ title: "Found", url: "https://example.com/", snippet: "Here it is." }],
        }),
      }),
  });
  const { socket } = await work.owner("mac");
  work.follow([search(NUMBER), search(KEY), search(ROUTER), { says: "That was the plumber." }]);
  socket.send(task("mac", socket.epoch, "typed", "Who called me, and whose key is this?"));
  await until(() => outcomes(work.ledger, "mac").length === 1);

  const stored = JSON.stringify(
    work.ledger.replay("mac", 0).events.filter(({ type }) => type === "TaskProgress"),
  );
  for (const shown of [
    `Looking up ${NUMBER}`,
    `Reading about ${NUMBER}`,
    "Looking up [key]",
    "Looking up http://router:8080/status",
  ])
    expect(stored).toContain(shown);
  expect(stored).not.toContain(KEY);
  expect(stored).not.toContain("s3cret");
});
