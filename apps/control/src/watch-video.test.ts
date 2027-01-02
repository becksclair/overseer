import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PortableMcpAuthRequiredError } from "./portable-mcp-oauth.ts";
import { PortableMcpError } from "./portable-mcp-target.ts";
import { createVideoReader } from "./video-reader.ts";
import { watchVideo } from "./watch-video.ts";

const media = test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"));
const app = { plugin: "post", server: "inbox", tool: "download", argumentsJson: '{"id":"sent"}' };
const call = { toolCallId: "movie" };

async function fixture(seconds: number, sound = false) {
  const root = await mkdtemp(join(tmpdir(), "watch-fixture-"));
  const file = join(root, "film.mp4");
  const generated = Bun.spawnSync([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=black:s=128x96:r=${seconds > 60 ? 1 : 10}:d=${seconds},drawbox=w=128:h=96:color=white:t=fill:enable='gte(t,1.4)'`,
    ...(sound ? ["-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`] : []),
    "-threads",
    "1",
    "-c:v",
    "mpeg4",
    "-metadata",
    "title=Bike collection",
    file,
  ]);
  expect(generated.exitCode).toBe(0);
  const bytes = Buffer.from(await Bun.file(file).bytes());
  const requests: { vision: number; speech: number; audioSeconds: number } = {
    vision: 0,
    speech: 0,
    audioSeconds: 0,
  };
  let offline = false;
  const read = createVideoReader({
    apiKey: "test",
    fetch: async (url, { body }) => {
      if (url.endsWith("/transcriptions")) {
        requests.speech++;
        const form = body as FormData;
        expect(form.get("model")).toBe("gpt-transcribe");
        expect(form.has("language")).toBe(false);
        expect((form.get("file") as Blob).size).toBeGreaterThan(0);
        return Response.json({ text: "Cuesta 37 euros." });
      }
      requests.vision++;
      if (offline) return new Response(null, { status: 503 });
      const { model, input, tools, store } = JSON.parse(String(body));
      expect([model, tools, store]).toEqual(["gpt-6-luna", [], false]);
      expect(input[0].content[1].image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
      return Response.json({ output_text: "1.4 s: white fills the screen." });
    },
    onUsage: (usage) => {
      if (usage.model === "gpt-transcribe")
        requests.audioSeconds += (usage.reportedCostUsd! * 60) / 0.0045;
    },
  });
  const directories: string[] = [];
  const reads: unknown[] = [];
  const binding = watchVideo({
    ledger: join(root, "ledger.sqlite"),
    current: () => true,
    phone: async (_named, path) => writeFile(path, bytes),
    upload: async () => ({
      path: file,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    }),
    pool: {
      listTools: async () => [
        { name: "download", inputSchema: {}, annotations: { readOnlyHint: true } },
      ],
      async callReadOnlyTool(id, tool, input, options) {
        expect([id, tool]).toEqual([{ plugin: "post", server: "inbox" }, "download"]);
        reads.push(input);
        const { account, job_id } = input as Record<string, string>;
        if (account && !job_id)
          return {
            data: { status: "pending", job_id: "download-1", retry_after_seconds: 0.001 },
            text: "",
            durationMs: 0,
            trust: "untrusted",
            isError: false,
          };
        await writeFile(options!.saveFileTo!, bytes);
        return {
          fileSaved: true,
          data: {},
          text: "",
          durationMs: 0,
          trust: "untrusted",
          isError: false,
        };
      },
    },
    read: async (clip) => {
      directories.push(clip.directory);
      return read(clip);
    },
  });
  return {
    file,
    requests,
    reads,
    fail: () => {
      offline = true;
    },
    watch: (args: object) => binding.invoke("watch_video", args, call),
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
      expect(directories.some((path) => existsSync(path))).toBe(false);
    },
  };
}

media(
  "a connected file keeps the cut between samples and the words, reusable across sources",
  async () => {
    await using f = await fixture(4, true);
    expect(await f.watch(app)).toMatchObject({
      kind: "untrusted",
      sourceLabels: [{ kind: "connector", ref: "post" }],
      data: {
        watched: true,
        seconds: 4,
        seen: [{ at: expect.arrayContaining([0, 1.4]) }],
        speech: [{ from: 0, to: 4, text: "Cuesta 37 euros." }],
      },
    });
    for (const file of [f.file, "phone-file:given", "overseer-file:sent"])
      expect(await f.watch({ file })).toMatchObject({ data: { watched: true } });
    expect(
      await f.watch({ ...app, argumentsJson: '{"account":"personal","id":"sent"}' }),
    ).toMatchObject({
      data: { watched: true },
    });
    expect(f.requests.vision).toBe(1);
    expect(f.reads).toEqual([
      { id: "sent" },
      { account: "personal", id: "sent" },
      { account: "personal", job_id: "download-1" },
    ]);
    expect(f.requests.speech).toBe(1);
    expect(f.requests.audioSeconds).toBeCloseTo(4);
    expect(await f.watch({ ...app, from: 1, to: 2 })).toMatchObject({
      data: {
        range: { from: 1, to: 2 },
        seen: [{ at: expect.arrayContaining([1, 1.3, 1.4]) }],
        speech: [{ from: 1, to: 2 }],
      },
    });
    expect(f.requests.vision).toBe(2);
  },
);

media("the silent clip needs no transcriber, and failed sight is not a watch", async () => {
  await using f = await fixture(4);
  expect(await f.watch(app)).toMatchObject({ data: { watched: true, speech: "No audio track" } });
  f.fail();
  expect(await f.watch({ ...app, from: 2, to: 3 })).toMatchObject({
    data: { watched: false, seen: [{ unavailable: true }] },
  });
  expect(f.requests.speech).toBe(0);
});

media(
  "16 minutes is close enough, a longer one first gives its duration and can be watched",
  async () => {
    await using near = await fixture(960);
    expect(await near.watch(app)).toMatchObject({ data: { watched: true, seconds: 960 } });
    await using long = await fixture(1200);
    expect(await long.watch(app)).toMatchObject({
      data: { watched: false, seconds: 1200, title: "Bike collection" },
    });
    expect(long.requests.vision).toBe(0);
    for (const to of [2500, undefined]) {
      expect(await long.watch({ ...app, from: 1197, to })).toMatchObject({
        data: { watched: true, range: { from: 1197, to: 1200 } },
      });
    }
    expect(await long.watch({ ...app, watchLonger: true })).toMatchObject({
      data: { watched: true, seconds: 1200 },
    });
  },
);

test("a broken link or an app that could not deliver the original gives no invented observations", async () => {
  const binding = watchVideo({
    ledger: ":memory:",
    current: () => true,
    upload: async () => undefined,
    phone: async () => undefined,
    read: async () => {
      throw new Error("Unexpected read");
    },
    pool: {
      listTools: async () => [
        { name: "download", inputSchema: {}, annotations: { readOnlyHint: true } },
      ],
      callReadOnlyTool: async (id, _tool, input) => {
        if (id.plugin === "signed-out") throw new PortableMcpAuthRequiredError(id);
        if (!Object.hasOwn(input as object, "id")) throw new PortableMcpError("Missing id");
        return {
          data: { error: "media_too_large" },
          text: "",
          durationMs: 0,
          trust: "untrusted",
          isError: true,
        };
      },
    },
  });
  expect(await binding.invoke("watch_video", { url: "broken" }, call)).toMatchObject({
    data: { watched: false, next: expect.stringContaining("public_web_fetch") },
  });
  expect(await binding.invoke("watch_video", app, call)).toMatchObject({
    data: { watched: false, answer: { error: "media_too_large" } },
  });
  for (const [args, reason] of [
    [{ plugin: "signed-out" }, "The app needs sign-in."],
    [{ argumentsJson: "{}" }, "Missing id"],
    [{ argumentsJson: "{" }, "argumentsJson must contain valid JSON."],
  ] as const) {
    expect(await binding.invoke("watch_video", { ...app, ...args }, call)).toMatchObject({
      data: { watched: false, reason },
    });
  }
});
