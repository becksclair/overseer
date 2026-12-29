import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAloud } from "./script-voice.ts";

const folders: string[] = [];
const servers: { stop(now: boolean): unknown }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

/** Speaks each of `lines` in turn, whatever it is asked for. */
function realtime(...lines: string[]) {
  const asked: { url: string; key: string | null; response: Record<string, any> }[] = [];
  const server = Bun.serve<{ url: string; key: string | null }>({
    port: 0,
    fetch: (request, self) =>
      self.upgrade(request, {
        data: { url: request.url, key: request.headers.get("authorization") },
      })
        ? undefined
        : new Response(null, { status: 400 }),
    websocket: {
      message(socket, message) {
        asked.push({ ...socket.data, response: JSON.parse(String(message)).response });
        const send = (event: object) => socket.send(JSON.stringify(event));
        const line = lines[asked.length - 1]!;
        if (line === "refused")
          return void send({ type: "error", error: { code: "credit_balance_exhausted" } });
        const delta = Buffer.from([1, 2, 3, 4]).toString("base64");
        send({ type: "response.output_audio.delta", delta });
        send({ type: "response.output_audio_transcript.done", transcript: line });
        const status = line.endsWith("…") ? "incomplete" : "completed";
        const usage = { input_tokens: 1_000, output_token_details: { audio_tokens: 100 } };
        send({ type: "response.done", response: { status, usage } });
      },
    },
  });
  servers.push(server);
  return { asked, realtimeUrl: server.url.href.replace("http", "ws") };
}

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
  const { asked, realtimeUrl } = realtime("Hola.", "Hello.");
  await (await reader({ locale: "es-ES", realtimeUrl })).read("Hola.");
  await (await reader({ env: {}, realtimeUrl })).read("Hello.");
  expect(asked.map(({ key }) => key)).toEqual(["Bearer openai-key", "Bearer openai-key"]);
  expect(asked[0]!.response.instructions).toContain("Castellano de España");
});

test("a line that came out as something else is read again, paid for each time, and kept once right", async () => {
  const paid: number[] = [];
  const { asked, realtimeUrl } = realtime("Tienes una cita a las diez.", "¿tengo algo mañana?");
  const { read } = await reader({ locale: "es-ES", realtimeUrl, onPaid: (usd) => paid.push(usd) });
  const clip = await read("¿Tengo algo mañana?");
  expect(Buffer.from(clip.subarray(0, 4)).toString()).toBe("RIFF");
  expect([...clip.subarray(44)]).toEqual([1, 2, 3, 4]);
  expect(await read("¿Tengo algo mañana?")).toEqual(clip);
  expect(asked).toHaveLength(2);
  expect(paid.map((usd) => usd.toFixed(4))).toEqual(["0.0026", "0.0026"]);
});

test.each([
  ["answered each time", ["Sure.", "Sure.", "Sure."], 'said "Sure." for "Hello."'],
  ["cut off", ["Hel…"], "incomplete"],
  ["refused", ["refused"], "credit_balance_exhausted"],
])("a line that was %s is an error", async (_, lines, error) => {
  const { asked, realtimeUrl } = realtime(...lines);
  const { read } = await reader({ env: {}, realtimeUrl });
  await expect(read("Hello.")).rejects.toThrow(error);
  expect(asked).toHaveLength(lines.length);
});

test("a refused line is an error and is not kept", async () => {
  const { read, asked } = await reader({}, 500);
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  expect(asked).toHaveLength(2);
});
