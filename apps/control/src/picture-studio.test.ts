import { expect, test, onTestFinished } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PNG } from "pngjs";
import { toolService } from "./control-service-fixture.ts";
import { picturePath } from "./picture-files.ts";
import { compareFaces } from "./picture-faces.ts";
import { blend, correct, maskedInput, upright } from "./picture-pixels.ts";
import { pictureModels, renderPicture, undersized, type Render } from "./picture-provider.ts";
import { makePicture } from "./picture-render.ts";
import { PictureSettingsStore } from "./picture-settings.ts";
import { PictureStudio } from "./picture-studio.ts";
import { bundledPortablePluginRoots, discoverPortablePluginPackages } from "./portable-plugins.ts";

function directory() {
  const root = mkdtempSync(join(tmpdir(), "pictures-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function png(width = 64, height = 64, value = 60) {
  const image = new PNG({ width, height });
  image.data.fill(value);
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  return PNG.sync.write(image);
}

const fixture = png();
const mask = { left: 0.25, top: 0.25, width: 0.5, height: 0.5 };
function answer(provider: string, bytes: Buffer) {
  const data = bytes.toString("base64");
  return Response.json(
    provider === "google"
      ? { steps: [{ type: "model_output", content: [{ type: "image", data }] }] }
      : { data: [{ b64_json: data }] },
  );
}

for (const provider of ["openai", "google"] as const) {
  const google = provider === "google";
  const request: Render = {
    provider,
    key: "fixture-key",
    prompt: "A poster",
    quality: "max",
    images: [],
    size: google ? "8K" : "3840x2160",
    background: "transparent",
    aspect_ratio: "16:9",
  };
  const signal = new AbortController().signal;
  test(
    provider + " creates a transparent poster at maximum settings and accepts an exact new model",
    async () => {
      for (const model of [undefined, "future"]) {
        const returned = await renderPicture({ ...request, model }, signal, async (url, init) => {
          expect(url).toEndWith(google ? "/v1beta/interactions" : "/v1/images/generations");
          const body = JSON.parse(String(init.body));
          expect(body.model).toBe(model ?? pictureModels[provider]);
          if (google) {
            expect(body.response_format).toMatchObject({
              image_size: "8K",
              aspect_ratio: "16:9",
              background: "transparent",
            });
            expect(body.generation_config.thinking_level).toBe("high");
          } else
            expect(body).toMatchObject({
              size: "3840x2160",
              background: "transparent",
              quality: "max",
            });
          return answer(provider, fixture);
        });
        expect(returned.equals(fixture)).toBe(true);
      }
    },
  );
  test(provider + " edits with two references and the provider's mask polarity", async () => {
    const path = join(directory(), "out.png");
    const result = await makePicture(
      { ...request, path, models: [], source: fixture, references: [fixture, fixture], mask },
      async (url, init) => {
        let bytes: Buffer;
        if (google) {
          const { input } = JSON.parse(String(init.body));
          expect(input.map((item: { type: string }) => item.type)).toEqual([
            "image",
            "image",
            "image",
            "image",
            "text",
          ]);
          expect(input[0].annotations[0].reference_type).toBe("base_image");
          expect(input[1].annotations[0].reference_type).toBe("mask");
          bytes = Buffer.from(input[1].data, "base64");
        } else {
          expect(url).toEndWith("/v1/images/edits");
          const body = init.body as FormData;
          expect(body.getAll("image[]")).toHaveLength(3);
          bytes = Buffer.from(await (body.get("mask") as File).arrayBuffer());
        }
        const { data, width } = PNG.sync.read(bytes);
        expect(width).toBe(google ? 512 : 64);
        expect(data[google ? 0 : 3]).toBe(google ? 0 : 255);
        expect(data[4 * ((width * width) / 2 + width / 2) + (google ? 0 : 3)]).toBe(
          google ? 255 : 0,
        );
        return answer(provider, fixture);
      },
    );
    expect(result.notes.join(" ")).toContain("smaller than requested");
  });
  test(
    provider + " reports refusals, rate limits and a lost answer without resubmitting",
    async () => {
      await expect(
        renderPicture(request, signal, async () =>
          google
            ? Response.json({
                steps: [
                  { type: "model_output", content: [{ type: "text", text: "Declined here" }] },
                ],
              })
            : Response.json({ error: { message: "Declined here" } }, { status: 400 }),
        ),
      ).rejects.toThrow("Declined here");
      await expect(
        renderPicture(request, signal, async () =>
          Response.json({ error: { message: "Please wait" } }, { status: 429 }),
        ),
      ).rejects.toThrow("429");
      using clock = stoppedClock();
      const pending = expect(
        renderPicture(
          request,
          signal,
          async (_url, init) =>
            new Promise((_, reject) =>
              init.signal!.addEventListener("abort", () => reject(new Error("timeout"))),
            ),
        ),
      ).rejects.toThrow("timed out");
      await clock.skip(600_000);
      await pending;
    },
  );
}

test("a full-size blend preserves every outside pixel and matches the colour shift near the edge", async () => {
  const width = 4000,
    height = 3000;
  const source = png(width, height);
  const { region, base } = await maskedInput(source, mask, true);
  expect((await new Bun.Image(base).metadata()).width).toBeLessThan(width);
  const small = PNG.sync.read(png(400, 300, 90));
  for (let i = 120; i < 180; i++) small.data.fill(220, (400 * i + 150) * 4, (400 * i + 250) * 4);
  const result = PNG.sync.read(await blend(source, PNG.sync.write(small), region));
  expect([result.width, result.height]).toEqual([width, height]);
  let different = 0;
  for (let i = 0; i < width * height; i++)
    if (
      !region.data[4 * i] &&
      (result.data[4 * i] !== 60 ||
        result.data[4 * i + 1] !== 60 ||
        result.data[4 * i + 2] !== 60 ||
        result.data[4 * i + 3] !== 255)
    )
      different++;
  expect(different).toBe(0);
  expect(result.data[4 * (1500 * width + 1003)]).toBe(60);
  expect(result.data[4 * (1500 * width + 2000)]).toBe(190);
});

test("local adjustments and one-to-one face checks retain each person separately", () => {
  const edited = PNG.sync.read(
    correct(fixture, { crop: mask, exposure: 1, balance: [1, 1, 1.1], denoise: 0.6 }),
  );
  expect(edited.width).toBe(32);
  expect(edited.data[0]).toBeGreaterThan(60);
  expect(edited.data[2]).toBeGreaterThan(edited.data[0]!);
  const first = { x: 0.25, y: 0.5, vector: new Float32Array([1, 0]) },
    second = { ...first, x: 0.75, vector: new Float32Array([0, 1]) };
  const faces = { vectors: [first, second], faint: 0 };
  expect(compareFaces(faces, { ...faces, vectors: [second, first] }).warning).toBeUndefined();
  expect(compareFaces(faces, { ...faces, vectors: [first] }).warning).toContain("face");
  expect(
    compareFaces(faces, { ...faces, vectors: [first, { ...first, x: 0.75 }] }).warning,
  ).toContain("face");
});

test("the bundled guides, settings API and chat defaults agree, with credentials never returned", async () => {
  const root = directory(),
    store = new PictureSettingsStore(root, "shared-fixture");
  const { plugins } = await discoverPortablePluginPackages(bundledPortablePluginRoots(), {
    session: { sessionChannel: "standard" },
  });
  expect(
    plugins
      .find((p) => p.name === "picture-studio")
      ?.components.skills.map((s) => s.name)
      .toSorted(),
  ).toEqual(["batches", "create", "models", "retouch"]);
  await using control = toolService(
    { pictureSettings: store, attachmentRoot: join(root, "attachments") },
    "Edit our photos",
  );
  await control.connect("pictures", "android");
  const url = "http://127.0.0.1:" + control.service.port + "/v1/settings/pictures";
  const put = (body: object) =>
    fetch(url, { method: "PUT", body: JSON.stringify(body), headers: { "x-fixture-device": "1" } });
  const response = await put({
    revision: 0,
    edit: "google",
    quality: "max",
    googleSize: "8K",
    googleKey: "test-fixture",
  });
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain("test-fixture");
  expect(statSync(join(root, "pictures.json")).mode & 0o777).toBe(0o600);
  expect((await put({ revision: 0, edit: "openai" })).status).toBe(409);
  expect(await store.resolve("edit")).toMatchObject({ provider: "google", size: "8K" });
  expect(await store.resolve("edit", "openai")).toMatchObject({
    provider: "openai",
    key: "shared-fixture",
  });
  const bound = control.offered("pictures");
  expect(bound.tools.map((t) => t.name)).toContain("edit_pictures");
  const changed = await bound.invoke(
    "picture_settings",
    { defaults: { create: "google" }, guide: "retouch" },
    { toolCallId: "save" },
  );
  expect(changed).toMatchObject({ data: { settings: { create: "google", quality: "max" } } });
  expect(await (await fetch(url)).json()).toMatchObject({
    create: "google",
    edit: "google",
    google: true,
    googleSize: "8K",
  });
});

test("the real worker returns a local correction in chat that can be downloaded or edited again", async () => {
  const root = directory();
  await using control = toolService(
    { pictureSettings: new PictureSettingsStore(root, "fixture") },
    "Brighten the photo",
  );
  const { messages } = await control.connect("real", "desktop");
  const local = join(root, "photo.png");
  await Bun.write(local, fixture);
  const tool = control.offered("real");
  const start = await tool.invoke(
    "edit_pictures",
    { files: [local], adjustments: { exposure: 1 } },
    { toolCallId: "edit" },
  );
  expect(start).toMatchObject({ kind: "untrusted" });
  const event = await until(() => messages.find((m) => m.event?.type === "TaskDisplay")?.event);
  const id = event.payload.assets[0].id;
  const opened = await fetch(
    "http://127.0.0.1:" + control.service.port + "/v1/sessions/real/assets/" + id,
  );
  expect(opened.status).toBe(200);
  const bytes = Buffer.from(await opened.arrayBuffer());
  expect(PNG.sync.read(bytes).data[0]).toBeGreaterThan(60);
  expect((await control.service.attachments.submitted("real", id))?.bytes.equals(bytes)).toBe(true);
  expect(Buffer.from(await Bun.file(local).bytes()).equals(fixture)).toBe(true);
});

test("a batch reads all four sources and a single-use reference once, retaining successes across a failed item", async () => {
  const root = directory(),
    store = new PictureSettingsStore(root, "shared");
  await store.change({ revision: 0, edit: "google", googleKey: "fixture" });
  const local = join(root, "file.png");
  await Bun.write(local, fixture);
  let downloads = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      downloads++;
      return new Response(new Uint8Array(fixture));
    },
  });
  const scope = { sessionId: "batch", generation: 1, taskId: "one" };
  const progress: string[] = [];
  const studio = new PictureStudio({
    store,
    ledger: join(root, "ledger"),
    current: () => true,
    models: [],
    attachments: {
      root,
      submitted: async (_, id) =>
        id === "photo"
          ? { filename: "a.png", mime: "image/png", bytes: Buffer.from(fixture) }
          : undefined,
    },
    phone: {
      saveForWatch: async (_, path) => {
        await Bun.write(path, fixture);
      },
    },
    publish: (_, text) => progress.push(text),
    run: async (input) => {
      if (
        !input.source?.equals(fixture) ||
        input.provider !== "openai" ||
        !input.references[0]?.equals(fixture)
      )
        throw new Error("Wrong input");
      return { width: 64, height: 64, notes: [] };
    },
  });
  const result = await studio.invoke(scope, "edit_pictures", {
    files: ["overseer-file:photo", "overseer-file:missing", "phone-file:f", local],
    references: [server.url.href],
    prompt: "Same light",
    provider: "openai",
  });
  if (!("job" in result)) throw new Error("No job");
  const finished = await until(async () => {
    const status = await studio.invoke(scope, "picture_settings", { job: result.job });
    return "results" in status && !status.running && status.results;
  });
  expect(finished.map((item) => "file" in item)).toEqual([true, false, true, true]);
  expect(downloads).toBe(1);
  expect(progress).toHaveLength(4);
  expect(picturePath(root, "batch", "../bad")).toBeUndefined();
});

test("restart recovers a completed variant without replaying a paid request, then finishes the next", async () => {
  const root = directory(),
    store = new PictureSettingsStore(root, "shared");
  const scope = { sessionId: "batch", generation: 1, taskId: "one" };
  const first = Promise.withResolvers<void>();
  let calls = 0;
  const options = {
    store,
    ledger: join(root, "ledger"),
    current: () => true,
    models: [],
    attachments: { root, submitted: async () => undefined },
    publish: () => {},
  };
  const initial = new PictureStudio({
    ...options,
    run: async ({ path }, signal) => {
      calls++;
      await Bun.write(path, fixture, { createPath: true });
      first.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("Shutdown"))),
      );
    },
  });
  const result = await initial.invoke(scope, "create_picture", {
    prompt: "Two variants",
    variants: 2,
  });
  if (!("job" in result)) throw new Error("No job");
  await first.promise;
  initial.close();
  const next = new PictureStudio({
    ...options,
    run: async () => {
      calls++;
      return { width: 64, height: 64, notes: [] };
    },
  });
  await next.resume();
  const results = await until(async () => {
    const status = await next.invoke(scope, "picture_settings", { job: result.job });
    return "results" in status && !status.running && status.results;
  });
  expect(calls).toBe(2);
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({
    width: 64,
    notes: ["Recovered after restart. Checks incomplete."],
  });
});

test("an undersized response is visible even within a resolution class", () => {
  expect(undersized(10880, 6120, "8K", "google", "16:9")).toBe(false);
  expect(undersized(10879, 6120, "8K", "google", "16:9")).toBe(true);
  expect(undersized(5248, 12244, "8K", "google")).toBe(false);
  expect(undersized(8191, 8192, "8K", "google")).toBe(true);
  expect(undersized(3840, 2159, "3840x2160", "openai")).toBe(true);
});

test("mask dimensions follow camera orientation and alpha holes survive conversion", async () => {
  const jpeg = await new Bun.Image(png(120, 60)).jpeg().buffer();
  // EXIF orientation 6, clockwise quarter turn.
  const oriented = Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex"),
    jpeg.subarray(2),
  ]);
  const source = await upright(oriented);
  expect(await new Bun.Image(source).metadata()).toMatchObject({ width: 60, height: 120 });
  const region = PNG.sync.read(png(60, 120, 255));
  region.data[3] = 0;
  const converted = await maskedInput(source, PNG.sync.write(region), false);
  expect(converted.region.data[0]).toBe(255);
  expect(converted.region.data[4]).toBe(0);
});
