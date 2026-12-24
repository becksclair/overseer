import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectOpenAiKey } from "./project-env.ts";
import { clipMs, createCallerVoice, sentences } from "./voice-caller.ts";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function scratch() {
  const directory = await mkdtemp(join(tmpdir(), "voice-caller-"));
  directories.push(directory);
  return directory;
}

/** 24 kHz mono, with a header that states no length, as a streamed answer has. */
function wav(ms: number) {
  const bytes = Buffer.alloc(44 + (ms * 48_000) / 1_000);
  bytes.write("RIFF", 0);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24);
  bytes.writeUInt32LE(48_000, 28);
  bytes.write("data", 36);
  bytes.writeUInt32LE(0xffffffff, 40);
  return new Uint8Array(bytes);
}

async function voice(options: Partial<Parameters<typeof createCallerVoice>[0]> = {}) {
  const asked: { url: string; body: Record<string, string> }[] = [];
  return {
    asked,
    voice: createCallerVoice({
      locale: "es-ES",
      apiKey: "key",
      env: {},
      cache: await scratch(),
      fetch: async (url, init) => {
        asked.push({ url, body: JSON.parse(String(init.body)) as Record<string, string> });
        return new Response(wav(60_000));
      },
      ...options,
    }),
  };
}

test("the length of a clip comes from its samples, whatever its header says", () => {
  expect(clipMs(wav(1_500))).toBe(1_500);
  expect(() => clipMs(new TextEncoder().encode("RIFF....WAVE"))).toThrow("WAV");
});

test("a sentence is made when it is needed and paid for once", async () => {
  expect(sentences("Hola, Marta. ¿Qué tal?", "es-ES")).toEqual(["Hola, Marta.", "¿Qué tal?"]);
  const { voice: caller, asked } = await voice();
  const speak = (text: string) =>
    Promise.all(caller.sentences(text).map((sentence) => sentence.clip()));
  // Nothing is made before it is needed.
  caller.sentences("Adiós.");
  expect(await speak("Hola, Marta. ¿Qué tal?")).toHaveLength(2);
  expect(asked.map(({ body }) => body.input).toSorted()).toEqual(["Hola, Marta.", "¿Qué tal?"]);
  const { usd } = caller.spent;
  expect(usd).toBeGreaterThan(0);
  await speak("¿Qué tal?");
  expect(asked).toHaveLength(2);
  expect(caller.spent.usd).toBe(usd);
});

test("English goes to pocket-tts when it is set up, and Spanish never does", async () => {
  const env = {
    POCKET_TTS_API_KEY: "pocket",
    POCKET_TTS_URL: "https://pocket.invalid",
    TTS_VOICE_FEMALE: "ana",
    TTS_VOICE_MALE: "joe",
  };
  const english = await voice({ locale: "en", masculine: true, env });
  await english.voice.sentences("Hi.")[0]!.clip();
  expect(english.asked[0]).toMatchObject({
    url: "https://pocket.invalid/v1/audio/speech",
    body: { voice: "joe" },
  });
  expect(english.voice.spent.usd).toBe(0);
  const spanish = await voice({ env });
  await spanish.voice.sentences("Hola.")[0]!.clip();
  const without = await voice({ locale: "en" });
  await without.voice.sentences("Hi.")[0]!.clip();
  for (const { asked } of [spanish, without])
    expect(new URL(asked[0]!.url).hostname).toBe("api.openai.com");
});

test("the project's key wins over the daemon's, and both over the shell's", async () => {
  const daemon = join(await scratch(), "daemon.env");
  await writeFile(daemon, "OPENAI_API_KEY='daemon'\n");
  const shell = "another-project";
  expect(projectOpenAiKey({ project: { OPENAI_API_KEY: "project" }, daemon, shell })).toBe(
    "project",
  );
  expect(projectOpenAiKey({ project: {}, daemon, shell })).toBe("daemon");
  expect(projectOpenAiKey({ project: {}, daemon: `${daemon}.missing`, shell })).toBe(shell);
});
