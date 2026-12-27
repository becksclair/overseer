import { mock, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  VoiceScenes,
  assistantSceneRequest,
  authorizeSceneTools,
  sceneHostTool,
} from "./voice-scenes.ts";
import type { ApparitionLayout } from "@overseer/protocol";
import { unavailable } from "./test-support.ts";

ownClock();

const id = crypto.randomUUID();
const receiverId = crypto.randomUUID();
const deliveryId = crypto.randomUUID();
const revision = 1;
const response = { trust: "untrusted" as const, text: "", durationMs: 0, isError: false };
const layout: ApparitionLayout = { id, revision, items: [{ id: "one", bounds: [10, 20, 30, 40] }] };
const sceneState = {
  id,
  revision,
  title: "choices",
  body: "",
  presented: false,
  scene: {
    layout: "row" as const,
    position: "center" as const,
    motion: "none" as const,
    items: [{ id: "one", title: "One" }],
  },
};
function setup(beforeWrite?: () => Promise<void>) {
  let live = true;
  const calls: unknown[] = [];
  const state = structuredClone(sceneState);
  const host = new VoiceScenes(
    {
      async callReadOnlyTool() {
        return { ...response, data: state };
      },
      async callTool(server, name, args, options) {
        if (beforeWrite) await beforeWrite();
        options?.signal?.throwIfAborted();
        calls.push([server, name, args]);
        return { ...response, data: { id, revision, receiverId, deliveryId, status: "queued" } };
      },
    },
    () => live,
  );
  return {
    host,
    state,
    calls,
    expire() {
      live = false;
    },
  };
}
const allow = () => true;
const ready = { type: "poll" as const, id, revision, canMove: true };
const movedLayout: ApparitionLayout = {
  ...layout,
  items: [{ id: "one", bounds: [2, 4, 22, 44] }],
};

async function showScene(host: VoiceScenes) {
  const controller = new AbortController();
  const show = host.control({ id, revision, command: "show" }, allow, controller.signal, {
    taskId: "draw-task",
  });
  try {
    await Bun.sleep(0);
    await host.receive({ type: "layout", layout }, allow);
  } finally {
    controller.abort();
  }
  const receipt = await show;
  expect(receipt).toContain("draw");
  return receipt;
}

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
  const command = await host.receive(ready, allow);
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
  const close = await host.receive(ready, allow);
  if (!("requestId" in close) || !close.requestId) throw new Error("Missing leave command");
  await host.receive({ type: "dismiss", id, requestId: close.requestId }, allow);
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
      items: [
        { id: "one", title: "New title", image: "private-art" },
        { id: "two", title: "Other choice" },
      ],
    },
  });
  const both = {
    ...layout,
    selected: "one",
    items: layout.items.concat({ id: "two", bounds: [40, 20, 60, 40] }),
  };
  host.observe(both);
  host.observe(both);
  expect(notifications).toHaveLength(1);
  expect(notifications[0]!.brief).toContain("New title");
  expect(notifications[0]!.brief).toContain("Other choice");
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
  await host.receive({ type: "open", generation: 1 }, allow);
  const pending = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  await host.receive({ type: "open", generation: 2 }, allow);
  expect(await pending).toContain("No fresh");
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
  expect(calls).toEqual([]);
});

test("a new gesture fences a show whose authenticated read has not settled", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  const showing = host.control({ id, revision, command: "show" }, allow).catch(() => "expired");
  await host.receive({ type: "open", generation: 2 }, allow);
  await Bun.sleep(0);
  const result = await host.receive({ type: "poll" }, allow);
  await host.receive({ type: "dismiss", id }, allow);
  await showing;
  expect(result).toEqual({ idle: true });
});

test("multiple visible scenes remain ambiguous regardless of heartbeat order", () => {
  const { host } = setup();
  const other = { ...layout, id: crypto.randomUUID() };
  host.observe(layout);
  host.observe(other);
  host.observe(layout);
  host.speechStarted();
  host.observe({ ...other, items: [] });
  expect(host.context()).toContain(other.id);
  expect(host.context()).toContain("multiple");
  host.speechStarted();
  expect(host.context()).not.toContain(other.id);
});

test("an offer waiting for its connection cannot run after another gesture", async () => {
  const wait = Promise.withResolvers<void>();
  const { host, calls } = setup(() => wait.promise);
  const surface = crypto.randomUUID();
  await host.receive({ type: "open", generation: 1 }, allow, undefined, surface);
  const shown = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  await host.receive({ type: "layout", layout }, allow, undefined, surface);
  await shown;
  const offer = host.receive(
    { type: "offer", id, revision, receiverId },
    allow,
    undefined,
    surface,
  );
  await host.receive({ type: "open", generation: 2 }, allow, undefined, crypto.randomUUID());
  wait.resolve();
  await expect(offer).rejects.toThrow();
  expect(calls).toEqual([]);
});

test("a delayed or duplicate open cannot replace the current surface, even after dismissal", async () => {
  const { host } = setup();
  const surface = crypto.randomUUID();
  await host.receive({ type: "open", generation: 2 }, allow, undefined, surface);
  for (const generation of [1, 2]) {
    await expect(
      host.receive({ type: "open", generation }, allow, undefined, crypto.randomUUID()),
    ).rejects.toThrow();
  }
  expect(await host.receive({ type: "poll" }, allow, undefined, surface)).toEqual({ idle: true });
  host.reset();
  await expect(
    host.receive({ type: "open", generation: 1 }, allow, undefined, crypto.randomUUID()),
  ).rejects.toThrow();
});

test("a lost poll delivers the same command until acknowledged, only on the settled renderer", async () => {
  const { host } = setup();
  const show = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  await host.receive({ type: "layout", layout }, allow);
  await show;
  const move = host.control({ id, revision, command: "move" }, allow);
  const first = await host.receive(ready, allow);
  if (!("requestId" in first) || !first.requestId) throw new Error("Missing command");
  const second = await host.receive(ready, allow);
  const acknowledged = await host.receive({ ...ready, applied: first.requestId }, allow);
  expect(acknowledged).not.toHaveProperty("command");
  await host.receive(
    {
      type: "layout",
      requestId: first.requestId,
      layout: { ...layout, items: [{ id: "one", bounds: [2, 4, 22, 44] }] },
    },
    allow,
  );
  expect(await move).toContain("draw");
  expect(second).toMatchObject({ command: "move", requestId: first.requestId });
  const leave = host.control({ id, revision, command: "leave" }, allow);
  const original = await host.receive(ready, allow);
  const repeated = await host.receive(ready, allow);
  if (!("requestId" in original) || !original.requestId) throw new Error("Missing leave command");
  await host.receive({ type: "dismiss", id, requestId: original.requestId }, allow);
  expect(await leave).toContain("Closed");
  expect(repeated).toMatchObject({ command: "leave", requestId: original.requestId });
});

test("a move arriving during handoff stays pending for the next settled draw", async () => {
  const { host } = setup();
  const show = host.control({ id, revision, command: "show" }, allow);
  await Bun.sleep(0);
  await host.receive({ type: "layout", layout }, allow);
  await show;
  const poll = { type: "poll" as const, id, revision };
  const move = host.control({ id, revision, command: "move" }, allow);
  const busy = await host.receive({ ...poll, canMove: false }, allow);
  const settled = await host.receive({ ...poll, canMove: true }, allow);
  host.reset();
  await move;
  expect(busy).not.toHaveProperty("command");
  expect(settled).toMatchObject({ command: "move" });
});

test("move compares the tagged draw with the bounds at first delivery", async () => {
  const { host } = setup();
  await showScene(host);
  const controller = new AbortController();
  const move = host.control({ id, revision, command: "move" }, allow, controller.signal);
  const beforeDelivery: ApparitionLayout = {
    ...layout,
    items: [{ id: "one", bounds: [12, 24, 32, 44] }],
  };
  try {
    await host.receive({ type: "layout", layout: beforeDelivery }, allow);
    const command = await host.receive(ready, allow);
    if (!("requestId" in command) || !command.requestId) throw new Error("Missing move command");
    const receipt = { type: "layout" as const, requestId: command.requestId };
    await host.receive({ ...receipt, layout: beforeDelivery }, allow);
    expect(await host.receive(ready, allow)).toMatchObject({ requestId: command.requestId });

    await host.receive({ type: "layout", layout: movedLayout }, allow);
    expect(await host.receive(ready, allow)).toMatchObject({ requestId: command.requestId });
    await host.receive({ ...receipt, layout: movedLayout }, allow);
  } finally {
    controller.abort();
  }
  expect(await move).toContain("draw");
});

test("a known newer scene revision prevents dispatch of a stale move", async () => {
  const { host } = setup();
  await showScene(host);
  host.remember({ ...sceneState, revision: revision + 1 });
  expect(await host.control({ id, revision, command: "move" }, allow)).toContain("Refresh");
  await expect(host.receive(ready, allow)).rejects.toThrow("Stale scene");
});

test("a superseded move cannot succeed on a late matching draw", async () => {
  const { host } = setup();
  await showScene(host);
  const move = host.control({ id, revision, command: "move" }, allow);
  const command = await host.receive(ready, allow);
  if (!("requestId" in command) || !command.requestId) throw new Error("Missing move command");
  host.remember({ ...sceneState, revision: revision + 1 });
  await expect(
    host.receive({ type: "layout", layout: movedLayout, requestId: command.requestId }, allow),
  ).rejects.toThrow("Refresh scene");
  expect(await move).toContain("No fresh");
});

test.each(["missing", "different"])(
  "an explicit leave is not acknowledged by a dismiss with a %s request ID",
  async (kind) => {
    const { host } = setup();
    await showScene(host);
    const leave = host.control({ id, revision, command: "leave" }, allow);
    expect(await host.receive(ready, allow)).toMatchObject({
      command: "leave",
      requestId: expect.any(String),
    });
    await host.receive(
      { type: "dismiss", id, ...(kind === "different" && { requestId: crypto.randomUUID() }) },
      allow,
    );
    expect(await leave).not.toContain("Closed");
  },
);

const invokeHost = (command: string) => sceneHostTool.inputSchema.parse({ id, revision, command });

test("a caller turn never moves, closes or shows the panel by itself", async () => {
  const { host, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  expect(host.callerTurn()).toBeUndefined();
  expect(await host.receive(ready, allow)).not.toHaveProperty("command");
  expect(host.phoneActive()).toBeTrue();
  expect(calls).toEqual([]);
});

test("the model's move keeps the drawn scene and does not write to Apparition", async () => {
  const { host, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  host.speechStarted();
  const result = host.control(invokeHost("move"), allow);
  const move = await host.receive(ready, allow);
  expect(move).toMatchObject({ command: "move", id, revision });
  if (!("requestId" in move)) throw new Error("Missing move");
  await host.receive({ type: "layout", requestId: move.requestId, layout: movedLayout }, allow);
  expect(await result).toContain("changed bounds");
  expect(calls).toEqual([]);
  expect(host.phoneActive()).toBeTrue();
});

test("the model can close the panel for the caller, and is told only the caller may ask", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  expect(sceneHostTool.description).toContain("only the caller may ask");
  const leaving = host.control(invokeHost("leave"), allow);
  const command = await host.receive(ready, allow);
  if (!("requestId" in command)) throw new Error("Missing leave");
  expect(command.command).toBe("leave");
  await host.receive({ type: "dismiss", id, requestId: command.requestId }, allow);
  expect(await leaving).toContain("Closed");
});

test.each(["move", "leave"])("%s needs the panel the caller was looking at", async (command) => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  host.observe({ ...layout, id: crypto.randomUUID() });
  host.speechStarted();
  expect(await host.control(invokeHost(command), allow)).toContain("No matching phone view");
  await host.receive({ type: "layout", layout: { ...layout, items: [] } }, allow);
  host.speechStarted();
  expect(await host.control(invokeHost(command), allow)).toContain("No matching phone view");
  expect(await host.receive(ready, allow)).not.toHaveProperty("command");
});

test("the model learns which scene to restore and shows its current selection on the same call", async () => {
  const { host, state, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  expect(host.context()).not.toContain("last scene drawn");
  const close = host.control(invokeHost("leave"), allow);
  const command = await host.receive(ready, allow);
  if (!("requestId" in command)) throw new Error("Missing leave");
  await host.receive({ type: "dismiss", id, requestId: command.requestId }, allow);
  expect(await close).toContain("Closed");
  expect(host.context()).toContain("gesture");
  await host.receive({ type: "open", generation: 2 }, allow);
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
  expect(host.context()).toContain(JSON.stringify({ id, revision }));
  state.revision++;
  Object.assign(state.scene, { selected: "one" });
  expect(await host.control(invokeHost("show"), allow)).toContain("Refresh");
  const result = host.control({ id, revision: 2, command: "show" }, allow);
  await Bun.sleep(0);
  expect(await host.receive({ type: "poll" }, allow)).toMatchObject({
    id,
    revision: 2,
    scene: { selected: "one" },
  });
  await host.receive(
    { type: "layout", layout: { ...layout, revision: 2, selected: "one" } },
    allow,
  );
  expect(await result).toContain("draw");
  expect(calls).toEqual([]);
  host.reset();
  expect(host.context()).toBeUndefined();
});

test("show asks a still-polling phone for a new draw at the same revision", async () => {
  const { host, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  expect(await host.control(invokeHost("show"), allow)).toContain("already open");
  await host.receive({ type: "layout", layout: { ...layout, items: [] } }, allow);
  const showing = host.control(invokeHost("show"), allow);
  await Bun.sleep(0);
  try {
    const draw = await host.receive(ready, allow);
    expect({ ...draw }).toMatchObject({
      id,
      revision,
      command: "show",
      requestId: expect.any(String),
    });
    if (!("requestId" in draw)) throw new Error("Missing redraw");
    await host.receive({ type: "layout", layout }, allow);
    expect(await host.receive(ready, allow)).toMatchObject({ requestId: draw.requestId });
    await host.receive({ type: "layout", layout, requestId: draw.requestId }, allow);
    expect(await showing).toContain("draw");
    expect(calls).toEqual([]);
  } finally {
    host.reset();
  }
});

test("the model hears that an overlay cannot establish what is underneath", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  expect(host.context()).toContain("foreground app, visibility and clearance are unknown");
  expect(host.context()).toContain("inside the cards is a different request");
  const receipt = await showScene(host);
  expect(receipt).toContain("Android overlay");
  expect(receipt).toContain("app underneath");
  expect(host.phoneReplyContext("draw-task")).toContain("app underneath");
  expect(host.phoneReplyContext("weather-task")).toBe("");
  await host.receive({ type: "open", generation: 2 }, allow);
  expect(host.phoneReplyContext("draw-task")).toBe("");
});

const sceneCall = (name: string, args: Record<string, unknown> = {}) => ({
  plugin: "apparition",
  server: "apparition",
  tool: { name, inputSchema: {} },
  arguments: { id, revision, ...args },
  permissionTier: "full_access" as const,
  decision: "allow" as const,
});
const present = (
  authorize: ReturnType<typeof authorizeSceneTools>,
  target = "fixture-tv",
  mode = "overlay",
) => authorize(sceneCall("present", { target, mode }));

test("a TV share keeps the phone's panel, and the model chooses the mode", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  expect(host.context()).toContain("Use overlay unless they asked for full screen");
  await showScene(host);
  const authorize = authorizeSceneTools(allow, host);
  expect(await authorize(sceneCall("detach_scene"))).toBeFalse();
  expect(await authorize(sceneCall("dismiss"))).toBeFalse();
  expect(
    await authorize(sceneCall("send_scene", { moveFrom: { receiverId, deliveryId } })),
  ).toBeFalse();
  expect(await authorize(sceneCall("dismiss", { target: "tv" }))).toBeTrue();
  expect(await authorize(sceneCall("interact", { type: "select", itemId: "one" }))).toBeTrue();
  for (const mode of ["overlay", "canvas"]) {
    host.callerTurn();
    expect(await present(authorizeSceneTools(allow, host), "tv", mode)).toBeTrue();
  }
});

test("one TV delivery per caller request across concurrent or rebound subagents", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  let steer = 0;
  const bind = (task = "share-task") => authorizeSceneTools(allow, host, () => steer, task);
  expect(await present(bind()), "no caller turn yet").toBeFalse();
  host.callerTurn();
  const first = bind();
  expect(await Promise.all([present(first), present(first), present(bind())])).toEqual([
    true,
    false,
    false,
  ]);
  expect(host.phoneReplyContext("share-task")).toContain("does not detach");
  expect(host.phoneReplyContext("other-task")).toBe("");

  // Talking while the same request runs is not another request.
  host.callerTurn();
  expect(host.phoneReplyContext("share-task")).toBe("");
  expect(await present(first)).toBeFalse();
  expect(await present(bind())).toBeFalse();

  // A steer or a new task is.
  steer++;
  expect(await present(first)).toBeTrue();
  expect(await present(bind())).toBeFalse();
  expect(await present(bind("next-task")), "same caller turn").toBeFalse();
  host.callerTurn();
  expect(await present(bind("next-task"))).toBeTrue();
  expect(await present(bind("next-task"))).toBeFalse();

  // Approval that arrives after the caller has moved on cannot send the old request.
  host.callerTurn();
  const waiting = Promise.withResolvers<boolean>();
  const pending = authorizeSceneTools(
    () => waiting.promise,
    host,
    () => steer,
    "slow-task",
  );
  const old = present(pending);
  steer++;
  host.callerTurn();
  waiting.resolve(true);
  expect(await old).toBeFalse();
  expect(await present(pending)).toBeTrue();
  expect(await present(pending)).toBeFalse();
});

test("a refused approval uses up nothing", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  host.callerTurn();
  expect(await present(authorizeSceneTools(() => false, host, undefined, "task"))).toBeFalse();
  expect(await present(authorizeSceneTools(allow, host, undefined, "task"))).toBeTrue();
});

test("a desktop share gets one attempt, and another after a steer", async () => {
  let steer = 0;
  const desktop = authorizeSceneTools(allow, undefined, () => steer);
  expect(await present(desktop)).toBeTrue();
  expect(await present(desktop)).toBeFalse();
  steer++;
  expect(await present(desktop)).toBeTrue();
  expect(await present(desktop)).toBeFalse();
});

test("a desktop share has the same one attempt for its worker", async () => {
  const approve = Object.assign(() => true, { forThisRun: () => () => true });
  const desktop = authorizeSceneTools(approve);
  expect(await present(desktop.forThisRun!())).toBeTrue();
  expect(await present(desktop.forThisRun!())).toBeFalse();
  expect(await present(desktop)).toBeFalse();
});

test("a worker of a call tells how its turn ended, as elsewhere", () => {
  const turnEnded = mock();
  const worker = Object.assign(() => true, { turnEnded });
  const approve = Object.assign(() => true, { forThisRun: () => worker });
  const turn = { worker: "buyer", isClear: false };
  authorizeSceneTools(approve).forThisRun!().turnEnded!(turn);
  expect(turnEnded).toHaveBeenCalledWith(turn);
});
