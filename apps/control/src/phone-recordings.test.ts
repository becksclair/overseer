import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhoneRecordings } from "./phone-recordings.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(download: ConstructorParameters<typeof PhoneRecordings>[2]) {
  const folder = mkdtempSync(join(tmpdir(), "call-audio-"));
  const db = new Database(":memory:");
  const errors: unknown[] = [];
  const open = () => new PhoneRecordings(db, folder, download, (error) => errors.push(error));
  const store = open();
  cleanups.push(() => {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return { folder, store, open, errors };
}

const read = { kind: "read", session: "phone", offset: 0 } as const;
const remove = { kind: "delete", session: "phone" } as const;
function stereo(left: number, right: number) {
  const result = Bun.spawnSync([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=sin(2*PI*${left}*t)|sin(2*PI*${right}*t):s=24000:d=2`,
    "-f",
    "wav",
    "pipe:1",
  ]);
  expect(result.exitCode).toBe(0);
  // A pipe has no seekable WAV header. Supply the actual lengths, like a stored session.
  const bytes = result.stdout;
  const data = bytes.indexOf("data");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.writeUInt32LE(bytes.length - data - 8, data + 4);
  return bytes;
}

test.skipIf(!Bun.which("ffmpeg"))(
  "both sides of each connection play in order across a restart and reversed completion",
  async () => {
    const { folder, store, open, errors } = fixture(async (provider) =>
      provider === "one" ? stereo(440, 880) : stereo(330, 660),
    );
    store.start("phone", "one", 10);
    store.start("phone", "two", 20);
    await store.finish("two");
    expect(await store.request(read)).toEqual({ status: "pending" });
    const restarted = open();
    await restarted.resume();
    expect(errors).toEqual([]);
    expect(readdirSync(folder).filter((file) => file.endsWith(".mp3"))).toHaveLength(2);
    const bytes: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const part = await restarted.request({ ...read, offset });
      if (part.status !== "ready") throw new Error(part.status);
      const data = Buffer.from(part.data, "base64");
      bytes.push(data);
      offset += data.length;
      if (!part.more) break;
    }
    expect(offset).toBeLessThan(40000);
    const pcm = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "f32le", "pipe:1"], {
      stdin: Buffer.concat(bytes),
    });
    expect(pcm.exitCode).toBe(0);
    const samples = new Float32Array(
      pcm.stdout.buffer,
      pcm.stdout.byteOffset,
      pcm.stdout.length / 4,
    );
    expect(samples.length).toBeGreaterThanOrEqual(4 * 24000);
    for (const [second, frequencies] of [
      [0, [440, 880]],
      [2, [330, 660]],
    ] as const) {
      const section = samples.slice((second + 0.5) * 24000, (second + 1.5) * 24000);
      for (const hz of frequencies) {
        const component = (wave: (angle: number) => number) =>
          section.reduce((n, x, i) => n + x * wave((2 * Math.PI * hz * i) / 24000), 0) /
          section.length;
        expect(Math.hypot(component(Math.sin), component(Math.cos))).toBeGreaterThan(0.1);
      }
    }
    await restarted.request(remove);
    expect(await store.request(read)).toEqual({ status: "absent" });
    expect(readdirSync(folder)).toEqual([]);
  },
);

test("deletion wins against a late download, and failed content has a distinct state", async () => {
  const delayed = Promise.withResolvers<Uint8Array>();
  const { store, folder } = fixture(async (provider) =>
    provider === "late" ? delayed.promise : new Uint8Array(),
  );
  store.start("phone", "late", 10);
  const pending = store.finish("late");
  await store.request(remove);
  delayed.resolve(new Uint8Array());
  await pending;
  expect(await store.request(read)).toEqual({ status: "absent" });
  expect(readdirSync(folder)).toEqual([]);
  store.start("phone", "bad", 12);
  await store.finish("bad");
  expect(await store.request(read)).toEqual({ status: "failed" });
});

test.skipIf(!Bun.which("ffmpeg"))(
  "restart retries failed downloads while the provider still has them",
  async () => {
    let offline = true;
    const attempts: string[] = [];
    const { store, open } = fixture(async (provider) => {
      attempts.push(provider);
      if (offline) throw new Error("offline");
      return stereo(330, 440);
    });
    store.start("phone", "recent", Date.now());
    store.start("older", "expired", Date.now() - 31 * 86400000);
    await store.finish("recent");
    await store.finish("expired");
    expect(await store.request(read)).toEqual({ status: "failed" });
    offline = false;
    const restarted = open();
    await restarted.resume();
    expect(attempts).toEqual(["recent", "expired", "recent"]);
    expect((await restarted.request(read)).status).toBe("ready");
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "failed parts leave both saved parts playable and marked incomplete",
  async () => {
    const { store, folder } = fixture(async (provider) => {
      if (provider === "lost") throw new Error("offline");
      return stereo(440, 880);
    });
    for (const [index, provider] of ["start", "lost", "end"].entries()) {
      store.start("phone", provider, index);
      await store.finish(provider);
    }
    const first = await store.request(read);
    expect(first).toMatchObject({ status: "ready", incomplete: true, more: true });
    if (first.status !== "ready") throw new Error("missing first part");
    const second = await store.request({
      ...read,
      offset: Buffer.from(first.data, "base64").length,
    });
    expect(second).toMatchObject({ status: "ready", incomplete: true, more: false });
    await store.request(remove);
    expect(readdirSync(folder)).toEqual([]);
  },
);

test("ZDR startup stops pending downloads and allows deletion without contacting the provider", async () => {
  let fetched = false;
  const { store, open } = fixture(async () => {
    fetched = true;
    throw new Error("unexpected fetch");
  });
  store.start("phone", "before-zdr", Date.now());
  const restarted = open();
  await restarted.resume(true);
  expect(fetched).toBe(false);
  expect(await restarted.request(read)).toEqual({ status: "failed" });
  expect(await restarted.request(remove)).toEqual({ status: "absent" });
  await open().resume(false);
  expect(fetched).toBe(false);
});
