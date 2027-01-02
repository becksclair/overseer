import { expect, test, onTestFinished } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PNG } from "pngjs";
import { toolService } from "./control-service-fixture.ts";
import { picturePath, pictureFile } from "./picture-files.ts";
import { decodesHeic, HEIC_PHOTO, phonePhoto, sharp } from "./photo-fixture.ts";
import { compareFaces, paddedFace, ownerNumber } from "./picture-faces.ts";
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
  test(provider + " guides edits on an intact crop with two references", async () => {
    const path = join(directory(), "out.png");
    const result = await makePicture(
      {
        ...request,
        background: undefined,
        path,
        models: [],
        source: fixture,
        references: [fixture, fixture],
        mask,
      },
      async (url, init) => {
        let bytes: Buffer;
        if (google) {
          const { input, response_format } = JSON.parse(String(init.body));
          expect(response_format.background).toBe("opaque");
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
          expect(body.has("mask")).toBe(false);
          expect(body.get("background")).toBe("opaque");
          const original = Buffer.from(await (body.get("image[]") as File).arrayBuffer());
          expect(PNG.sync.read(original).data.equals(PNG.sync.read(fixture).data)).toBe(true);
          expect(body.get("prompt")).toContain("outline");
          bytes = Buffer.from(await (body.get("markup") as File).arrayBuffer());
        }
        const { data, width } = PNG.sync.read(bytes);
        expect(width).toBe(google ? 512 : 64);
        expect(data[google ? 0 : 3]).toBe(0);
        if (!google) expect(data[4 * (width * 32 + 15) + 3]).toBeGreaterThan(0);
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
  for (let i = 120; i < 180; i++)
    for (let x = 150; x < 250; x++) small.data.fill(220, (400 * i + x) * 4, (400 * i + x) * 4 + 3);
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
  expect(ownerNumber(faces, [0, 1])).toBe(2);
  expect(ownerNumber(faces, [1, 1])).toBeNull();
  expect(ownerNumber(faces, [-1, 0])).toBeNull();
  const intentional = { ...first, vector: new Float32Array([0.84, Math.sqrt(1 - 0.84 ** 2)]) };
  expect(compareFaces(faces, { vectors: [intentional, second], faint: 0 }).warning).toBeUndefined();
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
    retouchStyle: "Warm daylight",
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
  expect(
    await bound.invoke("picture_settings", { guide: "retouch" }, { toolCallId: "style" }),
  ).toMatchObject({
    data: { settings: { retouchStyle: "Warm daylight" } },
  });
  const changed = await bound.invoke(
    "picture_settings",
    { defaults: { create: "google", retouchStyle: "Cooler shadows" }, guide: "retouch" },
    { toolCallId: "save" },
  );
  expect(changed).toMatchObject({ data: { settings: { create: "google", quality: "max" } } });
  expect(await (await fetch(url)).json()).toMatchObject({
    create: "google",
    edit: "google",
    google: true,
    retouchStyle: "Cooler shadows",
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
  const completions: unknown[] = [];
  const allRunning = Promise.withResolvers<void>();
  let running = 0;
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
    completed: (report) => completions.push(report),
    run: async (input) => {
      if (++running === 3) allRunning.resolve();
      await allRunning.promise;
      if (
        !!input.size ||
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
  expect(running).toBe(3);
  expect(completions).toHaveLength(1);
  expect(completions[0]).toMatchObject({ results: finished });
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

test("a portrait edit keeps its shape and reports lost resolution even on automatic size", async () => {
  const path = join(directory(), "out.png");
  const source = png(720, 1280);
  let asked = "";
  const result = await makePicture(
    {
      path,
      provider: "openai",
      prompt: "Warm light",
      key: "test",
      source,
      references: [],
      models: [],
    },
    async (_, options) => {
      expect((options.body as FormData).get("background")).toBe("opaque");
      asked = String((options.body as FormData).get("size"));
      return answer("openai", png(288, 512));
    },
  );
  const [w, h] = asked.split("x").map(Number);
  expect(w! / h!).toBeCloseTo(9 / 16, 2);
  expect(result.notes.join(" ")).toContain("720×1280");
  expect(result.notes.join(" ")).not.toContain("No faces");
});

test("a small region gets the full render with context and returns in the same place", async () => {
  const path = join(directory(), "out.png");
  const source = png(900, 1200);
  const result = await makePicture(
    {
      path,
      provider: "openai",
      prompt: "Repair",
      key: "test",
      source,
      references: [],
      models: [],
      mask: { left: 0.4, top: 0.3, width: 0.08, height: 0.06 },
    },
    async (_, options) => {
      const fields = options.body as FormData;
      const image = PNG.sync.read(Buffer.from(await (fields.get("image[]") as File).arrayBuffer()));
      expect(image.width).toBeGreaterThan(72);
      expect(image.width).toBeLessThan(400);
      expect(image.height).toBe(image.width);
      expect(fields.get("size")).toBe("2880x2880");
      const patch = PNG.sync.read(png(image.width, image.height));
      for (let i = 0; i < patch.width * patch.height; i++)
        if (i % patch.width > patch.width * 0.43 && i % patch.width < patch.width * 0.57)
          patch.data[4 * i] = 226;
      return answer("openai", PNG.sync.write(patch));
    },
  );
  expect(result).toMatchObject({ width: 900, height: 1200 });
  const { data } = PNG.sync.read(Buffer.from(await Bun.file(path).bytes()));
  expect(data[4 * (900 * 396 + 396)]).toBeGreaterThan(190);
  expect(data[4 * (900 * 350 + 396)]).toBe(60);
});

test("Google inputs of awkward phone dimensions fit the whole-patch budget", async () => {
  const input = png(3000, 2240);
  const path = join(directory(), "out.png");
  await makePicture(
    {
      path,
      provider: "google",
      prompt: "Retouch",
      key: "test",
      source: input,
      references: [input],
      models: [],
    },
    async (_, options) => {
      const { input: images, response_format } = JSON.parse(String(options.body));
      for (const entry of images.slice(0, 2)) {
        const { width, height } = await new Bun.Image(Buffer.from(entry.data, "base64")).metadata();
        expect(Math.ceil(width / 32) * Math.ceil(height / 32)).toBeLessThanOrEqual(4096);
      }
      expect(response_format.aspect_ratio).toBe("4:3");
      return answer("google", png(640, 480));
    },
  );
});

test.skipIf(!sharp)(
  "fresh camera JPEG keeps its name, colour and EXIF, opens in a tool and saves as a JPEG",
  async () => {
    const root = directory();

    const source = await phonePhoto(120, 200);
    const path = join(root, "IMG_0021.jpg");
    await Bun.write(path, source);
    await using control = toolService(
      { pictureSettings: new PictureSettingsStore(root, "fixture") },
      "Lighten",
    );
    const { messages } = await control.connect("retouch", "desktop");
    const tool = control.offered("retouch");
    const start = (await tool.invoke(
      "edit_pictures",
      { files: [path], adjustments: { exposure: 0.1 } },
      { toolCallId: "save" },
    )) as { data: { job: string } };
    const event = await until(() => messages.find((m) => m.event?.type === "TaskDisplay")?.event);
    const { id, title, mime } = event.payload.assets[0];
    expect(mime).toBe("image/jpeg");
    expect(title).toContain("IMG_0021");
    const pic = await control.service.attachments.submitted("retouch", id);
    expect(pic?.filename).toBe(title);
    const about = await sharp!(pic!.bytes).metadata();
    expect(about).toMatchObject({ width: 120, height: 200, format: "jpeg", orientation: 1 });
    expect(about.exif?.includes(Buffer.from("N\0"))).toBe(true);
    expect(pic!.bytes.includes(Buffer.from("ICC_PROFILE"))).toBe(true);
    const result = (await tool.invoke(
      "picture_settings",
      { job: start.data.job, open: [1] },
      { toolCallId: "view" },
    )) as { data: { images: [{ data: string }] } };
    expect(result.data.images[0].data.length).toBeGreaterThan(32);
    const response = await fetch(
      "http://127.0.0.1:" + control.service.port + "/v1/sessions/retouch/assets/" + id,
    );
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await response.arrayBuffer()).equals(pic!.bytes)).toBe(true);
  },
);

test("selected faces are rendered separately, one full-size copy comes back", async () => {
  const path = join(directory(), "portrait.png");
  const source = png(480, 360);
  const patches: number[] = [];
  const result = await makePicture(
    {
      path,
      provider: "openai",
      prompt: "Retouch",
      key: "test",
      source,
      references: [],
      models: [],
      mask: { faces: [1, 3] },
    },
    async (_, options) => {
      const fields = options.body as FormData;
      const image = PNG.sync.read(Buffer.from(await (fields.get("image[]") as File).arrayBuffer()));
      patches.push(image.width);
      return answer("openai", PNG.sync.write(image));
    },
    async () => {
      return [
        { left: 0.12, top: 0.1, width: 0.1, height: 0.1 },
        { left: 0.5, top: 0.1, width: 0.1, height: 0.1 },
        { left: 0.8, top: 0.15, width: 0.05, height: 0.1 },
      ];
    },
  );
  expect(patches).toEqual([96, 72]);
  expect(result).toMatchObject({ width: 480, height: 360 });
});

test.skipIf(!decodesHeic)(
  "a HEIC edit shares JPEG, and saves the verified HEIC to the gallery when available",
  async () => {
    const root = directory();
    await using control = toolService({ attachmentRoot: root }, "Save");
    await control.connect("photo", "desktop");
    const id = "picture-" + crypto.randomUUID() + "-1";
    const path = picturePath(root, "photo", id)!;
    const result = await makePicture({
      path,
      provider: "openai",
      prompt: "",
      key: "",
      models: [],
      references: [],
      source: HEIC_PHOTO,
      sourceName: "phone.heic",
      adjustments: { exposure: 0.1 },
    });
    const share = await control.service.attachments.submitted("photo", id, true);
    expect(share?.filename).toBe("phone (edited).jpg");
    expect(share?.mime).toBe("image/jpeg");
    const gallery = await pictureFile(root, "photo", id, true);
    const fallback = result.notes.some((note) => note.includes("HEIC"));
    expect(gallery?.mime).toBe(fallback ? "image/jpeg" : "image/heic");
    expect(gallery?.filename).toBe(fallback ? "phone (edited).jpg" : "phone (edited).heic");
    const url = "http://127.0.0.1:" + control.service.port + "/v1/sessions/photo/assets/" + id;
    const opened = await fetch(url, { headers: { "X-Overseer-Display": "gallery" } });
    expect(opened.headers.get("content-type")).toBe(gallery!.mime);
    expect(Buffer.from(await opened.arrayBuffer()).equals(gallery!.bytes)).toBe(true);
    expect(Buffer.from(await (await fetch(url)).arrayBuffer()).equals(share!.bytes)).toBe(true);
  },
);

test("a provider returning a wide frame for a square patch does not squash the subject", async () => {
  const source = png(100, 100, 60);
  const request = await maskedInput(source, { left: 0, top: 0, width: 1, height: 1 }, false);
  const edited = PNG.sync.read(png(200, 100, 60));
  for (let row = 0; row < 100; row++)
    edited.data.fill(255, 4 * (200 * row + 70), 4 * (200 * row + 130));
  const result = PNG.sync.read(await blend(source, PNG.sync.write(edited), request.region));
  expect(result.data[4 * (100 * 50 + 25)]).toBe(255);
  expect(result.data[4 * (100 * 50 + 15)]).toBe(60);
});

test.skipIf(!sharp)("a batch restores the metadata of each original separately", async () => {
  const root = directory();
  await using control = toolService(
    { pictureSettings: new PictureSettingsStore(root, "fixture") },
    "Lighten",
  );
  const { messages } = await control.connect("batch-photos", "desktop");
  const originals = await Promise.all(
    ["Alice", "Bruno"].map(async (name) => {
      const path = join(root, name + ".jpg");
      const camera = await phonePhoto(120, 200);
      const tag = Buffer.from("Photoshop 3.0\0" + name);
      const part = Buffer.concat([Buffer.from([255, 237, 0, tag.length + 2]), tag]);
      await Bun.write(path, Buffer.concat([camera.subarray(0, 2), part, camera.subarray(2)]));
      return path;
    }),
  );
  await control
    .offered("batch-photos")
    .invoke(
      "edit_pictures",
      { files: originals, adjustments: { exposure: 0.1 } },
      { toolCallId: "batch" },
    );
  const events = await until(() => {
    const displays = messages.filter((m) => m.event?.type === "TaskDisplay");
    if (displays.length === 2) return displays;
  });
  const saved = [];
  for (const message of events) {
    const asset = message.event.payload.assets[0];
    const photo = await control.service.attachments.submitted("batch-photos", asset.id);
    const camera = asset.title.split(" ")[0];
    expect(photo!.bytes.includes(Buffer.from("Photoshop 3.0\0" + camera))).toBe(true);
    saved.push(camera);
  }
  expect(saved.toSorted()).toEqual(["Alice", "Bruno"]);
});

test("large phone originals wait for each other while a regular photo can run", async () => {
  const root = directory();
  const huge = Buffer.from(HEIC_PHOTO);
  const at = huge.indexOf("ispe");
  expect(at).toBeGreaterThan(0);
  huge.writeUInt32BE(8160, at + 8);
  huge.writeUInt32BE(6120, at + 12);
  const small = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let big = 0,
    peak = 0,
    total = 0;
  const studio = new PictureStudio({
    store: new PictureSettingsStore(root, ""),
    ledger: join(root, "ledger"),
    models: [],
    attachments: {
      root,
      submitted: async (_, id) => ({
        filename: id,
        mime: "image/heic",
        bytes: id === "regular" ? HEIC_PHOTO : huge,
      }),
    },
    publish: () => {},
    current: () => true,
    completed: () => done.resolve(),
    run: async ({ sourceName }) => {
      if (sourceName === "regular") small.resolve();
      else {
        peak = Math.max(peak, ++big);
        await small.promise;
        big--;
      }
      total++;
      return { width: 64, height: 96, notes: [] };
    },
  });
  await studio.invoke({ sessionId: "batch", generation: 1, taskId: "one" }, "edit_pictures", {
    files: ["overseer-file:huge-one", "overseer-file:huge-two", "overseer-file:regular"],
    adjustments: { denoise: 0.1 },
  });
  await done.promise;
  expect(total).toBe(3);
  expect(peak).toBe(1);
});

test.skipIf(!decodesHeic)(
  "a HEIC gain map lost by the system decoder is reported exactly once",
  async () => {
    const tag = Buffer.from("\0\0\0\0urn:com:apple:photo:2020:aux:hdrgainmap\0");
    const header = Buffer.alloc(8);
    header.writeUInt32BE(tag.length + 8);
    header.write("auxC", 4);
    const source = Buffer.concat([HEIC_PHOTO, header, tag]);
    const result = await makePicture({
      path: join(directory(), "hdr.png"),
      provider: "openai",
      prompt: "",
      key: "",
      models: [],
      references: [],
      source,
      sourceName: "phone.heic",
      adjustments: { exposure: 0.1 },
    });
    expect(result.notes.filter((note) => note.includes("gain map"))).toHaveLength(1);
  },
);

test("face masks reach past the jaw, stop at photo edges and share the gap between nearby faces", () => {
  const face = { xMin: 0.25, xMax: 0.5, yMin: 0.25, yMax: 0.75 };
  const alone = paddedFace(face, [face]);
  expect(alone).toEqual({ left: 0.1875, top: 0.125, width: 0.375, height: 0.75 });
  const neighbor = { xMin: 0.54, xMax: 0.98, yMin: 0.03, yMax: 0.7 };
  const both = [face, neighbor];
  const left = paddedFace(face, both),
    right = paddedFace(neighbor, both);
  expect(left.left + left.width).toBeCloseTo(0.52);
  expect(right.left).toBeCloseTo(0.52);
  expect(right.top).toBe(0);
  expect(right.left + right.width).toBeCloseTo(1);
});

test("an OpenAI transparent hole fails only that batch item and never reaches chat or disk", async () => {
  const root = directory();
  const source = join(root, "photo.png");
  await Bun.write(source, fixture);
  const hole = PNG.sync.read(fixture);
  for (let y = 22; y < 42; y++)
    for (let x = 22; x < 42; x++) hole.data[4 * (64 * y + x) + 3] = x % 5;
  const assets: string[] = [];
  const studio = new PictureStudio({
    store: new PictureSettingsStore(root, "fixture"),
    ledger: join(root, "ledger"),
    models: [],
    attachments: { root, submitted: async () => undefined },
    current: () => true,
    publish: (_, __, asset) => {
      if (asset) assets.push(asset.id);
    },
    run: (input) =>
      makePicture(input, async () =>
        answer("openai", input.path.endsWith("-1.png") ? PNG.sync.write(hole) : fixture),
      ),
  });
  const scope = { sessionId: "alpha", generation: 1, taskId: "one" };
  const started = await studio.invoke(scope, "edit_pictures", {
    files: [source, source],
    mask,
    prompt: "Repair",
  });
  if (!("job" in started)) throw new Error("Missing job");
  const results = await until(async () => {
    const state = await studio.invoke(scope, "picture_settings", { job: started.job });
    return "results" in state && !state.running && state.results;
  });
  expect(results[0]).toMatchObject({ error: expect.stringContaining("transparent") });
  const prefix = "picture-" + started.job + "-";
  expect(assets).toEqual([prefix + "2"]);
  expect(await Bun.file(picturePath(root, "alpha", prefix + "1")!).exists()).toBe(false);
  expect(Buffer.from(await Bun.file(source).bytes()).equals(fixture)).toBe(true);
});

test("a uniform patch that erases a detected face fails before saving", async () => {
  const path = join(directory(), "erased.png");
  const face = PNG.sync.read(fixture);
  for (let y = 28; y < 36; y++) for (let x = 28; x < 36; x++) face.data[(64 * y + x) * 4] = 180;
  const source = PNG.sync.write(face);
  await expect(
    makePicture(
      {
        path,
        provider: "openai",
        key: "test",
        models: [],
        references: [],
        prompt: "Retouch",
        source,
        mask: { faces: "all" },
      },
      async () => answer("openai", fixture),
      async (bytes) => (PNG.sync.read(bytes).data[4 * (64 * 32 + 32)]! > 100 ? [mask] : []),
    ),
  ).rejects.toThrow("face");
  expect(await Bun.file(path).exists()).toBe(false);
});

test("a dark grainy wall matches along every side while the retouched centre stays lighter", async () => {
  const size = 600;
  const wall = PNG.sync.read(png(size, size));
  const redraw = PNG.sync.read(png(size, size));
  const inside = (x: number, y: number) => (x - size / 2) ** 2 + (y - size / 2) ** 2 < 64 ** 2;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const grain = ((x * 17 + y * 23 + x * y) % 11) - 5;
      const value = 40 + Math.floor(x / 20) + Math.floor(y / 30) + grain;
      for (let k = 0; k < 3; k++) {
        const p = 4 * (y * size + x) + k;
        wall.data[p] = value;
        const tint = Math.round((k === 0 ? y - 300 : x - 300) / (k === 1 ? 17 : 9));
        redraw.data[p] = value + tint + (inside(x, y) ? 25 : 0);
      }
    }
  const source = PNG.sync.write(wall);
  const { region } = await maskedInput(source, mask, false);
  const result = PNG.sync.read(await blend(source, PNG.sync.write(redraw), region));
  let worst = 0;
  let error = 0;
  for (let y = 150; y < 450; y++)
    for (let x = 150; x < 450; x++) {
      for (let k = 0; k < 3; k++) {
        const p = 4 * (y * size + x) + k;
        const residual = Math.abs(result.data[p]! - wall.data[p]! - (inside(x, y) ? 25 : 0));
        worst = Math.max(worst, residual);
        error += residual;
      }
    }
  expect(worst).toBeLessThanOrEqual(2);
  expect(error / (300 * 300 * 3)).toBeLessThan(0.5);
});

for (const provider of ["google", "openai"] as const) {
  test(
    provider + " regional edits exclude every pixel inside a neighbour's overlapping box",
    async () => {
      const path = join(directory(), "copy.png");
      const boxes = [
        { xMin: 0.1, xMax: 0.55, yMin: 0.2, yMax: 0.8 },
        { xMin: 0.4, xMax: 0.85, yMin: 0.2, yMax: 0.8 },
      ];
      const regions = boxes.map((box) => Object.assign(paddedFace(box, boxes), { box }));
      const source = png(200, 200);
      const patch = PNG.sync.read(source);
      for (let y = 60; y < 140; y++)
        for (let x = 45; x < 140; x++) patch.data[4 * (y * 200 + x)] = 200;
      await makePicture(
        {
          path,
          provider,
          prompt: "Retouch",
          key: "test",
          source,
          references: [],
          mask: { faces: [1] },
          models: [],
          local_mask_only: provider === "google",
        },
        async (_, request) => {
          if (provider === "google")
            expect(
              JSON.parse(String(request.body)).input.map((v: { type: string }) => v.type),
            ).toEqual(["image", "text"]);
          else expect((request.body as FormData).has("markup")).toBe(true);
          return answer(provider, PNG.sync.write(patch));
        },
        async () => regions,
      );
      const result = PNG.sync.read(Buffer.from(await Bun.file(path).bytes()));
      expect(result.data[4 * (100 * 200 + 60)]).toBeGreaterThan(140);
      let changed = 0;
      for (let y = 40; y < 160; y++)
        for (let x = 80; x < 170; x++) if (result.data[4 * (y * 200 + x)] !== 60) changed++;
      expect(changed).toBe(0);
    },
  );
}
