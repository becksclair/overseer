import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAloud } from "./script-voice.ts";
import { setSharedLimit } from "./voice-spend-fixture.ts";
import { meterCalls, spendByDay } from "./voice-spend.ts";

const folders: string[] = [];
const servers: { stop(now: boolean): unknown }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

/**
 * Speaks each of `lines` in turn, whatever it is asked for. One that ends in "…" is cut off, and an
 * empty one hangs up.
 */
function realtime(lines: string[], { sound = [1, 2, 3, 4], onAsked = () => {} } = {}) {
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
        onAsked();
        if (!line) return socket.close();
        if (line === "refused")
          return void send({ type: "error", error: { code: "credit_balance_exhausted" } });
        const delta = Buffer.from(sound).toString("base64");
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
      purse: { usd: 0 },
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
  const { asked, realtimeUrl } = realtime(["Hola.", "Hello."]);
  await (await reader({ locale: "es-ES", realtimeUrl })).read("Hola.");
  await (await reader({ env: {}, realtimeUrl })).read("Hello.");
  expect(asked.map(({ key }) => key)).toEqual(["Bearer openai-key", "Bearer openai-key"]);
  expect(asked[0]!.response.instructions).toContain("Castellano de España");
});

test("a clip is paid for once and kept", async () => {
  const purse = { usd: 0 };
  const { asked, realtimeUrl } = realtime(["¿tengo algo mañana?"]);
  const { read } = await reader({ locale: "es-ES", realtimeUrl, purse });
  const clip = await read("¿Tengo algo mañana?");
  expect(Buffer.from(clip.subarray(0, 4)).toString()).toBe("RIFF");
  expect([...clip.subarray(44)]).toEqual([1, 2, 3, 4]);
  expect(await read("¿Tengo algo mañana?")).toEqual(clip);
  expect(asked).toHaveLength(1);
  expect(purse.usd).toBeCloseTo(0.0026, 6);
});

test.each([
  ["Thanks. What's two plus two?", "thanks, what’s two plus two"],
  ["Which one: the “red” one (or not)…", 'Which one? The "red" one, or not.'],
  ["Un café", "Un cafe\u0301"],
  ["Meet at 10:30, it is −5 outside.", "meet at 10:30. It is -5 outside"],
])("%p may be written %p", async (line, said) => {
  const { realtimeUrl } = realtime([said]);
  const { read } = await reader({ env: {}, realtimeUrl });
  expect(await read(line)).toBeDefined();
});

test.each([
  ["Set it to -5", "Set it to 5"],
  ["Set it to 5", "Set it to -5"],
  ["20 €", "20"],
  ["10%", "10"],
  ["3.5 degrees", "35 degrees"],
  ["It is 3,50", "It is 3 50"],
  ["At 10:30", "At 1030"],
  ["C++", "C"],
  ["Q&A", "Q A"],
  ["The US office", "The us office"],
  ["The code is aB12", "The code is ab12"],
  ['A 5" pipe', "A 5 pipe"],
  ["Five - three", "Five three"],
  // Right, but only whoever wrote the line can know that.
  ["At 10:30", "At ten thirty"],
  ["004", "cero cero cuatro"],
  ["Hello.", "Sure."],
])("%p that came out as %p is refused at once and not kept", async (line, said) => {
  const { asked, realtimeUrl } = realtime([said, said]);
  const { read } = await reader({ env: {}, realtimeUrl });
  const refused = `said "${said}" for "${line}". If that is how it should sound, write the line that way.`;
  await expect(read(line)).rejects.toThrow(refused);
  expect(asked).toHaveLength(1);
  await expect(read(line)).rejects.toThrow(refused);
  expect(asked).toHaveLength(2);
});

test.each([
  ["no sound at all", []],
  ["silence", Array(4_800).fill(0)],
  [
    "a hiss",
    Array.from({ length: 2_400 }, (_, index) => (index % 2 ? [30, 0] : [226, 255])).flat(),
  ],
])("a clip with %s is refused, though its transcript is right", async (_, sound) => {
  const { realtimeUrl } = realtime(["Hello.", "Hello."], { sound });
  const { read } = await reader({ env: {}, realtimeUrl });
  await expect(read("Hello.")).rejects.toThrow("came out silent");
  await expect(read("Hello.")).rejects.toThrow("came out silent");
});

test.each([
  ["read", "Hello.", 0.0026, undefined],
  ["read as something else", "Sure.", 0.0026, "Sure."],
  ["cut off", "Hel…", 0.0026, "incomplete"],
  ["refused", "refused", 0, "credit_balance_exhausted"],
  // Nobody knows what it cost, so the estimate stays.
  ["never answered", "", "estimate", "closed early"],
] as const)(
  "a line that was %s is booked, with an estimate from the start",
  async (_, line, cost, error) => {
    const folder = await mkdtemp(join(tmpdir(), "voice-spend-"));
    folders.push(folder);
    const path = setSharedLimit(join(folder, "spend.sqlite"));
    const booked = () => spendByDay({ path }).reduce((sum, { usd }) => sum + usd, 0);
    let estimate = 0;
    const { asked, realtimeUrl } = realtime([line], { onAsked: () => (estimate = booked()) });
    const purse = meterCalls({ path, env: {} }).openai;
    const { read } = await reader({ env: {}, realtimeUrl, purse });
    const failure = await read("Hello.").then(
      () => undefined,
      (thrown) => String(thrown),
    );
    if (error) expect(failure).toContain(error);
    else expect(failure).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(estimate).toBeGreaterThan(0.0026);
    expect(booked()).toBeCloseTo(cost === "estimate" ? estimate : cost, 6);
  },
);

test("a refused line is an error and is not kept", async () => {
  const { read, asked } = await reader({}, 500);
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  await expect(read("Hello.")).rejects.toThrow("HTTP 500");
  expect(asked).toHaveLength(2);
});
