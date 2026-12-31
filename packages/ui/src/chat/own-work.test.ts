import { describe, expect, test } from "bun:test";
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

test("a turn that an event began can be stopped, and is never a message that waits", () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const work = createOwnWork();
  const wake = { from: "WhatsApp", text: "Ilo" };
  const accepted = { title: "An event", queued: true, wake };
  work.apply(daemon.add("phone", "TaskAccepted", accepted, { taskId: "Event" }));
  expect([work.waiting(), work.stopTarget()]).toEqual([[], undefined]);
  const started = { message: "Started", started: true };
  work.apply(daemon.add("phone", "TaskProgress", started, { taskId: "Event" }));
  expect(work.stopTarget()).toBe("Event");
});

/** Work from a call, and then a typed request. */
function both() {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const work = createOwnWork();
  const events = [...daemon.ask("phone", "Job"), ...daemon.ask("phone", "Typed")];
  for (const event of events) work.apply(event);
  const end = (taskId: string, type: "TaskCompleted" | "TaskCancelled" = "TaskCompleted") => {
    const ended = daemon.add("phone", type, {}, { taskId });
    events.push(ended);
    work.apply(ended);
  };
  return { work, events, end, stops: () => [work.running, work.stopTarget()] };
}

describe("with work from a call and a typed request both running", () => {
  test.each([
    ["newer", "Typed", "Job"],
    ["older", "Job", "Typed"],
  ])("the other can still be stopped once the %s has ended", (_, first, other) => {
    const { end, stops } = both();
    expect(stops()).toEqual(["Typed", "Typed"]);
    end(first);
    expect(stops()).toEqual([other, other]);
    end(other);
    expect(stops()).toEqual([undefined, undefined]);
  });

  test("Stop twice in a row stops both, the newer first", () => {
    const { work, end, stops } = both();
    const stopped = [0, 1].map(() => {
      const target = work.stopTarget()!;
      // Until the daemon says that it has stopped, a second press means the same one.
      expect(work.stopTarget()).toBe(target);
      end(target, "TaskCancelled");
      return target;
    });
    expect(stopped).toEqual(["Typed", "Job"]);
    expect(stops()).toEqual([undefined, undefined]);
  });

  test("both are still there when the chat is read anew", () => {
    const { work, events, end, stops } = both();
    work.restore([...events]);
    expect(stops()).toEqual(["Typed", "Typed"]);
    end("Typed");
    work.restore([...events]);
    expect(stops()).toEqual(["Job", "Job"]);
  });

  test("a message that waits is stopped only after them", () => {
    const { work, end } = both();
    work.hold([{ taskId: "Next", title: "Next" }]);
    end("Typed");
    expect(work.stopTarget()).toBe("Job");
    end("Job");
    expect(work.stopTarget()).toBe("Next");
  });
});
