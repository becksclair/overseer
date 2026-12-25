import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stoppedClock } from "@overseer/test-support/clock";
import { cameraStream } from "./cam-kontrol-stream.ts";

const unixTest = test.skipIf(process.platform === "win32");
const jpeg = Buffer.from([255, 216, 255, 10, 0, 10, 255, 217]);
function record(seq: number, fields = {}, body = jpeg) {
  const header = {
    ok: true,
    session: "share",
    seq,
    move_id: seq,
    moving: false,
    age_ms: 10,
    bytes: body.length,
  };
  return Buffer.concat([Buffer.from(JSON.stringify({ ...header, ...fields }) + "\n"), body]);
}

async function fixture(
  run: (
    source: ReturnType<typeof cameraStream>,
    peer: Promise<Socket>,
    timers: ReturnType<typeof stoppedClock>,
  ) => Promise<void>,
  session?: string,
) {
  using timers = stoppedClock();
  const dir = mkdtempSync("/tmp/ov-stream-");
  const path = join(dir, "camera.sock");
  const connected = Promise.withResolvers<Socket>();
  const peers: Socket[] = [];
  let request = "";
  const server = createServer((socket) => {
    peers.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      request += chunk;
      if (request.includes("\n")) connected.resolve(socket);
    });
  });
  server.listen(path);
  await once(server, "listening");
  const source = cameraStream(session, path);
  try {
    await run(source, connected.promise, timers);
    expect(peers).toHaveLength(1);
    expect(request).toBe('{"op":"stream"}\n');
  } finally {
    source.close();
    for (const peer of peers) peer.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

unixTest(
  "a single stream handles split headers, raw newlines and a max-sized moving JPEG",
  async () => {
    await fixture(async (source, peer) => {
      const first = source.read();
      expect(await source.read()).toBe("skip");
      const socket = await peer;
      const body = Buffer.alloc(900_000, 10);
      body.set(jpeg);
      expect(source.activeShare()).toBeUndefined();
      const packet = record(1, { moving: true }, body);
      socket.write(packet.subarray(0, 11));
      await delay(1);
      socket.write(packet.subarray(11));
      const image = await first;
      if (typeof image === "string") throw Error(image);
      expect(image.moving).toBe(true);
      expect(source.activeShare()).toBe("share");
      expect(Buffer.from(image.jpeg).equals(body)).toBe(true);
      const next = source.read();
      socket.write(Buffer.concat([record(1), record(2)]));
      expect(await next).toEqual({
        sequence: 2,
        capturedAtMs: expect.any(Number),
        jpeg: Uint8Array.from(jpeg),
        moveId: 2,
        moving: false,
      });
    });
  },
);

unixTest(
  "a slow renderer receives the newest complete frame once, including after a duplicate",
  async () => {
    await fixture(async (source, peer) => {
      const first = source.read();
      const socket = await peer;
      socket.write(record(1));
      expect(await first).toMatchObject({ moveId: 1 });
      socket.write(Buffer.concat([record(2), record(3), record(4), record(3)]));
      await delay(10);
      expect(await source.read()).toMatchObject({ moveId: 4 });
      const waiting = source.read();
      socket.write(record(4));
      await delay(10);
      source.close();
      expect(await waiting).toBe("ended");
      expect(await source.read()).toBe("ended");
    });
  },
);

unixTest(
  "pin the probed share and never reconnect after replacement, revocation or EOF",
  async () => {
    await fixture(async (source, peer) => {
      const first = source.read();
      (await peer).write(record(1));
      expect(await first).toBe("ended");
    }, "old-share");
    for (const end of [
      record(2, { session: "other" }),
      Buffer.from('{"ok":false,"error":"off"}\n'),
      undefined,
    ]) {
      await fixture(async (source, peer) => {
        const first = source.read();
        const socket = await peer;
        socket.write(record(1));
        expect(await first).toMatchObject({ moveId: 1 });
        const next = source.read();
        if (end) socket.write(end);
        else socket.end();
        expect(await next).toBe("ended");
        expect(source.activeShare()).toBeUndefined();
        expect(await source.read()).toBe("ended");
      });
    }
  },
);

unixTest("reject bad headers and JPEG data before publication", async () => {
  for (const bad of [
    Buffer.alloc(4097, 65),
    Buffer.from("invalid\n"),
    record(1, { bytes: 900_001 }),
    record(1, { bytes: 3.5 }),
    record(1, { bytes: 0 }),
    record(1, { age_ms: 2001 }),
    record(1, { age_ms: -1 }),
    record(1, { moving: 1 }),
    record(1, { move_id: -1 }),
    record(0),
    record(1, { session: "" }),
    record(1, {}, Buffer.alloc(5)),
  ]) {
    await fixture(async (source, peer) => {
      const first = source.read();
      (await peer).write(bad);
      expect(await first).toBe("ended");
    });
  }
});

unixTest("time spent completing a partial JPEG counts toward freshness", async () => {
  await fixture(async (source, peer, timers) => {
    const first = source.read();
    const socket = await peer;
    const packet = record(1, { age_ms: 745 });
    socket.write(packet.subarray(0, -1));
    await timers.pass(40);
    socket.write(packet.subarray(-1));
    await timers.pass(15);
    socket.write(record(2, { age_ms: 751 }));
    await timers.pass(15);
    socket.write(record(3));
    expect(await first).toMatchObject({ moveId: 3 });
  });
});

unixTest("release an abandoned stream even when the camera keeps sending frames", async () => {
  await fixture(async (source, peer, timers) => {
    const first = source.read();
    const socket = await peer;
    socket.write(record(1));
    expect(await first).toMatchObject({ moveId: 1 });
    let seq = 1;
    const producer = setInterval(() => socket.write(record(++seq)), 45);
    try {
      // Not events.once, which rejects when a frame written during the hang-up fails first.
      const closed = new Promise((resolve) => socket.once("close", resolve));
      await timers.pass(1_500);
      await closed;
      expect(await source.read()).toBe("ended");
    } finally {
      clearInterval(producer);
    }
  });
});
