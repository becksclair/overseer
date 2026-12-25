import { afterEach, beforeEach, expect, test } from "bun:test";
import { CONTROL_TAKEN_OVER } from "@overseer/protocol";
import { arrival, roundTrip } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { enrollPhone } from "./main-conversation-fixture.ts";
import { createControlService } from "./service.ts";

let ledger: Ledger;
let service: ReturnType<typeof createControlService>;
let sockets: WebSocket[];
/** Holds the preparation of the next session until it is released. */
let gate: { reached: () => void; released: Promise<void> } | undefined;

beforeEach(() => {
  ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  sockets = [];
  gate = undefined;
  service = createControlService({
    ledger,
    authenticate(request) {
      const deviceId = request.headers.get("x-device");
      return deviceId ? { kind: "device", deviceId } : { kind: "admin" };
    },
    async prepareSession() {
      const held = gate;
      gate = undefined;
      held?.reached();
      await held?.released;
      return { commit() {}, rollback() {} };
    },
  });
});
afterEach(async () => {
  for (const socket of sockets) socket.close();
  await service.close();
  ledger.close();
});

function open(start: "start" | "resume", { app, device }: { app?: string; device?: string } = {}) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
    headers: { ...(app && { "x-client-id": app }), ...(device && { "x-device": device }) },
  });
  sockets.push(socket);
  const ready = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: start,
        sessionId: "leg",
        provider: "openai",
        owner: device ? "android" : "desktop",
        ...(start === "resume" && { afterSequence: 0 }),
      }),
    ),
  );
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.event?.type === "SessionReady" && !message.replay) ready.resolve();
    if (message.type === "error") refused.resolve(message.error.message);
  });
  socket.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));
  return {
    socket,
    ready: () => arrival(ready.promise, "the session"),
    refused: () => arrival(refused.promise, "the refusal"),
    closed: () => arrival(closed.promise, "the close"),
  };
}

function holdNextSession() {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  gate = { reached: reached.resolve, released: released.promise };
  return { reached: () => arrival(reached.promise, "the preparation"), release: released.resolve };
}

const connection = () => ledger.currentSessionConnection("leg");

test("a desktop is told when another one takes its leg over, and then changes nothing", async () => {
  const first = open("start", { app: "study" });
  await first.ready();
  const second = open("resume", { app: "kitchen" });
  await second.ready();
  const held = connection();
  expect(held).toMatchObject({ connectionEpoch: 2, owner: "desktop" });

  expect(await first.closed()).toEqual(CONTROL_TAKEN_OVER);
  await roundTrip(second.socket);
  expect(connection()).toEqual(held);
  expect(second.socket.readyState).toBe(WebSocket.OPEN);
});

test("an enrolled device keeps both of its connections open", async () => {
  const first = open("start", { device: "phone" });
  await first.ready();
  const second = open("resume", { device: "phone" });
  await second.ready();
  await roundTrip(first.socket);
  expect(connection()).toMatchObject({ connectionEpoch: 2 });
});

test.each(["is still open", "is closed"])(
  "a start that a desktop gave up does not displace its new connection when it %s",
  async (state) => {
    const first = open("start", { app: "study" });
    await first.ready();
    const session = holdNextSession();
    const lost = open("resume", { app: "study" });
    await session.reached();
    const back = open("resume", { app: "study" });
    await back.ready();
    if (state === "is closed") {
      lost.socket.close();
      await lost.closed();
    }

    session.release();
    if (state === "is still open") expect(await lost.refused()).toContain("connected again");
    await roundTrip(back.socket);
    expect(connection()).toMatchObject({ connectionEpoch: 2 });
    expect(back.socket.readyState).toBe(WebSocket.OPEN);
  },
);

test("another desktop whose start took longer still takes the leg over", async () => {
  const first = open("start", { app: "study" });
  await first.ready();
  const session = holdNextSession();
  const slow = open("resume", { app: "kitchen" });
  await session.reached();
  const back = open("resume", { app: "study" });
  await back.ready();
  session.release();
  await slow.ready();
  expect(await back.closed()).toEqual(CONTROL_TAKEN_OVER);
});

test("a leg that a desktop closed before it was prepared does not begin", async () => {
  const session = holdNextSession();
  const lost = open("start", { app: "study" });
  await session.reached();
  lost.socket.close();
  await lost.closed();
  session.release();
  const back = open("start", { app: "study" });
  await back.ready();
  expect(connection()).toMatchObject({ connectionEpoch: 1 });
});
