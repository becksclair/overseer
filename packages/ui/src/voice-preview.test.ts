import { expect, mock, test } from "bun:test";
import type { VoicePreview, VoicePreviewRequest } from "@overseer/protocol";
import { VoicePreviews } from "./voice-preview.ts";

const request = { provider: "openai", personaId: "sky", voice: "gleam" } as const;
const sample = (input: VoicePreviewRequest): VoicePreview => ({
  ...input,
  seconds: 4.5,
  levels: Array.from({ length: 320 }, (_, i) => i % 256),
  audioBase64: btoa("sample recording"),
});
function store() {
  const saved = new Map<string, VoicePreview>();
  return {
    read: mock(async (id: string) => saved.get(id)),
    write: mock(async (id: string, value: VoicePreview) => {
      saved.set(id, value);
    }),
  };
}

test("looking for saved samples never generates one, and overlapping plays share one request", async () => {
  const db = store();
  const generate = mock(async (input: VoicePreviewRequest) => sample(input));
  const previews = new VoicePreviews(generate, db);
  expect(await previews.restore(request)).toBeUndefined();
  expect(generate).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([previews.load(request), previews.load(request)]);
  expect(a).toBe(b);
  expect(previews.get(request)).toBe(a);
  expect(a.levels).toEqual(sample(request).levels);
  const response = await fetch(a.source);
  expect(response.headers.get("content-type")).toBe("audio/mpeg");
  expect(await response.text()).toBe("sample recording");
  expect(db.write).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledTimes(1);

  const reopened = new VoicePreviews(generate, db);
  const cached = await reopened.restore(request);
  expect((await reopened.load(request)).levels).toEqual(a.levels);
  expect(cached?.seconds).toBe(a.seconds);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(await reopened.restore({ ...request, voice: "other" })).toBeUndefined();
  expect(await reopened.restore({ ...request, personaId: "another" })).toBeUndefined();
});

test("recordings saved before persona delivery and Italian previews are regenerated", async () => {
  const db = store();
  const input = { ...request, personaId: "renata-public", voice: "marin" };
  await db.write(JSON.stringify([1, input.provider, input.personaId, input.voice]), sample(input));
  const generate = mock(async () => sample(input));
  const previews = new VoicePreviews(generate, db);
  expect(await previews.restore(input)).toBeUndefined();
  await previews.load(input);
  expect(generate).toHaveBeenCalledTimes(1);
});

test("bad or mismatched results can be retried and are never saved", async () => {
  const db = store();
  let result: unknown;
  const previews = new VoicePreviews(async () => result, db);
  for (result of [
    { ...sample(request), voice: "marin" },
    { ...sample(request), personaId: "marta" },
    { ...sample(request), audioBase64: "" },
    { ...sample(request), levels: Array(320).fill(0) },
  ]) {
    await expect(previews.load(request)).rejects.toThrow();
    expect(previews.get(request)).toBeUndefined();
  }
  expect(db.write).not.toHaveBeenCalled();
  result = sample(request);
  expect((await previews.load(request)).id).toBe(request.voice);
  expect(db.write).toHaveBeenCalledTimes(1);
});

test("a second window sees a sample saved after it opened the picker", async () => {
  const db = store();
  const generate = mock(async () => sample(request));
  const first = new VoicePreviews(generate, db);
  const second = new VoicePreviews(generate, db);
  expect(await second.restore(request)).toBeUndefined();
  await first.load(request);
  expect((await second.load(request)).levels).toEqual(sample(request).levels);
  expect(generate).toHaveBeenCalledTimes(1);
});

async function fail(): Promise<never> {
  throw Error("Storage unavailable");
}

test("unavailable device storage still permits local replay for this window", async () => {
  const generate = mock(async () => sample(request));
  const previews = new VoicePreviews(generate, { read: fail, write: fail });
  const a = await previews.load(request);
  expect(await previews.load(request)).toBe(a);
  expect(generate).toHaveBeenCalledTimes(1);
});
