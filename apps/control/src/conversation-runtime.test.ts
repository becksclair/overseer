import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  conversationControlMessageSchema,
  conversationPageSchema,
  conversationUpdatesSchema,
  type ConversationControlMessage,
  type ConversationPage,
} from "@overseer/protocol";
import { arrival, roundTrip } from "@overseer/test-support";
import { DisplayImages } from "./display-images.ts";
import { AttachmentStore } from "./attachments.ts";
import { CallRecords } from "./call-records.ts";
import { connectCall, delegate } from "./conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { legChanged } from "./leg-changes.ts";
import { IdleOperatorManager } from "./live-context-test-support.ts";
import {
  append,
  beginDeletion,
  enrollPhone,
  exchange,
  reset,
  revokePhone,
  startSession,
} from "./main-conversation-fixture.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { recordSources } from "./source-labels.ts";

let ledger: Ledger;
let runtime: Awaited<ReturnType<typeof createOperatorRuntime>>;
let sockets: WebSocket[];
beforeEach(async () => {
  ledger = new Ledger(":memory:");
  sockets = [];
  for (const device of ["phone", "tablet"]) enrollPhone(ledger, device);
  runtime = await start();
});
const start = () =>
  createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    phoneLineControl: new PhoneLineControlBridge({ authorizedDeviceId: "phone" }),
    authenticate(request) {
      const deviceId = request.headers.get("x-device");
      return deviceId ? { kind: "device", deviceId } : { kind: "admin" };
    },
  });
afterEach(async () => {
  for (const socket of sockets) socket.close();
  await runtime.close();
  ledger.close();
});

const headersOf = (device?: string): Record<string, string> =>
  device ? { "x-device": device } : {};
const get = (path: string, device?: string) =>
  fetch(`http://127.0.0.1:${runtime.port}${path}`, { headers: headersOf(device) });
async function page(device?: string, query = ""): Promise<ConversationPage> {
  const response = await get(`/v1/conversation${query}`, device);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return conversationPageSchema.parse(await response.json());
}
async function updates(through: string, device?: string) {
  const response = await get(
    `/v1/conversation/updates?after=${encodeURIComponent(through)}`,
    device,
  );
  return conversationUpdatesSchema.parse(await response.json());
}

/** The content of a file, or the status if it is refused. */
async function open(sessionId: string, id: string, device?: string) {
  const response = await get(`/v1/sessions/${sessionId}/assets/${id}`, device);
  return response.ok ? response.text() : response.status;
}

/** A device whose app is connected to a session. */
async function connect(
  sessionId: string,
  {
    device,
    mode = "start",
    ...init
  }: {
    device?: string;
    mode?: "start" | "resume";
    sessionChannel?: string;
    visit?: true;
  } = {},
) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new Socket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
    headers: headersOf(device),
  });
  sockets.push(socket);
  const messages: Record<string, unknown>[] = [];
  const ready = Promise.withResolvers<void>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    messages.push(message);
    if (message.event?.type === "SessionReady" && !message.replay) ready.resolve();
    if (message.type === "error") ready.reject(new Error(JSON.stringify(message)));
  });
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: mode,
        sessionId,
        provider: "openai",
        owner: device ? "android" : "desktop",
        ...(mode === "resume" && { afterSequence: 0 }),
        ...init,
      }),
    ),
  );
  await arrival(ready.promise, `the session ${sessionId}`);
  return {
    socket,
    messages,
    send: (message: object) => socket.send(JSON.stringify(message)),
    /** What came of the other legs, once everything sent so far is here. */
    async others(): Promise<ConversationControlMessage[]> {
      await roundTrip(socket);
      return messages
        .splice(0)
        .filter(({ type }) => String(type).startsWith("conversation."))
        .map((message) => conversationControlMessageSchema.parse(message));
    },
    async errors() {
      await roundTrip(socket);
      return messages.splice(0).filter(({ type }) => type === "error");
    },
  };
}

/** Adds an event and tells the devices, as the daemon does with each. */
function tell(sessionId: string, event: Parameters<typeof append>[2]) {
  const added = append(ledger, sessionId, event);
  runtime.publish(added);
  return added;
}
const turn = (sessionId: string, text: string, eventId: string = crypto.randomUUID()) =>
  tell(sessionId, { eventId, type: "UserTurnFinal", payload: { turnId: eventId, text } });

const abandon = () => {
  throw new Error("Rolled back");
};

describe("GET /v1/conversation", () => {
  test("names the leg, and connecting to it misses nothing", async () => {
    const { leg } = await page("phone");
    expect(leg).toMatchObject({ provider: "openai", mode: "start", afterSequence: 0 });
    expect(await Promise.all([page("phone"), page("phone")])).toMatchObject([{ leg }, { leg }]);
    expect((await page()).leg.sessionId).not.toBe(leg.sessionId);

    await connect(leg.sessionId, { device: "phone" });
    exchange(ledger, leg.sessionId, "Question", "Answer");
    const next = await page("phone");
    expect(next.leg).toEqual({ ...leg, mode: "resume", afterSequence: 4 });
    expect(next.events.map(({ sequence }) => sequence)).toEqual([2, 3, 4]);
  });

  test("reads without taking a leg from its owner", async () => {
    await connect("desk");
    exchange(ledger, "desk", "Question", "Answer");
    const before = ledger.database.query("SELECT * FROM sessions").all();
    const { through, events } = await page("phone");
    expect(events).toHaveLength(3);
    expect(await updates(through, "phone")).toMatchObject({ state: "current", events: [] });
    expect(ledger.database.query("SELECT * FROM sessions").all()).toEqual(before);
    expect(ledger.currentSessionConnection("desk")?.connectionEpoch).toBe(1);
  });

  test.each([
    ["?limit=0", 400],
    ["?limit=101", 400],
    ["?limit=ten", 400],
    ["?limit=1&limit=2", 400],
    ["?before=nonsense", 400],
    ["?after=1", 400],
    ["/updates", 400],
    ["/updates?after=", 400],
    ["?limit=100", 200],
  ])("answers %s with %i", async (query, status) => {
    expect((await get(`/v1/conversation${query}`)).status).toBe(status);
  });

  test("names the same leg after a Reset of an older one on a visit", async () => {
    await connect("older");
    await connect("current");
    const visit = await connect("older", { mode: "resume", visit: true });
    const connection = ledger.currentSessionConnection("older")!;
    expect(connection).toMatchObject({ connectionEpoch: 2, owner: "desktop" });
    const { threadGeneration, contextEpoch } = ledger.operatorGeneration("older")!;
    visit.send({
      protocolVersion: 1,
      type: "SessionReset",
      eventId: "reset-event",
      commandId: "reset",
      sessionId: "older",
      provider: "openai",
      connectionEpoch: connection.connectionEpoch,
      createdAt: new Date().toISOString(),
      source: "desktop",
      ingestionPolicy: "eligible",
      payload: { expectedThreadGeneration: threadGeneration, expectedContextEpoch: contextEpoch },
    });
    expect(await visit.errors()).toEqual([]);
    expect(ledger.operatorGeneration("older")!.threadGeneration).toBe(threadGeneration + 1);
    expect((await page()).leg).toMatchObject({ sessionId: "current", mode: "resume" });

    await connect("older", { mode: "resume" });
    expect((await page()).leg).toMatchObject({ sessionId: "older" });
  });

  test("is only read, and only by the owner's devices", async () => {
    const url = `http://127.0.0.1:${runtime.port}/v1/conversation`;
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    expect(await updates("nonsense")).toEqual({ state: "reload" });
  });
});

describe("each of the owner's devices", () => {
  test("hears what comes in the other legs, and its own only once", async () => {
    const desk = await connect("desk");
    const phone = await connect("phone-leg", { device: "phone" });
    await Promise.all([desk.others(), phone.others()]);

    const event = turn("phone-leg", "Hello from the phone");
    expect(await desk.others()).toEqual([
      {
        type: "conversation.event",
        event,
        device: { sessionId: "phone-leg", name: "Test phone", personaId: "sky" },
      },
    ]);
    expect(await phone.others()).toEqual([]);
    expect(phone.messages).toEqual([]);
    turn("desk", "Hello from the desk");
    expect(await phone.others()).toMatchObject([
      { type: "conversation.event", device: { sessionId: "desk", kind: "desktop" } },
    ]);
    // Nothing of a chat.
    tell("desk", {
      type: "SessionReady",
      source: "system",
      payload: { owner: "desktop", resumed: true },
    });
    expect(await phone.others()).toEqual([]);
  });

  test("hears what a page has not, and together they are everything", async () => {
    await connect("desk");
    const phone = await connect("phone-leg", { device: "phone" });
    const first = turn("desk", "One");
    const { events, through } = await page("phone");
    const second = turn("desk", "Two");
    const heard = (await phone.others()).flatMap((message) =>
      message.type === "conversation.event" ? [message.event] : [],
    );
    expect(events).toEqual([first]);
    expect(heard).toEqual([first, second]);
    expect(await updates(through, "phone")).toMatchObject({
      events: [{ eventId: second.eventId }],
    });
  });

  test("hears of a call in another leg, and asks for its brief", async () => {
    connectCallOnPhone();
    const desk = await connect("desk");
    const { calls } = await page();
    expect(calls).toMatchObject([{ sessionId: "phone-leg", call: { callId: "call" } }]);
    await desk.others();
    desk.send({ type: "session.call.brief", sessionId: "phone-leg", callId: "call" });
    expect(await desk.others()).toEqual([
      {
        type: "conversation.call",
        ...calls[0]!,
        device: { sessionId: "phone-leg", name: "Test phone", personaId: "sky" },
      },
    ]);
    desk.send({ type: "session.call.brief", sessionId: "phone-leg", callId: "unknown" });
    expect(await desk.errors()).toHaveLength(1);
  });

  test("marks another leg as read, and acknowledges nothing for its owner", async () => {
    const phone = await connect("phone-leg", { device: "phone" });
    const desk = await connect("desk");
    const { sequence } = turn("phone-leg", "Hello");
    ledger.database.run(
      `INSERT INTO job_alerts (task_id, session_id, created_at) VALUES ('job', 'phone-leg', '')`,
    );
    const seen = () =>
      ledger.database.query("SELECT seen_sequence AS seen FROM job_alerts").get() as {
        seen: number;
      };
    const cursors = () => ledger.database.query("SELECT * FROM client_cursors").all();
    const before = cursors();
    desk.send({ type: "conversation.seen", sessionId: "phone-leg", throughSequence: 99 });
    expect(await desk.errors()).toEqual([]);
    expect(seen()).toEqual({ seen: sequence });
    expect(cursors()).toEqual(before);
    expect(ledger.currentSessionConnection("phone-leg")?.connectionEpoch).toBe(1);

    desk.send({ type: "conversation.seen", sessionId: "desk", throughSequence: 1 });
    expect(await desk.errors()).toHaveLength(1);
    // It can be deleted while the owner reads it.
    startSession(ledger, "gone");
    beginDeletion(ledger, "desk", "gone")();
    desk.send({ type: "conversation.seen", sessionId: "gone", throughSequence: 1 });
    expect(await desk.errors()).toEqual([]);
    expect(seen()).toEqual({ seen: sequence });
    expect(await phone.errors()).toEqual([]);
  });

  test("reads again after a deletion, but not after a Reset", async () => {
    await connect("desk");
    await connect("old", { device: "tablet" });
    const phone = await connect("phone-leg", { device: "phone" });
    turn("desk", "Hello");
    await phone.others();
    reset(ledger, "desk");
    expect(await phone.others()).toEqual([]);
    startSession(ledger, "gone");
    beginDeletion(ledger, "desk", "gone");
    expect(await phone.others()).toEqual([{ type: "conversation.reload" }]);
  });

  test("is shown nothing of a secret that another one opened", async () => {
    const desk = await connect("desk");
    const second = await connect("second-window");
    const phone = await connect("phone-leg", { device: "phone" });
    turn("desk", "Hello", "before");
    recordSources(ledger.database, "desk", "before", []);
    await Promise.all([desk.others(), second.others(), phone.others()]);

    ledger.conversation.withhold("desk");
    expect(await phone.others()).toEqual([{ type: "conversation.reload" }]);
    expect(await second.others()).toEqual([]);

    turn("desk", "It is 1234", "secret");
    expect(await phone.others()).toEqual([]);
    expect((await page("phone")).events.map(({ eventId }) => eventId)).toEqual(["before"]);
    turn("desk", "It is 5678", "another");
    expect(await phone.others()).toEqual([]);
    expect((await second.others()).map(({ type }) => type)).toEqual([
      "conversation.event",
      "conversation.event",
    ]);

    const free = append(ledger, "desk", {
      eventId: "free",
      type: "UserTurnFinal",
      payload: { turnId: "free", text: "Thanks" },
    });
    recordSources(ledger.database, "desk", "free", []);
    runtime.publish(free);
    expect(await phone.others()).toMatchObject([
      { type: "conversation.event", event: { eventId: "free" } },
    ]);
    recordSources(ledger.database, "desk", "another", []);
    expect(await phone.others()).toEqual([{ type: "conversation.reload" }]);
    recordSources(ledger.database, "desk", "free", "kept-out");
    expect(await phone.others()).toEqual([{ type: "conversation.reload" }]);
    expect((await second.others()).map(({ type }) => type)).toEqual(["conversation.event"]);
    turn("desk", "More", "more");
    expect(await phone.others()).toEqual([]);
  });

  test("hears of nothing that was rolled back, and of the rest once it is saved", async () => {
    await connect("desk");
    const phone = await connect("phone-leg", { device: "phone" });
    await phone.others();
    const say = (eventId: string) =>
      ledger.appendEvent(
        "desk",
        1,
        {
          eventId,
          source: "openai",
          ingestionPolicy: "eligible",
          type: "UserTurnFinal",
          payload: { turnId: eventId, text: eventId },
        },
        runtime.publish,
      );
    expect(() =>
      ledger.database.transaction(() => {
        say("lost");
        ledger.conversation.withhold("desk");
        abandon();
      })(),
    ).toThrow("Rolled back");
    ledger.database.transaction(() => {
      say("kept");
      expect(() =>
        ledger.database.transaction(() => {
          say("lost too");
          abandon();
        })(),
      ).toThrow("Rolled back");
    })();
    expect(await phone.others()).toMatchObject([
      { type: "conversation.event", event: { eventId: "kept" } },
    ]);

    // By the time it is told of, another device may not have it any more.
    ledger.database.transaction(() => {
      say("secret");
      ledger.conversation.withhold("desk");
    })();
    expect(await phone.others()).toEqual([{ type: "conversation.reload" }]);
  });

  test("hears that a call lost its brief to something that is kept back", async () => {
    const desk = await connect("desk");
    const phone = await connect("phone-leg", { device: "phone" });
    connectCall(ledger, "desk", "call", new Date().toISOString());
    turn("desk", "Hello", "voice:call:user:1");
    recordSources(ledger.database, "desk", "voice:call:user:1", []);
    const records = new CallRecords(ledger.database);
    records.end("desk", "call", new Date().toISOString(), false);
    records.saveBrief("desk", "call", "You said hello.");
    ledger.conversation.withhold("desk");
    expect((await page("phone")).calls).toMatchObject([{ call: { brief: { state: "ready" } } }]);
    await Promise.all([desk.others(), phone.others()]);

    delegate(ledger, "desk", "call", "asked");
    tell("desk", { type: "TaskAccepted", taskId: "asked", payload: { title: "The code" } });
    expect(await phone.others()).toMatchObject([
      { type: "conversation.call", call: { callId: "call", brief: { state: "none" } } },
    ]);
  });
});

/** How many wait to hear of what changes in the legs. */
function listening() {
  const lookUp = spyOn(WeakMap.prototype, "get");
  legChanged(ledger.database, "nobody", "rules");
  const found = lookUp.mock.results.map(({ value }) => value as unknown);
  lookUp.mockRestore();
  return found.flatMap((value) => (value instanceof Set ? value.size : []));
}
test("a daemon that was closed no longer listens to the ledger", async () => {
  expect(listening()).toEqual([2]);
  await runtime.close();
  expect(listening()).toEqual([0]);
  runtime = await start();
  expect(listening()).toEqual([2]);
});

test("a position that no longer holds is answered with 409, to read again", async () => {
  await connect("desk");
  for (const text of ["One", "Two"]) turn("desk", text);
  const { before } = await page("phone", "?limit=1");
  ledger.conversation.withhold("desk");
  const response = await get(
    `/v1/conversation?limit=1&before=${encodeURIComponent(before!)}`,
    "phone",
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "reload" } });
});

test("the phone line, a public persona and a revoked phone get nothing", async () => {
  await connect("desk");
  const line = await connect("phone-line-native-1", {
    device: "phone",
    sessionChannel: "phone_call",
  });
  const phone = await connect("phone-leg", { device: "phone" });
  startSession(ledger, "guest", { device: "tablet", persona: "kate-public" });
  const guest = await connect("guest", { device: "tablet", mode: "resume" });
  await Promise.all([line.others(), phone.others(), guest.others()]);

  turn("desk", "Between us");
  expect(await phone.others()).toHaveLength(1);
  expect(await line.others()).toEqual([]);
  expect(await guest.others()).toEqual([]);
  for (const stranger of [line, guest]) {
    stranger.send({ type: "conversation.seen", sessionId: "desk", throughSequence: 1 });
    expect(await stranger.errors()).toHaveLength(1);
  }

  revokePhone(ledger, "phone");
  turn("desk", "Between us two");
  expect(await phone.others()).toEqual([]);
  expect((await get("/v1/conversation", "phone")).status).toBe(403);
  // What is said on the line is not part of the chat.
  turn("phone-line-native-1", "A caller");
  expect((await page()).events.map(({ sessionId }) => sessionId)).toEqual(["desk", "desk"]);
});

test("a phone opens a file of another leg only while its chat shows it", async () => {
  const guest = { device: "tablet", persona: "kate-public" };
  startSession(ledger, "desk");
  startSession(ledger, "guest", guest);
  const show = (sessionId: string, id: string, isShown = true) => {
    ledger.database.run(
      `INSERT INTO display_assets (id, session_id, mime, content) VALUES (?, ?, 'image/png', ?)`,
      [id, sessionId, Buffer.from(id)],
    );
    if (isShown)
      append(ledger, sessionId, {
        type: "TaskDisplay",
        taskId: `task-${id}`,
        payload: { text: "", assets: [{ id, title: "Plan", kind: "image", mime: "image/png" }] },
      });
  };
  show("desk", "plan");
  show("desk", "draft", false);
  show("guest", "caller");

  expect(await open("desk", "plan", "phone")).toBe("plan");
  expect(await open("desk", "draft", "phone")).toBe(404);
  expect(await open("guest", "caller", "phone")).toBe(404);
  // The files are there for the device that holds the session.
  expect(await open("desk", "draft")).toBe("draft");
  expect(await open("guest", "caller", "tablet")).toBe("caller");
  expect(ledger.currentSessionConnection("desk")).toMatchObject({ connectionEpoch: 1 });

  ledger.conversation.withhold("desk");
  expect(await open("desk", "plan", "phone")).toBe(404);
  expect(await open("desk", "plan")).toBe("plan");
  recordSources(ledger.database, "desk", "task-plan", []);
  expect(await open("desk", "plan", "phone")).toBe("plan");
  revokePhone(ledger, "phone");
  expect(await open("desk", "plan", "phone")).toBe(404);
});

test("only an authorized display may use a prepared copy, including after a cache restart", async () => {
  const id = "b".repeat(64);
  showPicture(id);
  const path = `/v1/sessions/${id}/assets/${id}`;
  const view = (headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      headers: { ...headersOf("phone"), "X-Overseer-Image-Cache": "memory", ...headers },
    });
  const display = { "X-Overseer-Display": "webp" };
  const spy = spyOn(DisplayImages.prototype, "get").mockReturnValue(
    new Blob(["copy"], { type: "image/webp" }),
  );
  const conditional = { "If-None-Match": `W/"${id}.webp"` };
  try {
    const first = await view(display);
    expect(first.headers.get("content-type")).toBe("image/webp");
    expect(first.headers.get("content-length")).toBe("4");
    expect(first.headers.get("etag")).toBe(conditional["If-None-Match"]);
    expect(await first.text()).toBe("copy");
    expect(await (await view(conditional)).text()).toBe("picture");
    expect(await (await get(path, "phone")).text()).toBe("picture");
    expect(await (await view({ ...display, Range: "bytes=0-2" })).text()).toBe("pic");
    expect((await view({ ...display, "If-None-Match": `"${id}"` })).status).toBe(304);
  } finally {
    spy.mockRestore();
  }
  expect((await view({ ...display, ...conditional })).status).toBe(304);
  expect(await (await view(display)).text()).toBe("picture");
  ledger.conversation.withhold(id);
  expect((await view({ ...display, ...conditional })).status).toBe(404);
});

test("every repeat image view needs current permission even with the exact validator", async () => {
  const id = "a".repeat(64);
  showPicture(id);
  const path = `/v1/sessions/${id}/assets/${id}`;
  const view = (headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      headers: { ...headersOf("phone"), "X-Overseer-Image-Cache": "memory", ...headers },
    });

  const legacy = await get(path, "phone");
  expect(legacy.headers.get("cache-control")).toContain("no-store");
  expect(legacy.headers.has("etag")).toBeFalse();
  const first = await view();
  expect(await first.text()).toBe(await legacy.text());
  expect(first.headers.get("cache-control")).toContain("must-revalidate");
  const tag = first.headers.get("etag")!;
  expect(tag).toBe(`"${id}"`);
  const conditional = { "If-None-Match": tag };
  const again = await view(conditional);
  expect(again.status).toBe(304);
  expect((await again.bytes()).length).toBe(0);
  expect(again.headers.get("etag")).toBe(tag);
  expect((await view({ ...conditional, Range: "bytes=0-2" })).status).toBe(206);
  expect(await (await view({ "If-None-Match": '"different"' })).text()).toBe("picture");
  ledger.conversation.withhold(id);
  expect((await view(conditional)).status).toBe(404);
  recordSources(ledger.database, id, `task-${id}`, []);
  expect((await view(conditional)).status).toBe(304);
  revokePhone(ledger, "phone");
  expect((await view(conditional)).status).toBe(404);
});

/** A session with a picture that its chat shows. */
function showPicture(sessionId: string, device?: string) {
  startSession(ledger, sessionId, device ? { device } : {});
  ledger.database.run(
    `INSERT INTO display_assets (id, session_id, mime, content) VALUES (?1, ?1, 'image/png', ?2)`,
    [sessionId, Buffer.from("picture")],
  );
  append(ledger, sessionId, {
    type: "TaskDisplay",
    taskId: `task-${sessionId}`,
    payload: {
      text: "",
      assets: [{ id: sessionId, title: "Plan", kind: "image", mime: "image/png" }],
    },
  });
}

test.each([
  ["the phone is revoked", () => revokePhone(ledger, "phone")],
  ["a secret is opened in the leg", () => ledger.conversation.withhold("desk")],
  ["the leg is being deleted", () => void beginDeletion(ledger, "other", "desk")],
])("a file does not go out once %s, also while it is looked for", async (_, change) => {
  startSession(ledger, "other");
  showPicture("desk");
  expect(await open("desk", "desk", "phone")).toBe("picture");
  const find = AttachmentStore.prototype.assetResponse;
  const spy = spyOn(AttachmentStore.prototype, "assetResponse").mockImplementation(async function (
    this: AttachmentStore,
    ...args
  ) {
    const response = await find.apply(this, args);
    change();
    return response;
  });
  try {
    expect(await open("desk", "desk", "phone")).toBe(404);
  } finally {
    spy.mockRestore();
  }
});

test("a desktop opens a file of a phone only while its own chat shows it", async () => {
  showPicture("phone-leg", "phone");
  expect(await open("phone-leg", "phone-leg")).toBe("picture");
  ledger.conversation.withhold("phone-leg");
  expect(await open("phone-leg", "phone-leg")).toBe(404);
  expect(await open("phone-leg", "phone-leg", "phone")).toBe("picture");
  revokePhone(ledger, "phone");
  expect(await open("phone-leg", "phone-leg", "phone")).toBe(404);
});

/** A call in the leg of the phone, on which something was said. */
function connectCallOnPhone() {
  startSession(ledger, "phone-leg", { device: "phone" });
  connectCall(ledger, "phone-leg", "call", new Date().toISOString());
  append(ledger, "phone-leg", {
    eventId: "voice:call:user:1",
    type: "UserTurnFinal",
    payload: { turnId: "said", text: "Are you there?" },
  });
}
