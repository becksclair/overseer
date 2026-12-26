import { expect, test } from "bun:test";
import { createFakeConversation } from "./conversation-fixture.ts";
import { createOwnWork } from "./own-work.ts";

test("the work of the leg is known from its events, live and when the chat is read anew", () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const work = createOwnWork();
  const events = daemon.ask("phone", "First");
  const queued = { title: "Second", queued: true };
  events.push(daemon.add("phone", "TaskAccepted", queued, { taskId: "Second" }));
  for (const event of events) work.apply(event);
  expect(work.running).toBe("First");
  expect(work.waiting()).toEqual([{ taskId: "Second", title: "Second" }]);
  expect(work.stopTarget()).toBe("First");

  const ended = daemon.add("phone", "TaskCompleted", {}, { taskId: "First" });
  work.apply(ended);
  expect(work.running).toBeUndefined();
  expect(work.stopTarget()).toBe("Second");

  const started = { message: "Started", started: true };
  work.restore([
    ...events,
    ended,
    daemon.add("phone", "TaskProgress", started, { taskId: "Second" }),
  ]);
  expect(work.running).toBe("Second");
  expect(work.waiting()).toEqual([]);

  work.hold([{ taskId: "Third", title: "Third" }]);
  expect(work.waiting()).toHaveLength(1);
  work.restore([]);
  expect([work.running, work.stopTarget()]).toEqual([undefined, undefined]);
});
