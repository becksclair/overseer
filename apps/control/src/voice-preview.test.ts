import { expect, mock, test } from "bun:test";
import { voicePreviewSchema } from "@overseer/protocol";
import { createControlService } from "./service.ts";
import type { GenerateVoicePreview } from "./voice-preview.ts";

const request = { provider: "openai", personaId: "sky", voice: "gleam" };
const tone = () =>
  new Uint8Array(
    Int16Array.from({ length: 24000 }, (_, i) => (i < 12000 ? Math.sin(i / 10) * 8000 : 0)).buffer,
  );

function fixture(generateVoicePreview?: GenerateVoicePreview) {
  const service = createControlService({
    authenticate: (req) => {
      switch (req.headers.get("authorization")) {
        case "desktop":
          return { kind: "admin" };
        case "ipad":
          return { kind: "device", deviceId: "paired" };
        default:
          return false;
      }
    },
    generateVoicePreview,
  });
  const settings = `http://127.0.0.1:${service.port}/v1/settings`;
  return {
    async [Symbol.asyncDispose]() {
      await service.close();
    },
    defaults: () =>
      fetch(settings + "/defaults", { headers: { authorization: "desktop" } }).then((r) =>
        r.json(),
      ),
    preview: (input: unknown, authorization = "desktop") =>
      fetch(settings + "/voice-preview", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
  };
}

test("only authenticated, catalogued previews reach the provider", async () => {
  const generate = mock(async () => tone());
  await using api = fixture(generate);
  expect((await api.preview(request, "unpaired")).status).toBe(401);
  for (const change of [
    { provider: "unknown" },
    { voice: "made-up" },
    { personaId: "base" },
    { personaId: "marta" },
    { personaId: "nobody" },
    { text: "Read this" },
    { voice: "voice_something" },
  ]) {
    expect((await api.preview({ ...request, ...change })).status).toBe(400);
  }
  expect((await api.preview({ ...request, text: "a".repeat(5000) })).status).toBe(413);
  expect(generate).not.toHaveBeenCalled();
});

test("two devices share one MP3 and its waveform without changing voice defaults", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  const generate = mock(() => pending.promise);
  await using api = fixture(generate);
  const before = await api.defaults();
  const desktop = api.preview(request);
  const ipad = api.preview(request, "ipad");
  await Bun.sleep(0);
  pending.resolve(tone());
  const sample = voicePreviewSchema.parse(await (await desktop).json());
  expect(await (await ipad).json()).toEqual(sample);
  expect(sample).toMatchObject({ ...request, seconds: 1 });
  expect(sample.levels[3]).toBeGreaterThan(200);
  expect(sample.levels[300]).toBe(0);
  const mp3 = Buffer.from(sample.audioBase64, "base64");
  expect(mp3.length).toBeLessThan(tone().length / 2);
  expect(mp3.readUInt16BE() & 0xffe0).toBe(0xffe0);
  const phone = { ...request, personaId: "kate-public" };
  expect(await (await api.preview(phone)).json()).toEqual({ ...sample, ...phone });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledWith("gleam", "en", expect.stringContaining("American"));
  expect(await api.defaults()).toEqual(before);
});

test("failed, silent and incomplete requests never poison retries or return upstream errors", async () => {
  let attempts = 0;
  const generate = mock(async () => {
    if (++attempts === 1) throw Error("sensitive provider message");
    if (attempts === 2) return new Uint8Array(48000);
    if (attempts === 3) return new Uint8Array(7);
    return tone();
  });
  await using api = fixture(generate);
  const input = { ...request, personaId: "marta", voice: "senda" };
  for (let i = 0; i < 3; i++) {
    const res = await api.preview(input);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("sensitive");
  }
  expect((await api.preview(input)).status).toBe(200);
  expect(generate).toHaveBeenCalledWith("senda", "es-ES", expect.stringContaining("peninsular"));
  expect(attempts).toBe(4);
});

test("an Italian phone voice has its own sample even though the app has no Italian locale", async () => {
  const generate = mock(async () => tone());
  await using api = fixture(generate);
  const voice = "voice_6b3305bc96b48191b9e3161f76fea45b";
  expect((await api.preview({ ...request, personaId: "renata-public", voice })).status).toBe(200);
  expect(generate).toHaveBeenCalledWith(voice, "it-IT", expect.stringContaining("Toscana"));
});
