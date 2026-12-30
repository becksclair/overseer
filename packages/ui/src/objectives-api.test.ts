import { expect, test } from "bun:test";
import { createObjectivesFeed, type ObjectiveRequest } from "./objectives-api.ts";
import { lampDetail, objectiveList } from "./objectives-panel-fixture.ts";

test("the switch must be explicitly on, even if an older daemon returns objectives", async () => {
  let answer: unknown = { objectives: objectiveList };
  const feed = createObjectivesFeed(async () => answer);
  expect(await feed.connect()).toEqual([]);
  answer = { enabled: true, objectives: objectiveList };
  expect(await feed.poll()).toEqual(objectiveList);
  answer = { enabled: false, objectives: objectiveList };
  expect(await feed.poll()).toEqual([]);
  answer = { enabled: true, objectives: [] };
  expect(await feed.poll()).toEqual([]);
});

test("reconnecting replaces the list and late answers cannot cross a reset", async () => {
  const slow = Promise.withResolvers<unknown>();
  let next: Promise<unknown> = slow.promise;
  const feed = createObjectivesFeed(() => next);
  const old = feed.connect();
  feed.disconnect();
  next = Promise.resolve({ enabled: true, objectives: objectiveList });
  await feed.connect();
  slow.resolve({ enabled: false });
  await old;
  expect(feed.snapshot()).toEqual(objectiveList);
  const late = Promise.withResolvers<unknown>();
  next = late.promise;
  const pending = feed.poll();
  feed.reset();
  late.resolve({ enabled: true, objectives: objectiveList });
  await pending;
  expect(feed.snapshot()).toEqual([]);
});

test("the owner sees the complete detail and a refused change returns the newer revision", async () => {
  const requests: ObjectiveRequest[] = [];
  const current = { ...lampDetail.objective, revision: 7 };
  const feed = createObjectivesFeed(async (request) => {
    requests.push(request);
    if (request.action === "list") return { enabled: true, objectives: objectiveList };
    if (request.action === "read") return lampDetail;
    return { ok: false, reason: "conflict", current };
  });
  await feed.connect();
  expect(await feed.api.read("lamp")).toEqual(lampDetail);
  const body = { expectedRevision: 6 };
  expect(await feed.api.pause("lamp", body)).toEqual({ ok: false, reason: "conflict", current });
  expect(requests).toEqual([
    { action: "list" },
    { action: "read", id: "lamp" },
    { action: "pause", id: "lamp", body },
    { action: "list" },
  ]);
});

test("a new summary field or an unreadable neighbour cannot hide known work", async () => {
  const lamp = objectiveList[1]!;
  const feed = createObjectivesFeed(async () => ({
    enabled: true,
    objectives: [
      null,
      {
        ...lamp,
        extra: "future",
        waitingFor: { ...lamp.waitingFor, extra: true },
        lastCheck: { ...lamp.lastCheck, extra: 1 },
        progress: { ...lamp.progress, extra: null },
      },
      { ...lamp, state: "unknown" },
      objectiveList[0],
    ],
  }));
  expect(await feed.connect()).toEqual([lamp, objectiveList[0]!]);
});

test("the detail joins the full agreement to a limit that older readers can still display", async () => {
  const limit = lampDetail.objective.limits[0]!;
  const grant = { what: "Call the shop", actions: ["call" as const], contacts: [{ role: "shop" }] };
  const feed = createObjectivesFeed(async () => ({
    ...lampDetail,
    agreements: [{ ...limit, grant }],
  }));
  expect((await feed.api.read("lamp")).objective.limits[0]?.grant).toEqual(grant);
});

test("only a matching objectives list stops polling and stale replies cannot disarm recovery", async () => {
  const polls: boolean[] = [];
  const requests: ObjectiveRequest[] = [];
  const late = Promise.withResolvers<unknown>();
  const current = { enabled: true, objectives: objectiveList };
  const feed = createObjectivesFeed(
    async (request) => {
      requests.push(request);
      if (requests.length === 2) return late.promise;
      if (requests.length === 3) throw new Error("restart");
      if (requests.length === 5) return current;
      return { ...current, watch: "a" };
    },
    (needed) => polls.push(needed),
  );
  await feed.connect("a");
  expect(polls.at(-1)).toBe(false);
  feed.changed("old");
  expect(requests).toHaveLength(1);
  const old = feed.poll();
  await feed.poll();
  expect(polls.at(-1)).toBe(true);
  late.resolve({ ...current, objectives: [], watch: "a" });
  await old;
  expect(polls.at(-1)).toBe(true);
  expect(feed.snapshot()).toEqual(objectiveList);
  await feed.poll();
  expect(polls.at(-1)).toBe(false);
  await feed.poll();
  expect(polls.at(-1)).toBe(true);
  feed.changed("a");
  feed.returned();
  expect(requests).toEqual(
    Array.from({ length: 7 }, (_, i) => ({ action: "list", watch: "a", read: i + 1 })),
  );
  feed.disconnect();
  feed.changed("a");
  feed.returned();
  expect(requests).toHaveLength(7);
});
