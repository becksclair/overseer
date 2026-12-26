import { describe, expect, jest, test } from "bun:test";
import { onOwnClock, ownClock, stoppedClock } from "./clock.ts";
import { arrival, roundTrip, until } from "./index.ts";

/** The machine is busy with something else for this long. */
const stall = (ms: number) => Bun.sleepSync(ms);

describe("a test on its own clock", () => {
  const clock = ownClock();

  test("wakes on time however slow the machine is", async () => {
    const order: string[] = [];
    setTimeout(() => {
      stall(30);
      order.push("product at 10");
    }, 10);
    setTimeout(() => order.push("product at 20"), 20);

    const start = [Date.now(), performance.now()];
    await Bun.sleep(15);
    order.push("test at 15");
    stall(30);
    await Bun.sleep(10);
    expect(order).toEqual(["product at 10", "test at 15", "product at 20"]);
    expect([Date.now(), performance.now()].map((now, i) => Math.round(now - start[i]!))).toEqual([
      25, 25,
    ]);
  });

  test("lets a chain of work finish before time moves on", async () => {
    const order: string[] = [];
    setTimeout(async () => {
      for (let step = 0; step < 50; step++) await Promise.resolve();
      order.push("chain");
    }, 5);
    setTimeout(() => order.push("next millisecond"), 6);
    await Bun.sleep(10);
    expect(order).toEqual(["chain", "next millisecond"]);
  });

  test("stands still while something real is held", async () => {
    using server = Bun.serve({ port: 0, fetch: () => new Response("answer") });
    const start = Date.now();
    const signal = AbortSignal.timeout(1);
    const answer = await clock.hold(fetch(server.url).then((response) => response.text()));
    expect(answer).toBe("answer");
    expect(Date.now()).toBe(start);
    expect(signal.aborted).toBeFalse();
    await Bun.sleep(2);
    expect(signal.aborted).toBeTrue();
  });
});

test("only the part on its own clock leaves real time", async () => {
  await onOwnClock(async () => {
    const start = Date.now();
    await Bun.sleep(10_000);
    expect(Date.now() - start).toBe(10_000);
  });
  expect(jest.isFakeTimers()).toBeFalse();
});

test("a part whose timer throws fails, and gives real time back", async () => {
  const part = onOwnClock(async () => {
    setTimeout(() => {
      throw new Error("broken callback");
    }, 1);
    await Bun.sleep(5);
  });
  expect(part).rejects.toThrow("broken callback");
  await part.catch(() => {});
  const start = Bun.nanoseconds();
  await until(() => Bun.nanoseconds() > start);
});

test("a wait on a stopped clock still gives up", async () => {
  using _ = stoppedClock();
  const waiting = until(() => false, "a wonder", { timeoutMs: 20 });
  await expect(waiting).rejects.toThrow("Timed out waiting for a wonder");
});

test("a stopped clock moves only when told, while real work goes on", async () => {
  const heard: string[] = [];
  using server = Bun.serve({
    port: 0,
    fetch: (request, listener) => void listener.upgrade(request),
    websocket: {
      async message(socket, text) {
        await Promise.resolve();
        heard.push(String(text));
        socket.send(`re: ${text}`);
      },
    },
  });
  using clock = stoppedClock();
  const start = Date.now();
  const due: number[] = [];
  setTimeout(() => {
    due.push(Date.now() - start);
    setTimeout(() => due.push(Date.now() - start), 10);
  }, 20);

  const socket = new WebSocket(server.url.href.replace("http", "ws"));
  const opened = Promise.withResolvers<void>();
  const answers: string[] = [];
  socket.addEventListener("open", () => opened.resolve());
  socket.addEventListener("message", ({ data }) => answers.push(data));
  await arrival(opened.promise, "the connection");
  for (const text of ["one", "two", "three"]) socket.send(text);
  await roundTrip(socket);
  expect(heard).toEqual(["one", "two", "three"]);
  await until(() => answers.length === 3, "the answers");
  expect(due).toEqual([]);

  await clock.pass(19);
  expect(due).toEqual([]);
  await clock.pass(11);
  expect(due).toEqual([20, 30]);
  expect(Date.now() - start).toBe(30);
  socket.close();
});
