import { expect, test } from "bun:test";
import { VoiceScenes, assistantSceneRequest } from "./voice-scenes.ts";
import type { ApparitionLayout } from "@overseer/protocol";

const id = crypto.randomUUID();
const receiverId = crypto.randomUUID();
const deliveryId = crypto.randomUUID();
const revision = 1;
const response = { trust: "untrusted" as const, text: "", durationMs: 0, isError: false };
const layout: ApparitionLayout = { id, revision, items: [{ id: "one", bounds: [10, 20, 30, 40] }] };
function setup() {
  let live = true;
  const calls: unknown[] = [];
  const host = new VoiceScenes(
    {
      async callReadOnlyTool() {
        return {
          ...response,
          data: {
            id,
            revision,
            title: "choices",
            body: "",
            presented: false,
            scene: {
              layout: "row",
              position: "center",
              motion: "none",
              items: [{ id: "one", title: "One" }],
            },
          },
        };
      },
      async callTool(server, name, args) {
        calls.push([server, name, args]);
        return { ...response, data: { id, revision, receiverId, deliveryId, status: "queued" } };
      },
    },
    () => live,
  );
  return {
    host,
    calls,
    expire() {
      live = false;
    },
  };
}
const allow = () => true;
const unavailable = async () => {
  throw new Error("Unexpected read");
};
test("spatial observations freeze at speech onset and never survive a changed owner", () => {
  const { host, expire } = setup();
  host.observe(layout);
  host.speechStarted();
  host.observe({ ...layout, revision: 2, items: [{ id: "two", bounds: [20, 30, 40, 50] }] });
  host.observe({ ...layout, items: [] });
  expect(host.context()).toContain('"id":"one"');
  expect(host.context()).toContain('"id":"two"');
  host.speechStarted();
  expect(host.context()).not.toContain('"id":"one"');
  expire();
  expect(host.context()).toBeUndefined();
});
test("command receipts require the actual revision, visible items and matching move", async () => {
  const { host, calls } = setup();
  const show = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  expect(await host.receive({ type: "poll" }, allow)).toMatchObject({ id, revision });
  await expect(
    host.receive({ type: "layout", layout: { ...layout, revision: 2 } }, allow),
  ).rejects.toThrow();
  await host.receive({ type: "layout", layout }, allow);
  expect(await show).toContain("draw");
  const move = host.control({ id, revision, command: "move" }, allow);
  const command = await host.receive({ type: "poll" }, allow);
  if (!("requestId" in command) || !command.requestId) throw new Error("Missing command");
  await host.receive({ type: "layout", layout, requestId: crypto.randomUUID() }, allow);
  expect(await host.control({ id, revision, command: "leave" }, allow)).toContain("unavailable");
  await host.receive({ type: "layout", layout, requestId: command.requestId }, allow);
  expect(await host.control({ id, revision, command: "leave" }, allow)).toContain("unavailable");
  await host.receive(
    {
      type: "layout",
      layout: { ...layout, items: [{ id: "one", bounds: [2, 4, 22, 44] }] },
      requestId: command.requestId,
    },
    allow,
  );
  expect(await move).toContain("draw");
  const offer = { type: "offer" as const, id, revision, receiverId };
  expect(await host.receive(offer, allow)).toMatchObject({ deliveryId });
  await expect(host.receive(offer, allow)).rejects.toThrow();
  await expect(
    host.receive({ type: "select", id, revision, itemId: "other" }, allow),
  ).rejects.toThrow();
  await host.receive({ type: "select", id, revision, itemId: "one" }, allow);
  expect(calls).toEqual([
    [
      { plugin: "apparition", server: "apparition" },
      "send_scene",
      { id, revision, receiverId, fresh: true },
    ],
    [
      { plugin: "apparition", server: "apparition" },
      "interact",
      { type: "select", id, revision, itemId: "one" },
    ],
  ]);
  const leave = host.control({ id, revision, command: "leave" }, allow);
  await host.receive({ type: "dismiss", id }, allow);
  expect(await leave).toContain("Closed");
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
});
test("cancellation withdraws pending display and the host cannot dispatch arbitrary tools", async () => {
  const { host } = setup();
  const controller = new AbortController();
  const show = host.control({ id, revision, command: "show" }, allow, controller.signal);
  controller.abort();
  expect(await show).toContain("No fresh");
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
  expect(
    assistantSceneRequest.safeParse({
      sessionId: "s",
      epoch: 1,
      callId: crypto.randomUUID(),
      event: { type: "present", id, revision },
    }).success,
  ).toBeFalse();
});
test("an authenticated touch change reaches voice once and a stale notification expires", () => {
  const notifications: { brief: string; current: () => boolean }[] = [];
  const host = new VoiceScenes(
    { callTool: unavailable, callReadOnlyTool: unavailable },
    () => true,
    (brief, current) => notifications.push({ brief, current }),
  );
  host.remember({
    id,
    revision,
    title: "Cards",
    body: "",
    presented: false,
    scene: {
      layout: "row",
      motion: "none",
      position: "center",
      selected: "one",
      items: [{ id: "one", title: "New title", image: "private-art" }],
    },
  });
  host.observe({ ...layout, selected: "one" });
  host.observe({ ...layout, selected: "one" });
  expect(notifications).toHaveLength(1);
  expect(notifications[0]!.brief).toContain("New title");
  expect(notifications[0]!.brief).not.toContain("private-art");
  expect(notifications[0]!.current()).toBeTrue();
  host.observe({ ...layout, items: [] });
  expect(notifications[0]!.current()).toBeFalse();
});

test("only a polling assistant needs the phone route and a matching display receipt", async () => {
  const { host, expire } = setup();
  const inline = "[[apparition:" + id + "]] Here they are.";
  expect(host.forSpeech(inline)).toBe(inline);
  expect(host.phoneActive()).toBeFalse();
  await host.receive({ type: "poll" }, allow);
  expect(host.context()).toContain("apparition_host");
  expect(host.forSpeech(inline)).toContain("without a matching phone draw");
  host.observe(layout);
  expect(host.forSpeech(inline)).toBe(inline);
  expect(host.forSpeech(inline.replace(id, crypto.randomUUID()))).toContain(
    "without a matching phone draw",
  );
  expire();
  expect(host.phoneActive()).toBeFalse();
});

test("opening a new surface interrupts an outstanding request without replay", async () => {
  const { host, calls } = setup();
  await host.receive({ type: "open" }, allow);
  const pending = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  await host.receive({ type: "open" }, allow);
  expect(await pending).toContain("No fresh");
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
  expect(calls).toEqual([]);
});
