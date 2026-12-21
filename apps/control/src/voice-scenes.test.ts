import { expect, test } from "bun:test";
import {
  VoiceScenes,
  assistantSceneRequest,
  authorizeSceneTools,
  sceneHostTool,
} from "./voice-scenes.ts";
import type { ApparitionLayout } from "@overseer/protocol";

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

test.each([
  "Mueve las tarjetas para que pueda pulsar cómo llegar",
  "A ver... eh, mueve las tarjetas para que pueda tocar el botón.",
  "A ver, espera, siguiente prueba, mueve las tarjetas para que pueda pulsar cómo llegar",
  "Move those aside so I can still tap Directions.",
])("local placement keeps the drawn scene and does not write to Apparition: %s", async (text) => {
  const { host, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  host.speechStarted();
  const result = host.routePhone(text);
  const move = await host.receive(ready, allow);
  expect(move).toMatchObject({ command: "move", id, revision });
  if (!("requestId" in move)) throw new Error("Missing move");
  await host.receive({ type: "layout", requestId: move.requestId, layout: movedLayout }, allow);
  expect(await result).toContain("changed bounds");
  expect(calls).toEqual([]);
  expect(host.phoneActive()).toBeTrue();
});

test("phone controller requests and choices never grant leave to the operator", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  expect(host.routePhone("Selecciona la de la izquierda")).toBeUndefined();
  expect(host.routePhone("Mueve las tarjetas a la tele")).toBeUndefined();
  for (const text of [
    "No cierres las tarjetas",
    "Don't close them",
    "Can you keep them open?",
    "Puedes cerrar las tarjetas de la tele",
  ]) {
    expect(host.routePhone(text)).toBeUndefined();
  }
  expect(await host.routePhone("Y deja el móvil que mando")).toContain("Kept");
  expect(await host.receive(ready, allow)).not.toHaveProperty("command");
  expect(
    sceneHostTool.inputSchema.safeParse({ id, revision, command: "leave" }).success,
  ).toBeFalse();
});

test.each([
  "close them",
  "Could you hide the panel, please?",
  "¿Puedes cerrar las tarjetas?",
  "Ciérralas",
])("explicit dismissal of the visible phone panel: %s", async (text) => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  const leaving = host.routePhone(text);
  const command = await host.receive(ready, allow);
  if (!("requestId" in command)) throw new Error("Missing leave");
  expect(command.command).toBe("leave");
  await host.receive({ type: "dismiss", id, requestId: command.requestId }, allow);
  expect(await leaving).toContain("Closed");
});

test("only explicit reshow recovers the last draw and current selection on the same call", async () => {
  const { host, state, calls } = setup();
  const again = "Sí, vuelve a mostrarla, a ver";
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  const close = host.routePhone("Cierra las tarjetas");
  const command = await host.receive(ready, allow);
  if (!("requestId" in command)) throw new Error("Missing leave");
  await host.receive({ type: "dismiss", id, requestId: command.requestId }, allow);
  expect(await close).toContain("Closed");
  expect(await host.routePhone(again)).toContain("gesture");
  await host.receive({ type: "open", generation: 2 }, allow);
  expect(await host.receive({ type: "poll" }, allow)).toEqual({ idle: true });
  state.revision++;
  Object.assign(state.scene, { selected: "one" });
  const result = host.routePhone(again);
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
  expect(host.routePhone(again)).toBeUndefined();
});

test("voice TV shares preserve the phone and require explicit full screen for canvas", async () => {
  const { host } = setup();
  await showScene(host);
  let request = "Pon las tarjetas en la tele sobre el reloj y deja el móvil de mando";
  const authorize = () =>
    authorizeSceneTools(allow, () => request, host.controls(id) ? host : undefined);
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    authorize()({
      plugin: "apparition",
      server: "apparition",
      tool: { name, inputSchema: {} },
      arguments: { id, revision, ...args },
      permissionTier: "full_access",
      decision: "allow",
    });
  host.routePhone(request);
  expect(await invoke("present", { mode: "overlay" })).toBeTrue();
  expect(await invoke("present", { mode: "canvas" })).toBeFalse();
  expect(await invoke("detach_scene")).toBeFalse();
  expect(await invoke("dismiss")).toBeFalse();
  expect(await invoke("send_scene", { moveFrom: { receiverId, deliveryId } })).toBeFalse();
  expect(await invoke("dismiss", { target: "tv" })).toBeTrue();
  expect(await invoke("interact", { type: "select", itemId: "one" })).toBeTrue();
  host.reset();
  request = "Ponlas en la tele, no a pantalla completa";
  expect(await invoke("present", { mode: "canvas" })).toBeFalse();
  request = "Pon las tarjetas en la tele, el reloj está a pantalla completa";
  expect(await invoke("present", { mode: "canvas" })).toBeFalse();
  request = "Pon las tarjetas en la tele a pantalla completa, sin quitar el mando del móvil";
  expect(await invoke("present", { mode: "canvas" })).toBeTrue();
  request = "Put them full screen, not overlay";
  expect(await invoke("present", { mode: "canvas" })).toBeTrue();
  request = "Ponlas a pantalla completa, no sobre el reloj";
  expect(await invoke("present", { mode: "canvas" })).toBeTrue();
  request = "Put them full screen, actually use overlay";
  expect(await invoke("present", { mode: "canvas" })).toBeFalse();
  request = "Use overlay, not full screen";
  expect(await invoke("present", { mode: "canvas" })).toBeFalse();
  request = "Ponlas en la tele a pantalla completa";
  expect(await invoke("present", { mode: "canvas" })).toBeTrue();
});

test("explicit reshow asks a still-polling phone for a new draw at the same revision", async () => {
  const { host, calls } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  await host.receive({ type: "layout", layout: { ...layout, items: [] } }, allow);
  const showing = host.routePhone("Sí, vuelve a mostrarla, a ver");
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

test("the caller can name an underlying map before the first draw, only for this invocation", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  expect(host.context()).not.toContain("caller mentioned");
  host.routePhone("Crea una tarjeta con una foto dentro");
  expect(host.context()).not.toContain("caller mentioned");
  host.routePhone("Muéstrame tres tarjetas sobre el mapa en este móvil");
  expect(host.context()).toContain("caller mentioned");
  expect(host.context()).toContain("Cómo llegar");
  expect(host.context()).toContain("unknown");
  const receipt = await showScene(host);
  expect(receipt).toContain("Android overlay");
  expect(receipt).toContain("underlying map");
  expect(host.phoneReplyContext("draw-task")).toContain("underlying map");
  expect(host.phoneReplyContext("weather-task")).toBe("");
  host.routePhone("Elige la de la izquierda");
  expect(host.context()).toContain("caller mentioned");
  await host.receive({ type: "open", generation: 2 }, allow);
  expect(host.context()).not.toContain("caller mentioned");
  expect(host.phoneReplyContext("draw-task")).toBe("");
  host.routePhone("Put the cards over Google Maps");
  expect(host.context()).toContain("caller mentioned");
  host.routePhone("Actually put a map inside the cards");
  expect(host.context()).toContain("map inside the cards");
  for (const [i, line] of [
    "Tengo Google Maps abierto, ponme tres opciones encima",
    "I'm looking at Google Maps, show three choices here",
    "No quiero un widget, las quiero sobre el mapa",
  ].entries()) {
    await host.receive({ type: "open", generation: i + 3 }, allow);
    host.routePhone(line);
    expect(host.context()).toContain("caller mentioned");
    expect(host.context()).toContain("foreground app, visibility and clearance are unknown");
  }
});

const present = (authorize: ReturnType<typeof authorizeSceneTools>, target = "fixture-tv") =>
  authorize({
    plugin: "apparition",
    server: "apparition",
    tool: { name: "present", inputSchema: {} },
    arguments: { id, revision, target, mode: "overlay" },
    permissionTier: "full_access",
    decision: "allow",
  });

test("one TV delivery per caller request across concurrent or rebound subagents", async () => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  await showScene(host);
  let text = "Pon las tres tarjetas sobre el reloj de la tele";
  const bind = () => authorizeSceneTools(allow, () => text, host, undefined, "share-task");
  const speak = (line: string) => {
    text = line;
    host.speechStarted();
    host.routePhone(text);
  };
  const initial = text;
  speak("Try again");
  expect(await present(bind())).toBeFalse();
  speak("Muéstrame tres tarjetas sobre el mapa en este móvil");
  expect(await present(bind()), "phone only").toBeFalse();
  speak(initial);
  const first = bind();
  expect(await Promise.all([present(first), present(first), present(bind())])).toEqual([
    true,
    false,
    false,
  ]);
  expect(host.phoneReplyContext("share-task")).toContain("does not detach");
  expect(host.phoneReplyContext("other-task")).toBe("");
  speak("Vuelve a intentarlo");
  expect(host.phoneReplyContext("share-task")).toBe("");
  expect(await present(bind(), "other-tv")).toBeFalse();
  expect(await present(bind())).toBeTrue();
  for (const other of [
    "Inténtalo otra vez en el móvil",
    "Ponlas en la pantalla del móvil",
    "Try again on the phone",
    "Ponlas en el móvil, no en la tele",
    "¿Qué ha pasado?",
    "No vuelvas a intentarlo",
    "¿Lo has vuelto a intentar?",
    "No lo pongas en la tele",
    "No quiero las tarjetas en la tele",
    "Kate, no las pongas en la tele",
    "Quiero saber qué hay en la tele",
    "Pon la radio",
    "Pon una película",
    "Pon una película en la tele",
    "Pon la radio en la tele",
    "Muéstrame información sobre la película",
    "Quiero las tarjetas sobre la película en el móvil",
    "Show me information about the TV",
    "Show cards on my phone over the movie",
    "Quiero ver una película en la tele",
    "Show me movies on my phone",
    "Show me the radio schedule",
    "No las compartas sobre la película",
  ]) {
    speak(other);
    expect(await present(bind()), other).toBeFalse();
  }
  speak("Try again");
  expect(await present(bind())).toBeFalse();
  speak("Vuelve a intentarlo en la tele del salón");
  expect(await present(bind())).toBeTrue();
  expect(await present(bind())).toBeFalse();
  for (const line of [
    "Ponlas en la tele, no a pantalla completa",
    "Put them on the TV, not full screen",
    "Try again",
    "Try putting those on the living-room TV again now.",
    "Vuelve a intentarlo en la tele del dormitorio",
    "Vuelve a ponerlas en la tele",
    "Inténtalo otra vez",
  ]) {
    speak(line);
    expect(await present(bind()), line).toBeTrue();
    expect(await present(bind())).toBeFalse();
  }
  let steer = 0;
  let resume!: (v: boolean) => void;
  const waiting = new Promise<boolean>((resolve) => {
    resume = resolve;
  });
  speak("Try again");
  const pending = authorizeSceneTools(
    () => waiting,
    () => text,
    host,
    () => steer,
  );
  const old = present(pending);
  steer++;
  speak("No lo vuelvas a intentar");
  resume(true);
  expect(await old).toBeFalse();
  expect(await present(pending)).toBeFalse();
  steer++;
  speak("Vuelve a intentarlo en la tele");
  expect(await present(pending)).toBeTrue();
  expect(await present(pending)).toBeFalse();
});

test.each([
  "Compártelas en la tele",
  "Kate, pon estas mismas tres tarjetas sobre el reloj de la tele y deja el móvil de mando",
  "Kate, vuelve a intentarlo en la tele del salón",
  "Ponlo sobre la película",
  "Quiero las tarjetas en la tele",
  "Ponlas sobre la película",
  "Compártelas encima de la radio",
  "Show the cards over the movie",
  "Put them over the radio",
  "Share the cards over movies",
  "¿Puedes compartirlas en la tele?",
  "Put them on the TV over the movie",
  "Pon las tarjetas en la tele y déjalas también en el móvil",
  "Show them on TV but keep them on my phone",
  "I want those cards on the living-room TV",
])("explicit screen shares get one attempt on Android and a later steer: %s", async (text) => {
  const { host } = setup();
  await host.receive({ type: "open", generation: 1 }, allow);
  let steer = 0;
  const desktop = authorizeSceneTools(
    allow,
    () => text,
    undefined,
    () => steer,
  );
  expect(await present(desktop)).toBeTrue();
  host.routePhone(text);
  const android = authorizeSceneTools(allow, () => text, host);
  expect(await present(android)).toBeTrue();
  expect(await present(android)).toBeFalse();
  steer++;
  expect(await present(desktop)).toBeTrue();
  expect(await present(desktop)).toBeFalse();
});
