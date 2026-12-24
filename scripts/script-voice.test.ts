import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAloud } from "./script-voice.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function reader(options: Partial<Parameters<typeof readAloud>[1]> = {}, status = 200) {
  const cache = await mkdtemp(join(tmpdir(), "voice-clips-"));
  folders.push(cache);
  const asked: { url: string; key: string | null; body: Record<string, string> }[] = [];
  const read = (text: string) =>
    readAloud(text, {
      locale: "en",
      apiKey: "openai-key",
      env: { POCKET_TTS_API_KEY: "pocket-key", TTS_VOICE_FEMALE: "ada" },
      cache,
      fetch: async (url, init) => {
        asked.push({
          url,
          key: new Headers(init.headers).get("authorization"),
          body: JSON.parse(String(init.body)),
        });
        return new Response(new Uint8Array([1, 2, 3]), { status });
      },
      ...options,
    });
  return { read, asked };
}

test("a line that was read before is not paid for again", async () => {
  const { read, asked } = await reader();
  expect([...(await read("Hello."))]).toEqual([1, 2, 3]);
  expect([...(await read("Hello."))]).toEqual([1, 2, 3]);
  expect(asked).toHaveLength(1);
});

test("each service gets its own key, and Spanish does not go to pocket-tts", async () => {
  const english = await reader();
  await english.read("Hello.");
  expect(english.asked[0]).toMatchObject({ key: "Bearer pocket-key", body: { voice: "ada" } });
  const spanish = await reader({ locale: "es-ES" });
  await spanish.read("Hola.");
  expect(spanish.asked[0]!.url).toStartWith("https://api.openai.com/");
  expect(spanish.asked[0]!.key).toBe("Bearer openai-key");
  const withoutKey = await reader({ env: {} });
  await withoutKey.read("Hello.");
  expect(withoutKey.asked[0]!.key).toBe("Bearer openai-key");
});

test("a refused line is an error and is not kept", async () => {
  const { read, asked } = await reader({}, 500);
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  expect(asked).toHaveLength(2);
});
